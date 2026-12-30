// SPDX-License-Identifier: MPL-2.0

import type { CommandResult } from "../../shared/messages";
import { assertGuarded } from "../../../platform/contracts/network-safety";
import {
  LocalError,
  mapError,
  failedCommand,
  supersededCommand,
  persistently,
  asError,
  isSilence,
  isLocalFault,
} from "./support";
import type { Scope } from "./context";
import type { ConnectionRecorder } from "./contracts";

type Context = Scope<
  | "activeSession"
  | "assertCurrent"
  | "assertNoProxyRefusal"
  | "authorizeSession"
  | "authorizedSessionId"
  | "blockSafety"
  | "captureConnectionObserver"
  | "clearestFailure"
  | "commandRevision"
  | "connectInitialized"
  | "connectionAttempt"
  | "credentialsAllowed"
  | "enterFailure"
  | "exclusions"
  | "exclusionsInterrupted"
  | "followRequestedLocation"
  | "guardRetainedSession"
  | "guardWithoutSession"
  | "hasValidApiSession"
  | "initialization"
  | "initialize"
  | "initializeAfterChange"
  | "inspectSafety"
  | "isCurrent"
  | "isProxyExpired"
  | "isRetainedSession"
  | "lapseCreationUncertainty"
  | "leaveSecurityPreferences"
  | "liftPermissionSuspension"
  | "locationChange"
  | "locationChangeOf"
  | "operationId"
  | "outcomePending"
  | "overtakenAfterOutcomes"
  | "permissionRevision"
  | "persisted"
  | "preferencesRevision"
  | "privacyFailure"
  | "proxyControlRevision"
  | "publish"
  | "reauthorizeRetainedSession"
  | "reconnectionDue"
  | "requiresBlockingGuard"
  | "requiresWebRtc"
  | "resumeAfterHold"
  | "safetyStatus"
  | "scheduleCreationDeadline"
  | "scheduleRetainedSession"
  | "security"
  | "snapshot"
  | "standingFailure"
  | "startOperation"
  | "startRecovery"
  | "startupGuardFailure"
  | "startupGuardRefused"
  | "startupRecoveryResult"
  | "startupSecondaryStorageLoaded"
  | "stillHeld"
  | "updateSecurityPreferences"
  | "withStateMutation"
  | "writeSecurity"
  | "writeSecurityPreferences",
  "proxy" | "safety"
>;

interface PreferenceChange {
  killSwitchEnabled: boolean;
  webRtcProtectionEnabled: boolean;
  revision: number;
}

interface RetainedGuardFailure {
  failure: { error: unknown; operationId: number } | null;
}

// A connection waiting for its turn has not recorded its protection request yet.
// Starting a new operation here would cancel it without arranging a replacement.
function awaitingProtection(context: Context): boolean {
  return context.connectionAttempt === context.operationId && !context.security.protectionRequested;
}

/** Commit under the mutation lock before applying or retrying restoration. */
function commitPreferences(context: Context, change: PreferenceChange, id: number): Promise<void> {
  if (change.revision !== context.preferencesRevision) context.assertCurrent(id);
  return context.writeSecurityPreferences(change.killSwitchEnabled, change.webRtcProtectionEnabled);
}

/** An overlapping restoration may have repaired the guard under the previous preferences. */
function afterGuardRepair(
  context: Context,
  command: number,
  change: PreferenceChange,
  observer: ConnectionRecorder,
): Promise<CommandResult> | undefined {
  const { killSwitchEnabled, webRtcProtectionEnabled, revision } = change;
  if (!context.startupGuardRefused() && command !== context.commandRevision)
    return context.leaveSecurityPreferences(killSwitchEnabled, webRtcProtectionEnabled, revision);
  if (!context.startupGuardRefused())
    return context.updateSecurityPreferences(
      killSwitchEnabled,
      webRtcProtectionEnabled,
      observer,
      revision,
    );
  return undefined;
}

function publishSecurityState(context: Context): void {
  // A TLS refusal received after authorization still forbids protection.
  if (context.activeSession) context.assertNoProxyRefusal(context.activeSession);
  context.publish({
    status: context.activeSession
      ? "connected"
      : context.persisted.auth
        ? "disconnected"
        : "logged_out",
    protected: !!context.activeSession,
    error: null,
  });
}

/** This is the mutation itself. Its promise is returned directly to the lock. */
async function applyPreferences(
  context: Context,
  change: PreferenceChange,
  id: number,
  lost: RetainedGuardFailure,
): Promise<void> {
  await commitPreferences(context, change, id);
  if (!context.isCurrent(id)) lost.failure = await context.guardRetainedSession();
  context.assertCurrent(id);
  if (context.security.protectionRequested) {
    await context.blockSafety(change.killSwitchEnabled);
    context.assertCurrent(id);
    if (
      context.activeSession?.id === context.authorizedSessionId &&
      !context.isProxyExpired(context.activeSession) &&
      (await context.dependencies.proxy.isActiveConfiguration(context.activeSession))
    ) {
      context.assertCurrent(id);
      if (!context.exclusionsInterrupted()) {
        await context.authorizeSession(context.activeSession, id);
        await context.scheduleRetainedSession(context.activeSession, id);
      }
    } else {
      context.activeSession = null;
      context.credentialsAllowed = false;
      if (!context.requiresBlockingGuard()) await context.dependencies.proxy.clear();
    }
  } else if (context.exclusions.pending || context.exclusions.getState().error) {
    await context.blockSafety(true);
  } else {
    await context.dependencies.safety.setWebRtc(false);
    await context.dependencies.safety.release();
  }
  context.assertCurrent(id);
  await context.inspectSafety();
  context.assertCurrent(id);
  publishSecurityState(context);
  // A setting which protection no longer needs is as good as given back.
  await context.resumeAfterHold(id);
}

export async function updateSecurityPreferences(
  this: Context,
  killSwitchEnabled: boolean,
  webRtcProtectionEnabled: boolean,
  observer = this.captureConnectionObserver(),
  // Taken when the command arrives: only later preferences replace these.
  revision = ++this.preferencesRevision,
): Promise<CommandResult> {
  const command = this.commandRevision;
  await this.initialize(observer);
  const overtaken = this.outcomePending() && (await this.overtakenAfterOutcomes(command));
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  const connecting = awaitingProtection(this);
  if (overtaken || connecting)
    return this.leaveSecurityPreferences(killSwitchEnabled, webRtcProtectionEnabled, revision);
  const operation = this.startOperation(observer);
  const change = { killSwitchEnabled, webRtcProtectionEnabled, revision };
  if (this.startupGuardFailure) {
    // A refused startup guard owns a durable, still usable session. Persist
    // preferences and retry restoration instead of entering terminal cleanup.
    try {
      await this.withStateMutation(async () => {
        await commitPreferences(this, change, operation.id);
        this.assertCurrent(operation.id);
      });
      this.assertCurrent(operation.id);
      // A restoration which another event started during that write is never dropped:
      // two at once tear each other down. It ends first.
      const racing = this.initialization;
      if (racing) {
        await racing.catch(() => undefined);
        const resumed = afterGuardRepair(this, command, change, observer);
        if (resumed !== undefined) return await resumed;
      }
      // Only a settled restoration is replaced by the retry.
      if (this.initialization === racing) this.initialization = null;
      await this.initialize(observer);
      return this.startupRecoveryResult();
    } catch (error) {
      if (!this.isCurrent(operation.id)) return supersededCommand();
      this.publish({ protected: false, error: mapError(error) });
      return failedCommand(error);
    }
  }
  const lost: RetainedGuardFailure = { failure: null };
  try {
    await this.withStateMutation(() => applyPreferences(this, change, operation.id, lost));
    this.assertCurrent(operation.id);
    if (this.reconnectionDue() && this.hasValidApiSession())
      // The reconnection stays bound to the history this command started in.
      return await this.connectInitialized(this.security.selectedLocationId, false, observer);
    return { ok: true };
  } catch (error) {
    if (!this.isCurrent(operation.id)) {
      if (lost.failure) await this.enterFailure(lost.failure.error, lost.failure.operationId);
      return supersededCommand();
    }
    await this.enterFailure(error, operation.id);
    return failedCommand(error);
  }
}

/**
 * Preferences which a newer command overtook: they are stored, and applied to whatever
 * stands of the session or of the guard, without superseding that command.
 */
export async function leaveSecurityPreferences(
  this: Context,
  killSwitchEnabled: boolean,
  webRtcProtectionEnabled: boolean,
  revision: number,
): Promise<CommandResult> {
  try {
    const lost = await this.withStateMutation(async () => {
      if (revision !== this.preferencesRevision) return null;
      await this.writeSecurityPreferences(killSwitchEnabled, webRtcProtectionEnabled);
      // The guard which that command closed, or found closed, has the previous ones. A
      // stop releases it, and waits for nothing here.
      if (!this.activeSession && this.security.protectionRequested && !this.outcomePending())
        return this.guardWithoutSession();
      return this.guardRetainedSession();
    });
    if (lost) await this.enterFailure(lost.error, lost.operationId);
    return supersededCommand();
  } catch (error) {
    return failedCommand(error);
  }
}

/** Caller holds stateMutation. */
export async function guardWithoutSession(
  this: Context,
): Promise<{ error: unknown; operationId: number } | null> {
  const operationId = this.operationId;
  try {
    await this.blockSafety(this.security.killSwitchEnabled);
    return null;
  } catch (error) {
    return this.isCurrent(operationId) ? { error, operationId } : null;
  } finally {
    await this.inspectSafety();
    this.publish({});
  }
}

/**
 * Caller holds stateMutation. The command which superseded new preferences finds them
 * stored, and closes a guard of its own with them. One which relies on the session in
 * place, a renewal for instance, does not: the guard of that session follows them here.
 */
export async function guardRetainedSession(
  this: Context,
): Promise<{ error: unknown; operationId: number } | null> {
  const operationId = this.operationId;
  const session = this.activeSession;
  this.publish({});
  if (
    !session ||
    !this.security.protectionRequested ||
    !this.isRetainedSession(session) ||
    this.exclusionsInterrupted()
  )
    return null;
  try {
    await this.blockSafety(this.security.killSwitchEnabled);
    await persistently(() => this.authorizeSession(session, operationId));
    return null;
  } catch (error) {
    return this.isCurrent(operationId) ? { error, operationId } : null;
  } finally {
    await this.inspectSafety();
    this.publish({});
  }
}

/** Read through a method: a restoration awaited meanwhile may have repaired it. */
export function startupGuardRefused(this: Context): boolean {
  return this.startupGuardFailure !== null;
}

/**
 * Caller holds stateMutation. Preferences which could not be stored are neither in
 * force nor published: the next worker would read the previous ones.
 */
export async function writeSecurityPreferences(
  this: Context,
  killSwitchEnabled: boolean,
  webRtcProtectionEnabled: boolean,
): Promise<void> {
  const previous = this.security;
  const changed = { ...previous, killSwitchEnabled, webRtcProtectionEnabled };
  this.security = changed;
  try {
    await this.writeSecurity();
  } catch (error) {
    if (this.security === changed) this.security = previous;
    throw error;
  }
}

export async function handlePrivacyChange(this: Context): Promise<void> {
  await this.initializeAfterChange();
  if (!this.startupSecondaryStorageLoaded) return;
  if (this.startupGuardFailure) return;
  const id = this.operationId;
  const inspection: { failure: Error | null } = { failure: null };
  await this.withStateMutation(async () => {
    this.assertCurrent(id);
    await this.inspectSafety();
    this.assertCurrent(id);
    const guardRequired =
      this.security.protectionRequested ||
      this.exclusions.pending ||
      this.exclusions.getState().error;
    const webRtcRequired = this.requiresWebRtc();
    if (webRtcRequired && !this.safetyStatus.webRtcProtected) {
      // A temporary blocked route needs RTC confinement even when the user's
      // optional setting for an authorized session is disabled.
      await this.dependencies.safety.setWebRtc(true).catch(() => undefined);
      this.assertCurrent(id);
      await this.inspectSafety();
      this.assertCurrent(id);
    }
    if (guardRequired) {
      try {
        assertGuarded(this.safetyStatus, webRtcRequired);
      } catch (error) {
        inspection.failure = await this.clearestFailure(asError(error));
        this.assertCurrent(id);
      }
    }
    if (!inspection.failure) this.privacyFailure = null;
    if (inspection.failure) this.publish({ protected: false, error: mapError(inspection.failure) });
    // The setting is ours again.
    else if (this.snapshot.error === "webrtc_control_unavailable") {
      const error = await this.stillHeld();
      this.assertCurrent(id);
      this.publish({ error });
    } else this.publish({});
    if (!inspection.failure) await this.resumeAfterHold(id);
  });
  if (!this.isCurrent(id) || !this.security.protectionRequested) return;
  if (!inspection.failure) return;
  const code = mapError(inspection.failure);
  // Recording a failure closes the guard again, which writes the settings. Firefox reports
  // each write of the extension which holds a setting, even one which changes nothing: the
  // failure which already stands would be recorded again for its own events, without end.
  if (
    this.privacyFailure?.operation === id &&
    this.privacyFailure.code === code &&
    !this.credentialsAllowed &&
    this.standingFailure() !== null
  )
    return;
  const recording = this.enterFailure(inspection.failure, id);
  // Its own operation, which it starts at once: anything tried later has another one.
  this.privacyFailure = { operation: this.operationId, code };
  await recording;
}

export async function handleProxyPermissionsChanged(
  this: Context,
  observer = this.captureConnectionObserver(),
): Promise<void> {
  this.proxyControlRevision += 1;
  this.permissionRevision += 1;
  const command = this.commandRevision;
  await this.initializeAfterChange(observer);
  // A newer command checks the permissions itself.
  if (this.outcomePending() && (await this.overtakenAfterOutcomes(command))) return;
  if (!this.startupSecondaryStorageLoaded) return;
  if (this.startupGuardFailure) return;
  if (!this.security.protectionRequested) return;
  const operation = this.startRecovery(observer);
  try {
    // Remove the session-wide allowance before checking permissions that can
    // otherwise make Firefox stop delivering blocking webRequest events.
    const withdrawn = await this.dependencies.safety.suspend().then(
      () => true,
      (error: unknown) => {
        if (isSilence(error)) throw error;
        return false;
      },
    );
    await this.withStateMutation(async () => {
      this.assertCurrent(operation.id);
      // Whoever held the lock may have been giving the allowance back at that moment.
      if (!withdrawn) await this.dependencies.safety.suspend();
      this.assertCurrent(operation.id);
      await this.dependencies.proxy.assertControllable();
      this.assertCurrent(operation.id);
      if (
        this.activeSession?.id === this.authorizedSessionId &&
        !this.isProxyExpired(this.activeSession) &&
        (await this.dependencies.proxy.isActiveConfiguration(this.activeSession))
      ) {
        this.assertCurrent(operation.id);
        await this.reauthorizeRetainedSession(this.activeSession, operation.id);
        this.assertCurrent(operation.id);
        this.publish({ status: "connected", protected: true });
      } else {
        this.assertCurrent(operation.id);
        this.activeSession = null;
        this.credentialsAllowed = false;
        // Preferences which this event overtook are stored, and their guard left to it.
        await this.blockSafety(this.security.killSwitchEnabled);
        this.assertCurrent(operation.id);
        await this.inspectSafety();
        this.assertCurrent(operation.id);
        const change = this.locationChangeOf(operation.id);
        if (change) {
          await this.followRequestedLocation(change.locationId, change.automatic);
          this.assertCurrent(operation.id);
        }
        const lifted = this.liftPermissionSuspension();
        if (lifted && !(await this.lapseCreationUncertainty(true))) {
          await this.writeSecurity();
          await this.scheduleCreationDeadline();
        }
        this.assertCurrent(operation.id);
        this.publish({
          status: "disconnected",
          protected: false,
          activeLocationId: null,
          ...(lifted ? { error: null } : {}),
        });
      }
    });
    if (this.isCurrent(operation.id) && this.reconnectionDue() && this.hasValidApiSession())
      await this.connectInitialized(this.security.selectedLocationId, false, observer);
  } catch (error) {
    if (this.isCurrent(operation.id))
      await this.enterFailure(error, operation.id, isLocalFault(error));
  } finally {
    if (this.locationChangeOf(operation.id)) this.locationChange = null;
  }
}
