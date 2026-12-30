// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../api/client";
import {
  API_TIMEOUT_MS,
  CREATION_CHECK_MS,
  PROXY_CREATION_UNCERTAINTY_MS,
  REFRESH_RETRY_MS,
} from "../../shared/config";
import { withCreationUncertainty } from "../../shared/security";
import {
  assertNotAborted,
  persistently,
  LocalError,
  isServerFailure,
  assertOnline,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "assertCreationDue"
  | "assertServiceNotDown"
  | "cleanupUncertain"
  | "creationCleanupUntil"
  | "creationMarkerOwner"
  | "creationMarkerPrevious"
  | "creationRetryAt"
  | "creationVerifiable"
  | "failureSuspendedRetries"
  | "historicalCleanupUncertain"
  | "persisted"
  | "proxyCreations"
  | "reconnectDueAt"
  | "retryAllowedAt"
  | "retrySuspendingTokens"
  | "scheduleCreationAlarm"
  | "scheduleCreationCheck"
  | "security"
  | "serverDelayRemaining"
  | "withStateMutation"
  | "writeSecurity",
  "alarms" | "api" | "now"
>;

export function persistCreationIntent(
  this: Context,
  sequence: number,
  signedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  return this.withStateMutation(async () => {
    if (signal) assertNotAborted(signal);
    // A previous POST can report a delay while this attempt prepares its proof.
    this.assertCreationDue();
    this.creationMarkerOwner = sequence;
    // A marker already set belongs to an earlier unknown creation: its deadline
    // applies again if this request is refused and leaves only that one unknown.
    this.creationMarkerPrevious = this.security.proxyCreationUncertain
      ? {
          sequence,
          until: this.security.proxyCreationUncertainUntil,
          signedAt: this.security.proxyCreationSignedAt,
        }
      : null;
    // Until a failure says otherwise, only this marker suspends automatic retries.
    this.failureSuspendedRetries = false;
    // A worker stopped during the request leaves the next one this time to wait for.
    this.creationCleanupUntil = this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS;
    this.security = {
      ...this.security,
      proxyCreationUncertain: true,
      // A session this request creates without its answer arriving has expired by
      // then: the marker suspends automatic retries until that time, not for ever.
      proxyCreationUncertainUntil: this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS,
      ...(this.dependencies.api.getProxySessions ? { proxyCreationSignedAt: signedAt } : {}),
      proxyCleanupUncertain: true,
      retrySuspended: true,
    };
    // A worker interrupted during the POST must not replay it at startup. Without any
    // answer it may be, after thirty seconds: this alarm then has what follows done.
    await this.writeSecurity();
    if (this.creationVerifiable()) await this.scheduleCreationCheck();
  });
}

/**
 * Caller holds stateMutation. Past its deadline, an unanswered creation no longer
 * suspends automatic retries: a session it created has expired, so another creation
 * duplicates nothing. The cleanup marker keeps its own time, which ends no earlier.
 * With `resume`, a retry which nothing else scheduled is due at once. Returns whether
 * the marker ended. Once the server has `settled` what became of it, the deadline no
 * longer matters.
 */
export async function lapseCreationUncertainty(
  this: Context,
  resume: boolean,
  settled = false,
): Promise<boolean> {
  const until = this.security.proxyCreationUncertainUntil;
  if (
    !this.security.proxyCreationUncertain ||
    until === undefined ||
    (until > this.dependencies.now() && !settled) ||
    // A request still in flight settles its own marker.
    this.proxyCreations.size > 0
  )
    return false;
  const previous = this.security;
  const lapsed = withCreationUncertainty(
    { ...previous, proxyCleanupUncertain: this.cleanupUncertain() },
    false,
  );
  this.security = {
    ...lapsed,
    // Only a capacity block still suspends them: a failure with a cause of its own
    // removed the deadline, and this lapse with it.
    retrySuspended: !!lapsed.capacityBlockedLocationId,
    nextRetryAt:
      lapsed.nextRetryAt ?? (resume && lapsed.protectionRequested ? this.dependencies.now() : null),
  };
  try {
    await this.writeSecurity();
  } catch {
    // The marker which storage still holds keeps suspending: the next alarm or
    // worker lapses it again.
    this.security = previous;
    return false;
  }
  this.retrySuspendingTokens.clear();
  return true;
}

/**
 * Caller holds stateMutation, or restores. The deadline of an unanswered creation ends
 * its suspension: this worker, or the next, resumes then. That date is announced like
 * the one of any other retry, unless a full location still waits for the user.
 */
export async function scheduleCreationDeadline(this: Context): Promise<void> {
  const { proxyCreationUncertain, proxyCreationUncertainUntil: until } = this.security;
  if (!proxyCreationUncertain || until === undefined) return;
  const scheduled = this.reconnectDueAt();
  const due = !this.creationVerifiable()
    ? Math.max(until, scheduled ?? 0)
    : // A check which came due while no worker ran is not put off again by the one it starts.
      scheduled && scheduled < until
      ? scheduled
      : Math.max(this.creationRetryAt(until), this.retryAllowedAt());
  if (!this.security.capacityBlockedLocationId && this.security.nextRetryAt !== due) {
    this.security = { ...this.security, nextRetryAt: due };
    // The next worker finds the same date again from the marker.
    await this.writeSecurity().catch(() => undefined);
  }
  await this.scheduleCreationAlarm(due);
}

/** An alarm set in the past may ring before the browser is asked whether it exists. */
export function scheduleCreationAlarm(this: Context, due: number): Promise<void> {
  return this.dependencies.alarms.scheduleReconnect(Math.max(due, this.dependencies.now() + 1_000));
}

/** Whether the server can be asked what became of the creation which got no answer. */
export function creationVerifiable(this: Context): boolean {
  return (
    this.security.proxyCreationUncertain &&
    this.security.proxyCreationSignedAt !== undefined &&
    this.dependencies.api.getProxySessions !== undefined
  );
}

/** When that creation is next looked at: soon if the server is asked, else once it is over. */
export function creationRetryAt(this: Context, until: number): number {
  return this.creationVerifiable()
    ? Math.min(until, this.dependencies.now() + CREATION_CHECK_MS)
    : until;
}

/**
 * The same after a failure of another cause, whose own retry is due at retryAt. Asking the
 * server never makes the connection wait for longer than the deadline alone would.
 */
export function creationRetryAfter(this: Context, until: number, retryAt: number): number {
  const due = Math.max(retryAt, this.creationRetryAt(until));
  return this.creationVerifiable() && until > this.dependencies.now() + 1_000
    ? Math.min(due, until)
    : due;
}

/** Beside a session in use, which goes on: no retry is announced, only this alarm is set. */
export async function scheduleCreationCheck(this: Context): Promise<void> {
  const until = this.security.proxyCreationUncertainUntil;
  if (until === undefined) return;
  await this.scheduleCreationAlarm(this.creationRetryAt(until)).catch(() => undefined);
}

/**
 * The only rule for the durable unknown cleanup marker. A POST still in flight
 * stays resolvable by its later ID or refusal. A creation leaves proxyCreations
 * only once its ID is recorded in the ledger, revoked or historical, or with the
 * write resolving its refusal: pendingSessions adds no unknown.
 */
export function cleanupUncertain(this: Context): boolean {
  return this.historicalCleanupUncertain || this.proxyCreations.size > 0;
}

/**
 * Caller holds stateMutation. A delay which the server imposed defers the connection
 * asked for: its date, its reason and its alarm go together. An earlier creation still
 * unanswered defers it too, or suspends it when nothing dates the end of its marker.
 */
export async function deferToServerDelay(this: Context): Promise<void> {
  const { proxyCreationUncertain, proxyCreationUncertainUntil: until } = this.security;
  const nextRetryAt =
    proxyCreationUncertain && until === undefined
      ? null
      : Math.max(
          this.security.retryNotBefore ?? 0,
          until === undefined ? 0 : this.creationRetryAt(until),
        );
  this.security = { ...this.security, nextRetryAt };
  if (nextRetryAt !== null) this.security.retryCause = "rate_limited";
  await persistently(async () => {
    await this.writeSecurity();
    const due = this.reconnectDueAt();
    if (due) await this.dependencies.alarms.scheduleReconnect(due);
  });
}

/**
 * A renewal creates a session as its first request, and a creation which gets no answer
 * suspends the next ones until that session would have ended. The browser reports a
 * request which never left in the same way: a public read, with no credential, goes
 * first. Without a network it fails in its place and leaves nothing in doubt. So does a
 * service which is down for a moment, as long as another attempt can follow in time. On
 * the last one, a second read tells a service which is down from a list which fails alone:
 * only the latter leaves a creation its chance. Whatever else they answer decides nothing.
 *
 * What the browser says of its network can be wrong for as long as it runs. It only
 * makes a renewal which can still wait do so, once: the next attempt asks the server.
 *
 * `lastStart` is the time by which a renewal must begin, or null when a user asked for it.
 */
export async function assertServerReachable(
  this: Context,
  lastStart: number | null,
  attempts: number,
  signal?: AbortSignal,
): Promise<void> {
  const canWait = (delay: number) =>
    lastStart !== null && this.dependencies.now() + delay < lastStart;
  const trustsBrowser = attempts === 0 && canWait(REFRESH_RETRY_MS);
  if (trustsBrowser) assertOnline();
  try {
    await this.dependencies.api.getLocations(signal);
  } catch (error) {
    if (error instanceof NetworkError && error.kind !== "invalid_response") throw error;
    if (lastStart !== null && isServerFailure(error)) {
      const delay = Math.max(REFRESH_RETRY_MS, this.serverDelayRemaining(error));
      // The next attempt needs the time of a slow answer too.
      if (canWait(delay + API_TIMEOUT_MS)) throw error;
      await this.assertServiceNotDown(signal);
    }
  }
  if (trustsBrowser) assertOnline();
}

export async function assertServiceNotDown(this: Context, signal?: AbortSignal): Promise<void> {
  const token = this.persisted.auth?.accessToken;
  if (!token) return;
  try {
    await this.dependencies.api.getProxySessions?.(token, signal);
  } catch (error) {
    if (isServerFailure(error)) throw error;
  }
}

export function assertCreationDue(this: Context): void {
  if (this.retryAllowedAt() > this.dependencies.now()) throw new LocalError("rate_limited");
}
