// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import type { LocalCommit } from "./storage";
import { isLocationId } from "../shared/location-preferences";
import { boundedRead } from "../shared/read-deadline";
import {
  DEFAULT_SECURITY_STATE,
  isRetryCause,
  isSuspensionCause,
  MAX_LIMITED_RETRIES,
  type SecurityState,
} from "../shared/security";

export const SECURITY_STORAGE_KEY = "fuzevpnSecurityState";

export const TEMPORARY_GUARD_KEY = "fuzevpnTemporaryGuard";

export const STOP_ORDER_KEY = "fuzevpnStopOrder";

/** What the user asked to end: the VPN alone, or the account with it. */
export type StopOrder = "disconnect" | "logout";

export interface SecurityStorage {
  read(
    legacyAutoConnect: boolean,
    selectedLocationId: string | null,
    migrate?: true,
  ): Promise<SecurityState>;
  /** With migration disabled an absent record is null and no write is started. */
  read(
    legacyAutoConnect: boolean,
    selectedLocationId: string | null,
    migrate: boolean,
  ): Promise<SecurityState | null>;
  write(state: SecurityState, commit?: LocalCommit): Promise<void>;
  /**
   * A temporary guard for unreadable stores or a disconnected exclusion transaction.
   * Its lifetime can outlast the policy journal and does not change the user's intent.
   */
  readTemporaryGuard?(): Promise<boolean>;
  writeTemporaryGuard?(armed: boolean): Promise<void>;
  /** A stop which was asked for and has not ended: the next worker carries it out. */
  readStopOrder?(): Promise<StopOrder | null>;
  writeStopOrder?(order: StopOrder | null): Promise<void>;
}

export function securityFromLegacy(
  legacyAutoConnect: boolean,
  selectedLocationId: string | null,
): SecurityState {
  return sanitize({
    ...DEFAULT_SECURITY_STATE,
    protectionRequested: legacyAutoConnect,
    selectedLocationId,
  });
}

/** Separate from account storage so logout cannot accidentally disarm the traffic guard. */
export class ExtensionSecurityStorage implements SecurityStorage {
  read(
    legacyAutoConnect: boolean,
    selectedLocationId: string | null,
    migrate?: true,
  ): Promise<SecurityState>;
  read(
    legacyAutoConnect: boolean,
    selectedLocationId: string | null,
    migrate: boolean,
  ): Promise<SecurityState | null>;
  async read(
    legacyAutoConnect: boolean,
    selectedLocationId: string | null,
    migrate = true,
  ): Promise<SecurityState | null> {
    const result = await extensionApi.storage.local.get(SECURITY_STORAGE_KEY);
    if (result[SECURITY_STORAGE_KEY] === undefined) {
      if (!migrate) return null;
      const migrated = securityFromLegacy(legacyAutoConnect, selectedLocationId);
      await this.write(migrated);
      return migrated;
    }
    const existing: unknown = result[SECURITY_STORAGE_KEY];
    if (!isRecord(existing) || typeof existing.protectionRequested !== "boolean") {
      // Unknown intent must not be interpreted as a voluntary disconnect.
      throw new Error("security_storage_failed");
    }
    return sanitize(existing);
  }

  async write(state: SecurityState, commit?: LocalCommit): Promise<void> {
    const safe = sanitize(state);
    const entries = { [SECURITY_STORAGE_KEY]: safe };
    if (commit) await commit(entries);
    else await extensionApi.storage.local.set(entries);
    const stored = await boundedRead(extensionApi.storage.local.get(SECURITY_STORAGE_KEY));
    const actual: unknown = stored[SECURITY_STORAGE_KEY];
    if (!isRecord(actual) || !Object.entries(safe).every(([key, value]) => actual[key] === value)) {
      throw new Error("security_storage_failed");
    }
  }

  async readTemporaryGuard(): Promise<boolean> {
    const stored = await boundedRead(extensionApi.storage.local.get(TEMPORARY_GUARD_KEY));
    return stored[TEMPORARY_GUARD_KEY] === true;
  }

  async writeTemporaryGuard(armed: boolean): Promise<void> {
    await extensionApi.storage.local.set({ [TEMPORARY_GUARD_KEY]: armed });
    if ((await this.readTemporaryGuard()) !== armed) throw new Error("security_storage_failed");
  }

  async readStopOrder(): Promise<StopOrder | null> {
    const stored = await boundedRead(extensionApi.storage.local.get(STOP_ORDER_KEY));
    const order: unknown = stored[STOP_ORDER_KEY];
    return order === "disconnect" || order === "logout" ? order : null;
  }

  async writeStopOrder(order: StopOrder | null): Promise<void> {
    if (order) return extensionApi.storage.local.set({ [STOP_ORDER_KEY]: order });
    await extensionApi.storage.local.remove(STOP_ORDER_KEY);
    // Left behind, it would end the connection which was asked for since.
    if ((await this.readStopOrder()) !== null) throw new Error("security_storage_failed");
  }
}

function sanitize(value: unknown): SecurityState {
  if (!isRecord(value)) return { ...DEFAULT_SECURITY_STATE };
  return {
    killSwitchEnabled: value.killSwitchEnabled !== false,
    webRtcProtectionEnabled: value.webRtcProtectionEnabled !== false,
    protectionRequested: value.protectionRequested === true,
    reconnectAttempts:
      typeof value.reconnectAttempts === "number" &&
      Number.isSafeInteger(value.reconnectAttempts) &&
      value.reconnectAttempts >= 0
        ? value.reconnectAttempts
        : 0,
    nextRetryAt:
      typeof value.nextRetryAt === "number" &&
      Number.isSafeInteger(value.nextRetryAt) &&
      value.nextRetryAt > 0
        ? value.nextRetryAt
        : null,
    ...(typeof value.nextRetryAt === "number" &&
    Number.isSafeInteger(value.nextRetryAt) &&
    value.nextRetryAt > 0 &&
    typeof value.nextRetryAfterMs === "number" &&
    Number.isSafeInteger(value.nextRetryAfterMs) &&
    value.nextRetryAfterMs > 0
      ? { nextRetryAfterMs: value.nextRetryAfterMs }
      : {}),
    retrySuspended: value.retrySuspended === true,
    proxyCreationUncertain: value.proxyCreationUncertain === true,
    proxyCleanupUncertain: value.proxyCleanupUncertain === true,
    retryNotBefore:
      typeof value.retryNotBefore === "number" &&
      Number.isSafeInteger(value.retryNotBefore) &&
      value.retryNotBefore > 0
        ? value.retryNotBefore
        : null,
    ...(typeof value.retryAfterMs === "number" &&
    Number.isSafeInteger(value.retryAfterMs) &&
    value.retryAfterMs > 0 &&
    typeof value.retryNotBefore === "number" &&
    Number.isSafeInteger(value.retryNotBefore) &&
    value.retryNotBefore > 0
      ? { retryAfterMs: value.retryAfterMs }
      : {}),
    selectedLocationId: isLocationId(value.selectedLocationId) ? value.selectedLocationId : null,
    capacityBlockedLocationId: isLocationId(value.capacityBlockedLocationId)
      ? value.capacityBlockedLocationId
      : null,
    // A deadline without its marker, or one which cannot be read, suspends nothing more
    // than the marker alone does.
    ...(value.proxyCreationUncertain === true &&
    typeof value.proxyCreationUncertainUntil === "number" &&
    Number.isSafeInteger(value.proxyCreationUncertainUntil) &&
    value.proxyCreationUncertainUntil > 0
      ? { proxyCreationUncertainUntil: value.proxyCreationUncertainUntil }
      : {}),
    ...(value.proxyCreationUncertain === true &&
    typeof value.proxyCreationSignedAt === "number" &&
    Number.isSafeInteger(value.proxyCreationSignedAt) &&
    value.proxyCreationSignedAt > 0
      ? { proxyCreationSignedAt: value.proxyCreationSignedAt }
      : {}),
    // The same holds for the time at which the cleanup marker ends.
    ...(value.proxyCleanupUncertain === true &&
    typeof value.proxyCleanupUncertainUntil === "number" &&
    Number.isSafeInteger(value.proxyCleanupUncertainUntil) &&
    value.proxyCleanupUncertainUntil > 0
      ? { proxyCleanupUncertainUntil: value.proxyCleanupUncertainUntil }
      : {}),
    ...(isSuspensionCause(value.suspensionCause) ? { suspensionCause: value.suspensionCause } : {}),
    // The cause of a retry is kept with that retry only.
    ...(typeof value.nextRetryAt === "number" &&
    Number.isSafeInteger(value.nextRetryAt) &&
    value.nextRetryAt > 0 &&
    isRetryCause(value.retryCause)
      ? { retryCause: value.retryCause }
      : {}),
    ...(typeof value.backoffLevel === "number" &&
    Number.isSafeInteger(value.backoffLevel) &&
    value.backoffLevel > 0
      ? { backoffLevel: Math.min(value.backoffLevel, 1_000) }
      : {}),
    ...(typeof value.limitedRetries === "number" &&
    Number.isSafeInteger(value.limitedRetries) &&
    value.limitedRetries > 0
      ? { limitedRetries: Math.min(value.limitedRetries, MAX_LIMITED_RETRIES) }
      : {}),
    ...(typeof value.connectedSince === "number" &&
    Number.isSafeInteger(value.connectedSince) &&
    value.connectedSince > 0
      ? { connectedSince: value.connectedSince }
      : {}),
    ...(typeof value.heldSince === "number" &&
    Number.isSafeInteger(value.heldSince) &&
    value.heldSince > 0
      ? { heldSince: value.heldSince }
      : {}),
    ...(typeof value.withdrawnExclusions === "number" &&
    Number.isSafeInteger(value.withdrawnExclusions) &&
    value.withdrawnExclusions > 0
      ? { withdrawnExclusions: value.withdrawnExclusions }
      : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
