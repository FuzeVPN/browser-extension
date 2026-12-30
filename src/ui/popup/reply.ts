// SPDX-License-Identifier: MPL-2.0

import { API_TIMEOUT_MS } from "../../core/shared/config";
import type { ExtensionRequest } from "../../core/shared/messages";
import type { AppSnapshot } from "../../core/shared/state";

export class PopupReplyTimeout extends Error {}

type CommandType = ExtensionRequest["type"];

/** Starting one of these commands supersedes any older connection intent. */
export const CONNECTION_CHANGES: readonly CommandType[] = [
  "web_login",
  "logout",
  "connect",
  "disconnect",
  "change_location",
  "select_location",
  "select_automatic_location",
  "retry_connection",
  "reset_device_identity",
  "delete_device",
  "update_security_preferences",
  "update_site_exclusions",
  "retry_site_exclusions",
];

/** A new settled publication answers a read. These list and preference controls
 * also report any remaining failure themselves, without a global warning. */
export const NEWER_STATE_SUFFICES: readonly CommandType[] = [
  "get_snapshot",
  "refresh_devices",
  "refresh_ad_blocking",
  "refresh_locations",
  "set_location_favorite",
  "set_language_preference",
];

/** Other commands have their own feedback which a global timeout could outlive. */
export const TIMEOUT_NOTICE: readonly CommandType[] = [
  "refresh_account",
  "resend_verification",
  "update_security_preferences",
  "web_login",
  "cancel_web_login",
  "connect",
  "disconnect",
  "retry_connection",
  "logout",
];

function replyDeadline(type: ExtensionRequest["type"]): number {
  switch (type) {
    case "get_snapshot":
    case "refresh_network":
    case "set_language_preference":
    case "cancel_web_login":
      return 10_000;
    case "web_login":
      // Interactive authorization lasts up to five minutes before finalization.
      return 6 * 60_000;
    case "refresh_ad_blocking":
    case "refresh_devices":
    case "refresh_locations":
    case "resend_verification":
      return 2 * API_TIMEOUT_MS;
    default:
      // Account refresh and changes of protection can involve several API calls.
      return 3 * API_TIMEOUT_MS;
  }
}

/** Only bound the popup's wait. The worker may still finish the command and publish it. */
export async function awaitPopupReply(
  type: ExtensionRequest["type"],
  reply: Promise<unknown>,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reply,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PopupReplyTimeout()), replyDeadline(type));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function confirmedLocationState(
  next: AppSnapshot,
  command: Extract<
    ExtensionRequest,
    {
      type:
        | "connect"
        | "change_location"
        | "retry_connection"
        | "select_location"
        | "select_automatic_location";
    }
  >,
): string | null {
  switch (command.type) {
    case "connect":
    case "change_location":
      return confirmedConnectionTarget(next, command);
    case "retry_connection":
      return next.protected && next.protectionRequested && next.activeLocationId !== null
        ? next.activeLocationId
        : null;
    case "select_location":
      return confirmedManualSelection(next, command);
    case "select_automatic_location":
      return confirmedAutomaticSelection(next);
  }
}

function confirmedConnectionTarget(
  next: AppSnapshot,
  command: Extract<ExtensionRequest, { type: "connect" | "change_location" }>,
): string | null {
  // The recommendation can change before or after automatic connection.
  // Only the confirmed selection and active server describe the result.
  // An explicit change always requests manual mode, even for the current server.
  const automatic = command.type === "connect" && command.automatic === true;
  const target = automatic ? next.selectedLocationId : command.locationId;
  return next.protected &&
    next.protectionRequested &&
    !next.locationPreferences.unavailable &&
    next.locationPreferences.automatic === automatic &&
    next.selectedLocationId === target &&
    next.activeLocationId === target
    ? target
    : null;
}

function confirmedManualSelection(
  next: AppSnapshot,
  command: Extract<ExtensionRequest, { type: "select_location" }>,
): string | null {
  return !next.locationPreferences.unavailable &&
    !next.locationPreferences.automatic &&
    !next.selectedLocationProvisional &&
    next.selectedLocationId === command.locationId &&
    (!next.protectionRequested || (next.protected && next.activeLocationId === command.locationId))
    ? command.locationId
    : null;
}

function confirmedAutomaticSelection(next: AppSnapshot): string | null {
  return !next.locationPreferences.unavailable &&
    next.locationPreferences.automatic &&
    (!next.protectionRequested ||
      (next.protected && next.activeLocationId === next.selectedLocationId))
    ? JSON.stringify([true, next.selectedLocationId])
    : null;
}

export function confirmedPreferenceState(
  next: AppSnapshot,
  command: Extract<
    ExtensionRequest,
    {
      type:
        | "set_ad_blocking"
        | "set_ad_blocking_level"
        | "update_security_preferences"
        | "update_site_exclusions"
        | "retry_site_exclusions";
    }
  >,
): string | null {
  switch (command.type) {
    case "set_ad_blocking":
      return next.adBlocking?.enabled === command.enabled ? String(command.enabled) : null;
    case "set_ad_blocking_level":
      return next.adBlocking?.level === command.level ? command.level : null;
    case "update_security_preferences":
      return next.securityPreferences.killSwitchEnabled === command.killSwitchEnabled &&
        next.securityPreferences.webRtcProtectionEnabled === command.webRtcProtectionEnabled
        ? JSON.stringify(next.securityPreferences)
        : null;
    case "update_site_exclusions":
    case "retry_site_exclusions": {
      const { saved, applied, pending, error } = next.siteExclusions;
      if (pending || error || JSON.stringify(saved) !== JSON.stringify(applied)) return null;
      if (
        command.type === "update_site_exclusions" &&
        (saved.revision <= command.expectedRevision ||
          saved.enabled !== command.enabled ||
          JSON.stringify(saved.entries) !== JSON.stringify(command.entries))
      )
        return null;
      return JSON.stringify(applied);
    }
  }
}
