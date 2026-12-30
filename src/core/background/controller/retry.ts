// SPDX-License-Identifier: MPL-2.0

import { API_TIMEOUT_MS, REFRESH_RETRY_MS } from "../../shared/config";
import { withSuspensionCause } from "../../shared/security";
import type { CommandResult } from "../../shared/messages";
import type { ConnectionRecorder } from "./contracts";
import {
  beforeDeadline,
  LocalError,
  fromStorage,
  failedCommand,
  supersededCommand,
  schedulingFailure,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "accountRefusalPending"
  | "activeSession"
  | "authorizedSessionId"
  | "canUseCredentials"
  | "captureConnectionObserver"
  | "clearCapacityBlock"
  | "clearInvalidAccount"
  | "commandRevision"
  | "connectInitialized"
  | "connectionIntentRevision"
  | "deferToServerDelay"
  | "exclusionsInterrupted"
  | "expiryRelief"
  | "failureSuspendedRetries"
  | "hasValidApiSession"
  | "hastenAccount"
  | "initialize"
  | "isCurrent"
  | "isProxyExpired"
  | "localStops"
  | "operationId"
  | "publish"
  | "readRefusedAccount"
  | "rearmRotationRetry"
  | "reconnectionDue"
  | "refreshProxySession"
  | "resumeSiteExclusions"
  | "retryAfterStartup"
  | "retryAllowedAt"
  | "retryConnection"
  | "retryPendingRotation"
  | "retrySiteExclusions"
  | "retryWithoutConnection"
  | "security"
  | "settingHeld"
  | "snapshot"
  | "startupGuardFailure"
  | "startupSecondaryStorageLoaded"
  | "startupStopRequests"
  | "statusOperation"
  | "takeExpiryReconnection"
  | "unrecordedFailure"
  | "withStateMutation"
  | "withdrawStop"
  | "writeSecurity",
  "alarms" | "now"
>;

export async function retryConnection(
  this: Context,
  automatic = false,
  observer = this.captureConnectionObserver(),
): Promise<CommandResult> {
  if (!automatic) {
    this.connectionIntentRevision += 1;
    this.commandRevision += 1;
    this.withdrawStop();
  }
  const command = this.commandRevision;
  await this.initialize(observer);
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  if (this.startupGuardFailure) {
    if (!automatic) this.readRefusedAccount();
    return { ok: false, commandError: this.startupGuardFailure };
  }
  if (!automatic && this.expiryRelief) {
    // The reconnection which an expiry has just begun would supersede this click.
    const intent = this.connectionIntentRevision;
    await this.expiryRelief.catch(() => undefined);
    if (intent !== this.connectionIntentRevision) return supersededCommand();
    if (this.canUseCredentials() && this.activeSession?.id === this.authorizedSessionId)
      return { ok: true };
  }
  if (!this.security.protectionRequested)
    return automatic ? { ok: true } : this.retryWithoutConnection();
  if (automatic && this.security.capacityBlockedLocationId)
    return { ok: false, commandError: "server_full" };
  if (!automatic) await this.clearCapacityBlock();
  // A connection or a location asked for meanwhile, during a start-up for instance, would
  // be superseded by this older command.
  if (!automatic && command !== this.commandRevision) return supersededCommand();
  return this.retryAfterStartup(automatic, observer);
}

export async function retryAfterStartup(
  this: Context,
  automatic: boolean,
  observer: ConnectionRecorder,
): Promise<CommandResult> {
  if (!this.hasValidApiSession()) {
    if (!automatic) this.hastenAccount();
    const rotation = this.retryPendingRotation();
    if (rotation === null) {
      await this.clearInvalidAccount("unauthorized");
      return { ok: false, commandError: "unauthorized" };
    }
    const operation = this.operationId;
    const intent = this.connectionIntentRevision;
    const account = this.accountAbort.signal;
    await beforeDeadline(rotation, API_TIMEOUT_MS);
    const current = this.isCurrent(operation) && this.connectionIntentRevision === intent;
    if (automatic) {
      const stillDue = () =>
        !account.aborted &&
        !this.accountRefusalPending() &&
        !(this.statusOperation === this.operationId && this.snapshot.status === "connecting") &&
        this.security.nextRetryAt !== null &&
        this.reconnectionDue();
      if (!stillDue()) return supersededCommand();
      if (!current || !this.hasValidApiSession()) return this.rearmRotationRetry(stillDue);
    } else {
      // A manual retry after a scheduling failure may itself finish the conversion.
      // The same click can then reconnect, unless a newer command superseded it.
      if (!current || account.aborted || this.startupStopRequests || this.localStops.size)
        return supersededCommand();
      if (!this.hasValidApiSession()) return { ok: false, commandError: "network_error" };
    }
  }
  const resumed = await this.resumeSiteExclusions(!automatic);
  if (resumed) return resumed;
  if (this.retryAllowedAt() > this.dependencies.now()) {
    if (this.security.proxyCreationUncertain) {
      this.publish({ error: "rate_limited" });
      return { ok: false, commandError: "rate_limited" };
    }
    await this.withStateMutation(async () => {
      this.settingHeld = null;
      this.security = withSuspensionCause({ ...this.security, retrySuspended: false }, null);
      if (!automatic) delete this.security.heldSince;
      await this.deferToServerDelay();
      this.publish({ error: "rate_limited" });
    });
    return { ok: false, commandError: "rate_limited" };
  }
  if (
    this.activeSession?.id === this.authorizedSessionId &&
    !this.isProxyExpired(this.activeSession)
  )
    return this.refreshProxySession(!automatic, observer);
  return await this.connectInitialized(this.security.selectedLocationId, !automatic, observer);
}

/**
 * Nothing is requested: what may still block, or not be known to, is the guard of an
 * interrupted change of the excluded sites, or the end of a stop which was not confirmed.
 */
export async function retryWithoutConnection(this: Context): Promise<CommandResult> {
  const interrupted = this.exclusionsInterrupted();
  if (!interrupted && this.snapshot.blockingScope !== "unverified") return { ok: true };
  const operation = this.operationId;
  const result = await fromStorage(this.retrySiteExclusions()).then(
    (): CommandResult => ({ ok: true }),
    failedCommand,
  );
  if (!this.isCurrent(operation)) return supersededCommand();
  // Storage is named for as long as it refuses. The list tells what else stops it.
  if (interrupted)
    this.publish({
      error: result.commandError === "storage_unavailable" ? result.commandError : null,
    });
  return result;
}

/** A pending conversion consumed the one-shot alarm. Publish a new deadline
 * only after both the durable write and the browser's confirmation succeeded. */
export function rearmRotationRetry(this: Context, stillDue: () => boolean): Promise<CommandResult> {
  return this.withStateMutation(async () => {
    if (!stillDue()) return supersededCommand();
    const nextRetryAt = this.dependencies.now() + REFRESH_RETRY_MS;
    this.security = { ...this.security, nextRetryAt };
    const arm = async () => {
      await this.writeSecurity();
      await this.dependencies.alarms.scheduleReconnect(nextRetryAt);
    };
    try {
      // Both operations replace the same record or named alarm. A second
      // attempt repairs a transient refusal without creating another retry.
      await arm().catch(arm);
    } catch (error) {
      this.failureSuspendedRetries = true;
      this.security = { ...this.security, nextRetryAt: null, retrySuspended: true };
      delete this.security.retryCause;
      await Promise.allSettled([this.writeSecurity(), this.dependencies.alarms.clearReconnect()]);
      const refusal = schedulingFailure(error);
      this.unrecordedFailure = refusal;
      this.publish({ status: "error", error: refusal, retryAfterSeconds: null });
      return { ok: false, commandError: refusal };
    }
    this.publish({});
    return { ok: false, commandError: "network_error" };
  });
}

/**
 * Makes at once the reconnection which an expiry left due. Its alarm stays set for a
 * worker which ends first. An unanswered creation, a capacity block, a server delay
 * or a cause of its own leave no reconnection due now: nothing is attempted.
 */
export async function reconnectAfterExpiry(
  this: Context,
  observer?: ConnectionRecorder,
): Promise<void> {
  if (this.takeExpiryReconnection()) await this.retryConnection(true, observer);
}
