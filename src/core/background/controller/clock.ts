// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../api/client";
import { setClockLag, type ProxySession, localExpiry } from "../../api/types";
import { CLOCK_TOLERANCE_MS, MAX_REFRESH_ATTEMPTS } from "../../shared/config";
import type { LocalDelay } from "./contracts";
import type { Scope } from "./context";
import type { TransientState } from "../../storage/storage";
import { persistently } from "./support";
import type { AlarmService } from "../session-refresh";

type Context = Scope<
  | "activeSession"
  | "creationDelay"
  | "localDeadline"
  | "localDelay"
  | "localDelays"
  | "localRetryDeadline"
  | "localStops"
  | "monotonicNow"
  | "reconnectDueAt"
  | "retriesSuspended"
  | "retryAllowedAt"
  | "retryClock"
  | "security"
  | "serverClockOf"
  | "sessionClocks"
  | "startupStopRequests",
  "alarms" | "monotonicNow" | "now"
>;

export function monotonicNow(this: Scope<never, "monotonicNow">): number {
  return this.dependencies.monotonicNow?.() ?? performance.now();
}

/** Never start a server delay over after a storage or catalog operation. */
export function serverDelayRemaining(
  this: Scope<"creationDelay" | "monotonicNow">,
  error: unknown,
): number {
  if (!(error instanceof ApiError) || !error.retryAfterSeconds) return 0;
  const deadline = this.creationDelay.get(error);
  return deadline === undefined
    ? error.retryAfterSeconds * 1_000
    : Math.max(0, Math.ceil(deadline - this.monotonicNow()));
}

/** Keep the longer of an outstanding delay and a new one, using one clock origin. */
export function serverRetryDeadline(this: Context, delayMs: number): number | null {
  const now = this.dependencies.now();
  const duration = Math.max(delayMs, this.retryAllowedAt() - now);
  if (duration <= 0) {
    this.retryClock = null;
    return null;
  }
  const deadline = now + duration;
  this.retryClock = { deadline, duration, monotonicDeadline: this.monotonicNow() + duration };
  return deadline;
}

export function retryAllowedAt(this: Context): number {
  const deadline = this.security.retryNotBefore;
  if (!deadline) return 0;
  const clock = this.retryClock;
  if (clock?.deadline !== deadline) return deadline;
  const remaining = Math.ceil(clock.monotonicDeadline - this.monotonicNow());
  return remaining > 0 ? this.dependencies.now() + remaining : 0;
}

export function reconnectDueAt(this: Context): number | null {
  const { nextRetryAt } = this.security;
  if (!nextRetryAt) return nextRetryAt;
  const clock = this.serverClockOf(nextRetryAt);
  if (!clock) return Math.max(this.localRetryDeadline(nextRetryAt), this.retryAllowedAt());
  const remaining = clock.monotonicDeadline + (nextRetryAt - clock.deadline) - this.monotonicNow();
  return this.dependencies.now() + Math.ceil(remaining);
}

/**
 * A longer backoff issued with a refusal of the server shares the origin of its delay.
 * A separate unanswered-creation deadline keeps its own date.
 */
export function serverClockOf(this: Context, nextRetryAt: number) {
  const clock = this.retryClock;
  return clock?.deadline === this.security.retryNotBefore &&
    nextRetryAt !== this.security.proxyCreationUncertainUntil &&
    (nextRetryAt === clock.reconnectDeadline || nextRetryAt === clock.deadline)
    ? clock
    : null;
}

export function localRetryDeadline(this: Context, nextRetryAt: number): number {
  const shared = nextRetryAt === this.security.proxyCreationUncertainUntil;
  return this.localDeadline(shared ? "creation" : "retry", nextRetryAt);
}

/** The delay which ends at that time, measured from the first call which names it. */
export function localDelay(
  this: Context,
  kind: "retry" | "creation",
  deadline: number,
  duration = Math.max(1, deadline - this.dependencies.now()),
): LocalDelay {
  const noted = this.localDelays[kind];
  if (noted?.deadline === deadline) return noted;
  const remaining = deadline - this.dependencies.now();
  return (this.localDelays[kind] = {
    deadline,
    duration,
    monotonicDeadline: this.monotonicNow() + remaining,
  });
}

/** Whichever clock ends it first: one of them may not count a sleep, the other be set back. */
export function localDeadline(this: Context, kind: "retry" | "creation", deadline: number): number {
  const remaining = this.localDelay(kind, deadline).monotonicDeadline - this.monotonicNow();
  const due = this.dependencies.now() + Math.ceil(remaining);
  return deadline - due > CLOCK_TOLERANCE_MS ? due : deadline;
}

/**
 * A clock set back since would postpone the local deadlines by as much. What they end
 * is a delay: they go back with the clock, though never before a delay which the server
 * imposed. Storage follows the next write.
 */
export function followClock(this: Context): boolean {
  const { nextRetryAt, proxyCreationUncertainUntil: until } = this.security;
  const followed = { ...this.security };
  if (until) followed.proxyCreationUncertainUntil = this.localDeadline("creation", until);
  if (nextRetryAt && !this.serverClockOf(nextRetryAt)) {
    const due = this.localRetryDeadline(nextRetryAt);
    if (due < nextRetryAt)
      followed.nextRetryAt = Math.min(nextRetryAt, Math.max(due, this.retryAllowedAt()));
  }
  if (followed.nextRetryAt === nextRetryAt && followed.proxyCreationUncertainUntil === until)
    return false;
  this.security = followed;
  return true;
}

/**
 * The server ends a session after the time which passes. A clock set back since would
 * postpone its dates here by as much: they go back with it. Returns whether they did.
 */
export function followSessionClock(this: Context, session: ProxySession): boolean {
  const noted = this.sessionClocks.get(session);
  const current = { wall: this.dependencies.now(), monotonic: this.monotonicNow() };
  const back = noted
    ? Math.round(current.monotonic - noted.monotonic - (current.wall - noted.wall))
    : 0;
  if (noted && back <= CLOCK_TOLERANCE_MS) return false;
  this.sessionClocks.set(session, current);
  if (!noted) return false;
  setClockLag(session, (session.clockLagMs ?? 0) + back);
  return true;
}

/**
 * The server has just given its time, by which it ends the session in use: whatever this
 * clock did before this worker is known at last. It only brings that end closer: a date
 * which is wrong must not have a session which is over taken for a protection.
 */
export function followServerClock(this: Context, session: ProxySession, lag: number): void {
  if (lag - (session.clockLagMs ?? 0) <= CLOCK_TOLERANCE_MS) return;
  setClockLag(session, lag);
  this.sessionClocks.set(session, {
    wall: this.dependencies.now(),
    monotonic: this.monotonicNow(),
  });
}

/** A settings or permissions change can supersede an attempt whose alarm
 * already fired. Only a future deadline still owns that reconnection. */
export function reconnectionDue(this: Context, tolerance = 0): boolean {
  return (
    this.security.protectionRequested &&
    !this.activeSession &&
    !this.startupStopRequests &&
    !this.localStops.size &&
    (this.reconnectDueAt() ?? 0) <= this.dependencies.now() + tolerance &&
    !this.retriesSuspended() &&
    !this.security.retrySuspended
  );
}

export function refreshResumeAt(
  this: Context,
  session: ProxySession,
  transient: Pick<TransientState, "refreshAttempts" | "refreshRetryAt">,
): number | null {
  if (this.security.proxyCreationUncertain) return null;
  if (this.security.capacityBlockedLocationId === session.locationId) return null;
  if (transient.refreshAttempts >= MAX_REFRESH_ATTEMPTS) return null;
  const scheduled = transient.refreshAttempts > 0 ? (transient.refreshRetryAt ?? 0) : 0;
  const resumeAt = Math.max(
    scheduled === this.security.retryNotBefore ? 0 : scheduled,
    this.retryAllowedAt(),
  );
  return resumeAt >= localExpiry(session) - 10_000 ? null : resumeAt;
}

/** The alarms of a session replace the previous ones. */
export function scheduleSession(
  this: Context,
  ...args: Parameters<AlarmService["scheduleSession"]>
): Promise<void> {
  return persistently(() => this.dependencies.alarms.scheduleSession(...args));
}
