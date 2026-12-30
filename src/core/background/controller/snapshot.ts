// SPDX-License-Identifier: MPL-2.0

import { MAX_REFRESH_ATTEMPTS } from "../../shared/config";
import { EMPTY_AD_BLOCKING, EMPTY_SNAPSHOT, type AppSnapshot } from "../../shared/state";
import type { ConnectionTrace } from "../connection-journal";
import type { ConnectionRecorder } from "./contracts";
import { isDeviceQuota } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountReadDue"
  | "accountRefusalPending"
  | "activeSession"
  | "adBlockingUserId"
  | "applySnapshotDeadlines"
  | "applySnapshotStatus"
  | "captureConnectionObserver"
  | "deviceSlotAvailable"
  | "emit"
  | "exclusions"
  | "exclusionsApplying"
  | "getSnapshot"
  | "isProxyExpired"
  | "isTrafficAllowed"
  | "locationMetadata"
  | "logoutLocalCleanupPending"
  | "logoutUnmigratedAccount"
  | "monotonicNow"
  | "operationId"
  | "pendingProfile"
  | "pendingSessions"
  | "persisted"
  | "proxyCreations"
  | "reconnectDueAt"
  | "restorationRetryAt"
  | "retryAfterSince"
  | "retryAllowedAt"
  | "safetyStatus"
  | "security"
  | "sessionRenewals"
  | "snapshot"
  | "standingFailure"
  | "startupGuardFailure"
  | "startupInProgress"
  | "startupSecondaryStorageLoaded"
  | "startupStorageLoaded"
  | "statusOperation"
  | "suspendedFailure"
  | "verificationCooldownId"
  | "webLoginAttempt"
  | "webLoginCancel",
  "captureConnectionEvents" | "now" | "onConnectionEvent" | "onStateChanged" | "preferences"
>;

function projectSession(context: Context, snapshot: AppSnapshot): void {
  // A read can wake the worker before either alarm is delivered. Never report
  // protection past the same deadline used to refuse the session's credentials.
  if (!context.activeSession || context.isProxyExpired(context.activeSession)) {
    snapshot.protected = false;
    if (context.activeSession && snapshot.status === "connected") {
      snapshot.status = "error";
      snapshot.error ??= "session_expired";
      snapshot.activeLocation = null;
      snapshot.activeLocationId = null;
    }
  }
  // A catalogue fallback is a suggestion until the user explicitly saves it.
  if (
    !snapshot.protected &&
    snapshot.selectedLocationId !== null &&
    snapshot.selectedLocationId !==
      (context.security.selectedLocationId ?? context.persisted.selectedLocationId)
  )
    snapshot.selectedLocationProvisional = true;
}

export function getSnapshot(this: Context): AppSnapshot {
  const snapshot = structuredClone(this.snapshot);
  if (snapshot.nextRetryAt !== null && snapshot.nextRetryAt === this.security.nextRetryAt)
    snapshot.nextRetryAt = this.reconnectDueAt();
  // Account storage may already be read while its profile and cache have yet
  // to reach the snapshot. An error, unlike this empty view, is actionable.
  if (
    this.startupInProgress &&
    !this.startupSecondaryStorageLoaded &&
    !snapshot.profile &&
    !snapshot.error
  )
    snapshot.accountRestoring = true;
  else if (!this.startupStorageLoaded) snapshot.securityPreferencesUnread = true;
  projectSession(this, snapshot);
  // An expired account may still edit the outage guard. A new credential
  // awaiting its profile must not inherit that list while it authenticates.
  if (this.dependencies.preferences && this.persisted.auth && !this.persisted.profile) {
    snapshot.siteExclusions = {
      ...structuredClone(EMPTY_SNAPSHOT.siteExclusions),
      pending: true,
    };
  }
  // A background renewal can be refused during restoration or another mutation.
  // No reader should see this account while its guarded removal is pending.
  if (this.accountRefusalPending()) {
    return {
      ...structuredClone(EMPTY_SNAPSHOT),
      status: snapshot.trafficBlocked ? "blocked" : "logged_out",
      error: "unauthorized",
      trafficBlocked: snapshot.trafficBlocked,
      blockingScope: snapshot.blockingScope,
      protectionRequested: snapshot.protectionRequested,
      autoConnect: snapshot.autoConnect,
      securityPreferences: snapshot.securityPreferences,
    };
  }
  this.applySnapshotStatus(snapshot);
  this.applySnapshotDeadlines(snapshot);
  return snapshot;
}

export function applySnapshotStatus(this: Context, snapshot: AppSnapshot): void {
  // "blocked" describes the guard as last published. It never replaces the stored
  // status, which a later publication without a status must find again once the
  // guard is released.
  if (
    snapshot.trafficBlocked &&
    !snapshot.protected &&
    snapshot.status !== "connecting" &&
    snapshot.status !== "refreshing" &&
    snapshot.status !== "disconnecting"
  )
    snapshot.status = "blocked";
  // Nor does the failure of a setting or of a stop interrupt a protection which nothing
  // requests, once nothing is known to be blocked. The error still tells of it.
  if (
    snapshot.status === "error" &&
    snapshot.profile &&
    !snapshot.protectionRequested &&
    snapshot.blockingScope === "none" &&
    !snapshot.trafficBlocked &&
    this.startupGuardFailure === null
  )
    snapshot.status = "disconnected";
}

export function applySnapshotDeadlines(this: Context, snapshot: AppSnapshot): void {
  // A delay the server asked for runs from when it was received: a popup opened later
  // is given what remains of it, not the whole delay again.
  if (snapshot.retryAfterSeconds !== null && this.retryAfterSince !== null) {
    const elapsed = Math.floor((this.monotonicNow() - this.retryAfterSince) / 1_000);
    snapshot.retryAfterSeconds = Math.max(0, snapshot.retryAfterSeconds - Math.max(0, elapsed));
    if (snapshot.error === "verification_email_cooldown")
      snapshot.verificationCooldownId = this.verificationCooldownId;
  }
  if (
    snapshot.error === "rate_limited" &&
    this.security.retryNotBefore &&
    this.security.protectionRequested &&
    !this.activeSession
  )
    snapshot.retryAfterSeconds = Math.max(
      0,
      Math.ceil((this.retryAllowedAt() - this.dependencies.now()) / 1_000),
    );
  // A settings command may clear its own error without resolving this account's delay.
  const pending = this.pendingProfile;
  if (pending && this.persisted.auth && !this.persisted.profile) {
    const remainingMs = Math.max(0, Math.ceil(pending.retryAt - this.monotonicNow()));
    const { automatic, reason } = pending;
    snapshot.profileRetry = { reason, remainingMs, automatic };
    if (automatic) snapshot.profileRetryAt = this.dependencies.now() + remainingMs;
    snapshot.error ??= reason;
    if (snapshot.error === reason && reason === "rate_limited")
      snapshot.retryAfterSeconds = Math.ceil(remainingMs / 1_000);
  }
  if (snapshot.error === "storage_unavailable" && !snapshot.profile && !this.accountReadDue())
    snapshot.error = "unknown_error";
}

/**
 * Without a profile, storage_unavailable means an account which could not be read: the
 * popup then offers to read it again, and no sign-in. Where no such read is due, a store
 * which refused must not take the sign-in away.
 */
export function accountReadDue(this: Context): boolean {
  return (
    !this.startupSecondaryStorageLoaded ||
    (this.pendingProfile !== null && this.persisted.auth !== null) ||
    (this.logoutUnmigratedAccount !== null && this.logoutLocalCleanupPending)
  );
}

export function hasRestoredAccount(this: Context): boolean {
  return this.startupStorageLoaded;
}

/** Storage was read, and nobody is signed in or signing in: a refused account is none. */
export function isSignedOut(this: Context): boolean {
  return (
    this.startupStorageLoaded &&
    this.webLoginAttempt === null &&
    (!this.persisted.auth || this.accountRefusalPending())
  );
}

export function captureConnectionObserver(this: Context): ConnectionRecorder {
  let record: ConnectionRecorder | undefined;
  try {
    record =
      this.dependencies.captureConnectionEvents?.() ??
      ((event) => this.dependencies.onConnectionEvent?.(event));
  } catch {
    /* Local observation cannot affect connection behavior. */
  }
  return (event) => {
    try {
      record?.(event);
    } catch {
      /* Local observation cannot affect connection behavior. */
    }
  };
}

export function captureConnectionTrace(
  this: Context,
  operation = this.operationId,
  observer = this.captureConnectionObserver(),
): ConnectionRecorder {
  return (event) => observer({ ...event, operation });
}

export function traceConnection(
  this: Context,
  event: ConnectionTrace,
  trace: ConnectionRecorder,
): void {
  trace(event);
}

export function publish(this: Context, changes: Partial<AppSnapshot>): void {
  if (changes.status !== undefined) this.statusOperation = this.operationId;
  if (changes.retryAfterSeconds !== undefined) {
    this.retryAfterSince = changes.retryAfterSeconds === null ? null : this.monotonicNow();
    if (changes.error === "verification_email_cooldown") ++this.verificationCooldownId;
  }
  this.snapshot = { ...this.snapshot, ...changes };
  // The choice shown for the ad blocker is that of one account, never of the next.
  if (
    this.snapshot.adBlocking?.enabled != null &&
    this.adBlockingUserId !== (this.snapshot.profile?.userId ?? null)
  )
    this.snapshot.adBlocking = EMPTY_AD_BLOCKING;
  this.snapshot.activeLocation = this.locationMetadata(this.activeSession);
  this.emit();
}

function applyConnectionFailures(context: Context): void {
  if (context.startupGuardFailure && context.snapshot.error === null)
    context.snapshot.error = context.startupGuardFailure;
  if (context.security.capacityBlockedLocationId && context.snapshot.error === null)
    context.snapshot.error = "server_full";
  if (
    context.security.proxyCreationUncertain &&
    context.suspendedFailure() === "proxy_creation_uncertain" &&
    context.snapshot.error === null &&
    // The connection asked for meanwhile is what is shown, until it ends.
    context.snapshot.status !== "connecting" &&
    context.proxyCreations.size === 0 &&
    context.pendingSessions.size === 0
  )
    context.snapshot.error = "proxy_creation_uncertain";
}

function applyRecoveryStatus(context: Context): void {
  // A choice of location or a preference publishes that nothing is wrong with it. The
  // failure which still keeps protection down is not over for that: it is displayed
  // again, with the state it leaves, until its retry is made or its cause resolved.
  const standing = context.standingFailure();
  if (
    standing !== null &&
    context.snapshot.error === null &&
    (context.snapshot.status === "disconnected" ||
      context.snapshot.status === "error" ||
      context.snapshot.status === "logged_out")
  ) {
    context.snapshot.error = standing;
    if (context.snapshot.status !== "logged_out") context.snapshot.status = "error";
  }
  // Keep the suspension and the recovery due after a confirmed deletion.
  // With a complete list showing room, the recovery panel offers Retry
  // without asking the user to delete another device.
  if (
    context.deviceSlotAvailable &&
    context.security.protectionRequested &&
    !context.activeSession &&
    isDeviceQuota(context.snapshot.error)
  ) {
    context.snapshot.error = null;
    if (context.snapshot.status === "error") context.snapshot.status = "disconnected";
  }
}

function refreshPublishedState(context: Context): void {
  const renewal = context.activeSession && context.sessionRenewals.get(context.activeSession);
  context.snapshot = {
    ...context.snapshot,
    // A renewal which is not answered leaves none to attempt, for the next worker too.
    previousLocationKept:
      context.security.proxyCreationUncertain &&
      !!renewal &&
      renewal.refreshAttempts < MAX_REFRESH_ATTEMPTS,
    webLoginPending: context.webLoginAttempt !== null,
    webLoginFinalizing: context.webLoginAttempt !== null && context.webLoginCancel === null,
    siteExclusions: {
      ...context.exclusions.getState(),
      pending: context.exclusions.pending || context.exclusionsApplying,
    },
    blockingScope:
      context.safetyStatus.blockingScope ??
      (context.safetyStatus.trafficBlocked
        ? "all"
        : context.safetyStatus.filterActive
          ? "none"
          : "unverified"),
    securityPreferences: {
      killSwitchEnabled: context.security.killSwitchEnabled,
      webRtcProtectionEnabled: context.security.webRtcProtectionEnabled,
    },
    protectionRequested: context.security.protectionRequested,
    autoConnect: context.security.protectionRequested,
    trafficBlocked: context.safetyStatus.trafficBlocked,
    webRtcProtected: context.safetyStatus.webRtcProtected,
    nextRetryAt:
      context.security.nextRetryAt ??
      (context.startupGuardFailure === null ? null : context.restorationRetryAt),
  };
}

export function emit(this: Context): void {
  applyConnectionFailures(this);
  applyRecoveryStatus(this);
  refreshPublishedState(this);
  if (
    this.exclusionsApplying ||
    !this.activeSession ||
    this.isProxyExpired(this.activeSession) ||
    !this.isTrafficAllowed() ||
    (this.security.webRtcProtectionEnabled && !this.safetyStatus.webRtcProtected)
  )
    this.snapshot.protected = false;
  this.dependencies.onStateChanged(this.getSnapshot());
}
