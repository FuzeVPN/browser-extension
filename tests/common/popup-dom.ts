// SPDX-License-Identifier: MPL-2.0

import { AD_BLOCKING_LEVELS } from "../../src/core/api/types";
import { requiresAccountContext } from "../../src/core/shared/messages";
import { MAX_SITE_EXCLUSIONS } from "../../src/core/shared/site-exclusions";
import * as abandonedCommands from "../../src/ui/popup/abandoned-command";
import { deviceIsHeld } from "../../src/ui/popup/device-display";
import { formatCount, setContent, setText } from "../../src/ui/popup/dom";
import * as recovery from "../../src/ui/popup/recovery";
import * as replies from "../../src/ui/popup/reply";

// The VM fixtures run the functions of the popup without its startup. These lists name the
// ones a suite needs for real, even when its context holds a stand-in of the same name.
export const popupRequestFunctions = [
  "request",
  "beginPopupRequest",
  "readPopupResponse",
  "acceptPopupResponse",
  "reconcileLostReply",
  "render",
  "renderSnapshot",
  "releasePendingRequests",
  "resetAccountView",
  "confirmSnapshot",
  "loadSnapshotLanguage",
  "isBusy",
  "connectionRequestState",
];

export const popupDeletionFunctions = [
  "deleteDevice",
  "deviceRowNames",
  "restoreDeviceFocus",
  "sendDeviceDeletion",
];

export const popupEventFunctions = [
  "bindEvents",
  "bindDiagnosticEvents",
  "bindAppearanceEvents",
  "bindConnectionEvents",
  "bindLocationEvents",
  "bindAdBlockingEvents",
  "bindRecoveryEvents",
  "bindExclusionEvents",
  "bindAccountEvents",
  "bindDeviceEvents",
];

/**
 * The writers of the popup, for the tests which run its functions against stand-ins of
 * its elements. Texts and children go through the real writers. The stand-ins have no
 * document and no keyboard focus: a control is disabled there as a plain property, and
 * the focus which a disabled control gets back is tested with the writer itself.
 */
export const popupDom = {
  initialAccountRefreshDue: false,
  initialReadPending: false,
  ...abandonedCommands,
  ...recovery,
  abandoned: null,
  commandsSent: 0,
  lastCommands: {},
  timedOutCommand: null,
  firefoxPopup: false,
  verificationWait: "none",
  securityPreferencesWanted: null,
  stopRequestPending: false,
  stopTimer: undefined,
  stopSlow: false,
  STOP_SLOW_MS: 4_000,
  deviceIsHeld,
  ...replies,
  requiresAccountContext,
  locationFavoriteFailure: null,
  performance: { now: () => globalThis.performance.now() },
  locationDialogEpoch: 0,
  queueMicrotask,
  MAX_SITE_EXCLUSIONS,
  AD_BLOCKING_LEVELS,
  formatCount,
  setText,
  setContent,
  // Suites with no settings panel omit its reset. The communication suite loads the
  // production declaration into the VM and exercises it with the real click handlers.
  resetAccountSettings() {},
  // As above, for the suites which have no level of the ad blocker to choose.
  levelOption: () => ({ addEventListener() {} }),
  // As above, for the suites which render no banner.
  abandonedNotice: () => "",
  // The stand-ins have no layout: the focus follows a control in the suites which have one.
  keepFocus() {},
  offerFocus() {},
  setDisabled(control: { disabled: boolean }, disabled: boolean): void {
    control.disabled = disabled;
  },
};
