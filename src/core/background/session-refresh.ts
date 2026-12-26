// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import { localExpiry, localIssue, type ProxySession } from "../api/types";
import {
  ALARM_EXPIRY,
  ALARM_REFRESH,
  ALARM_RECONNECT,
  PROXY_EXPIRY_MARGIN_MS,
  REFRESH_RETRY_MS,
} from "../shared/config";
import { boundedCall } from "../shared/read-deadline";

export interface AlarmService {
  scheduleSession(session: ProxySession, refreshAt?: number | null): Promise<void>;
  scheduleRetry(when: number): Promise<void>;
  scheduleReconnect(when: number): Promise<void>;
  clearReconnect(): Promise<void>;
  clearRefresh(): Promise<void>;
  clearAll(): Promise<void>;
}

/** Every call is bounded: an alarm API which does not answer holds neither a stop nor a connection. */
export class ExtensionAlarmService implements AlarmService {
  async scheduleSession(
    session: ProxySession,
    refreshAt: number | null = computeRefreshAt(session, Date.now()),
  ): Promise<void> {
    await Promise.all([
      refreshAt === null
        ? clearAlarm(ALARM_REFRESH)
        : createVerifiedAlarm(ALARM_REFRESH, refreshAt),
      // A session is refused this margin before the server ends it. The alarm which
      // replaces it is due then, not once that margin has passed without protection.
      createVerifiedAlarm(ALARM_EXPIRY, localExpiry(session) - PROXY_EXPIRY_MARGIN_MS),
    ]);
  }

  async scheduleRetry(when: number): Promise<void> {
    await createVerifiedAlarm(ALARM_REFRESH, when);
  }

  async clearRefresh(): Promise<void> {
    await clearAlarm(ALARM_REFRESH);
  }

  async scheduleReconnect(when: number): Promise<void> {
    await createVerifiedAlarm(ALARM_RECONNECT, when);
  }

  async clearReconnect(): Promise<void> {
    await clearAlarm(ALARM_RECONNECT);
  }

  async clearAll(): Promise<void> {
    await Promise.all([ALARM_REFRESH, ALARM_EXPIRY, ALARM_RECONNECT].map(clearAlarm));
  }
}

export class AlarmNotScheduledError extends Error {
  constructor(readonly alarmName: string) {
    super("alarm_not_scheduled");
  }
}

async function clearAlarm(name: string): Promise<void> {
  await boundedCall(extensionApi.alarms.clear(name));
}

async function createVerifiedAlarm(name: string, when: number): Promise<void> {
  // Chrome 108–110 returns void from create(); get() already supports promises.
  // scheduledTime remains the requested deadline even when Chrome fires late.
  const created = extensionApi.alarms.create(name, { when }) as Promise<void> | undefined;
  if (created) await boundedCall(created);
  const alarm = await boundedCall(extensionApi.alarms.get(name));
  if (alarm?.name !== name || alarm.scheduledTime !== when) {
    throw new AlarmNotScheduledError(name);
  }
}

/** When a session is to be renewed, be that time past. */
export function renewalDate(session: ProxySession, now: number): number {
  const delay = session.refreshAfterSeconds * 1_000;
  // From now at the latest, whatever a session dated by another clock says.
  const requested = Math.min(localIssue(session), now) + delay;
  return Math.min(requested, localExpiry(session) - REFRESH_RETRY_MS);
}

export function computeRefreshAt(session: ProxySession, now: number): number {
  return Math.max(now + 1_000, renewalDate(session, now));
}
