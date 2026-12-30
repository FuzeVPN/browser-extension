// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import { PROXY_CREATION_UNCERTAINTY_MS } from "../../shared/config";
import type { RemoteResult } from "./contracts";
import type { Scope } from "./context";

type Context = Scope<
  | "activeRemoteCleanups"
  | "cleanup"
  | "cleanupRequestedTokens"
  | "forgetCompletedToken"
  | "historicalCleanupUncertain"
  | "historicalCleanupUntil"
  | "pendingSessions"
  | "persisted"
  | "proxyCreations"
  | "raiseHistoricalCleanup"
  | "rememberRemoteSession"
  | "remoteSessions"
  | "retiredSessions"
  | "retrySuspendingTokens"
  | "revokeRemoteSession"
  | "safeRevoke"
  | "security"
  | "uncertainCreationTokens"
  | "writeSecurity",
  "api" | "now"
>;

export async function recordCleanupUncertainty(this: Context): Promise<void> {
  this.raiseHistoricalCleanup();
  this.security = { ...this.security, proxyCleanupUncertain: true };
  await this.writeSecurity();
}

/**
 * A session nobody can name may exist from now on. The server issues sessions which
 * last less than PROXY_CREATION_UNCERTAINTY_MS, sending included: past that time it
 * has expired, and the marker has nothing left to report.
 */
export function raiseHistoricalCleanup(this: Context): void {
  this.historicalCleanupUncertain = true;
  this.historicalCleanupUntil = Math.max(
    this.historicalCleanupUntil ?? 0,
    this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS,
  );
}

export async function safeRevoke(
  this: Context,
  sessionId: string,
  token = this.persisted.auth?.accessToken,
): Promise<void> {
  if (!token) return;
  await this.revokeRemoteSession(token, sessionId);
}

export function rememberRemoteSession(
  this: Context,
  token: string,
  session: Pick<ProxySession, "id" | "expiresAt">,
  sequence: number,
  userId = this.persisted.profile?.userId,
): void {
  let known = this.remoteSessions.get(token);
  if (!known) {
    known = new Map();
    this.remoteSessions.set(token, known);
  }
  const previous = known.get(session.id);
  if (!previous) known.set(session.id, { expiresAt: session.expiresAt, sequence, userId });
  else if (
    Number.isFinite(Date.parse(session.expiresAt)) &&
    (!Number.isFinite(Date.parse(previous.expiresAt)) ||
      Date.parse(session.expiresAt) > Date.parse(previous.expiresAt))
  ) {
    previous.expiresAt = session.expiresAt;
    if (previous.expiredBy !== undefined && Date.parse(session.expiresAt) > previous.expiredBy) {
      // A prior expiration shortcut does not revoke a newly extended lifetime.
      delete previous.revocation;
      delete previous.expiredBy;
    }
  }
}

export function restoreCleanupForAccount(this: Context): void {
  const token = this.persisted.auth?.accessToken;
  const owner = this.persisted.profile?.userId;
  if (!token || !owner) return;
  for (const session of this.cleanup.forAccount(owner))
    this.rememberRemoteSession(
      token,
      { id: session.sessionId, expiresAt: session.expiresAt },
      0,
      owner,
    );
}

export function revokeRemoteSession(
  this: Context,
  token: string,
  sessionId: string,
): Promise<RemoteResult> {
  this.rememberRemoteSession(token, { id: sessionId, expiresAt: "" }, 0);
  const session = this.remoteSessions.get(token)?.get(sessionId);
  if (!session) return Promise.resolve("unconfirmed");
  if (session.revocation) return session.revocation;
  const revocation = Promise.resolve()
    .then(async () => {
      // As for a ledger record, a wall clock jump alone never proves that an ID
      // without one, such as a creation whose record failed, expired remotely.
      const expiredBy = this.cleanup.provenExpiry();
      if (Date.parse(session.expiresAt) <= expiredBy) {
        const completed = session.userId
          ? await this.cleanup.complete(session.userId, sessionId, expiredBy)
          : true;
        if (completed && Date.parse(session.expiresAt) <= expiredBy) {
          session.expiredBy = expiredBy;
          return;
        }
      }
      await this.dependencies.api.revokeProxySession(token, sessionId);
      delete session.expiredBy;
      if (session.userId) await this.cleanup.complete(session.userId, sessionId);
    })
    .then(
      () => "confirmed" as const,
      () => "unconfirmed" as const,
    );
  session.revocation = revocation;
  session.revocationSettled = false;
  void revocation.then((result) => {
    if (session.revocation !== revocation) return;
    session.revocationSettled = true;
    // Share in-flight calls and confirmed success. A subsequent explicit
    // cleanup may retry an earlier failure; concurrent calls never duplicate.
    if (result === "unconfirmed" && session.revocation === revocation) delete session.revocation;
    this.forgetCompletedToken(token);
  });
  return revocation;
}

export function forgetCompletedToken(this: Context, token: string): void {
  if (
    !this.cleanupRequestedTokens.has(token) ||
    this.persisted.auth?.accessToken === token ||
    (this.activeRemoteCleanups.get(token) ?? 0) > 0 ||
    [...this.proxyCreations].some((creation) => creation.token === token) ||
    [...this.pendingSessions.values()].includes(token) ||
    [...(this.remoteSessions.get(token)?.values() ?? [])].some(
      (session) => session.revocation && !session.revocationSettled,
    )
  )
    return;
  this.remoteSessions.delete(token);
  this.uncertainCreationTokens.delete(token);
  this.retrySuspendingTokens.delete(token);
  this.cleanupRequestedTokens.delete(token);
  this.activeRemoteCleanups.delete(token);
}

export async function safeRevokeMany(
  this: Context,
  sessionIds: string[],
  token = this.persisted.auth?.accessToken,
): Promise<void> {
  await Promise.allSettled(
    [...new Set(sessionIds)].map((sessionId) => this.safeRevoke(sessionId, token)),
  );
}

export function retiredSessionIds(this: Context): string[] {
  return [
    ...new Set(
      this.retiredSessions
        .filter(({ expiresAt }) => Date.parse(expiresAt) > this.dependencies.now())
        .map(({ sessionId }) => sessionId),
    ),
  ];
}
