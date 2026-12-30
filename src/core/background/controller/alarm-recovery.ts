// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import {
  ALARM_REFRESH,
  ALARM_RECONNECT,
  CLOCK_TOLERANCE_MS,
  REFRESH_RETRY_MS,
  REQUEST_CHECK_MS,
  RESTORATION_RETRY_MS,
} from "../../shared/config";
import type { Scope } from "./context";

type Context = Scope<
  | "accountRefusalPending"
  | "accountUnread"
  | "actOnAlarm"
  | "activeSession"
  | "alarmsRelievable"
  | "expiryRelief"
  | "followSessionClock"
  | "hydrateAccountBestEffort"
  | "initialization"
  | "initialize"
  | "isProxyExpired"
  | "localStops"
  | "logout"
  | "logoutInProgress"
  | "logoutLocalCleanupPending"
  | "logoutUnmigratedAccount"
  | "monotonicNow"
  | "operationId"
  | "ownsBusyStatus"
  | "pendingProfile"
  | "persisted"
  | "proxyCreations"
  | "readRefusedAccount"
  | "reconnectDueAt"
  | "reconnectionAlarms"
  | "reconnectionRelief"
  | "relieveLateAlarms"
  | "relieveReconnection"
  | "renewal"
  | "renewalDueAt"
  | "renewalOverdue"
  | "renewalRelief"
  | "renewalRelievedAt"
  | "replaceExpiredSession"
  | "requestCheckedAt"
  | "requestRelief"
  | "rescheduleSession"
  | "retryPendingProfile"
  | "security"
  | "snapshot"
  | "startupConnection"
  | "startupGuardFailure"
  | "startupInProgress"
  | "startupRecoveryCommands"
  | "startupSecondaryStorageLoaded"
  | "startupStopRequests"
  | "undatedSession"
  | "unsettledRestoration"
  | "webLoginAttempt",
  "now"
>;

/**
 * On some systems the timers of Firefox do not count a sleep, and Chrome delivers no
 * alarm before the time it was set for, however far the clock is set back. A worker may
 * then go on living on the requests and the popup reads it answers while its alarms are
 * late by as much: a reader has done what the alarm would, and waits for none of it.
 *
 * A renewal leaves its alarm the time to come, unless the alarms are known to be `silent`.
 */
export function relieveLateAlarms(this: Context, silent = false): void {
  const session = this.activeSession;
  if (!session) {
    this.relieveReconnection();
    return;
  }
  if (!this.alarmsRelievable()) return;
  const moved = this.followSessionClock(session);
  if (this.isProxyExpired(session)) {
    if (!this.expiryRelief) void this.replaceExpiredSession().catch(() => undefined);
  } else if (this.renewalOverdue(session, silent ? 0 : REFRESH_RETRY_MS)) {
    // Its alarm may be one which Chrome keeps silent. A renewal which has to wait only sets
    // it again.
    this.renewalRelief ??= this.actOnAlarm(ALARM_REFRESH, undefined, false)
      .catch(() => undefined)
      .finally(() => {
        this.renewalRelief = null;
      });
  } else if (moved) void this.rescheduleSession(session).catch(() => undefined);
}

/**
 * Whether the alarm of a renewal is late by that much. Readers call this often: a renewal
 * which leaves its date as it was is not begun twice within the same time.
 */
export function renewalOverdue(this: Context, session: ProxySession, patience: number): boolean {
  const at = this.monotonicNow();
  const undated = this.undatedSession?.session === session ? this.undatedSession : null;
  if (undated) {
    if (at - undated.readAt < patience) return false;
    undated.readAt = at;
    return true;
  }
  const now = this.dependencies.now();
  const due = this.renewalDueAt(session, now);
  if (due === null || now - due < patience || at - this.renewalRelievedAt < patience) return false;
  this.renewalRelievedAt = at;
  return true;
}

/** For a worker which knows that the browser delivers no alarm: it acts in their place. */
export function relieveSilentAlarms(this: Context): Promise<void> {
  return this.initialize().then(() => this.relieveLateAlarms(true));
}

/** Protection is requested, and nothing in progress already does what its alarms would. */
export function alarmsRelievable(this: Context): boolean {
  return (
    this.security.protectionRequested &&
    !this.startupInProgress &&
    !this.startupGuardFailure &&
    this.startupStopRequests === 0 &&
    this.localStops.size === 0 &&
    this.renewal !== this.operationId &&
    (!this.ownsBusyStatus() || this.snapshot.status === "refreshing")
  );
}

/** The part of relieveLateAlarms() without a session. Returns whether it began anything. */
export function relieveReconnection(this: Context): boolean {
  const { nextRetryAt, retrySuspended, proxyCreationUncertain } = this.security;
  const due = this.reconnectDueAt();
  if (
    this.activeSession ||
    !this.alarmsRelievable() ||
    this.reconnectionRelief ||
    this.reconnectionAlarms > 0 ||
    !nextRetryAt ||
    !due ||
    this.security.capacityBlockedLocationId ||
    (retrySuspended && !proxyCreationUncertain) ||
    this.proxyCreations.size > 0 ||
    // Neither due, nor postponed by a clock set back: its alarm then has to be set again.
    (due > this.dependencies.now() && nextRetryAt - due <= CLOCK_TOLERANCE_MS)
  )
    return false;
  this.reconnectionRelief = this.actOnAlarm(ALARM_RECONNECT, undefined, false)
    .catch(() => undefined)
    .finally(() => {
      this.reconnectionRelief = null;
    });
  return true;
}

/**
 * A page asks for something, be it blocked. Once the clock was set back, Chrome can keep
 * silent even an alarm which is set again: with no window open, only the requests then
 * remain to make a reconnection which is due. Returns whether one of them began it.
 *
 * Pages ask all the time. A connection in use is left alone, whatever the clock says of
 * its end, a worker which is starting too, and no deadline is looked at twice in a row.
 */
export function noteRequest(this: Context): boolean {
  const at = this.monotonicNow();
  if (at - this.requestCheckedAt < REQUEST_CHECK_MS) return false;
  this.requestCheckedAt = at;
  const { nextRetryAt } = this.security;
  if (
    this.activeSession ||
    !nextRetryAt ||
    // Never begins a start-up: while storage cannot be read, each page would.
    !this.initialization ||
    !this.startupSecondaryStorageLoaded ||
    this.startupConnection
  )
    return false;
  const due = (this.reconnectDueAt() ?? Infinity) <= this.dependencies.now();
  const last = this.requestRelief;
  if (last?.nextRetryAt === nextRetryAt && last.due === due && at - last.at < RESTORATION_RETRY_MS)
    return false;
  if (!this.relieveReconnection()) return false;
  this.requestRelief = { at, nextRetryAt, due };
  return true;
}

/** Only popup reads retry the profile. A route check must never wait for the account API. */
export function retryPendingProfile(this: Context): Promise<void> | void {
  const pending = this.pendingProfile;
  if (
    !pending ||
    this.persisted.profile ||
    !this.persisted.auth ||
    !this.startupSecondaryStorageLoaded ||
    this.startupGuardFailure ||
    this.startupStopRequests ||
    this.logoutInProgress ||
    this.logoutLocalCleanupPending ||
    this.webLoginAttempt ||
    this.accountRefusalPending()
  )
    return;
  if (pending.running) return pending.running;
  if (this.monotonicNow() < pending.retryAt) return;
  // One automatic attempt per failure. Further retries require another popup read.
  pending.automatic = false;
  pending.running = this.hydrateAccountBestEffort().finally(() => {
    pending.running = null;
  });
  return pending.running;
}

/**
 * For those who only read the state: a popup which polls, a request which Firefox
 * holds, a proxy challenge. A restoration which the guard refused is tried again by
 * whoever asks for something, and by the events which report a change. Those who only
 * read do not each run it again: they are given the one which ended, and a new one
 * every RESTORATION_RETRY_MS at most.
 */
export function ready(this: Context, options?: { retryProfile: boolean }): Promise<void> {
  // The popup has no account controls if the initial read failed before the
  // profile was published. Its storage retry can finish this explicit logout.
  // Passive reads (including request handlers) must never launch a cleanup.
  if (
    options?.retryProfile &&
    this.logoutLocalCleanupPending &&
    this.logoutUnmigratedAccount &&
    !this.persisted.auth &&
    !this.snapshot.profile &&
    this.snapshot.error === "storage_unavailable"
  )
    return this.logout().then(() => undefined);
  const unsettled = this.unsettledRestoration;
  if (
    unsettled &&
    !this.initialization &&
    this.startupRecoveryCommands.size === 0 &&
    performance.now() - unsettled.at < RESTORATION_RETRY_MS
  ) {
    if (options?.retryProfile) this.readRefusedAccount();
    return unsettled.ended;
  }
  const initialized = this.initialize().then(() => this.relieveLateAlarms());
  if (!options?.retryProfile) return initialized;
  return initialized.then(() => {
    void this.accountUnread?.then((unread) => {
      if (unread && this.persisted.auth) return this.hydrateAccountBestEffort();
    });
    this.accountUnread = null;
    this.readRefusedAccount();
    return this.retryPendingProfile();
  });
}
