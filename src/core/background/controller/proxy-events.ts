// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import { CLOCK_TOLERANCE_MS, STABLE_CONNECTION_MS } from "../../shared/config";
import type { ProxyErrorProvenance } from "../../../platform/contracts/extension-api";
import { assertGuarded } from "../../../platform/contracts/network-safety";
import {
  LocalError,
  asError,
  mapError,
  isProxyCertificateError,
  isOverOnceClockIsRight,
} from "./support";
import type { Scope } from "./context";
import { type ProxyControlLevel, ProxyControlError } from "../proxy-controller";

type Context = Scope<
  | "activeSession"
  | "announcedLevel"
  | "assertCurrent"
  | "authorizedSessionId"
  | "blockSafety"
  | "canUseCredentials"
  | "enterFailure"
  | "expireSession"
  | "failActiveSession"
  | "followSessionClock"
  | "hasProxyRefusal"
  | "initialize"
  | "initializeAfterChange"
  | "isCurrent"
  | "isHistoricalProxyError"
  | "isProxyExpired"
  | "isSessionCurrentForProxyAuth"
  | "isTrafficAllowed"
  | "locationChange"
  | "locationChangeOf"
  | "operationId"
  | "permissionRevision"
  | "persisted"
  | "preferencesReady"
  | "proxyControlRevision"
  | "publish"
  | "ready"
  | "reauthorizeRetainedSession"
  | "reconnectAfterExpiry"
  | "reverifyGuardRoute"
  | "safeRevoke"
  | "security"
  | "sessionProxyRefusals"
  | "snapshot"
  | "startRecovery"
  | "startupConnectionSettled"
  | "startupGeneration"
  | "startupGuardFailure"
  | "startupInProgress"
  | "startupProxyErrorCode"
  | "startupProxyFailureOverflow"
  | "startupProxyFailures"
  | "startupSecondaryStorageLoaded"
  | "withStateMutation",
  "identity" | "now" | "preferences" | "proxy" | "safety" | "storage"
>;

function isTlsFailure(error: string): boolean {
  return error === "proxy_tls_error" || isProxyCertificateError(error);
}

function tlsFailureCode(error: string): "proxy_certificate_invalid" | "proxy_unavailable" {
  return isProxyCertificateError(error) ? "proxy_certificate_invalid" : "proxy_unavailable";
}

function matchesEndpoint(session: ProxySession, provenance: ProxyErrorProvenance): boolean {
  return (
    provenance.host.toLowerCase() === session.host.toLowerCase() && provenance.port === session.port
  );
}

/** A session kept for a startup repair may not be active yet. Keep one refusal per endpoint. */
function recordStartupFailure(
  controller: Context,
  session: ProxySession | null,
  error: string,
  provenance: ProxyErrorProvenance,
): void {
  const restoring =
    (!session && !controller.startupSecondaryStorageLoaded) ||
    controller.startupInProgress ||
    controller.startupGuardFailure !== null;
  if (!restoring || !isTlsFailure(error)) return;
  const host = provenance.host.toLowerCase();
  if (
    controller.startupProxyFailures.some(
      (failure) => failure.host === host && failure.port === provenance.port,
    )
  )
    return;
  if (controller.startupProxyFailures.length >= 128) {
    controller.startupProxyFailureOverflow = true;
    return;
  }
  controller.startupProxyFailures.push({
    generation: controller.startupGeneration || 1,
    error: tlsFailureCode(error),
    host,
    port: provenance.port,
  });
}

export async function handleProxyError(
  this: Context,
  error: string,
  _fatal: boolean,
  provenance?: ProxyErrorProvenance,
): Promise<void> {
  const observedSession = this.activeSession;
  const observedOperation = this.operationId;
  if (provenance) {
    if (observedSession && this.isHistoricalProxyError(observedSession, provenance)) return;
    if (observedSession && isTlsFailure(error) && matchesEndpoint(observedSession, provenance)) {
      // Refuse before any await: an operation installing or retaining this
      // session must neither authorize it nor publish protection after delivery.
      this.sessionProxyRefusals.set(observedSession, tlsFailureCode(error));
      // Stop displaying protection even if route verification is delayed or unavailable.
      if (this.snapshot.protected) this.publish({ protected: false });
    }
    recordStartupFailure(this, observedSession, error, provenance);
  }
  await this.initialize();
  if (!this.startupSecondaryStorageLoaded) return;
  if (provenance) {
    if (!isTlsFailure(error) || !observedSession) return;
    // Both entering the mutation queue and verifying the route can outlive the session.
    const stillCurrent = () =>
      this.isCurrent(observedOperation) &&
      this.activeSession === observedSession &&
      !this.isHistoricalProxyError(observedSession, provenance);
    if (!stillCurrent() || !matchesEndpoint(observedSession, provenance)) return;
    const current = await this.withStateMutation(async () => {
      if (!stillCurrent()) return false;
      return this.dependencies.proxy.isActiveConfiguration(observedSession).catch(() => false);
    });
    if (!current || !stillCurrent()) return;
    await this.failActiveSession(tlsFailureCode(error));
    return;
  }
  if (this.activeSession && isProxyCertificateError(error))
    await this.failActiveSession("proxy_certificate_invalid");
  // A generic failed transaction is not evidence of a failed whole session.
}

export async function handleProxyAuthenticationFailure(
  this: Context,
  session: ProxySession,
): Promise<void> {
  await this.initialize();
  if (!this.startupSecondaryStorageLoaded) return;
  const id = this.operationId;
  const active = this.activeSession;
  if (active?.id !== session.id || !this.isSessionCurrentForProxyAuth(session)) return;
  const configured = await this.withStateMutation(async () => {
    if (!this.isCurrent(id) || !this.isSessionCurrentForProxyAuth(session)) return false;
    return this.dependencies.proxy.isActiveConfiguration(session);
  });
  if (!configured || !this.isCurrent(id) || !this.isSessionCurrentForProxyAuth(session)) return;
  // A session which has lasted, or whose clock went back since, may be over for the
  // server alone: it is replaced once, like any session which ends. The next one has
  // not lasted when it is refused in its turn.
  const since = this.security.connectedSince;
  const now = this.dependencies.now();
  const elapsed = since === undefined ? 0 : now - since;
  if (
    elapsed >= STABLE_CONNECTION_MS ||
    elapsed < -CLOCK_TOLERANCE_MS ||
    // By less than this connection has lasted: nothing may have read that clock since.
    this.followSessionClock(active) ||
    isOverOnceClockIsRight(session, now)
  ) {
    await this.expireSession();
    await this.reconnectAfterExpiry();
    return;
  }
  const token = this.persisted.auth?.accessToken;
  // Repeated rejection invalidates this session. A deliberate Retry can
  // obtain fresh credentials; do not automatically loop on authentication failures.
  await this.enterFailure(new LocalError("proxy_authentication_failed"), id, false);
  void this.safeRevoke(session.id, token);
}

type PrivacyContext = Scope<
  | "assertCurrent"
  | "clearestFailure"
  | "credentialsAllowed"
  | "enterFailure"
  | "exclusions"
  | "initializeAfterChange"
  | "inspectSafety"
  | "isCurrent"
  | "operationId"
  | "privacyFailure"
  | "publish"
  | "requiresWebRtc"
  | "resumeAfterHold"
  | "safetyStatus"
  | "security"
  | "snapshot"
  | "standingFailure"
  | "startupGuardFailure"
  | "startupSecondaryStorageLoaded"
  | "stillHeld"
  | "withStateMutation",
  "safety"
>;

export async function handlePrivacyChange(this: PrivacyContext): Promise<void> {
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

export async function handleProxyControlLost(
  this: Context,
  level: ProxyControlLevel,
): Promise<void> {
  this.proxyControlRevision += 1;
  this.announcedLevel = level;
  await this.initializeAfterChange();
  if (!this.startupSecondaryStorageLoaded) return;
  const id = this.operationId;
  const previous = this.activeSession;
  if (!previous) {
    await this.reverifyGuardRoute(id);
    return;
  }
  if (!this.security.protectionRequested) return;
  // Queue behind our own setting changes, then confirm the complete effective configuration.
  const valid = await this.withStateMutation(async () => {
    if (!this.isCurrent(id) || this.activeSession?.id !== previous.id) return true;
    const active = () => this.dependencies.proxy.isActiveConfiguration(previous).catch(() => false);
    const givenBack = () =>
      this.announcedLevel === "controllable_by_this_extension" ||
      this.announcedLevel === "controlled_by_this_extension";
    if (
      givenBack() ||
      !this.security.killSwitchEnabled ||
      this.authorizedSessionId !== previous.id ||
      !this.isTrafficAllowed()
    )
      return active();
    // Pages already leave by the route of another: they are stopped before any answer,
    // which a busy browser takes seconds to give.
    const permissions = this.permissionRevision;
    const announced = this.proxyControlRevision;
    const suspended = this.dependencies.safety.suspend().catch(() => undefined);
    const standing = await active();
    await suspended;
    // A stop, or a change of permissions, closed the guard as well: it stays closed. So
    // it does for another takeover announced meanwhile, which that answer may precede.
    if (
      !standing ||
      !this.canUseCredentials() ||
      permissions !== this.permissionRevision ||
      (announced !== this.proxyControlRevision && !givenBack())
    )
      return false;
    return this.dependencies.safety.allow().then(
      () => true,
      () => false,
    );
  });
  if (valid || !this.isCurrent(id)) return;
  const confirmed = await this.dependencies.proxy.getControlLevel().catch(() => level);
  if (!this.isCurrent(id)) return;
  const operation = this.startRecovery();
  this.publish({ protected: false });
  try {
    await this.withStateMutation(async () => {
      this.assertCurrent(operation.id);
      await this.blockSafety(this.security.killSwitchEnabled);
      this.assertCurrent(operation.id);
      if (
        confirmed !== "controllable_by_this_extension" &&
        confirmed !== "controlled_by_this_extension"
      )
        throw new ProxyControlError(confirmed);
      if (this.isProxyExpired(previous)) throw new LocalError("session_expired");
      await this.dependencies.proxy.apply(previous);
      this.assertCurrent(operation.id);
      await this.reauthorizeRetainedSession(previous, operation.id);
      this.publish({ status: "connected", protected: true, error: null });
    });
  } catch (error) {
    if (this.isCurrent(operation.id)) await this.enterFailure(error, operation.id);
  } finally {
    if (this.locationChangeOf(operation.id)) this.locationChange = null;
  }
}

export function isSessionCurrentForProxyAuth(this: Context, session: ProxySession): boolean {
  if (!this.canUseCredentials() || this.isProxyExpired(session)) return false;
  // A transient session can service startup authentication before full account
  // restoration. Terminal transitions disable credentials synchronously.
  const active = this.activeSession;
  if (this.hasProxyRefusal(session) || (active && this.hasProxyRefusal(active))) return false;
  return (
    !active ||
    (!this.isProxyExpired(active) &&
      active.expiresAt === session.expiresAt &&
      active.id === session.id &&
      active.host.toLowerCase() === session.host.toLowerCase() &&
      active.port === session.port &&
      active.username === session.username &&
      active.password === session.password)
  );
}

function sessionAfterStartup(context: Context): ProxySession | null {
  return context.canUseCredentials() &&
    context.activeSession &&
    !context.isProxyExpired(context.activeSession)
    ? context.activeSession
    : null;
}

/** Only a candidate, possibly refused since: callers guard it by isSessionCurrentForProxyAuth. */
export async function getActiveSession(this: Context): Promise<ProxySession | null> {
  if (this.dependencies.preferences && (!this.persisted.profile || !this.preferencesReady()))
    await this.ready();
  const operationId = this.operationId;
  if (!this.canUseCredentials()) return null;
  if (
    this.activeSession &&
    !this.isProxyExpired(this.activeSession) &&
    !this.startupProxyErrorCode(this.activeSession)
  )
    return this.activeSession;
  const transient = await this.dependencies.storage.readTransient().catch(() => null);
  if (
    this.canUseCredentials() &&
    transient?.proxySession &&
    // Its record may not follow yet a clock by which the session in use is over.
    transient.proxySession.id !== this.activeSession?.id &&
    !this.startupProxyErrorCode(transient.proxySession) &&
    !this.isProxyExpired(transient.proxySession)
  ) {
    const owner = this.persisted.profile?.userId;
    if (owner && (await this.dependencies.identity.getRecovery(owner)).pending) return null;
    if (!this.canUseCredentials() || !this.isCurrent(operationId)) return null;
    return transient.proxySession;
  }
  await this.ready();
  // Credentials which the restoration left to be created are worth waiting for: the
  // request which asks for them is answered once they exist, within its own deadline.
  await this.startupConnectionSettled();
  return sessionAfterStartup(this);
}
