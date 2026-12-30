// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import type { AppErrorCode } from "../../shared/state";
import { LocalError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "assertNoProxyRefusal"
  | "authorizedSessionId"
  | "clearTransientCredentials"
  | "credentialsAllowed"
  | "hasProxyRefusal"
  | "isProxyExpired"
  | "isRetainedAuthorizedSession"
  | "isRetainedSession"
  | "persisted"
  | "proxyRefusal"
  | "safeRevoke"
  | "security"
  | "sessionProxyRefusals"
  | "startupGeneration"
  | "startupProxyErrorCode"
  | "startupProxyFailureOverflow"
  | "startupProxyFailures"
  | "withStateMutation"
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
 * Revokes the session of an attempt superseded while installing it, unless it is the
 * authorized one. Neither a command which waits for the mutation lock nor a later
 * worker may then authorize it: it is forgotten at once, and its stored copy next.
 */
export async function discardSupersededSession(
  this: Context,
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
