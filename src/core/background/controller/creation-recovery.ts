// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../api/client";
import {
  API_TIMEOUT_MS,
  CLOCK_TOLERANCE_MS,
  CREATION_CHECK_MS,
  PROOF_VALIDITY_MS,
  REFRESH_RETRY_MS,
  STABLE_CONNECTION_MS,
} from "../../shared/config";
import { persistently } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "activeSession"
  | "cleanup"
  | "endUnansweredCreation"
  | "hasValidApiSession"
  | "isCurrent"
  | "isKnownSession"
  | "lapseCreationUncertainty"
  | "operationId"
  | "ownsBusyStatus"
  | "persisted"
  | "proxyCreations"
  | "publish"
  | "remoteSessions"
  | "retiredSessions"
  | "retryAllowedAt"
  | "retryDelay"
  | "revokeRemoteSession"
  | "scheduleCreationAlarm"
  | "security"
  | "serverDelayRemaining"
  | "serverRetryDeadline"
  | "snapshot"
  | "verifyUnansweredCreation"
  | "withStateMutation"
  | "writeSecurity"
  | "writeTransient",
  "api" | "identity" | "now"
>;

/**
 * Has the server tell what became of a creation which got no answer, in place of waiting
 * until a session which it may have left has expired. Returns whether its suspension
 * ended: the connection, or the renewal of the session in use, is then due. Otherwise the
 * next check is set, or the deadline is left to stand when the server cannot tell.
 */
export async function settleUnansweredCreation(this: Context): Promise<boolean> {
  const id = this.operationId;
  const signedAt = this.security.proxyCreationSignedAt;
  const verdict = await this.verifyUnansweredCreation(signedAt);
  return this.withStateMutation(async () => {
    const until = this.security.proxyCreationUncertainUntil;
    if (
      !this.security.protectionRequested ||
      until === undefined ||
      this.security.proxyCreationSignedAt !== signedAt ||
      this.proxyCreations.size > 0
    )
      return false;
    // What a newer command is doing goes first: it may ask for a session itself.
    const superseded =
      !this.isCurrent(id) || (this.ownsBusyStatus() && this.snapshot.status !== "refreshing");
    if (verdict === "settled" && !superseded && (await this.endUnansweredCreation())) return true;
    const wait = typeof verdict === "number" ? verdict : CREATION_CHECK_MS;
    if (verdict === null) delete this.security.proxyCreationSignedAt;
    const due = Math.max(
      verdict === null ? until : Math.min(until, this.dependencies.now() + wait),
      this.retryAllowedAt(),
    );
    if (!this.activeSession && !superseded && !this.security.capacityBlockedLocationId) {
      this.security = { ...this.security, nextRetryAt: due };
      this.publish({});
    }
    await this.writeSecurity().catch(() => undefined);
    await persistently(() => this.scheduleCreationAlarm(due));
    return false;
  });
}

/**
 * Caller holds stateMutation. The connection is due at once, the first time. A server which
 * keeps leaving creations without an answer is then asked less and less often, though never
 * later than the deadline of the creation which this ends.
 */
export async function endUnansweredCreation(this: Context): Promise<boolean> {
  const now = this.dependencies.now();
  const { connectedSince, backoffLevel, reconnectAttempts } = this.security;
  const lasted = connectedSince !== undefined && now - connectedSince >= STABLE_CONNECTION_MS;
  const level = lasted ? 0 : (backoffLevel ?? reconnectAttempts);
  const previous = this.security;
  const retryAt =
    level === 0
      ? now
      : Math.min(
          now + this.retryDelay(level - 1),
          Math.max(now, previous.proxyCreationUncertainUntil ?? Infinity),
        );
  const session = this.activeSession;
  this.security = {
    ...previous,
    backoffLevel: level + 1,
    nextRetryAt:
      session || previous.capacityBlockedLocationId
        ? null
        : Math.max(retryAt, this.retryAllowedAt()),
  };
  // What the next worker tells of this wait, unless a more precise cause is known.
  if (!session && retryAt > now) this.security.retryCause ??= "request_timeout";
  if (!(await this.lapseCreationUncertainty(!session, true))) {
    this.security = previous;
    return false;
  }
  if (session)
    await this.writeTransient({
      proxySession: session,
      ...(retryAt > now ? { refreshAttempts: 1, refreshRetryAt: retryAt } : { refreshAttempts: 0 }),
      retiredSessions: this.retiredSessions,
    });
  return true;
}

/**
 * "settled" when that creation leaves no session behind and can no longer create one, a
 * delay when it is too soon to tell, null when the server cannot.
 *
 * The server gives the credentials of a session once, to the request which creates it. A
 * session of this device which this browser does not know can therefore serve nobody: it is
 * the one whose answer was lost, and it is revoked. When there is none, the request may
 * still be on its way for as long as its proof is accepted. The server dates the sessions
 * and its answer by its own clock: that of this device decides nothing. A proof which a
 * clock running far ahead dated was refused as well, and is not accepted any time soon.
 */
export async function verifyUnansweredCreation(
  this: Context,
  signedAt: number | undefined,
): Promise<"settled" | number | null> {
  const token = this.persisted.auth?.accessToken;
  const userId = this.persisted.profile?.userId;
  if (signedAt === undefined || !token || !userId) return null;
  if (this.proxyCreations.size > 0 || !this.hasValidApiSession()) return CREATION_CHECK_MS;
  try {
    const deviceId = await this.dependencies.identity.getDeviceId(userId);
    const listing = await this.dependencies.api.getProxySessions?.(token, this.accountAbort.signal);
    if (!deviceId || !listing) return null;
    // A command asked for a session meanwhile: the list may show it before its answer.
    if (this.proxyCreations.size > 0) return CREATION_CHECK_MS;
    const own = listing.sessions.filter((session) => session.deviceId === deviceId);
    const lost = own.filter(({ id, active }) => active && !this.isKnownSession(token, userId, id));
    const revoked = await Promise.all(lost.map(({ id }) => this.revokeRemoteSession(token, id)));
    if (revoked.some((result) => result !== "confirmed")) return CREATION_CHECK_MS;
    const answered = lost.some(
      ({ issuedAt }) =>
        Math.abs(Date.parse(issuedAt) - signedAt) <= PROOF_VALIDITY_MS + CLOCK_TOLERANCE_MS,
    );
    if (answered) return "settled";
    // A list without any session of this device may be one which leaves them out.
    if (own.length === 0 || listing.serverTime === null) return null;
    const age = listing.serverTime - signedAt;
    return age > PROOF_VALIDITY_MS + API_TIMEOUT_MS || age < -2 * PROOF_VALIDITY_MS
      ? "settled"
      : CREATION_CHECK_MS;
  } catch (error) {
    return creationCheckDelayAfterFailure(this, error);
  }
}

/** A null delay leaves the creation deadline as the only remaining check. */
function creationCheckDelayAfterFailure(context: Context, error: unknown): number | null {
  if (error instanceof ApiError)
    return error.status >= 500 || error.status === 429
      ? Math.max(REFRESH_RETRY_MS, context.serverDelayRemaining(error))
      : null;
  if (error instanceof NetworkError && error.kind === "invalid_response") return null;
  return CREATION_CHECK_MS;
}

/** Whether this browser still has a use for that session, or already sees to its end. */
export function isKnownSession(this: Context, token: string, userId: string, id: string): boolean {
  return (
    this.activeSession?.id === id ||
    this.retiredSessions.some(({ sessionId }) => sessionId === id) ||
    this.cleanup.forAccount(userId).some(({ sessionId }) => sessionId === id) ||
    (this.remoteSessions.get(token)?.get(id)?.sequence ?? 0) > 0
  );
}

/** Caller holds stateMutation. An older response can only extend an account delay. */
export function recordCreationDelay(this: Context, error: ApiError): boolean {
  const remaining = this.serverDelayRemaining(error);
  if (remaining <= 0 || this.dependencies.now() + remaining <= this.retryAllowedAt()) return false;
  this.security = { ...this.security, retryNotBefore: this.serverRetryDeadline(remaining) };
  return true;
}
