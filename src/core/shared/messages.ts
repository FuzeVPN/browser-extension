// SPDX-License-Identifier: MPL-2.0

import { isAdBlockingLevel, type AdBlockingLevel } from "../api/types";
import type { AppErrorCode, AppSnapshot } from "./state";
import { isLanguagePreference, type LanguagePreference } from "./language";
import { isLocationId } from "./location-preferences";
import { validateSiteExclusionPolicy, type SiteExclusion } from "./site-exclusions";

type ExtensionCommand =
  | {
      type: "update_site_exclusions";
      expectedUserId?: string | null;
      expectedRevision: number;
      enabled: boolean;
      entries: SiteExclusion[];
    }
  | { type: "retry_site_exclusions"; expectedUserId?: string | null }
  | { type: "get_snapshot" }
  | { type: "refresh_network" }
  | { type: "select_automatic_location" }
  | { type: "set_location_favorite"; locationId: string; favorite: boolean }
  | { type: "set_language_preference"; preference: LanguagePreference }
  | { type: "web_login"; disconnectFirst: boolean }
  | { type: "cancel_web_login" }
  | { type: "select_location"; locationId: string }
  | { type: "connect"; locationId: string; automatic?: boolean }
  | { type: "change_location"; locationId: string }
  | { type: "disconnect" }
  | { type: "retry_connection" }
  | {
      type: "update_security_preferences";
      killSwitchEnabled: boolean;
      webRtcProtectionEnabled: boolean;
    }
  | { type: "logout" }
  | { type: "resend_verification" }
  | { type: "refresh_account" }
  | { type: "refresh_locations" }
  | { type: "refresh_devices" }
  | { type: "refresh_ad_blocking" }
  | { type: "set_ad_blocking"; enabled: boolean }
  | { type: "set_ad_blocking_level"; level: AdBlockingLevel }
  | { type: "delete_device"; deviceId: string }
  | { type: "reset_device_identity" };

/** The view that requested a mutation must still belong to this worker and account.
 * The worker replies to legacy messages without a context with a fresh view. */
export type ExtensionRequest = ExtensionCommand & { accountContext?: string };

export function requiresAccountContext(type: ExtensionCommand["type"]): boolean {
  switch (type) {
    case "logout":
    case "resend_verification":
    case "set_ad_blocking":
    case "set_ad_blocking_level":
    case "delete_device":
    case "reset_device_identity":
    case "set_location_favorite":
    case "select_location":
    case "select_automatic_location":
    case "change_location":
    case "connect":
      return true;
    default:
      return false;
  }
}

export interface CommandResult {
  ok: boolean;
  commandError?: AppErrorCode;
  commandRetryAfterSeconds?: number;
  superseded?: boolean;
}

export interface ExtensionResponse extends CommandResult {
  snapshot: AppSnapshot;
}

export interface StateChangedMessage {
  type: "state_changed";
  snapshot: AppSnapshot;
}

export function isExtensionRequest(value: unknown): value is ExtensionRequest {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  const candidate = value as Record<string, unknown>;
  const type = candidate.type;
  if (typeof type !== "string") return false;
  return hasValidRequestContext(type, candidate) && hasValidCommandPayload(type, candidate);
}

function hasValidRequestContext(type: string, candidate: Record<string, unknown>): boolean {
  if (
    "accountContext" in candidate &&
    (typeof candidate.accountContext !== "string" ||
      !candidate.accountContext.length ||
      candidate.accountContext.length > 200)
  )
    return false;
  if (
    (type === "update_site_exclusions" || type === "retry_site_exclusions") &&
    candidate.expectedUserId != null &&
    typeof candidate.expectedUserId !== "string"
  )
    return false;
  return true;
}

function hasValidCommandPayload(type: string, candidate: Record<string, unknown>): boolean {
  if (type === "update_site_exclusions") {
    return validateSiteExclusionPolicy({
      revision: candidate.expectedRevision,
      enabled: candidate.enabled,
      entries: candidate.entries,
    });
  }
  if (type === "set_location_favorite") {
    return isLocationId(candidate.locationId) && typeof candidate.favorite === "boolean";
  }
  if (type === "set_language_preference") return isLanguagePreference(candidate.preference);
  if (type === "update_security_preferences") {
    return (
      typeof candidate.killSwitchEnabled === "boolean" &&
      typeof candidate.webRtcProtectionEnabled === "boolean"
    );
  }
  if (type === "web_login") return hasValidWebLoginPayload(candidate);
  if (type === "connect" || type === "change_location" || type === "select_location") {
    return hasValidLocationTarget(type, candidate);
  }
  if (type === "set_ad_blocking" || type === "set_ad_blocking_level")
    return hasValidAdBlockingPayload(type, candidate);
  if (type === "delete_device") {
    return typeof candidate.deviceId === "string" && candidate.deviceId.length > 0;
  }
  return [
    "retry_site_exclusions",
    "get_snapshot",
    "cancel_web_login",
    "refresh_network",
    "select_automatic_location",
    "retry_connection",
    "disconnect",
    "logout",
    "resend_verification",
    "refresh_account",
    "refresh_locations",
    "refresh_devices",
    "refresh_ad_blocking",
    "reset_device_identity",
  ].includes(type);
}

function hasValidWebLoginPayload(candidate: Record<string, unknown>): boolean {
  return (
    typeof candidate.disconnectFirst === "boolean" &&
    Object.keys(candidate).every((key) => key === "type" || key === "disconnectFirst")
  );
}

function hasValidLocationTarget(
  type: "connect" | "change_location" | "select_location",
  candidate: Record<string, unknown>,
): boolean {
  return (
    isLocationId(candidate.locationId) &&
    (type !== "connect" || !("automatic" in candidate) || typeof candidate.automatic === "boolean")
  );
}

function hasValidAdBlockingPayload(
  type: "set_ad_blocking" | "set_ad_blocking_level",
  candidate: Record<string, unknown>,
): boolean {
  if (type === "set_ad_blocking")
    return (
      typeof candidate.enabled === "boolean" &&
      Object.keys(candidate).every(
        (key) => key === "type" || key === "enabled" || key === "accountContext",
      )
    );
  return (
    isAdBlockingLevel(candidate.level) &&
    Object.keys(candidate).every(
      (key) => key === "type" || key === "level" || key === "accountContext",
    )
  );
}
