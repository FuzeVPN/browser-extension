// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import type { TransientState } from "../../storage/storage";
import {
  withCreationUncertainty,
  withSuspensionCause,
  type SecurityState,
} from "../../shared/security";
import { computeRefreshAt } from "../session-refresh";
import { SafetyError } from "../network-safety";
import { boundedRead } from "../../shared/read-deadline";
import { assertGuarded, assertWebRtcProtected } from "../../../platform/contracts/network-safety";
import {
  LocalError,
  StorageRefusedError,
  fromStorage,
  isSilence,
  securityKey,
  persistently,
  twice,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountRefusalPending"
  | "assertCurrent"
  | "assertNoProxyRefusal"
  | "assertNoStartupStop"
  | "authorizedSessionId"
  | "blockSafety"
  | "commitActiveSelection"
  | "creationMarkerOwner"
  | "creationVerifiable"
  | "deviceQuotaError"
  | "exclusions"
  | "followSessionClock"
  | "forgetTemporaryGuard"
  | "inspectSafety"
  | "isProxyExpired"
  | "isTrafficAllowed"
  | "persisted"
  | "preferencesReady"
  | "prepareAuthorizationRecord"
  | "proxyControlRevision"
  | "releasedSecurity"
  | "requireToken"
  | "requireUserId"
  | "retiredSessions"
  | "retriesSuspended"
  | "retryAllowedAt"
  | "retryClock"
  | "retrySuspendingTokens"
  | "safetyStatus"
  | "scheduleCreationCheck"
  | "security"
  | "startupGuardFailure"
  | "startupProxyFailureOverflow"
  | "startupProxyFailures"
  | "startupStorageRecovery"
  | "stopOrder"
  | "storedSecurity"
  | "storedSecurityKey"
  | "temporaryGuardRecorded"
  | "unrecordedFailure"
  | "withdrawUnwrittenExclusions"
  | "writeSecurity",
  "alarms" | "identity" | "now" | "proxy" | "safety" | "storage"
>;

/**
 * Caller holds stateMutation. Explicit release restores Chrome's underlying settings.
 * The alarms and the stored session delay none of it: they serve nothing any more. What
 * they refused is returned, once all the rest is released and stored as such.
 */
export async function releaseProtection(
  this: Context,
  id: number,
  clearStoredCredentials = true,
): Promise<unknown> {
  // A stop which the user asked for is not given up for a refusal which does not last.
  const step = async <T>(operation: () => Promise<T>): Promise<T> => {
    const result = await (this.stopOrder ? twice(operation) : operation());
    this.assertCurrent(id);
    return result;
  };
  const erasing = Promise.allSettled([
    step(() => this.dependencies.alarms.clearAll()),
    ...(clearStoredCredentials ? [step(() => this.dependencies.storage.clearTransient())] : []),
  ]);
  try {
    await step(() => this.dependencies.proxy.clear());
    if (this.exclusions.pending || this.exclusions.getState().error) {
      await step(() => this.exclusions.rollback()).catch(async (error: unknown) => {
        // A list which storage refuses to settle keeps nobody from stopping.
        if (!(await step(() => this.withdrawUnwrittenExclusions(error)))) throw error;
      });
      await step(() => this.dependencies.proxy.clear());
    }
    await step(() => this.dependencies.safety.setWebRtc(false));
    await step(() => this.dependencies.safety.release());
    // The guard is gone, whatever it had been armed for.
    await this.forgetTemporaryGuard();
    this.assertCurrent(id);
    this.security = this.releasedSecurity();
    this.retrySuspendingTokens.clear();
    this.creationMarkerOwner = 0;
    this.deviceQuotaError = null;
    this.unrecordedFailure = null;
    await step(() => this.writeSecurity());
  } finally {
    // Never outlives the lock: a late retry would erase the session of the next connection.
    await erasing;
  }
  this.assertCurrent(id);
  this.retiredSessions = [];
  await this.inspectSafety();
  this.startupStorageRecovery = "none";
  this.startupGuardFailure = null;
  this.startupProxyFailures.splice(0, this.startupProxyFailures.length);
  this.startupProxyFailureOverflow = false;
  const refused = (await erasing).find(
    (result) => result.status === "rejected" && !isSilence(result.reason),
  );
  return refused?.status === "rejected" ? refused.reason : null;
}

export function forgetServerDelay(this: Context): void {
  this.retryClock = null;
  this.security = { ...this.security, retryNotBefore: null };
  delete this.security.retryAfterMs;
}

/** Releasing the proxy cancels every retry. A server deadline still applies to
 * the signed-in account if the user requests a new connection before it ends. */
export function releasedSecurity(this: Context): SecurityState {
  const keepDelay =
    this.persisted.auth &&
    this.persisted.profile &&
    !this.accountRefusalPending() &&
    this.retryAllowedAt() > this.dependencies.now();
  const released = withSuspensionCause(
    withCreationUncertainty(
      {
        ...this.security,
        protectionRequested: false,
        reconnectAttempts: 0,
        nextRetryAt: null,
        retrySuspended: false,
        retryNotBefore: keepDelay ? this.security.retryNotBefore : null,
        capacityBlockedLocationId: null,
      },
      false,
    ),
    null,
  );
  // A deliberate disconnection ends the history of the retries as well.
  delete released.retryCause;
  delete released.backoffLevel;
  delete released.limitedRetries;
  delete released.connectedSince;
  delete released.heldSince;
  if (!keepDelay) delete released.retryAfterMs;
  return released;
}

/**
 * At start-up, with no protection requested: whether a release would change nothing.
 * Storage holds the released state and no session, the proxy is not under this
 * extension's control, no guard of unreadable stores is recorded, and the platform
 * attests that none of its rules or settings is in place. Reads only; any doubt, or a
 * platform which attests nothing, answers no, and the release is made as it always was.
 */
export async function nothingInPlace(this: Context, transient: TransientState): Promise<boolean> {
  const safety = this.dependencies.safety;
  if (
    !safety.verifyReleased ||
    this.security.protectionRequested ||
    this.exclusions.pending ||
    this.exclusions.getState().error ||
    transient.proxySession !== null ||
    transient.retiredSessions.length > 0 ||
    transient.refreshAttempts !== 0 ||
    transient.refreshRetryAt !== undefined ||
    transient.cleanupUncertain === true ||
    this.storedSecurityKey === null ||
    securityKey(this.storedSecurity(this.releasedSecurity())) !== this.storedSecurityKey
  )
    return false;
  try {
    const [recorded, level, released] = await boundedRead(
      Promise.all([
        this.temporaryGuardRecorded(),
        this.dependencies.proxy.getControlLevel(),
        safety.verifyReleased(),
      ]),
    );
    return !recorded && level !== "controlled_by_this_extension" && released;
  } catch {
    return false;
  }
}

/** What a release leaves in memory, when there was nothing else for it to do. */
export function forgetReleasedProtection(this: Context): void {
  this.security = this.releasedSecurity();
  this.retrySuspendingTokens.clear();
  this.creationMarkerOwner = 0;
  this.deviceQuotaError = null;
  this.retiredSessions = [];
  this.startupStorageRecovery = "none";
  this.startupGuardFailure = null;
  this.startupProxyFailures.splice(0, this.startupProxyFailures.length);
  this.startupProxyFailureOverflow = false;
}

/** Only called under stateMutation, after transient credentials have been installed. */
export async function authorizeSession(
  this: Context,
  session: ProxySession,
  id: number,
  requestedMode?: boolean,
): Promise<void> {
  if (!this.preferencesReady()) throw new LocalError("storage_unavailable");
  this.assertCurrent(id);
  this.assertNoStartupStop();
  this.assertNoProxyRefusal(session);
  if (this.exclusions.pending || this.exclusions.getState().error)
    throw new SafetyError("traffic_guard_failed");
  this.requireToken();
  this.followSessionClock(session);
  if (!this.security.protectionRequested || this.isProxyExpired(session))
    throw new LocalError("session_expired");
  // Firefox permissions can be revoked while the event page sleeps.
  await this.dependencies.proxy.assertControllable();
  this.assertCurrent(id);
  if (!(await this.dependencies.proxy.isActiveConfiguration(session)))
    throw new LocalError("proxy_unavailable");
  this.assertCurrent(id);
  await this.inspectSafety();
  assertGuarded(this.safetyStatus, this.security.webRtcProtectionEnabled);
  const confirmed = await this.prepareAuthorizationRecord(session, id, requestedMode);
  this.assertCurrent(id);
  await this.dependencies.proxy.assertControllable();
  this.assertCurrent(id);
  this.assertNoProxyRefusal(session);
  this.assertNoStartupStop();
  await this.dependencies.safety.allow();
  try {
    this.assertCurrent(id);
    this.assertNoStartupStop();
    this.requireToken();
    if (this.isProxyExpired(session)) throw new LocalError("session_expired");
    if (!(await this.dependencies.proxy.isActiveConfiguration(session)))
      throw new LocalError("proxy_unavailable");
    this.assertCurrent(id);
    await this.inspectSafety();
    assertGuarded(this.safetyStatus);
    if (!this.isTrafficAllowed()) throw new SafetyError("traffic_guard_failed");
    if (this.security.webRtcProtectionEnabled) assertWebRtcProtected(this.safetyStatus);
    this.assertCurrent(id);
    const userId = this.requireUserId();
    if (!confirmed) {
      const { identity } = this.dependencies;
      await persistently(async () => {
        const deviceId = await identity.getDeviceId(userId);
        this.assertCurrent(id);
        if (deviceId) await identity.completeRecovery(userId, deviceId);
      });
      this.assertCurrent(id);
    }
    await this.dependencies.safety.setWebRtc(this.security.webRtcProtectionEnabled);
    this.assertCurrent(id);
    await this.inspectSafety();
    if (this.security.webRtcProtectionEnabled) assertWebRtcProtected(this.safetyStatus);
    this.assertCurrent(id);
    // Control may be lost during the awaits above before its native event can
    // reach this controller. Re-verify it, again whenever a permission or
    // control event arrives during that check, before confirming the session.
    let controlRevision: number;
    do {
      controlRevision = this.proxyControlRevision;
      await this.dependencies.proxy.assertControllable();
      this.assertCurrent(id);
    } while (controlRevision !== this.proxyControlRevision);
    // An explicit stop received during the final awaits still forbids authorization.
    this.assertNoStartupStop();
    this.assertNoProxyRefusal(session);
    if (this.isProxyExpired(session)) throw new LocalError("session_expired");
    if (requestedMode !== undefined)
      await this.commitActiveSelection(session.locationId, requestedMode, id, session);
    this.authorizedSessionId = session.id;
    this.deviceQuotaError = null;
    this.unrecordedFailure = null;
  } catch (error) {
    await this.blockSafety(this.security.killSwitchEnabled);
    throw error;
  }
}

/** Under the guard, persist the requested session and reconcile the creation alarm.
 * The caller still has to verify proxy control before allowing any traffic. */
export async function prepareAuthorizationRecord(
  this: Context,
  session: ProxySession,
  id: number,
  requestedMode?: boolean,
): Promise<boolean> {
  this.security = withSuspensionCause(
    {
      ...this.security,
      reconnectAttempts: 0,
      nextRetryAt: null,
      // The delays start over once this connection has lasted, not for having begun.
      connectedSince: this.security.connectedSince ?? this.dependencies.now(),
      retrySuspended: this.retriesSuspended(),
      selectedLocationId:
        requestedMode !== undefined || this.security.capacityBlockedLocationId
          ? this.security.selectedLocationId
          : session.locationId,
    },
    null,
  );
  // Nothing new is allowed for a session which already was authorized: neither its
  // record, written again with the next change, nor its device identity can end it.
  const confirmed = requestedMode === undefined && session.id === this.authorizedSessionId;
  try {
    await this.writeSecurity();
  } catch (error) {
    if (!confirmed || !(error instanceof StorageRefusedError)) throw error;
  }
  this.assertCurrent(id);
  // A renewal of this session, or another choice, may have been left without an answer.
  if (this.creationVerifiable()) await this.scheduleCreationCheck();
  else await this.dependencies.alarms.clearReconnect();
  return confirmed;
}

type RetainedSessionContext = Scope<
  | "activeSession"
  | "assertCurrent"
  | "assertNoProxyRefusal"
  | "authorizeSession"
  | "authorizedSessionId"
  | "canUseCredentials"
  | "credentialsAllowed"
  | "exclusionsInterrupted"
  | "inspectSafety"
  | "isProxyExpired"
  | "locationChangeOf"
  | "refreshResumeAt"
  | "retiredSessions"
  | "scheduleRetainedSession"
  | "scheduleSession"
  | "security"
  | "sessionRenewals"
  | "writeTransient",
  "now" | "storage"
>;

/** Caller holds stateMutation: authorizes the active session again with its renewal. */
export async function reauthorizeRetainedSession(
  this: RetainedSessionContext,
  session: ProxySession,
  id: number,
): Promise<void> {
  // A location chosen meanwhile is not that of this session: its reconnection follows it.
  if (this.exclusionsInterrupted() && !this.locationChangeOf(id)) return this.inspectSafety();
  await persistently(() => this.authorizeSession(session, id));
  await this.scheduleRetainedSession(session, id);
  // A TLS refusal received after authorization still forbids protection.
  this.assertNoProxyRefusal(session);
}

/** Caller holds stateMutation; retaining credentials also retains their renewal budget. */
export async function scheduleRetainedSession(
  this: RetainedSessionContext,
  session: ProxySession,
  expectedId: number,
  deferUntil = 0,
): Promise<void> {
  this.assertCurrent(expectedId);
  if (
    this.activeSession !== session ||
    this.authorizedSessionId !== session.id ||
    !this.credentialsAllowed ||
    !this.security.protectionRequested ||
    this.isProxyExpired(session)
  )
    return;
  let transient = await fromStorage(boundedRead(this.dependencies.storage.readTransient()));
  this.assertCurrent(expectedId);
  if (this.activeSession !== session || !this.canUseCredentials() || this.isProxyExpired(session))
    return;
  if (transient.proxySession?.id !== session.id) {
    // The mutation queue has settled any superseded write. Commit the retained
    // session and its own budget before confirming selection or scheduling it.
    const renewal = this.sessionRenewals.get(session);
    if (!renewal) throw new SafetyError("traffic_guard_failed");
    transient = { proxySession: session, ...renewal, retiredSessions: this.retiredSessions };
    await this.writeTransient(transient);
    this.assertCurrent(expectedId);
  }
  const resumeAt = this.refreshResumeAt(session, transient);
  await this.scheduleSession(
    session,
    resumeAt === null
      ? null
      : Math.max(computeRefreshAt(session, this.dependencies.now()), resumeAt, deferUntil),
  );
  this.assertCurrent(expectedId);
}
