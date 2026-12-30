// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import type { AppErrorCode } from "../../shared/state";
import { LocalError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "assertNoProxyRefusal"
  | "authorizedSessionId"
  | "credentialsAllowed"
  | "hasProxyRefusal"
  | "isProxyExpired"
  | "isRetainedSession"
  | "persisted"
  | "proxyRefusal"
  | "security"
  | "sessionProxyRefusals"
  | "startupGeneration"
  | "startupProxyErrorCode"
  | "startupProxyFailureOverflow"
  | "startupProxyFailures"
>;

/**
 * A startup failure of its endpoint or a current TLS refusal of the session itself
 * forbids reuse of a session. A refused successor at the same endpoint failed after
 * its predecessor's activation too.
 */
export function proxyRefusal(
  this: Context,
  session: ProxySession,
  successor?: ProxySession | null,
): AppErrorCode | null {
  const refusal = this.startupProxyErrorCode(session) ?? this.sessionProxyRefusals.get(session);
  if (refusal) return refusal;
  return successor?.host.toLowerCase() === session.host.toLowerCase() &&
    successor.port === session.port
    ? (this.sessionProxyRefusals.get(successor) ?? null)
    : null;
}

export function hasProxyRefusal(
  this: Context,
  session: ProxySession,
  successor?: ProxySession | null,
): boolean {
  return this.proxyRefusal(session, successor) !== null;
}

export function assertNoProxyRefusal(this: Context, session: ProxySession): void {
  const refusal = this.proxyRefusal(session);
  if (refusal) throw new LocalError(refusal);
}

export function clearStartupProxyFailures(
  this: Scope<"startupProxyFailureOverflow" | "startupProxyFailures">,
): void {
  this.startupProxyFailures.length = 0;
  this.startupProxyFailureOverflow = false;
}

export function startupProxyErrorCode(this: Context, session: ProxySession): AppErrorCode | null {
  if (this.startupProxyFailureOverflow) return "proxy_unavailable";
  return (
    this.startupProxyFailures.find(
      (failure) =>
        failure.generation === (this.startupGeneration || 1) &&
        failure.host === session.host.toLowerCase() &&
        failure.port === session.port,
    )?.error ?? null
  );
}

export function isRetainedAuthorizedSession(
  this: Context,
  session: ProxySession,
  token: string | undefined,
): boolean {
  return (
    this.persisted.auth?.accessToken === token &&
    this.security.protectionRequested &&
    this.isRetainedSession(session)
  );
}

/**
 * An operation ending without a replacement retains the live active session which
 * keeps its authorization, unless a current refusal forbids it (see assertNoRetainedRefusal).
 */
export function isRetainedSession(this: Context, session: ProxySession | null): boolean {
  return (
    !!session &&
    this.activeSession === session &&
    this.authorizedSessionId === session.id &&
    this.credentialsAllowed &&
    !this.isProxyExpired(session) &&
    !this.hasProxyRefusal(session)
  );
}

/**
 * Caller holds stateMutation and ends an operation without a replacement. Retaining is
 * not a repair: an authorized session refused since its authorization fails instead.
 */
export function assertNoRetainedRefusal(this: Context): void {
  const session = this.activeSession;
  if (session?.id === this.authorizedSessionId && this.credentialsAllowed)
    this.assertNoProxyRefusal(session);
}
