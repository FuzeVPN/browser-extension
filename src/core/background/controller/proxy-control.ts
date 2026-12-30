// SPDX-License-Identifier: MPL-2.0

import { STABLE_CONNECTION_MS } from "../../shared/config";
import type { AppErrorCode } from "../../shared/state";
import { isLocalCause, MAX_LIMITED_RETRIES, withSuspensionCause } from "../../shared/security";
import { SafetyError } from "../network-safety";
import { mapError, isProxyControlError, isPermissionError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "deviceQuotaError"
  | "failureSuspendedRetries"
  | "hasValidApiSession"
  | "holdAgain"
  | "inspectSafety"
  | "isCurrent"
  | "lapseCreationUncertainty"
  | "localStops"
  | "missingControl"
  | "operationId"
  | "ownsBusyStatus"
  | "publish"
  | "requiresBlockingGuard"
  | "requiresWebRtc"
  | "resumeAfterHold"
  | "resumeReconnection"
  | "retryDelay"
  | "reverifySuspendedControl"
  | "safetyStatus"
  | "scheduleCreationDeadline"
  | "security"
  | "settingHeld"
  | "snapshot"
  | "startupGuardFailure"
  | "startupStopRequests"
  | "statusOperation"
  | "stillHeld"
  | "stopOrder"
  | "storedStopOrder"
  | "takeoverDisplacedError"
  | "waitForSetting"
  | "withStateMutation"
  | "writeSecurity",
  "alarms" | "now" | "proxy"
>;

function rememberDisplacedError(
  controller: Context,
  id: number,
  displaced: Context["takeoverDisplacedError"],
): void {
  // Keep what the takeover displaced, also when it moves from an extension to a policy.
  if (!displaced || !isProxyControlError(controller.snapshot.error))
    controller.takeoverDisplacedError = { operation: id, error: controller.snapshot.error };
}

function publishGuardFailure(controller: Context, error: AppErrorCode, attempt: boolean): void {
  if (controller.security.retrySuspended && isProxyControlError(error))
    controller.settingHeld = error;
  controller.publish({
    ...(attempt ? {} : { status: "error" as const }),
    protected: false,
    error,
  });
}

function recoverDisplacedError(
  displaced: Context["takeoverDisplacedError"],
  attempt: boolean,
): AppErrorCode | null {
  // An attempt keeps its own error. Otherwise recheck WebRTC as control may have returned.
  return displaced &&
    !isProxyControlError(displaced.error) &&
    (attempt || displaced.error !== "webrtc_control_unavailable")
    ? displaced.error
    : null;
}

function publishRestoredGuard(
  controller: Context,
  restored: AppErrorCode | null,
  attempt: boolean,
): void {
  // Outside an attempt, restore even a deferred error unless a scheduled reconnect or
  // capacity block explains the state. Otherwise show a device quota again or let emit()
  // rebuild the capacity or uncertain-creation block.
  controller.takeoverDisplacedError = null;
  controller.publish({
    error:
      attempt ||
      (restored !== null &&
        controller.security.nextRetryAt === null &&
        !controller.security.capacityBlockedLocationId)
        ? restored
        : controller.deviceQuotaError,
  });
}

/** Without a session to restore, a blocking claim still depends on our guard route. */
export async function reverifyGuardRoute(this: Context, id: number): Promise<void> {
  // Startup repair already re-inspected every guard while initializing this event.
  if (this.startupGuardFailure) return;
  const inspection: { failure: Error | null } = { failure: null };
  await this.withStateMutation(async () => {
    if (!this.isCurrent(id) || this.activeSession) return;
    if (
      !this.requiresBlockingGuard(
        this.security.protectionRequested && this.security.killSwitchEnabled,
      )
    ) {
      return this.reverifySuspendedControl(id);
    }
    if (!(await this.dependencies.proxy.isGuardedConfiguration().catch(() => false))) {
      // Restore our own route when control permits. Another extension's route
      // never counts as the fallback that confines the remaining traffic.
      await this.dependencies.proxy.ensureBlockingConfiguration().catch((error: unknown) => {
        inspection.failure =
          error instanceof Error ? error : new SafetyError("traffic_guard_failed");
      });
      if (!this.isCurrent(id)) return;
    }
    await this.inspectSafety();
    // A takeover only withdraws the confinement claim: the request and WebRTC guards
    // stay closed and a scheduled reconnect keeps its deadline. If control is still
    // missing then, that attempt fails and suspends the automatic retries itself. An
    // attempt in progress keeps its status for the same reason: it checks control again.
    const attempt = this.ownsBusyStatus();
    const displaced =
      this.takeoverDisplacedError?.operation === id ? this.takeoverDisplacedError : null;
    if (inspection.failure) {
      rememberDisplacedError(this, id, displaced);
      const error = mapError(inspection.failure);
      if (isProxyControlError(error) && !attempt) await this.holdAgain();
      if (!this.isCurrent(id)) return;
      publishGuardFailure(this, error, attempt);
    } else if (isProxyControlError(this.snapshot.error)) {
      // Our route is effective again: the takeover no longer explains the blocking state.
      const own = recoverDisplacedError(displaced, attempt);
      const restored = own ?? (attempt ? null : await this.stillHeld());
      if (!this.isCurrent(id)) return;
      publishRestoredGuard(this, restored, attempt);
    } else this.publish({});
    if (!inspection.failure) await this.resumeAfterHold(id);
  });
}

/** Called under the same lock when protection needs no blocking route. */
export async function reverifySuspendedControl(this: Context, id: number): Promise<void> {
  // No route is due here: a takeover only explains why protection is suspended, and
  // for as long as it lasts. One which comes back before protection resumed does too.
  if (
    !this.security.protectionRequested ||
    (!this.security.retrySuspended && this.security.heldSince === undefined)
  )
    return;
  const held = await this.dependencies.proxy.assertControllable().then(() => null, mapError);
  if (!this.isCurrent(id)) return;
  if (held !== null) {
    const { error } = this.snapshot;
    if (
      !isProxyControlError(held) ||
      (error !== null && !isProxyControlError(error) && error !== "webrtc_control_unavailable") ||
      // An attempt in progress checks the control itself.
      this.ownsBusyStatus()
    )
      return;
    await this.holdAgain();
    if (!this.isCurrent(id)) return;
    this.settingHeld = held;
    this.publish({ status: "error", error: held });
    return;
  }
  if (isProxyControlError(this.settingHeld)) {
    this.settingHeld = null;
    const error = await this.stillHeld();
    if (!this.isCurrent(id)) return;
    this.publish(isProxyControlError(this.snapshot.error) ? { error } : {});
  }
  await this.resumeAfterHold(id);
}

/**
 * Caller holds stateMutation. One of the settings which protection needs came back:
 * the one which another extension still holds explains the same suspension from now on,
 * or the permission which is still missing.
 */
export async function stillHeld(this: Context): Promise<AppErrorCode | null> {
  if (!this.security.protectionRequested || this.activeSession) return null;
  const held = await this.missingControl();
  if (isPermissionError(held)) {
    // Granting it resumes the connection, as after a failure which it caused itself.
    const { retrySuspended, suspensionCause } = this.security;
    if (!retrySuspended || (suspensionCause && !isLocalCause(suspensionCause))) return null;
    this.security = withSuspensionCause(this.security, held);
    return held;
  }
  if (held !== "webrtc_control_unavailable" && !isProxyControlError(held)) return null;
  if (this.security.retrySuspended) this.settingHeld = held;
  return held;
}

/** The first of the settings and permissions which protection needs and does not have. */
export async function missingControl(this: Context): Promise<AppErrorCode | null> {
  const held = await this.dependencies.proxy.assertControllable().then(() => null, mapError);
  return !isProxyControlError(held) &&
    this.requiresWebRtc() &&
    !this.safetyStatus.webRtcProtected &&
    !this.safetyStatus.webRtcUnread
    ? "webrtc_control_unavailable"
    : held;
}

/**
 * Caller holds stateMutation. The setting which another extension held was the only reason
 * why protection stopped: once every one of them is given back, it connects again without
 * being asked. Extensions which contend for a setting get longer delays, then a click is
 * needed. A failure to record it leaves the suspension as it was.
 */
export async function resumeAfterHold(this: Context, id: number): Promise<void> {
  const due = () => {
    const { heldSince, retrySuspended, nextRetryAt, suspensionCause } = this.security;
    return (
      this.isCurrent(id) &&
      heldSince !== undefined &&
      retrySuspended &&
      nextRetryAt === null &&
      suspensionCause === undefined &&
      this.security.protectionRequested &&
      !this.security.capacityBlockedLocationId &&
      !this.activeSession &&
      this.hasValidApiSession() &&
      !this.ownsBusyStatus() &&
      this.localStops.size === 0 &&
      this.startupStopRequests === 0 &&
      !this.stopOrder &&
      this.storedStopOrder === null
    );
  };
  if (!due() || (this.requiresWebRtc() && !this.safetyStatus.webRtcProtected)) return;
  if ((await this.missingControl()) !== null) return;
  if (!(await this.dependencies.proxy.isFree().catch(() => false)) || !due()) return;
  const previous = this.security;
  const suspended = this.failureSuspendedRetries;
  const lasted = this.dependencies.now() - (previous.heldSince ?? 0) >= STABLE_CONNECTION_MS;
  const used = lasted ? 0 : (previous.limitedRetries ?? 0);
  if (used >= MAX_LIMITED_RETRIES) {
    this.security = { ...previous };
    delete this.security.heldSince;
    await this.writeSecurity().catch(() => undefined);
    return;
  }
  this.failureSuspendedRetries = false;
  try {
    // The creation left without an answer keeps its own deadline, as after a permission.
    if (previous.proxyCreationUncertain && !(await this.lapseCreationUncertainty(true))) {
      await this.writeSecurity();
      await this.scheduleCreationDeadline();
    } else {
      this.security = { ...this.security, limitedRetries: used + 1 };
      await this.resumeReconnection(id, used === 0 ? 1_000 : this.retryDelay(used - 1));
    }
  } catch {
    this.failureSuspendedRetries = suspended;
    this.security = previous;
    await this.writeSecurity().catch(() => undefined);
    return;
  }
  if (!this.isCurrent(id)) return;
  this.settingHeld = null;
  this.publish({ status: "disconnected", protected: false, activeLocationId: null, error: null });
}

/**
 * Another VPN serves the pages: a connection which nobody asks for now would take its
 * place. While that extension also holds the setting, the attempt itself reports it.
 */
export function wouldDisplaceProxy(this: Context): Promise<boolean> {
  const { proxy } = this.dependencies;
  return proxy.assertControllable().then(
    () =>
      proxy.isFree().then(
        (free) => !free,
        () => true,
      ),
    () => false,
  );
}

/** Caller holds stateMutation. The setting is taken again before protection resumed. */
export async function holdAgain(this: Context): Promise<void> {
  if (this.security.heldSince !== undefined && this.security.nextRetryAt !== null)
    await this.waitForSetting();
}

/** Caller holds stateMutation. Protection waits for the end of the other VPN, or for a click. */
export async function waitForSetting(
  this: Context,
  heldSince = this.dependencies.now(),
): Promise<void> {
  this.failureSuspendedRetries = true;
  this.security = { ...this.security, heldSince, nextRetryAt: null, retrySuspended: true };
  delete this.security.connectedSince;
  delete this.security.retryCause;
  await Promise.allSettled([this.writeSecurity(), this.dependencies.alarms.clearReconnect()]);
}

/**
 * A busy status published by the current operation belongs to a sign-in, connection,
 * renewal or stop still in progress, which publishes its own outcome.
 */
export function ownsBusyStatus(this: Context): boolean {
  return (
    this.statusOperation === this.operationId &&
    (this.snapshot.status === "connecting" ||
      this.snapshot.status === "refreshing" ||
      this.snapshot.status === "disconnecting")
  );
}
