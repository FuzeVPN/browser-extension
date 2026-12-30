// SPDX-License-Identifier: MPL-2.0

import { localExpiry, type ProxySession } from "../../api/types";
import {
  ALARM_EXPIRY,
  ALARM_REFRESH,
  ALARM_RECONNECT,
  REFRESH_RETRY_MS,
} from "../../shared/config";
import type { ConnectionRecorder } from "./contracts";
import { persistently, fromStorage } from "./support";
import type { Scope } from "./context";
import { boundedRead } from "../../shared/read-deadline";
import { renewalDate } from "../session-refresh";

type Context = Scope<
  | "actOnAlarm"
  | "actOnReconnectAlarm"
  | "activeSession"
  | "assertCurrent"
  | "captureConnectionObserver"
  | "creationVerifiable"
  | "exclusions"
  | "expireSession"
  | "expiryRelief"
  | "finishSiteExclusions"
  | "followClock"
  | "followSessionClock"
  | "hasValidApiSession"
  | "initialize"
  | "isCurrent"
  | "isProxyExpired"
  | "lapseCreationUncertainty"
  | "operationId"
  | "persistSecurity"
  | "publish"
  | "reconnectAfterExpiry"
  | "reconnectDueAt"
  | "reconnectionAlarms"
  | "reconnectionRelief"
  | "refreshProxySession"
  | "refreshResumeAt"
  | "renewalDueAt"
  | "renewalRelief"
  | "replaceExpiredSession"
  | "rescheduleSession"
  | "resumeSiteExclusions"
  | "retryConnection"
  | "retryFromAlarm"
  | "scheduleRetainedSession"
  | "security"
  | "sessionActivatedAt"
  | "sessionRenewals"
  | "settleUnansweredCreation"
  | "snapshot"
  | "startupGuardFailure"
  | "startupSecondaryStorageLoaded"
  | "statusOperation"
  | "withStateMutation"
  | "writeTransient",
  "alarms" | "now" | "storage"
>;

export async function handleAlarm(
  this: Context,
  name: string,
  observer = this.captureConnectionObserver(),
): Promise<void> {
  if (name !== ALARM_RECONNECT) return this.actOnAlarm(name, observer);
  this.reconnectionAlarms += 1;
  try {
    await this.actOnAlarm(name, observer);
  } finally {
    this.reconnectionAlarms -= 1;
  }
}

/** Restoration or another reader may have replaced the session since the alarm arrived. */
function sessionAtDelivery(context: Context, deliveredAt: number): ProxySession | null {
  const session = context.activeSession;
  if (!session || (context.sessionActivatedAt.get(session) ?? 0) > deliveredAt) return null;
  return session;
}

function handleSessionExpiry(
  context: Context,
  session: ProxySession,
  observer: ConnectionRecorder,
): Promise<void> {
  context.followSessionClock(session);
  if (context.isProxyExpired(session)) return context.replaceExpiredSession(observer);
  // The clock went back. Nothing else would end this session on time.
  return context.rescheduleSession(session);
}

/** What an alarm is for, delivered by the browser unless a reader or a page found it due. */
export async function actOnAlarm(
  this: Context,
  name: string,
  observer = this.captureConnectionObserver(),
  delivered = true,
): Promise<void> {
  // On the clock which dates the activation of a session.
  const deliveredAt = performance.now();
  await this.initialize(observer);
  if (!this.startupSecondaryStorageLoaded) return;
  if (name === ALARM_RECONNECT) return this.actOnReconnectAlarm(observer, delivered);
  // A reader may have found the session over before its alarm.
  await this.expiryRelief?.catch(() => undefined);
  if (name === ALARM_EXPIRY) {
    const session = sessionAtDelivery(this, deliveredAt);
    if (session) await handleSessionExpiry(this, session, observer);
    return;
  }
  if (name !== ALARM_REFRESH) return;
  // A reader may already be renewing. Its replacement has a renewal of its own.
  if (delivered) await this.renewalRelief;
  const session = sessionAtDelivery(this, deliveredAt);
  if (!session || this.snapshot.status === "disconnecting") return;
  if (this.snapshot.status === "connecting") {
    const id = this.operationId;
    try {
      await this.withStateMutation(async () => {
        if (!this.isCurrent(id)) return;
        await this.scheduleRetainedSession(
          session,
          id,
          Math.min(this.dependencies.now() + REFRESH_RETRY_MS, localExpiry(session) - 10_000),
        );
      });
    } catch (error) {
      if (this.isCurrent(id)) throw error;
    }
    return;
  }
  // A renewed session could not be used either before that change is finished.
  if (this.exclusions.getState().error) {
    const resumed = await this.resumeSiteExclusions();
    if (resumed?.commandError) return;
  }
  await this.refreshProxySession(false, observer);
  // A renewal which fires late, after a sleep for instance, finds its session expired.
  await this.reconnectAfterExpiry(observer);
}

export async function actOnReconnectAlarm(
  this: Context,
  observer: ConnectionRecorder,
  delivered: boolean,
): Promise<void> {
  // What a page began at the same moment ends first, and the deadline is then read:
  // neither attempt would see that the other is starting, and the last supersedes it.
  while (delivered && this.reconnectionRelief) await this.reconnectionRelief;
  if (this.followClock()) {
    this.publish({});
    await this.withStateMutation(() => this.persistSecurity()).catch(() => undefined);
  }
  if (this.security.proxyCreationUncertain) {
    const until = this.security.proxyCreationUncertainUntil;
    if (until === undefined || !this.security.protectionRequested) return;
    const early = until > this.dependencies.now();
    if (early) {
      const scheduled = this.reconnectDueAt() ?? 0;
      if (!this.creationVerifiable() || scheduled > this.dependencies.now()) {
        const due = this.creationVerifiable() ? scheduled : Math.max(until, scheduled);
        await persistently(() => this.dependencies.alarms.scheduleReconnect(due));
        return;
      }
      if (!(await this.settleUnansweredCreation())) return;
      const session = this.activeSession;
      if (session) {
        // Its renewal was suspended meanwhile. It is due when it is what got no answer:
        // after a change of location, it is only set again.
        const due = this.renewalDueAt(session, this.dependencies.now()) ?? 0;
        if (due > this.dependencies.now()) await this.rescheduleSession(session);
        else await this.actOnAlarm(ALARM_REFRESH, observer, false);
        return;
      }
    }
    const lapsed =
      early ||
      (await this.withStateMutation(() => this.lapseCreationUncertainty(!this.activeSession)));
    if (!lapsed) {
      // Storage refused the end of the suspension, or a request is still unanswered.
      // The alarm which fired was the last one set: without another, nothing would
      // end the suspension before the next worker starts.
      await this.dependencies.alarms
        .scheduleReconnect(this.dependencies.now() + REFRESH_RETRY_MS)
        .catch(() => undefined);
      return;
    }
  }
  return this.retryFromAlarm(observer);
}

export async function retryFromAlarm(this: Context, observer: ConnectionRecorder): Promise<void> {
  // An attempt in progress publishes its own outcome and schedules its own retry:
  // the deadline of an earlier failure must not replace it. A "refreshing" status
  // may rest after a renewal which already ended: it defers nothing.
  const attempting = () =>
    this.statusOperation === this.operationId &&
    (this.snapshot.status === "connecting" || this.snapshot.status === "disconnecting");
  const retried =
    this.security.protectionRequested &&
    (this.reconnectDueAt() ?? Infinity) <= this.dependencies.now() &&
    this.hasValidApiSession() &&
    !attempting();
  // A start-up which failed has just tried them itself, and set the next alarm. So does
  // the connection which is due now: trying them twice would spend two of its retries.
  if (!this.startupGuardFailure && this.exclusions.getState().error && !retried)
    await this.finishSiteExclusions().catch(() => undefined);
  const due = this.reconnectDueAt();
  if (!this.security.protectionRequested || !due) return;
  if (due > this.dependencies.now()) {
    await persistently(() => this.dependencies.alarms.scheduleReconnect(due));
    return;
  }
  if (attempting()) return;
  await this.retryConnection(true, observer);
}

/** Its alarms, and the record which the next worker reads, follow the dates of a session. */
export function rescheduleSession(this: Context, session: ProxySession): Promise<void> {
  const id = this.operationId;
  return this.withStateMutation(async () => {
    if (!this.isCurrent(id) || this.activeSession !== session) return;
    const transient = await fromStorage(boundedRead(this.dependencies.storage.readTransient()));
    this.assertCurrent(id);
    if (transient.proxySession?.id === session.id)
      await this.writeTransient({ ...transient, proxySession: session });
    this.assertCurrent(id);
    await this.scheduleRetainedSession(session, id);
  });
}

/** The time which scheduleRetainedSession() sets an alarm for. Null when nothing is due. */
export function renewalDueAt(this: Context, session: ProxySession, now: number): number | null {
  const renewal = this.sessionRenewals.get(session) ?? { refreshAttempts: 0 };
  const resumeAt = this.refreshResumeAt(session, renewal);
  return resumeAt === null ? null : Math.max(renewalDate(session, now), resumeAt);
}

/** Whether a session counts on its alarms: see SilentAlarmWatch. */
export function isSessionInUse(this: Context): boolean {
  return this.activeSession !== null;
}

export function replaceExpiredSession(this: Context, observer?: ConnectionRecorder): Promise<void> {
  return (this.expiryRelief ??= (async () => {
    try {
      await this.expireSession();
      await this.reconnectAfterExpiry(observer);
    } finally {
      this.expiryRelief = null;
    }
  })());
}
