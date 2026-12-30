// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../api/client";
import type { ProxySession } from "../../api/types";
import type { AppErrorCode } from "../../shared/state";
import { LocalError, isUnauthorized, mapError, isProxyControlError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "assertCurrent"
  | "assertNoRetainedRefusal"
  | "blockSafety"
  | "clearInvalidAccount"
  | "connectionRetryPending"
  | "displacedConnectionError"
  | "enterFailure"
  | "inspectSafety"
  | "isCurrent"
  | "isRetainedSession"
  | "operationId"
  | "ownsBusyStatus"
  | "persisted"
  | "publish"
  | "releaseIdleRoute"
  | "resumeReconnection"
  | "retriesSuspended"
  | "routeIsIdle"
  | "safetyStatus"
  | "security"
  | "snapshot"
  | "startupGuardFailure"
  | "withStateMutation"
  | "writeSecurity"
>;

type SupersededSessionContext = Scope<
  | "activeSession"
  | "clearTransientCredentials"
  | "isRetainedAuthorizedSession"
  | "safeRevoke"
  | "withStateMutation"
>;

/**
 * Revokes the session of an attempt superseded while installing it, unless it is the
 * authorized one. Neither a command which waits for the mutation lock nor a later
 * worker may then authorize it: it is forgotten at once, and its stored copy next.
 */
export async function discardSupersededSession(
  this: SupersededSessionContext,
  session: ProxySession,
  token: string | undefined,
): Promise<void> {
  if (this.isRetainedAuthorizedSession(session, token)) return;
  void this.safeRevoke(session.id, token);
  if (this.activeSession === session) this.activeSession = null;
  // The session in place instead stores its own copy with its next renewal deadline.
  if (this.activeSession) return;
  await this.withStateMutation(async () => {
    if (!this.activeSession) await this.clearTransientCredentials();
  }).catch(() => undefined);
}

/**
 * A newer selection superseded an attempt before it created a session. Its creation
 * marker or capacity refusal no longer suspends retries, and requested protection
 * without a retained session reconnects to that selection, as after a discarded creation.
 */
export async function resumeSelection(this: Context, expectedId: number): Promise<void> {
  try {
    await this.withStateMutation(async () => {
      if (!this.isCurrent(expectedId)) return;
      this.assertNoRetainedRefusal();
      const current = this.activeSession;
      const retained = this.isRetainedSession(current);
      const suspended = this.retriesSuspended();
      if (!current) {
        // The attempt may have been superseded before its guard, after a superseded
        // stop released the guards: requested protection without a session is guarded again.
        if (this.security.protectionRequested) {
          await this.blockSafety(this.security.killSwitchEnabled);
          this.assertCurrent(expectedId);
        }
        await this.resumeReconnection(expectedId);
      } else if (retained && this.security.retrySuspended !== suspended) {
        this.security = { ...this.security, retrySuspended: suspended };
        await this.writeSecurity();
        this.assertCurrent(expectedId);
      }
      if (!retained) {
        // The attempt may have announced itself after the selection was published, and
        // the guards may have changed since the last inspection: publish their real state.
        await this.inspectSafety();
        this.assertCurrent(expectedId);
        this.publish({ status: "disconnected" });
      }
    });
  } catch (error) {
    if (this.isCurrent(expectedId)) await this.enterFailure(error, expectedId);
  }
}

/**
 * The mutations of a restoration leave the route to its outcome. One refused for a
 * permission or for the proxy keeps it with the stored session, which the repair
 * restores through it. A WebRTC setting held by another extension and an account
 * service which does not answer may last: the route is then given back, but only here,
 * since a later mutation may belong to the repair.
 */
export async function settleStartupRoute(this: Context): Promise<void> {
  const refusal = this.startupGuardFailure;
  if (refusal !== null && refusal !== "webrtc_control_unavailable" && refusal !== "network_error")
    return;
  if (!this.security.protectionRequested || !this.routeIsIdle()) return;
  await this.withStateMutation(async () => {
    if (this.routeIsIdle()) await this.releaseIdleRoute();
  });
}

export async function handleOperationError(
  this: Context,
  error: unknown,
  protectedState: boolean,
  operation?: "read",
): Promise<void> {
  if (isUnauthorized(error)) {
    await this.clearInvalidAccount(
      error instanceof LocalError && error.code === "api_token_expired"
        ? "api_token_expired"
        : "unauthorized",
    );
    return;
  }
  if (error instanceof DOMException && error.name === "AbortError") return;
  // The error this one replaces may be the reason of a failed connection whose retry
  // is pending: it comes back once an account request succeeds again. A takeover of
  // the proxy is not recorded: the route verification alone decides when it ends.
  const shown = mapError(error);
  const record = this.displacedConnectionError;
  const replaced =
    record?.operation === this.operationId && this.snapshot.error === record.shown
      ? record.error
      : this.snapshot.error;
  this.displacedConnectionError =
    this.connectionRetryPending() && !isProxyControlError(replaced)
      ? { operation: this.operationId, error: replaced, shown }
      : null;
  // A concurrent account or device read can fail before the startup connection
  // schedules its retry. Only the operation that owns the busy status can end it.
  const idle =
    this.snapshot.status === "disconnected" &&
    this.persisted.profile !== null &&
    !this.security.protectionRequested &&
    !this.safetyStatus.trafficBlocked;
  const keepStatus = protectedState || idle || (operation === "read" && this.ownsBusyStatus());
  this.publish({
    status: keepStatus ? this.snapshot.status : "error",
    protected: protectedState,
    error: shown,
    retryAfterSeconds: error instanceof ApiError ? (error.retryAfterSeconds ?? null) : null,
  });
}

/** A connection failed and its automatic retry is scheduled: its outcome is unchanged. */
export function connectionRetryPending(this: Context): boolean {
  return (
    this.security.protectionRequested &&
    !this.snapshot.protected &&
    this.security.nextRetryAt !== null
  );
}

/**
 * What a successful account, device or verification request leaves displayed. It
 * erases the error of such a request, never the reason of a failed connection which
 * is still waiting for its retry.
 */
export function connectionErrorToKeep(this: Context): AppErrorCode | null {
  const record = this.displacedConnectionError;
  this.displacedConnectionError = null;
  if (!this.connectionRetryPending()) return null;
  // The recorded reason comes back only while the failed request's own error is still
  // displayed: any other publication since then owns what is shown.
  return record?.operation === this.operationId && this.snapshot.error === record.shown
    ? record.error
    : this.snapshot.error;
}
