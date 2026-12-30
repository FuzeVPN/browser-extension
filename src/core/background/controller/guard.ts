// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import { boundedRead } from "../../shared/read-deadline";
import type { CommandResult } from "../../shared/messages";
import type { ProxyErrorProvenance } from "../../../platform/contracts/extension-api";
import {
  LocalError,
  mapError,
  failedCommand,
  isProxyControlError,
  isLocalFault,
  asError,
  isPermissionError,
} from "./support";
import type { Scope } from "./context";
import { withSuspensionCause } from "../../shared/security";

type Context = Scope<
  | "activeSession"
  | "authorizedSessionId"
  | "clearestFailure"
  | "credentialsAllowed"
  | "exclusions"
  | "failureSuspendedRetries"
  | "isTrafficAllowed"
  | "preferencesReady"
  | "requiresBlockingGuard"
  | "requiresTemporaryWebRtcProtection"
  | "requiresWebRtc"
  | "retriesSuspended"
  | "routeMayStand"
  | "safetyStatus"
  | "security"
  | "sessionActivatedAt"
  | "settingHeld"
  | "startupGuardFailure"
  | "startupSecondaryStorageLoaded",
  "proxy" | "safety"
>;

export function isTrafficAllowed(this: Context): boolean {
  return (
    this.safetyStatus.filterActive &&
    !this.safetyStatus.trafficBlocked &&
    this.safetyStatus.blockingScope !== "unverified" &&
    !this.exclusions.pending
  );
}

/**
 * The browser stays blocked, and the session in place waits: whatever finishes that
 * change authorizes it again. No one else can meanwhile, nor has to give it up for that.
 */
export function exclusionsInterrupted(this: Scope<"exclusions">): boolean {
  return this.exclusions.pending || this.exclusions.getState().error;
}

/** After inspectSafety: whether an authorization would change nothing of the guard. */
export async function guardMatchesPreferences(this: Context): Promise<boolean> {
  const { killSwitchEnabled, webRtcProtectionEnabled } = this.security;
  return (
    this.isTrafficAllowed() &&
    (this.safetyStatus.webRtcProtected === webRtcProtectionEnabled ||
      // Not required, and kept by another extension: there is nothing here to give back.
      this.safetyStatus.webRtcHeldElsewhere === true) &&
    // Where the platform can attest its rules, those of the kill switch are included.
    (await this.dependencies.safety.verifyAllowance?.(
      killSwitchEnabled,
      webRtcProtectionEnabled,
    )) !== false
  );
}

export async function blockSafety(this: Context, killSwitchEnabled: boolean): Promise<void> {
  const blocking = this.requiresBlockingGuard(killSwitchEnabled);
  this.routeMayStand = true;
  let failure: Error | undefined;
  const attempt = async (operation: () => Promise<void>) => {
    try {
      await operation();
    } catch (error) {
      // What refused explains the failure better than what did not answer.
      if (failure === undefined || (isLocalFault(failure) && !isLocalFault(error)))
        failure = asError(error);
    }
  };
  await attempt(() => this.dependencies.safety.suspend());
  await attempt(() =>
    this.dependencies.safety.setWebRtc(blocking || this.security.webRtcProtectionEnabled),
  );
  if (blocking) await attempt(() => this.dependencies.proxy.ensureBlockingConfiguration());
  // Every independent guard is attempted even if another mechanism is unavailable.
  await attempt(() => this.dependencies.safety.block(blocking));
  if (failure !== undefined) throw await this.clearestFailure(failure);
}

/**
 * A VPN extension takes the WebRTC setting along with the proxy. Only the failure of the
 * proxy says that another extension holds it, and what to do: it explains both. The loss
 * of protection is not told, nor dealt with, before: a silent browser is given up soon,
 * and what is already known of the proxy still stands.
 */
export async function clearestFailure(this: Context, failure: Error): Promise<Error> {
  if (mapError(failure) !== "webrtc_control_unavailable") return failure;
  return boundedRead(this.dependencies.proxy.assertControllable()).then(
    () => failure,
    (error: unknown) => {
      if (isProxyControlError(mapError(error))) return asError(error);
      const known = this.settingHeld;
      return known && isProxyControlError(known) && isLocalFault(error)
        ? new LocalError(known)
        : failure;
    },
  );
}

export function requiresBlockingGuard(
  this: Context,
  killSwitchEnabled = this.security.killSwitchEnabled,
): boolean {
  return (
    killSwitchEnabled ||
    this.exclusions.pending ||
    this.exclusions.getState().error ||
    (this.security.protectionRequested && !this.preferencesReady())
  );
}

export function requiresWebRtc(this: Context): boolean {
  return (
    (this.security.protectionRequested && this.security.webRtcProtectionEnabled) ||
    this.requiresTemporaryWebRtcProtection()
  );
}

export function requiresTemporaryWebRtcProtection(this: Context): boolean {
  return (
    this.exclusions.pending ||
    this.exclusions.getState().error ||
    (this.security.protectionRequested &&
      this.security.killSwitchEnabled &&
      (this.activeSession?.id !== this.authorizedSessionId ||
        !this.credentialsAllowed ||
        !this.isTrafficAllowed()))
  );
}

export function startupRecoveryResult(this: Context): CommandResult {
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  return this.startupGuardFailure
    ? { ok: false, commandError: this.startupGuardFailure }
    : { ok: true };
}

export function isHistoricalProxyError(
  this: Context,
  session: ProxySession,
  provenance: ProxyErrorProvenance,
): boolean {
  const activatedAt = this.sessionActivatedAt.get(session);
  if (activatedAt === undefined) return false;
  // Wall-clock timestamps can move backwards. Only a request observed by the
  // current worker before activation proves that its failure is historical.
  const observedAt = provenance.requestObservedAt;
  return (
    typeof observedAt === "number" &&
    Number.isFinite(observedAt) &&
    observedAt >= 0 &&
    observedAt < activatedAt
  );
}

/** Once an attempt ended, only an unsettled creation or a capacity block suspends retries. */
export function retriesSuspended(this: Context): boolean {
  return this.security.proxyCreationUncertain || !!this.security.capacityBlockedLocationId;
}

export async function inspectSafety(this: Context): Promise<void> {
  this.safetyStatus = await this.dependencies.safety
    .inspect()
    .catch(() => ({ trafficBlocked: false, webRtcProtected: false, filterActive: false }));
  if (
    this.safetyStatus.trafficBlocked &&
    (!this.safetyStatus.webRtcProtected ||
      !(await this.dependencies.proxy.isGuardedConfiguration().catch(() => false)))
  ) {
    this.safetyStatus.trafficBlocked = false;
    this.safetyStatus.blockingScope = "unverified";
  }
  if (
    this.safetyStatus.blockingScope === "except_excluded" &&
    (this.exclusions.pending ||
      this.exclusions.getState().error ||
      !(await this.dependencies.proxy.isExclusionConfiguration?.().catch(() => false)))
  ) {
    this.safetyStatus.blockingScope = "unverified";
  }
  // A verified block runs through our route. A WebRTC setting which is ours again, or
  // which nothing needs any more, holds nothing back either.
  if (
    this.settingHeld === "webrtc_control_unavailable"
      ? this.safetyStatus.webRtcProtected || !this.requiresWebRtc()
      : this.safetyStatus.trafficBlocked
  )
    this.settingHeld = null;
}

/** The missing permission alone suspended the retries: they resume once it is back. */
export function liftPermissionSuspension(this: Context): boolean {
  if (!this.security.retrySuspended || !isPermissionError(this.security.suspensionCause))
    return false;
  this.failureSuspendedRetries = false;
  this.security = withSuspensionCause(
    { ...this.security, retrySuspended: this.retriesSuspended() },
    null,
  );
  return true;
}
