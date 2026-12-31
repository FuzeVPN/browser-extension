// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import { resolveLanguage, type Language } from "../../core/shared/language";
import type { ExtensionRequest, ExtensionResponse } from "../../core/shared/messages";
import type { AppErrorCode, AppSnapshot, MachineState } from "../../core/shared/state";
import type { PopupSnapshot } from "./snapshot";
import { errorKey } from "./recovery";
import {
  abandonedMessage,
  followsConnection,
  isSettled,
  type AbandonedCommand,
  type CommandType,
} from "./abandoned-command";
import { elements } from "./elements";

// What the parts of the popup share. They read these variables here; a module which imports
// one cannot assign it, so that every change goes through a function below.

export interface PopupResponse extends ExtensionResponse {
  snapshot: PopupSnapshot;
  stale?: boolean;
  transportFailed?: boolean;
  /** The reply was lost, but the published state shows the command took effect. */
  effectConfirmed?: boolean;
}

// An in-flight request marker holds an opaque token: only the request that stored it may
// release it, and renderSnapshot() releases every marker when the account or worker changes.
export type PendingRequest = false | object;

export let snapshot: PopupSnapshot | null = null;
export let communicationFailed = false;
// A command of the user which was given up: the banner says so until it is asked again.
export let abandoned: AbandonedCommand | null = null;
const firefoxPopup = location.protocol === "moz-extension:";
export let accountEpoch = 0;
export let locale: Language = resolveLanguage("auto", extensionApi.i18n.getUILanguage());
let translate: (key: string, substitutions?: string[]) => string = (key, substitutions) =>
  extensionApi.i18n.getMessage(key, substitutions) || key;
export let countryNames = new Intl.DisplayNames([locale], { type: "region" });
export let dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });

export function message(key: string, substitutions?: string[]): string {
  return translate(key, substitutions);
}

export function errorMessage(code: AppErrorCode, retryAfter: number | null): string {
  if (code === "verification_email_cooldown" && retryAfter)
    return message("errorVerificationCooldown", [String(retryAfter)]);
  const key = errorKey(code, snapshot, firefoxPopup);
  const translated = message(key);
  return translated && translated !== key ? translated : message("error_unknown_error");
}

export function isBusy(status: MachineState): boolean {
  return status === "connecting" || status === "refreshing" || status === "disconnecting";
}

export function isolatedText(value: string, direction: "auto" | "ltr" = "auto"): HTMLElement {
  const node = document.createElement("bdi");
  node.dir = direction;
  node.textContent = value;
  return node;
}

/**
 * What to say of the command which was given up, or nothing while a state under way may
 * still show what it asked for. `types` limits it to the commands of one dialog.
 */
export function abandonedNotice(
  next: AppSnapshot,
  types?: readonly CommandType[],
  readingAdBlocking = false,
): string {
  if (abandoned && isSettled(abandoned, next)) abandoned = null;
  if (
    !abandoned ||
    communicationFailed ||
    (isBusy(next.status) && followsConnection(abandoned.type)) ||
    (next.webLoginPending && abandoned.type === "web_login") ||
    // The service is asked again what it holds before anything is said of this choice.
    ((abandoned.type === "set_ad_blocking" || abandoned.type === "set_ad_blocking_level") &&
      readingAdBlocking) ||
    (types && !types.includes(abandoned.type))
  )
    return "";
  return message(abandonedMessage(abandoned, next));
}

/** Where the keyboard goes on from in the view which is shown. */
export function standingControl(): HTMLElement {
  if (!elements.recoveryPanel.classList.contains("hidden"))
    return elements.retryButton.disabled ? elements.recoveryStatus : elements.retryButton;
  // The main button may by then disconnect what the key just pressed has connected: the
  // status takes the focus, and pressing the key again does nothing.
  return elements.mainView.classList.contains("hidden")
    ? elements.loginButton
    : elements.statusLabel;
}

export function setSnapshot(next: PopupSnapshot): void {
  snapshot = next;
}

export function setCommunicationFailed(failed: boolean): void {
  communicationFailed = failed;
}

/** A reply still owed to the previous account no longer concerns the one which is shown. */
export function startAccount(): void {
  ++accountEpoch;
}

export function setLanguage(language: Language, selected: typeof translate): void {
  locale = language;
  translate = selected;
  countryNames = new Intl.DisplayNames([locale], { type: "region" });
  dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
}

export function setAbandoned(command: AbandonedCommand | null): void {
  abandoned = command;
}

/** What a part asks of popup.ts, which it cannot import without a cycle. */
interface PopupCommands {
  request(
    command: ExtensionRequest,
    replied?: () => void,
    resending?: () => void,
  ): Promise<PopupResponse>;
  renderSnapshot(next: PopupSnapshot): boolean;
}

let commands: PopupCommands;

export function providePopupCommands(provided: PopupCommands): void {
  commands = provided;
}

export const request: PopupCommands["request"] = (...values) => commands.request(...values);
export const renderSnapshot: PopupCommands["renderSnapshot"] = (next) =>
  commands.renderSnapshot(next);
