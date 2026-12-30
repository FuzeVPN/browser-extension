// SPDX-License-Identifier: MPL-2.0

import { hurryNativeReads } from "../../shared/read-deadline";
import type { CommandResult } from "../../shared/messages";
import { LocalError, mapError, failedCommand, supersededCommand, twice } from "./support";
import type { Scope, Controller as AppController } from "./context";

type Context = Scope<
  | "accountRefusalPending"
  | "activeSession"
  | "assertCurrent"
  | "beginDiagnosticAccountChange"
  | "commandRevision"
  | "confirmRouteReleased"
  | "confirmStopped"
  | "credentialsAllowed"
  | "disconnectInitialized"
  | "enterFailure"
  | "exclusionsInterrupted"
  | "followRequestedLocation"
  | "forgetInvalidAccount"
  | "inspectSafety"
  | "isCurrent"
  | "latestStop"
  | "localStops"
  | "locationChange"
  | "locationChangeOf"
  | "operationId"
  | "orderStop"
  | "pendingSessions"
  | "persisted"
  | "prepareCleanupBeforeStop"
  | "publish"
  | "releaseProtection"
  | "remoteSessions"
  | "retiredSessionIds"
  | "routeIsIdle"
  | "runStop"
  | "safeRevokeMany"
  | "safetyStatus"
  | "security"
  | "startRecovery"
  | "startupGuardFailure"
  | "startupRecoveryCommands"
  | "startupSecondaryStorageLoaded"
  | "stopCarriedOut"
  | "withStateMutation",
  "proxy" | "safety" | "storage"
>;

export async function disconnectInitialized(
  this: Context,
  interrupted: AppController["locationChange"] = null,
): Promise<CommandResult> {
  const operation = this.startRecovery(
    undefined,
    this.locationChangeOf(this.operationId) ?? interrupted,
  );
  const token = this.persisted.auth?.accessToken;
  const revoke = [
    ...(this.activeSession ? [this.activeSession.id] : []),
    ...this.retiredSessionIds(),
    ...[...this.pendingSessions]
      .filter(([, creatingToken]) => creatingToken === token)
      .map(([session]) => session.id),
    ...[...(token ? (this.remoteSessions.get(token)?.entries() ?? []) : [])]
      .filter(([, session]) => session.userId === this.persisted.profile?.userId)
      .map(([sessionId]) => sessionId),
  ];
  this.credentialsAllowed = false;
  this.activeSession = null;
  this.publish({
    status: "disconnecting",
    protected: false,
    error: null,
    retryAfterSeconds: null,
  });
  let result: CommandResult = { ok: true };
  const cleanupState = { preserveUnknownCredentials: false };
  try {
    await this.withStateMutation(async () => {
      this.assertCurrent(operation.id);
      const cleanupDurable = await this.prepareCleanupBeforeStop(operation.id);
      cleanupState.preserveUnknownCredentials = !cleanupDurable;
      this.assertCurrent(operation.id);
      if (token)
        revoke.push(
          ...[...(this.remoteSessions.get(token)?.entries() ?? [])]
            .filter(([, session]) => session.userId === this.persisted.profile?.userId)
            .map(([sessionId]) => sessionId),
        );
      const refused = await this.releaseProtection(operation.id, cleanupDurable);
      // A stop can interrupt restoration after the refusal was recorded but before
      // its account was removed. Never write that hidden profile back as disconnected.
      if (cleanupDurable && this.accountRefusalPending()) {
        this.beginDiagnosticAccountChange();
        this.forgetInvalidAccount("unauthorized");
        await this.dependencies.storage.clearPersisted();
        this.assertCurrent(operation.id);
        if (!refused) this.stopCarriedOut();
        return;
      }
      this.persisted = { ...this.persisted, autoConnect: false };
      await twice(() => this.dependencies.storage.writePersisted(this.persisted));
      this.assertCurrent(operation.id);
      const change = this.locationChangeOf(operation.id);
      if (change) {
        await this.followRequestedLocation(change.locationId, change.automatic);
        this.assertCurrent(operation.id);
      }
      // Everything is released: what remains to be erased does not block the browser again.
      const left = cleanupDurable ? refused : new LocalError("storage_unavailable");
      if (left) result = failedCommand(left);
      else this.stopCarriedOut();
      this.publish({
        status: this.persisted.auth ? "disconnected" : "logged_out",
        protected: false,
        activeLocationId: null,
        autoConnect: false,
        error: left ? mapError(left) : null,
      });
    });
  } catch (error) {
    if (this.isCurrent(operation.id)) {
      if (cleanupState.preserveUnknownCredentials) {
        // Failure to record cleanup uncertainty must not erase the only
        // remaining legacy IDs through enterFailure's terminal cleanup.
        await this.inspectSafety();
        this.publish({ status: "error", protected: false, error: mapError(error) });
      } else await this.enterFailure(error, operation.id, false);
      result = failedCommand(error);
    } else result = supersededCommand();
  } finally {
    if (this.locationChangeOf(operation.id)) this.locationChange = null;
  }
  void this.safeRevokeMany(revoke, token);
  return result;
}

/**
 * Settings, permissions and account refusals re-evaluate the state left by an explicit stop.
 * They must not supersede it midway through local cleanup. Remote revocation, on
 * the other hand, should not delay them once the local state is settled.
 */
export function runStop(
  this: Context,
  start: (localDone: (result: CommandResult) => void) => Promise<CommandResult>,
  repeated = false,
): Promise<CommandResult> {
  let release!: (result: CommandResult) => void;
  const local = new Promise<CommandResult>((resolve) => {
    release = resolve;
  });
  const command = start(release);
  // Both stops take their operation synchronously, before their first await.
  const id = this.operationId;
  this.latestStop = { id, local };
  this.localStops.add(local);
  const settled = hurryNativeReads();
  void local.then(() => {
    this.localStops.delete(local);
    settled();
  });
  if (!this.startupSecondaryStorageLoaded || this.startupGuardFailure !== null)
    this.startupRecoveryCommands.add(command);
  const finished = (result: CommandResult) => {
    release(result);
    if (this.latestStop?.local === local) this.latestStop = undefined;
    this.startupRecoveryCommands.delete(command);
    void local.then(() => {
      void this.confirmStopped(id);
      if (!repeated) void this.confirmRouteReleased(id);
    });
  };
  void command.then(finished, (error: unknown) => finished(failedCommand(error)));
  return command;
}

/** A stop cuts its reads short. What they left unverified is read again, holding nothing up. */
export async function confirmStopped(this: Context, id: number): Promise<void> {
  const unverified = () =>
    this.isCurrent(id) &&
    !this.security.protectionRequested &&
    !this.exclusionsInterrupted() &&
    this.safetyStatus.blockingScope === "unverified";
  if (!unverified()) return;
  const status = await this.dependencies.safety.inspect().catch(() => null);
  if (!unverified() || status?.blockingScope !== "none" || status.trafficBlocked) return;
  this.safetyStatus = status;
  this.publish({});
}

/**
 * A browser which was silent at the end of a stop may have kept its route. Read once more,
 * without hurry, it is still ours: the stop is made again. Once, whatever comes of it.
 */
export async function confirmRouteReleased(this: Context, id: number): Promise<void> {
  const command = this.commandRevision;
  const unconfirmed = () =>
    this.isCurrent(id) &&
    command === this.commandRevision &&
    !this.security.protectionRequested &&
    this.startupGuardFailure === null &&
    this.routeIsIdle();
  if (!unconfirmed()) return;
  const level = await this.dependencies.proxy.getControlLevel().catch(() => null);
  if (level !== "controlled_by_this_extension" || !unconfirmed()) return;
  this.orderStop("disconnect");
  void this.runStop(() => this.disconnectInitialized(), true);
}
