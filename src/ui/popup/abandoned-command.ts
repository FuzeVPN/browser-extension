// SPDX-License-Identifier: MPL-2.0

import type { ExtensionRequest } from "../../core/shared/messages";
import type { AppSnapshot } from "../../core/shared/state";

export type CommandType = ExtensionRequest["type"];

/** A command of the user which ended without being carried out or refused for a cause. */
export interface AbandonedCommand {
  type: CommandType;
  /** The account which asked, or null when nobody was signed in. */
  owner: string | null;
  /** The view it was sent from was replaced: the worker never started it. */
  viewReplaced: boolean;
  /** Whether a state holds what the command asked for, however that came about. */
  fulfilled(next: AppSnapshot): boolean;
}

const CONNECTION: readonly CommandType[] = ["connect", "retry_connection", "disconnect"];
const LOCATION: readonly CommandType[] = [
  "change_location",
  "select_location",
  "select_automatic_location",
];
/** The commands sent from the dialog of the locations, which hides the banner while it is open. */
export const LOCATION_DIALOG_COMMANDS: readonly CommandType[] = [
  ...LOCATION,
  "set_location_favorite",
];
const CONNECTION_ANSWERS: readonly CommandType[] = [...CONNECTION, ...LOCATION, "logout"];
const LOCATION_ANSWERS: readonly CommandType[] = [...LOCATION, "logout"];

/**
 * The commands whose abandonment is announced, each with the newer commands which make
 * that pointless: whoever has just disconnected knows that the connection was given up.
 * A disconnection keeps the location which was being changed to. Where it could not, that
 * is announced all the same, because the next connection returns to the previous one. Any
 * other command says itself how it ended.
 */
const ANSWERED_BY: Partial<Record<CommandType, readonly CommandType[]>> = {
  connect: CONNECTION_ANSWERS,
  retry_connection: CONNECTION_ANSWERS,
  disconnect: CONNECTION_ANSWERS,
  change_location: LOCATION_ANSWERS,
  select_location: LOCATION_ANSWERS,
  select_automatic_location: LOCATION_ANSWERS,
  update_security_preferences: ["update_security_preferences"],
  web_login: ["web_login", "cancel_web_login"],
  logout: ["logout"],
  resend_verification: ["resend_verification"],
  set_ad_blocking: ["set_ad_blocking"],
  set_ad_blocking_level: ["set_ad_blocking_level"],
  // Each names its own device or location: another one does not answer for it.
  delete_device: [],
  set_location_favorite: [],
};

export function isAnnounced(type: CommandType): boolean {
  return ANSWERED_BY[type] !== undefined;
}

/** `sent` holds the rank of the last command sent of each type. */
export function isAnswered(
  type: CommandType,
  rank: number,
  sent: Readonly<Partial<Record<CommandType, number>>>,
): boolean {
  return ANSWERED_BY[type]?.some((newer) => (sent[newer] ?? 0) > rank) ?? true;
}

/** Whether the state of the connection, while it changes, may still show what was asked for. */
export function followsConnection(type: CommandType): boolean {
  return (
    CONNECTION.includes(type) ||
    LOCATION.includes(type) ||
    type === "update_security_preferences" ||
    type === "web_login"
  );
}

export function abandonedCommand(
  command: ExtensionRequest,
  owner: string | null,
  viewReplaced: boolean,
): AbandonedCommand {
  return {
    type: command.type,
    owner,
    viewReplaced,
    fulfilled: (next) => holds(command, next),
  };
}

/**
 * What `type` puts an end to in the state it is sent from. A popup opened again did not
 * send the sign-in or the location change under way: only the command which ends it can
 * tell that it ended.
 */
export function interruptedCommand(
  type: CommandType,
  current: AppSnapshot,
): AbandonedCommand | null {
  if (type !== "disconnect" && type !== "update_security_preferences") return null;
  const owner = current.profile?.userId ?? null;
  if (current.webLoginPending)
    return { type: "web_login", owner, viewReplaced: false, fulfilled: () => false };
  if (owner === null || current.status !== "connecting" || !current.protected) return null;
  const { selectedLocationId, locationPreferences } = current;
  return {
    type: "change_location",
    owner,
    viewReplaced: false,
    fulfilled: (next) =>
      next.selectedLocationId !== selectedLocationId ||
      next.locationPreferences.automatic !== locationPreferences.automatic,
  };
}

/** Whether nothing is left to say: the state holds the outcome, or belongs to someone else. */
export function isSettled(abandoned: AbandonedCommand, next: AppSnapshot): boolean {
  return (next.profile?.userId ?? null) !== abandoned.owner || abandoned.fulfilled(next);
}

/** The text which tells what became of the command. */
export function abandonedMessage(abandoned: AbandonedCommand, next: AppSnapshot): string {
  if (abandoned.type === "web_login") return "error_web_login_cancelled";
  if (LOCATION.includes(abandoned.type) && next.selectedLocationId) return "previousLocationKept";
  return abandoned.viewReplaced ? "error_not_found" : "commandInterrupted";
}

function holds(command: ExtensionRequest, next: AppSnapshot): boolean {
  const preferences = next.locationPreferences;
  switch (command.type) {
    case "connect":
      return connectionStarted(next);
    case "retry_connection":
    case "resend_verification":
      return next.protected;
    case "disconnect":
      return fullyDisconnected(next);
    case "change_location":
    case "select_location":
      return (
        !preferences.automatic &&
        !next.selectedLocationProvisional &&
        next.selectedLocationId === command.locationId
      );
    case "select_automatic_location":
      return preferences.automatic;
    case "set_location_favorite":
      return (
        [...preferences.favoriteIds, ...(preferences.unavailableFavoriteIds ?? [])].includes(
          command.locationId,
        ) === command.favorite
      );
    case "update_security_preferences":
      return (
        !next.securityPreferencesUnread &&
        next.securityPreferences.killSwitchEnabled === command.killSwitchEnabled &&
        next.securityPreferences.webRtcProtectionEnabled === command.webRtcProtectionEnabled
      );
    case "set_ad_blocking":
      return next.adBlocking?.enabled === command.enabled;
    case "set_ad_blocking_level":
      return next.adBlocking?.level === command.level;
    case "delete_device":
      return deviceDeletionConfirmed(command, next);
    default:
      return false;
  }
}

function connectionStarted(next: AppSnapshot): boolean {
  return next.protected || next.protectionRequested || next.status === "connecting";
}

function fullyDisconnected(next: AppSnapshot): boolean {
  return !next.protected && !next.protectionRequested && !next.trafficBlocked;
}

function deviceDeletionConfirmed(
  command: Extract<ExtensionRequest, { type: "delete_device" }>,
  next: AppSnapshot,
): boolean {
  return (
    next.deviceLimit !== null &&
    !next.deviceListIncomplete &&
    !next.devices.some(({ deviceId }) => deviceId === command.deviceId)
  );
}
