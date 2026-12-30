// SPDX-License-Identifier: MPL-2.0

import { CLOCK_TOLERANCE_MS, PROXY_CREATION_UNCERTAINTY_MS } from "../../shared/config";
import { boundedRead } from "../../shared/read-deadline";
import type { Scope } from "./context";
import type { TransientState } from "../../storage/storage";
import { LocalError } from "./support";

type Context = Scope<
  | "assertCurrent"
  | "cleanup"
  | "cleanupUncertain"
  | "historicalCleanupUncertain"
  | "historicalCleanupUntil"
  | "lapseHistoricalCleanup"
  | "localDelay"
  | "logoutUnmigratedAccount"
  | "monotonicNow"
  | "persistSecurity"
  | "persisted"
  | "recordCleanupUncertainty"
  | "rememberRemoteSession"
  | "rememberSessionsBeforeStop"
  | "restoreCleanupForAccount"
  | "retryClock"
  | "security"
  | "startupSecondaryStorageLoaded"
  | "uncertainCreationTokens",
  "now" | "storage"
>;

/** Ends the unknown cleanup whose sessions have all expired; storage follows the next write. */
export function lapseHistoricalCleanup(this: Context): boolean {
  const now = this.dependencies.now();
  if (
    !this.historicalCleanupUncertain ||
    this.historicalCleanupUntil === null ||
    this.historicalCleanupUntil > now ||
    // An unanswered creation which still suspends retries until a later time may
    // have left a session which lives until then.
    (this.security.proxyCreationUncertain && (this.security.proxyCreationUncertainUntil ?? 0) > now)
  )
    return false;
  this.historicalCleanupUncertain = false;
  this.historicalCleanupUntil = null;
  // What these tokens left unknown has expired with the rest.
  this.uncertainCreationTokens.clear();
  this.security = { ...this.security, proxyCleanupUncertain: this.cleanupUncertain() };
  return true;
}

/** Rebuild the monotonic clock and report whether stored dates need correcting. */
function restoreRetryClock(context: Context): boolean {
  const { retryNotBefore, retryAfterMs, nextRetryAt } = context.security;
  if (!retryNotBefore || !retryAfterMs) return false;
  const now = context.dependencies.now();
  const remaining = Math.min(retryAfterMs, retryNotBefore - now);
  const deadline = now + remaining;
  const changed = deadline < retryNotBefore;
  if (changed) {
    // Save the corrected dates once so a further worker restart cannot
    // repeatedly grant another full delay after the same clock change.
    const tied =
      nextRetryAt !== null &&
      nextRetryAt >= retryNotBefore &&
      nextRetryAt !== context.security.proxyCreationUncertainUntil;
    context.security = {
      ...context.security,
      retryNotBefore: deadline,
      nextRetryAt: tied ? deadline + (nextRetryAt - retryNotBefore) : nextRetryAt,
    };
  }
  context.retryClock = {
    deadline,
    duration: retryAfterMs,
    monotonicDeadline: context.monotonicNow() + remaining,
    reconnectDeadline: context.security.nextRetryAt,
  };
  return changed;
}

function restoreRetryDelay(context: Context): boolean {
  const { nextRetryAt: retryAt, nextRetryAfterMs } = context.security;
  if (!retryAt || !nextRetryAfterMs) return false;
  const now = context.dependencies.now();
  // The clock was set back: how much of this delay has passed is not known, and the
  // alarm of another one may stay silent. The attempt is made at once, and this date
  // stored: once for each such change. What the server refused or left unanswered waits.
  const immediate =
    retryAt - now - nextRetryAfterMs > CLOCK_TOLERANCE_MS &&
    context.security.retryCause !== "rate_limited" &&
    !context.security.proxyCreationUncertain;
  const bounded = Math.min(
    retryAt,
    Math.max(immediate ? now : now + nextRetryAfterMs, context.security.retryNotBefore ?? 0),
  );
  const changed = bounded < retryAt;
  if (changed) {
    context.security = { ...context.security, nextRetryAt: bounded };
    if (context.retryClock) context.retryClock.reconnectDeadline = bounded;
  }
  context.localDelay("retry", bounded, nextRetryAfterMs);
  return changed;
}

/**
 * The unknown cleanup an earlier worker recorded. A marker stored without its time,
 * by an earlier version, stands for sessions which existed before this worker: it
 * gets the time by which those have expired.
 */
export async function restoreHistoricalCleanup(this: Context): Promise<void> {
  let changed = restoreRetryClock(this);
  // Both deadlines were written as a time of the wall clock, one delay ahead of it. One
  // found further ahead than that was written by a clock which has been set back since:
  // it would suspend, or report, for as long as that clock was ahead. No session lives
  // longer than the delay, so it is brought back to one delay from now. A clock set
  // forward since cannot be told from time which passed: such a deadline ends early.
  const latest = this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS;
  const suspendedUntil = this.security.proxyCreationUncertainUntil;
  if (suspendedUntil !== undefined && suspendedUntil > latest) {
    this.security = {
      ...this.security,
      proxyCreationUncertainUntil: latest,
      // The retry which waits for that deadline, not one the server asked for.
      ...(this.security.nextRetryAt === suspendedUntil ? { nextRetryAt: latest } : {}),
    };
    changed = true;
  }
  if (restoreRetryDelay(this)) changed = true;
  this.historicalCleanupUncertain = this.security.proxyCleanupUncertain;
  this.historicalCleanupUntil = null;
  if (this.historicalCleanupUncertain) {
    const recorded = this.security.proxyCleanupUncertainUntil;
    this.historicalCleanupUntil = Math.min(recorded ?? latest, latest);
    changed =
      recorded === undefined || recorded > latest || this.lapseHistoricalCleanup() || changed;
  }
  if (!changed) return;
  // No change is needed to start: a failed write leaves it to the next worker.
  await this.persistSecurity().catch(() => undefined);
}

/** Caller holds stateMutation. Preserve unknown legacy IDs unless uncertainty is durable. */
export async function prepareCleanupBeforeStop(this: Context, id: number): Promise<boolean> {
  if (this.startupSecondaryStorageLoaded) return true;
  try {
    const transient = await boundedRead(this.dependencies.storage.readTransient());
    this.assertCurrent(id);
    await this.cleanup.initialize();
    this.assertCurrent(id);
    if (transient.cleanupUncertain) await this.recordCleanupUncertainty();
    const token = this.persisted.auth?.accessToken ?? this.logoutUnmigratedAccount?.token;
    const owner = this.persisted.profile?.userId ?? this.logoutUnmigratedAccount?.userId;
    await this.rememberSessionsBeforeStop(id, transient, token, owner);
    return true;
  } catch {
    this.assertCurrent(id);
    try {
      await this.recordCleanupUncertainty();
      this.assertCurrent(id);
      // Now that the unknown cleanup is durable, a ledger record nobody can read is
      // replaced: it would otherwise refuse every later startup.
      await this.cleanup.resetInvalid().catch(() => undefined);
      this.assertCurrent(id);
      return true;
    } catch {
      this.assertCurrent(id);
      return false;
    }
  }
}

/** Caller holds stateMutation. Recover legacy IDs before removing their account. */
export async function recoverLogoutSessions(
  this: Context,
  id: number,
  token: string | undefined,
): Promise<void> {
  this.assertCurrent(id);
  const transient = await boundedRead(this.dependencies.storage.readTransient());
  this.assertCurrent(id);
  if (transient.cleanupUncertain) await this.recordCleanupUncertainty();
  await this.cleanup.initialize();
  this.assertCurrent(id);
  const owner = this.persisted.profile?.userId;
  return this.rememberSessionsBeforeStop(id, transient, token, owner);
}

export async function rememberSessionsBeforeStop(
  this: Context,
  id: number,
  transient: TransientState,
  token: string | undefined,
  owner: string | undefined,
): Promise<void> {
  const sessions = [
    ...(transient.proxySession ? [transient.proxySession] : []),
    ...transient.retiredSessions.map(({ sessionId, expiresAt }) => ({
      id: sessionId,
      expiresAt,
    })),
  ];
  for (const session of sessions) {
    if (!token || !owner) throw new LocalError("storage_unavailable");
    await this.cleanup.add(owner, session);
    this.assertCurrent(id);
    this.rememberRemoteSession(token, session, 0, owner);
  }
  this.restoreCleanupForAccount();
}
