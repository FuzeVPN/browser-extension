// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import { browserDeviceName, detectBrowserEnvironment } from "../../core/shared/browser-environment";
import {
  LANGUAGE_NAMES,
  resolveLanguage,
  isLanguagePreference,
  languageDirection,
  type Language,
  type LanguagePreference,
} from "../../core/shared/language";
import { Translator } from "../../core/shared/translator";
import { configureLegalLinks } from "../../core/shared/legal-links";
import {
  AD_BLOCKING_LEVELS,
  type AdBlockingChange,
  type AdBlockingLevel,
  type Device,
  type Location,
} from "../../core/api/types";
import { SITE_URLS } from "../../core/shared/config";
import {
  requiresAccountContext,
  type ExtensionRequest,
  type ExtensionResponse,
  type StateChangedMessage,
} from "../../core/shared/messages";
import {
  EMPTY_SNAPSHOT,
  type AppErrorCode,
  type AppSnapshot,
  type MachineState,
} from "../../core/shared/state";
import { countryLabel } from "./country-label";
import { buildLocationGroups, chooseGroupLocation } from "./location-groups";
import { deviceDisplayName, deviceIsHeld, deviceKindMessageKey } from "./device-display";
import { deviceAccessibleName, deviceDisplayNames } from "./device-accessible-name";
import { displayedLocation, locationDisplayNames, missingLocationMessage } from "./location-state";
import { matchesLocationSearch, normalizeLocationSearch } from "./location-search";
import { countryFlagPath } from "../../core/shared/country-flags";
import { NETWORK_OBSERVATION_POLL_MS, networkRouteKey } from "../../core/shared/network";
import {
  MAX_SITE_EXCLUSIONS,
  normalizeSiteExclusion,
  type SiteExclusion,
} from "../../core/shared/site-exclusions";
import { PopupSnapshotOrder, popupSnapshot, type PopupSnapshot } from "./snapshot";
import {
  awaitPopupReply,
  confirmedLocationState,
  confirmedPreferenceState,
  CONNECTION_CHANGES,
  NEWER_STATE_SUFFICES,
  PopupReplyTimeout,
  TIMEOUT_NOTICE,
} from "./reply";
import { exclusionRefusal, exclusionRetry, type ExclusionIntent } from "./exclusion-retry";
import { appliesExclusions, errorKey, exclusionsUnread, recoveryAction } from "./recovery";
import {
  abandonedCommand,
  abandonedMessage,
  followsConnection,
  interruptedCommand,
  isAnnounced,
  isAnswered,
  isSettled,
  LOCATION_DIALOG_COMMANDS,
  type AbandonedCommand,
  type CommandType,
} from "./abandoned-command";
import { focusNeighbour, focusScrollOffset } from "./list-focus";
import { formatCount, offerFocus, replaceFocus, setContent, setDisabled, setText } from "./dom";
import { keepPopupFitted } from "./fit";
import { DiagnosticConnection, diagnosticErrorKey } from "../diagnostics-page/client";
import { requestDiagnosticsConsent } from "../../core/shared/data-consent";
import {
  isThemePreference,
  readThemePreference,
  resolveTheme,
  toggledTheme,
  writeThemePreference,
  type ThemePreference,
} from "./theme";

interface PopupResponse extends ExtensionResponse {
  snapshot: PopupSnapshot;
  stale?: boolean;
  transportFailed?: boolean;
  /** The reply was lost, but the published state shows the command took effect. */
  effectConfirmed?: boolean;
}

// An in-flight request marker holds an opaque token: only the request that stored it may
// release it, and renderSnapshot() releases every marker when the account or worker changes.
type PendingRequest = false | object;

/**
 * How long the popup waits for its first state before it shows that it is waiting.
 * The background usually answers within a few hundred milliseconds, start-up included.
 */
const BOOT_REVEAL_MS = 1_500;
/** A background which has said nothing after this long is reported as not answering. */
const BOOT_FAILURE_MS = 10_000;
/** How long a stop goes on before the popup says that the browser is slow to respond. */
const STOP_SLOW_MS = 4_000;
const LEVEL_NAMES: Readonly<Record<AdBlockingLevel, string>> = {
  light: "adBlockerLight",
  medium: "adBlockerMedium",
  hard: "adBlockerHard",
};

// Apply the saved theme before the popup renders anything.
const systemDarkTheme = matchMedia("(prefers-color-scheme: dark)");
let themePreference = readThemePreference();
document.documentElement.dataset.theme = resolveTheme(themePreference, systemDarkTheme.matches);

const elements = {
  languageSelect: element<HTMLSelectElement>("languageSelect"),
  themeSystemOption: element<HTMLInputElement>("themeSystemOption"),
  themeLightOption: element<HTMLInputElement>("themeLightOption"),
  themeDarkOption: element<HTMLInputElement>("themeDarkOption"),
  themeToggleButton: element<HTMLButtonElement>("themeToggleButton"),
  languageError: element<HTMLElement>("languageError"),
  loginView: element<HTMLElement>("loginView"),
  mainView: element<HTMLElement>("mainView"),
  loginForm: element<HTMLFormElement>("loginForm"),
  loginButton: element<HTMLButtonElement>("loginButton"),
  webLoginButtonLabel: element<HTMLElement>("webLoginButtonLabel"),
  webLoginHelp: element<HTMLElement>("webLoginHelp"),
  webLoginStatus: element<HTMLElement>("webLoginStatus"),
  webLoginCancelButton: element<HTMLButtonElement>("webLoginCancelButton"),
  settingsButton: element<HTMLButtonElement>("settingsButton"),
  settingsPanel: element<HTMLDialogElement>("settingsPanel"),
  closeSettingsButton: element<HTMLButtonElement>("closeSettingsButton"),
  diagnosticsLink: element<HTMLAnchorElement>("diagnosticsLink"),
  diagnosticsAuto: element<HTMLInputElement>("diagnosticsAuto"),
  diagnosticsError: element<HTMLElement>("diagnosticsError"),
  diagnosticsAccountRequired: element<HTMLElement>("diagnosticsAccountRequired"),
  accountSettings: element<HTMLElement>("accountSettings"),
  accountEmail: element<HTMLElement>("accountEmail"),
  protectButton: element<HTMLButtonElement>("protectButton"),
  changeLocationButton: element<HTMLButtonElement>("changeLocationButton"),
  statusCard: element<HTMLElement>("statusCard"),
  statusOrb: element<HTMLElement>("statusOrb"),
  statusLabel: element<HTMLElement>("statusLabel"),
  statusDetail: element<HTMLElement>("statusDetail"),
  locationCard: element<HTMLElement>("locationCard"),
  locationName: element<HTMLElement>("locationName"),
  publicIp: element<HTMLElement>("publicIp"),
  subscriptionStatus: element<HTMLElement>("subscriptionStatus"),
  subscriptionExpiry: element<HTMLElement>("subscriptionExpiry"),
  refreshSubscriptionButton: element<HTMLButtonElement>("refreshSubscriptionButton"),
  errorBanner: element<HTMLElement>("errorBanner"),
  errorMessage: element<HTMLElement>("errorMessage"),
  retryUncertainConnectionButton: element<HTMLButtonElement>("retryUncertainConnectionButton"),
  loginErrorBanner: element<HTMLElement>("loginErrorBanner"),
  loginErrorMessage: element<HTMLElement>("loginErrorMessage"),
  logoutResult: element<HTMLElement>("logoutResult"),
  logoutApiStatus: element<HTMLElement>("logoutApiStatus"),
  logoutProxyStatus: element<HTMLElement>("logoutProxyStatus"),
  logoutUnconfirmedHelp: element<HTMLElement>("logoutUnconfirmedHelp"),
  resendButton: element<HTMLButtonElement>("resendButton"),
  verificationPanel: element<HTMLElement>("verificationPanel"),
  verificationStatus: element<HTMLElement>("verificationStatus"),
  verificationAnnouncement: element<HTMLElement>("verificationAnnouncement"),
  errorManageDevicesButton: element<HTMLButtonElement>("errorManageDevicesButton"),
  logoutButton: element<HTMLButtonElement>("logoutButton"),
  locationDialog: element<HTMLDialogElement>("locationDialog"),
  locationList: element<HTMLElement>("locationList"),
  locationSearch: element<HTMLInputElement>("locationSearch"),
  allLocationsFilter: element<HTMLButtonElement>("allLocationsFilter"),
  favoriteLocationsFilter: element<HTMLButtonElement>("favoriteLocationsFilter"),
  recentLocationsFilter: element<HTMLButtonElement>("recentLocationsFilter"),
  automaticLocationButton: element<HTMLButtonElement>("automaticLocationButton"),
  locationEmpty: element<HTMLElement>("locationEmpty"),
  locationHierarchyHelp: element<HTMLElement>("locationHierarchyHelp"),
  locationLoadStatus: element<HTMLElement>("locationLoadStatus"),
  refreshLocationsButton: element<HTMLButtonElement>("refreshLocationsButton"),
  locationPreferenceError: element<HTMLElement>("locationPreferenceError"),
  closeLocationButton: element<HTMLButtonElement>("closeLocationButton"),
  dashboardLink: element<HTMLAnchorElement>("dashboardLink"),
  manageDevicesButton: element<HTMLButtonElement>("manageDevicesButton"),
  devicesDialog: element<HTMLDialogElement>("devicesDialog"),
  closeDevicesButton: element<HTMLButtonElement>("closeDevicesButton"),
  refreshDevicesButton: element<HTMLButtonElement>("refreshDevicesButton"),
  deviceCount: element<HTMLElement>("deviceCount"),
  deviceList: element<HTMLElement>("deviceList"),
  devicesError: element<HTMLElement>("devicesError"),
  confirmationDialog: element<HTMLDialogElement>("confirmationDialog"),
  confirmationTitle: element<HTMLElement>("confirmationTitle"),
  confirmationMessage: element<HTMLElement>("confirmationMessage"),
  confirmationCancelButton: element<HTMLButtonElement>("confirmationCancelButton"),
  confirmationAcceptButton: element<HTMLButtonElement>("confirmationAcceptButton"),
  recoveryPanel: element<HTMLElement>("recoveryPanel"),
  recoveryStatus: element<HTMLElement>("recoveryStatus"),
  recoveryHelp: element<HTMLElement>("recoveryHelp"),
  recoveryWhy: element<HTMLDetailsElement>("recoveryWhy"),
  retryButton: element<HTMLButtonElement>("retryButton"),
  recoveryDisconnectButton: element<HTMLButtonElement>("recoveryDisconnectButton"),
  adBlockingRow: element<HTMLElement>("adBlockingRow"),
  adBlockingEnabled: element<HTMLInputElement>("adBlockingEnabled"),
  adBlockingNote: element<HTMLElement>("adBlockingNote"),
  adBlockingLevelRow: element<HTMLElement>("adBlockingLevelRow"),
  adBlockingLevelButton: element<HTMLButtonElement>("adBlockingLevelButton"),
  adBlockingLevelValue: element<HTMLElement>("adBlockingLevelValue"),
  adBlockingLevelDialog: element<HTMLDialogElement>("adBlockingLevelDialog"),
  closeAdBlockingLevelButton: element<HTMLButtonElement>("closeAdBlockingLevelButton"),
  adBlockingLevelNote: element<HTMLElement>("adBlockingLevelNote"),
  adBlockingLevelOptions: element<HTMLElement>("adBlockingLevelOptions"),
  adBlockingLightOption: element<HTMLInputElement>("adBlockingLightOption"),
  adBlockingMediumOption: element<HTMLInputElement>("adBlockingMediumOption"),
  adBlockingHardOption: element<HTMLInputElement>("adBlockingHardOption"),
  killSwitchEnabled: element<HTMLInputElement>("killSwitchEnabled"),
  webRtcProtectionEnabled: element<HTMLInputElement>("webRtcProtectionEnabled"),
  securityState: element<HTMLElement>("securityState"),
  settingsError: element<HTMLElement>("settingsError"),
  manageExclusionsButton: element<HTMLButtonElement>("manageExclusionsButton"),
  exclusionsSummary: element<HTMLElement>("exclusionsSummary"),
  exclusionsRecoveryNotice: element<HTMLElement>("exclusionsRecoveryNotice"),
  exclusionsDialog: element<HTMLDialogElement>("exclusionsDialog"),
  exclusionsDialogRecoveryNotice: element<HTMLElement>("exclusionsDialogRecoveryNotice"),
  closeExclusionsButton: element<HTMLButtonElement>("closeExclusionsButton"),
  exclusionsEnabled: element<HTMLInputElement>("exclusionsEnabled"),
  exclusionsState: element<HTMLElement>("exclusionsState"),
  exclusionsError: element<HTMLElement>("exclusionsError"),
  exclusionsErrorMessage: element<HTMLElement>("exclusionsErrorMessage"),
  retryExclusionsButton: element<HTMLButtonElement>("retryExclusionsButton"),
  exclusionForm: element<HTMLFormElement>("exclusionForm"),
  exclusionInput: element<HTMLInputElement>("exclusionInput"),
  exclusionSubdomains: element<HTMLInputElement>("exclusionSubdomains"),
  exclusionPreview: element<HTMLElement>("exclusionPreview"),
  exclusionInputError: element<HTMLElement>("exclusionInputError"),
  addExclusionButton: element<HTMLButtonElement>("addExclusionButton"),
  exclusionsCount: element<HTMLElement>("exclusionsCount"),
  exclusionsEmpty: element<HTMLElement>("exclusionsEmpty"),
  exclusionsList: element<HTMLElement>("exclusionsList"),
};

let snapshot: PopupSnapshot | null = null;
const snapshotOrder = new PopupSnapshotOrder();
let communicationFailed = false;
// Whether the background has ever said which account, if any, is signed in. Until then
// neither the main view nor the invitation to sign in is the right one to show.
let accountKnown = false;
let initialAccountRefreshDue = false;
let initialReadPending = false;
let timedOutCommand: ExtensionRequest | null = null;
// A command of the user which was given up: the banner says so until it is asked again.
let abandoned: AbandonedCommand | null = null;
let commandsSent = 0;
let lastCommands: Readonly<Partial<Record<CommandType, number>>> = {};
const firefoxPopup = location.protocol === "moz-extension:";
let diagnosticsPending = false;
let diagnosticsStateRequest: Promise<unknown> | null = null;
const diagnostics = new DiagnosticConnection(renderDiagnostics);
let loginPending: symbol | null = null;
let accountRefreshPending: PendingRequest = false;
let verificationPending = false;
let verificationRequest = 0;
let verificationSent = false;
let verificationAvailable = false;
let verificationCooldownUntil = 0;
let verificationObservedCooldown: { id: number | undefined; seconds: number | null } | null = null;
let verificationFailure: { code: AppErrorCode; retryAfter: number | null } | null = null;
let verificationTimer: ReturnType<typeof setTimeout> | undefined;
let verificationWait: "none" | "waiting" | "over" = "none";
let devicesRefreshPending: PendingRequest = false;
let adBlockingPending: PendingRequest = false;
// The choice asked for the ad blocker while its request is on its way: its control
// shows it, whatever the states published meanwhile still say.
let adBlockingWanted: AdBlockingChange | null = null;
// The last read or change of the ad blocker failed, and none succeeded since.
let adBlockingFailed = false;
let accountEpoch = 0;
let devicesAction = 0;
interface DeviceFailure {
  transport: boolean;
  code: AppErrorCode;
  retryAfter: number | null;
}
// What the last list refresh reported, or a command whose device left the list.
let devicesFailure: DeviceFailure | null = null;
// A refused deletion belongs to its device: it stays reported while that device is
// listed, whatever other device command starts, succeeds or is refused meanwhile.
const deviceRefusals = new Map<string, DeviceFailure>();
const deviceDeletions = new Set<string>();
let returnToSettingsAfterDevices = false;
let securityPreferencesPending: PendingRequest = false;
// The choice on its way, which its controls show as for the ad blocker.
let securityPreferencesWanted: AppSnapshot["securityPreferences"] | null = null;
let connectionRetryPending: PendingRequest = false;
// The stop asked for here, until the extension answers or shows a stop itself.
let stopRequestPending: PendingRequest = false;
let stopTimer: ReturnType<typeof setTimeout> | undefined;
let stopSlow = false;
let stateReadPending = false;
let observedNetworkRoute: string | null = null;
let locationFilter: "all" | "favorites" | "recent" = "all";
type LocationFailure = AppErrorCode | "save" | "transport";
let locationPreferenceFailure: LocationFailure | null = null;
// Retrying a favorite reveals any unresolved selection failure in this dialog.
let locationFavoriteFailure: LocationFailure | null = null;
let locationsRefreshPending: PendingRequest = false;
let locationsRefreshFailed = false;
let automaticSelectionPending: PendingRequest = false;
let locationSelectionPending = false;
const expandedLocationCountries = new Set<string>();
const expandedLocationCities = new Set<string>();
let locationSelectionRequest = 0;
let locationDialogEpoch = 0;
let returnToSettingsAfterExclusions = false;
let returnToSettingsAfterLevel = false;
let exclusionRequestPending = false;
let exclusionRequestFailed = false;
let exclusionConflict = false;
/** What the worker answered to the change which failed last, when it gave a cause. */
let exclusionCommandError: AppErrorCode | null = null;
let failedExclusionIntent: ExclusionIntent | null = null;
let submittedExclusionDraft: { value: string; includeSubdomains: boolean } | null = null;
const favoriteChanges = new Set<string>();
let locale: Language = resolveLanguage("auto", extensionApi.i18n.getUILanguage());
const translator = new Translator();
let currentBrowserName = "Browser";
let translate: (key: string, substitutions?: string[]) => string = (key, substitutions) =>
  extensionApi.i18n.getMessage(key, substitutions) || key;
let renderSequence = 0;
let confirmedSnapshotSequence = 0;
let connectionRequestIntent = 0;
let languageRequest = 0;
let languagePending = false;
let languageFailed: {
  preference: LanguagePreference;
  after: number;
  key: "languageSaveUnconfirmed" | "languageSaveError";
} | null = null;
let languageCatalogFailed = false;
let loadedLocale: Language | null = null;
let renderedLocations = "";
let renderedDevices = "";
let renderedExclusions = "";
let countryNames = new Intl.DisplayNames([locale], { type: "region" });
let dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });

for (const [value, label] of Object.entries(LANGUAGE_NAMES)) {
  elements.languageSelect.add(new Option(label, value));
}
localizeDocument();
configureLinks();
bindEvents();
// The popup is at most 600px tall: the page tightens itself rather than scroll a few pixels.
const shell = document.querySelector<HTMLElement>(".shell");
if (shell) keepPopupFitted(shell);
// The catalogs load while the background answers, not after.
translator.preload(locale);
// No view is shown until the state says which one. A background which is slow to
// answer is waited for in the open; one which does not answer is reported as such,
// with the way to ask again, and is still listened to.
const bootReveal = setTimeout(() => shell?.setAttribute("data-boot", "waiting"), BOOT_REVEAL_MS);
const bootDeadline = setTimeout(() => {
  if (!accountKnown && !communicationFailed) renderCommunicationFailure();
}, BOOT_FAILURE_MS);
void initializePopup().catch(() => undefined);
refreshDiagnosticsState();
void detectBrowserEnvironment()
  .then((environment) => {
    currentBrowserName = browserDeviceName(environment);
    renderedDevices = "";
    if (snapshot?.profile) renderDevices(snapshot);
  })
  .catch(() => undefined);

// A short-lived popup requests observations; no background polling of browsing activity.
setInterval(pollVisiblePopup, NETWORK_OBSERVATION_POLL_MS);
window.addEventListener("online", () => refreshNetwork());

extensionApi.runtime.onMessage.addListener((message: unknown) => {
  diagnostics.receive(message);
  const stateMessage = message as Partial<StateChangedMessage>;
  if (stateMessage.type === "state_changed") render(stateMessage.snapshot, true);
});

function bindEvents(): void {
  bindDiagnosticEvents();
  bindAppearanceEvents();
  bindConnectionEvents();
  bindLocationEvents();
  bindAdBlockingEvents();
  bindRecoveryEvents();
  bindExclusionEvents();
  bindAccountEvents();
}

function bindDiagnosticEvents(): void {
  elements.diagnosticsAuto.addEventListener("change", () => {
    if (
      diagnosticsPending ||
      !diagnostics.available ||
      !diagnostics.state?.signedIn ||
      diagnostics.state.autoReportingUnavailable
    )
      return;
    const enabled = elements.diagnosticsAuto.checked;
    const epoch = accountEpoch;
    diagnosticsPending = true;
    diagnostics.error = null;
    renderDiagnostics();
    void (async () => {
      const command = { type: "diagnostics_set_auto", enabled } as const;
      if (enabled) {
        await diagnostics.requestWithDataConsent(
          command,
          requestDiagnosticsConsent,
          () => epoch === accountEpoch,
        );
      } else {
        await diagnostics.request(command);
      }
    })().finally(() => {
      diagnosticsPending = false;
      renderDiagnostics();
    });
  });
}

function bindAppearanceEvents(): void {
  elements.languageSelect.addEventListener("change", () => void changeLanguage());
  for (const option of [
    elements.themeSystemOption,
    elements.themeLightOption,
    elements.themeDarkOption,
  ]) {
    option.addEventListener("change", () => {
      if (option.checked && isThemePreference(option.value)) setThemePreference(option.value);
    });
  }
  elements.themeToggleButton.addEventListener("click", () =>
    setThemePreference(toggledTheme(themePreference, systemDarkTheme.matches)),
  );
  systemDarkTheme.addEventListener("change", renderTheme);
}

function bindConnectionEvents(): void {
  elements.loginForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void signInOnWeb();
  });
  // The sign-in window may be hidden or lost: the attempt can be given up from here.
  elements.webLoginCancelButton.addEventListener("click", () => {
    void request({ type: "cancel_web_login" });
  });
  elements.protectButton.addEventListener("click", (event) => {
    if (!snapshot) return;
    // The second click of a double-click finds the button already changed by the
    // first: it would disconnect what that click has just asked to connect.
    if (event.detail > 1) return;
    // The button still offers the stop which was asked for, until its answer comes.
    if (stopRequestPending || canDisconnect(snapshot)) {
      void requestStop();
      return;
    }
    const target = displayedLocation(snapshot);
    if (!target) return;
    void request({
      type: "connect",
      locationId: target.id,
      automatic: snapshot.locationPreferences.automatic,
    });
  });
}

function bindLocationEvents(): void {
  elements.changeLocationButton.addEventListener("click", () => {
    // A failure which arrived after the dialog was closed belongs to no action here.
    locationPreferenceFailure = null;
    locationFavoriteFailure = null;
    elements.locationDialog.showModal();
    ++locationDialogEpoch;
    // The list is built now that it is shown; this is the only way the dialog opens.
    if (snapshot) renderLocations(snapshot);
    elements.locationSearch.focus();
    void refreshLocations();
  });
  elements.refreshLocationsButton.addEventListener("click", () => void refreshLocations());
  elements.locationSearch.addEventListener("input", () => {
    if (snapshot) renderLocations(snapshot);
  });
  for (const [filter, button] of locationFilters()) {
    button.addEventListener("click", () => {
      locationFilter = filter;
      if (snapshot) renderLocations(snapshot);
    });
  }
  elements.automaticLocationButton.addEventListener("click", () => {
    if (!snapshot?.profile || isBusy(snapshot.status) || automaticSelectionPending) return;
    let epoch = accountEpoch;
    const opening = locationDialogEpoch;
    const pending = {};
    let selection = locationSelectionRequest;
    const sending = () => {
      epoch = accountEpoch;
      automaticSelectionPending = pending;
      locationSelectionPending = false;
      selection = ++locationSelectionRequest;
      locationPreferenceFailure = null;
      locationFavoriteFailure = null;
      if (snapshot) renderLocations(snapshot);
    };
    sending();
    void request({ type: "select_automatic_location" }, undefined, sending)
      .then((response) => {
        if (
          epoch !== accountEpoch ||
          opening !== locationDialogEpoch ||
          selection !== locationSelectionRequest ||
          response.superseded
        )
          return;
        locationPreferenceFailure = locationCommandFailure(response);
        if (response.ok || response.effectConfirmed) elements.locationDialog.close();
        renderSnapshot(response.snapshot);
      })
      .catch(() => {
        if (
          epoch !== accountEpoch ||
          opening !== locationDialogEpoch ||
          selection !== locationSelectionRequest
        )
          return;
        locationPreferenceFailure = "transport";
      })
      .finally(() => {
        // A newer account or worker may already own a selection of its own.
        if (automaticSelectionPending !== pending) return;
        automaticSelectionPending = false;
        if (snapshot) renderLocations(snapshot);
      });
  });
  elements.closeLocationButton.addEventListener("click", () => elements.locationDialog.close());
  elements.locationDialog.addEventListener("close", () => {
    // The browser gives the focus back to the button which opened the dialog, unless a
    // change under way keeps that button disabled. The row pressed last then still has it,
    // until the next frame.
    if (!elements.changeLocationButton.disabled) return;
    const left = document.activeElement as HTMLElement | null;
    if (elements.locationDialog.contains(left)) left?.blur();
    offerFocus(standingControl());
  });
}

function bindAdBlockingEvents(): void {
  elements.settingsButton.addEventListener("click", (event) => {
    // The panel opens with its close button under the pointer: the second click of a
    // double-click would undo the first, there as here.
    if (event.detail > 1) return;
    elements.settingsPanel.showModal();
    // The choice is that of the account: another device may have changed it.
    void refreshAdBlocking();
  });
  elements.adBlockingEnabled.addEventListener("change", () => void changeAdBlocking());
  elements.adBlockingLevelButton.addEventListener("click", () => {
    elements.settingsPanel.close();
    returnToSettingsAfterLevel = true;
    elements.adBlockingLevelDialog.showModal();
    levelOption(shownAdBlockingLevel(snapshot) ?? "light").focus();
  });
  elements.closeAdBlockingLevelButton.addEventListener("click", () =>
    elements.adBlockingLevelDialog.close(),
  );
  elements.adBlockingLevelDialog.addEventListener("close", () => {
    const returnToSettings = returnToSettingsAfterLevel;
    returnToSettingsAfterLevel = false;
    if (!returnToSettings || !snapshot?.profile || elements.settingsPanel.open) return;
    elements.settingsPanel.showModal();
    (elements.adBlockingLevelRow.classList.contains("hidden")
      ? elements.adBlockingEnabled
      : elements.adBlockingLevelButton
    ).focus();
    // The note of a failure promises that the settings read the choice again.
    if (adBlockingFailed) void refreshAdBlocking();
  });
  // The dialog opens with its options under the pointer: the second click of a
  // double-click would choose the one which happens to be there.
  elements.adBlockingLevelOptions.addEventListener("click", (event) => {
    if (event.detail > 1) event.preventDefault();
  });
  for (const level of AD_BLOCKING_LEVELS)
    levelOption(level).addEventListener("change", () => void changeAdBlockingLevel(level));
}

function bindRecoveryEvents(): void {
  elements.retryButton.addEventListener("click", () => {
    if (communicationFailed) {
      // What the popup shows is not what the worker last said: its state is read again
      // before anything is asked of it. A connection which may be fine is not made again,
      // and nobody is invited to sign in before a state says that nobody is.
      void readStateAgain();
      return;
    }
    if (snapshot && recoveryAction(snapshot) === "sign_in") {
      elements.loginButton.focus();
      elements.loginButton.scrollIntoView({ block: "center" });
      return;
    }
    void retryConnection();
  });
  elements.retryUncertainConnectionButton.addEventListener("click", () => {
    if (snapshot?.error === "proxy_creation_uncertain") void retryConnection();
  });
  elements.recoveryDisconnectButton.addEventListener("click", () => void requestStop());
  elements.killSwitchEnabled.addEventListener("change", () => void updateSecurityPreferences());
  elements.webRtcProtectionEnabled.addEventListener(
    "change",
    () => void updateSecurityPreferences(),
  );
  elements.closeSettingsButton.addEventListener("click", (event) => {
    if (event.detail > 1) return;
    elements.settingsPanel.close();
  });
}

function bindExclusionEvents(): void {
  elements.manageExclusionsButton.addEventListener("click", () => {
    if (!snapshot?.siteExclusionsAvailable) return;
    elements.settingsPanel.close();
    returnToSettingsAfterExclusions = true;
    elements.exclusionsDialog.showModal();
    elements.exclusionInput.focus();
  });
  elements.closeExclusionsButton.addEventListener("click", () => elements.exclusionsDialog.close());
  elements.exclusionsDialog.addEventListener("close", () => {
    const returnToSettings = returnToSettingsAfterExclusions;
    returnToSettingsAfterExclusions = false;
    if (returnToSettings && !elements.settingsPanel.open) {
      elements.settingsPanel.showModal();
      elements.manageExclusionsButton.focus();
    }
  });
  elements.exclusionInput.addEventListener("input", renderExclusionPreview);
  elements.exclusionSubdomains.addEventListener("change", renderExclusionPreview);
  elements.exclusionsEnabled.addEventListener("change", () => {
    if (!snapshot) return;
    void updateSiteExclusions(
      elements.exclusionsEnabled.checked,
      snapshot.siteExclusions.saved.entries,
    );
  });
  elements.exclusionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const entry = exclusionCandidate();
    if (!snapshot || !entry || elements.addExclusionButton.disabled) return;
    const saved = snapshot.siteExclusions.saved;
    void updateSiteExclusions(
      saved.entries.length === 0 || saved.enabled,
      [...saved.entries, entry],
      {
        value: elements.exclusionInput.value,
        includeSubdomains: elements.exclusionSubdomains.checked,
      },
    );
  });
  elements.retryExclusionsButton.addEventListener("click", () => {
    void sendExclusionsUpdate({ type: "retry_site_exclusions" }, true);
  });
}

function bindAccountEvents(): void {
  elements.logoutButton.addEventListener("click", () => {
    if (!accountKnown || communicationFailed || !snapshot?.profile) return;
    void request({ type: "logout" }).then((response) => {
      // A restarted worker rejected the old view, and the same click sent again.
      if (response.superseded || response.stale) return;
      if (!response.ok && response.snapshot.profile) return;
      elements.settingsPanel.close();
      renderSnapshot(response.snapshot);
    });
  });
  elements.resendButton.addEventListener("click", () => void resendVerification());
  elements.refreshSubscriptionButton.addEventListener("click", () => {
    void refreshAccount();
  });
  elements.manageDevicesButton.addEventListener("click", openDevices);
  elements.errorManageDevicesButton.addEventListener("click", openDevices);
  elements.closeDevicesButton.addEventListener("click", () => elements.devicesDialog.close());
  elements.devicesDialog.addEventListener("close", () => {
    const returnToSettings = returnToSettingsAfterDevices;
    returnToSettingsAfterDevices = false;
    if (returnToSettings && snapshot?.profile && !elements.settingsPanel.open) {
      elements.settingsPanel.showModal();
      elements.manageDevicesButton.focus();
    } else if (snapshot?.profile) {
      (elements.errorManageDevicesButton.classList.contains("hidden")
        ? elements.settingsButton
        : elements.errorManageDevicesButton
      ).focus();
    }
  });
  elements.refreshDevicesButton.addEventListener("click", () => void refreshDevices());
}

function openDevices(): void {
  if (!snapshot?.profile || communicationFailed) return;
  returnToSettingsAfterDevices = elements.settingsPanel.open;
  elements.settingsPanel.close();
  elements.devicesDialog.showModal();
  void refreshDevices();
}

// Browser-level confirm() can suspend an extension popup. Keep confirmation in
// the document so messages, cancellation and account changes remain responsive.
function confirmAction(title: string, description: string): Promise<boolean> {
  const dialog = elements.confirmationDialog;
  if (dialog.open) return Promise.resolve(false);
  setText(elements.confirmationTitle, title);
  setText(elements.confirmationMessage, description);
  setText(elements.confirmationAcceptButton, title);
  dialog.returnValue = "cancel";
  dialog.showModal();
  elements.confirmationCancelButton.focus();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), {
      once: true,
    });
  });
}

/** Asks the worker for its state after a failure to reach it, one request at a time. */
async function readStateAgain(): Promise<void> {
  if (stateReadPending) return;
  stateReadPending = true;
  if (snapshot) renderSecurity(snapshot);
  try {
    await request({ type: "get_snapshot" });
  } finally {
    stateReadPending = false;
    if (snapshot) renderSecurity(snapshot);
  }
}

async function retryConnection(): Promise<void> {
  if (!snapshot || connectionRetryPending) return;
  const action = recoveryAction(snapshot);
  if (snapshot.profileRetry && snapshotOrder.profileRetryRemaining() > 0) return;
  if (action === "sign_in" || (action === "reconnect" && isBusy(snapshot.status))) return;
  const pending = {};
  connectionRetryPending = pending;
  renderError(snapshot);
  renderSecurity(snapshot);
  const release = () => {
    // A newer account or worker may already own a retry of its own.
    if (connectionRetryPending === pending) connectionRetryPending = false;
  };
  try {
    if (action === "resume_exclusions")
      await sendExclusionsUpdate({ type: "retry_site_exclusions" });
    else
      await request(
        { type: action === "read_account" ? "get_snapshot" : "retry_connection" },
        release,
      );
  } finally {
    release();
    renderError(snapshot);
    renderSecurity(snapshot);
  }
}

/**
 * Shows the stop at the click, without waiting for an extension which may be slow to start
 * it. A click repeated later joins the same stop.
 */
async function requestStop(): Promise<void> {
  const pending = {};
  stopRequestPending = pending;
  const release = () => {
    // A newer click, account or worker may already own the stop which is shown.
    if (stopRequestPending === pending) stopRequestPending = false;
  };
  try {
    const reply = request({ type: "disconnect" }, release);
    if (snapshot) renderCurrent(snapshot);
    await reply;
  } finally {
    if (stopRequestPending === pending) {
      release();
      if (snapshot) renderCurrent(snapshot);
    }
  }
}

/** The state to show: that of a stop once it is asked for, as the extension will publish it. */
function withRequestedStop<T extends AppSnapshot>(next: T): T {
  return stopRequestPending ? { ...next, status: "disconnecting", protected: false } : next;
}

/** Measures how long a stop has been shown: from the click, or from the first state with one. */
function followStop(stopping: boolean): void {
  if (!stopping) {
    clearTimeout(stopTimer);
    stopTimer = undefined;
    stopSlow = false;
    return;
  }
  stopTimer ??= setTimeout(() => {
    stopSlow = true;
    if (snapshot) renderCurrent(snapshot);
  }, STOP_SLOW_MS);
}

async function resendVerification(): Promise<void> {
  const now = performance.now();
  if (!snapshot?.profile || verificationPending || now < verificationCooldownUntil) return;
  let epoch = accountEpoch;
  let requestId = verificationRequest;
  const sending = () => {
    epoch = accountEpoch;
    requestId = ++verificationRequest;
    verificationPending = true;
    verificationSent = false;
    verificationFailure = null;
    verificationAvailable = true;
    if (snapshot) renderVerification(snapshot);
  };
  sending();
  try {
    const response = await request({ type: "resend_verification" }, undefined, sending);
    if (epoch !== accountEpoch || requestId !== verificationRequest || response.superseded) return;
    verificationSent = response.ok;
    if (!response.ok && !response.transportFailed) {
      verificationFailure = {
        code: response.commandError ?? "unknown_error",
        retryAfter: response.commandRetryAfterSeconds ?? null,
      };
    }
    if (
      response.commandError === "verification_email_cooldown" &&
      response.snapshot.verificationCooldownId === undefined
    ) {
      verificationCooldownUntil =
        performance.now() + Math.max(0, response.commandRetryAfterSeconds ?? 0) * 1000;
    }
  } finally {
    if (epoch === accountEpoch && requestId === verificationRequest) {
      verificationPending = false;
      renderVerification(snapshot);
    }
  }
}

function renderVerification(next: AppSnapshot): void {
  const now = performance.now();
  if (next.status === "connected" && next.protected && next.error === null && verificationAvailable)
    resetVerificationFeedback();
  verificationAvailable ||=
    next.error === "email_verification_required" || next.error === "verification_email_cooldown";
  updateCooldown();
  const remaining = Math.max(0, Math.ceil((verificationCooldownUntil - now) / 1000));
  elements.verificationPanel.classList.toggle("hidden", !next.profile || !verificationAvailable);
  const waiting = remaining > 0 && !verificationPending && !verificationSent;
  const text = verificationStatus();
  setText(elements.verificationStatus, text);
  // The seconds are seen one by one, and heard twice: when the wait starts, and when the
  // email can be asked for again.
  if (waiting) {
    if (verificationWait !== "waiting") setText(elements.verificationAnnouncement, text);
    verificationWait = "waiting";
  } else if (!text && verificationWait === "waiting") {
    setText(elements.verificationAnnouncement, message("resendVerification"));
    verificationWait = "over";
  } else if (text || verificationWait === "none") {
    setText(elements.verificationAnnouncement, text);
    verificationWait = "none";
  }
  setDisabled(elements.resendButton, verificationPending || remaining > 0);
  elements.resendButton.setAttribute("aria-busy", String(verificationPending));
  clearTimeout(verificationTimer);
  verificationTimer = undefined;
  if (remaining > 0) {
    verificationTimer = setTimeout(() => {
      if (snapshot) renderVerification(snapshot);
    }, 1000);
  }

  function updateCooldown(): void {
    if (next.error === "verification_email_cooldown") {
      const { verificationCooldownId: id, retryAfterSeconds: seconds } = next;
      const deadline = now + Math.max(0, seconds ?? 0) * 1000;
      // Older workers only publish the remaining seconds. A current worker
      // identifies each refusal even if two successive delays are identical.
      const newRefusal =
        !verificationObservedCooldown ||
        id !== verificationObservedCooldown.id ||
        (id === undefined && seconds !== verificationObservedCooldown.seconds);
      verificationObservedCooldown = { id, seconds };
      verificationCooldownUntil = newRefusal
        ? deadline
        : Math.min(deadline, verificationCooldownUntil);
    } else {
      verificationObservedCooldown = null;
    }
  }

  function verificationStatus(): string {
    if (verificationPending) return message("verificationSending");
    if (verificationSent) return message("verificationSent");
    if (waiting) return message("errorVerificationCooldown", [String(remaining)]);
    if (verificationFailure && verificationFailure.code !== "verification_email_cooldown")
      return errorMessage(verificationFailure.code, verificationFailure.retryAfter);
    return "";
  }
}

function resetVerificationFeedback(): void {
  ++verificationRequest;
  verificationPending = false;
  verificationSent = false;
  verificationAvailable = false;
  verificationCooldownUntil = 0;
  verificationObservedCooldown = null;
  verificationFailure = null;
  verificationWait = "none";
  clearTimeout(verificationTimer);
}

async function updateSecurityPreferences(): Promise<void> {
  if (!snapshot || securityPreferencesPending) return;
  const wanted = {
    killSwitchEnabled: elements.killSwitchEnabled.checked,
    webRtcProtectionEnabled: elements.webRtcProtectionEnabled.checked,
  };
  const pending = {};
  securityPreferencesPending = pending;
  securityPreferencesWanted = wanted;
  setDisabled(elements.killSwitchEnabled, true);
  setDisabled(elements.webRtcProtectionEnabled, true);
  const release = () => {
    // A newer account or worker may already own an update of its own.
    if (securityPreferencesPending !== pending) return;
    securityPreferencesPending = false;
    securityPreferencesWanted = null;
  };
  try {
    const response = await request({ type: "update_security_preferences", ...wanted }, release);
    if (response.stale) return;
    renderSnapshot(response.snapshot);
  } catch {
    setText(elements.settingsError, message("error_unknown_error"));
    elements.settingsError.classList.remove("hidden");
  } finally {
    release();
    renderSecurity(snapshot);
  }
}

async function updateSiteExclusions(
  enabled: boolean,
  entries: SiteExclusion[],
  draft: typeof submittedExclusionDraft = null,
): Promise<boolean> {
  if (
    !snapshot?.siteExclusionsAvailable ||
    exclusionRequestPending ||
    snapshot.siteExclusions.pending
  )
    return false;
  failedExclusionIntent = {
    base: structuredClone(snapshot.siteExclusions.saved),
    target: structuredClone({ enabled, entries }),
  };
  submittedExclusionDraft = draft;
  return sendExclusionsUpdate({
    type: "update_site_exclusions",
    expectedRevision: snapshot.siteExclusions.saved.revision,
    enabled,
    entries,
  });
}

async function sendExclusionsUpdate(
  update: Extract<ExtensionRequest, { type: "update_site_exclusions" | "retry_site_exclusions" }>,
  recheck = false,
): Promise<boolean> {
  if (!snapshot?.siteExclusionsAvailable || exclusionRequestPending) return false;
  const epoch = accountEpoch;
  const expectedUserId = snapshot.profile?.userId ?? null;
  exclusionRequestPending = true;
  exclusionRequestFailed = false;
  exclusionConflict = false;
  exclusionCommandError = null;
  renderSiteExclusions(snapshot);
  try {
    if (recheck) {
      const current = await request({ type: "get_snapshot" });
      const retry = prepareRetry(current);
      if (typeof retry === "boolean") return retry;
      update = retry;
    }
    // The request is over when its reply is here. That reply is rendered as such: a
    // list which it empties gives its focus to the field, which a request still shown
    // as pending would leave disabled.
    const response = await request({ ...update, expectedUserId }, () => {
      if (epoch === accountEpoch) exclusionRequestPending = false;
    });
    if (epoch !== accountEpoch) return false;
    const applied = exclusionsApplied(response);
    exclusionRequestFailed = !applied;
    exclusionCommandError = applied ? null : (response.commandError ?? null);
    if (applied) completeExclusionIntent();
    renderSnapshot(response.snapshot);
    return applied;
  } catch {
    if (epoch === accountEpoch) exclusionRequestFailed = true;
    return false;
  } finally {
    if (epoch === accountEpoch) {
      exclusionRequestPending = false;
      renderSiteExclusions(snapshot);
    }
  }

  function prepareRetry(current: PopupResponse): typeof update | boolean {
    if (epoch !== accountEpoch) return false;
    if (!current.ok || current.transportFailed || !current.snapshot.siteExclusionsAvailable) {
      exclusionRequestFailed = true;
      return false;
    }
    const retry = exclusionRetry(failedExclusionIntent, current.snapshot.siteExclusions);
    if (retry.type === "conflict") {
      // The reported intent is abandoned, never resent: the next retry resumes the
      // worker's own policy, as a popup opened afterwards does.
      failedExclusionIntent = null;
      submittedExclusionDraft = null;
      exclusionConflict = true;
      exclusionRequestFailed = true;
      return false;
    }
    if (retry.type === "complete") {
      completeExclusionIntent();
      return true;
    }
    return retry;
  }

  function exclusionsApplied(response: PopupResponse): boolean {
    const policy = response.snapshot.siteExclusions;
    return (
      (response.ok || response.effectConfirmed === true) &&
      !response.superseded &&
      response.snapshot.siteExclusionsAvailable &&
      !policy.pending &&
      !policy.error &&
      policy.saved.revision === policy.applied.revision &&
      (update.type !== "update_site_exclusions" ||
        policy.saved.revision > update.expectedRevision) &&
      (!failedExclusionIntent || exclusionRetry(failedExclusionIntent, policy).type === "complete")
    );
  }
}

/** A new account can have the same policy and revision as the previous account. */
function resetAccountSettings(): void {
  failedExclusionIntent = null;
  submittedExclusionDraft = null;
  exclusionRequestPending = false;
  exclusionRequestFailed = false;
  exclusionConflict = false;
  exclusionCommandError = null;
  elements.exclusionInput.value = "";
  elements.exclusionSubdomains.checked = true;
  setText(elements.exclusionPreview, "");
  // Settings may have opened before the first account was known.
  if (elements.settingsPanel.open || elements.adBlockingLevelDialog.open) void refreshAdBlocking();
}

function completeExclusionIntent(): void {
  if (
    submittedExclusionDraft?.value === elements.exclusionInput.value &&
    elements.exclusionSubdomains.checked === submittedExclusionDraft.includeSubdomains
  ) {
    elements.exclusionInput.value = "";
    elements.exclusionSubdomains.checked = true;
    queueMicrotask(() => {
      if (!elements.exclusionsDialog.open || elements.exclusionInput.disabled) return;
      // Repeated entry is convenient until the user has moved to another control.
      const active = document.activeElement;
      if (active === null || active === document.body || active === elements.addExclusionButton)
        elements.exclusionInput.focus();
    });
  }
  failedExclusionIntent = null;
  submittedExclusionDraft = null;
  exclusionRequestFailed = false;
  exclusionConflict = false;
  exclusionCommandError = null;
}

function exclusionCandidate(): SiteExclusion | null {
  try {
    return normalizeSiteExclusion(
      elements.exclusionInput.value,
      elements.exclusionSubdomains.checked,
    );
  } catch {
    return null;
  }
}

function renderExclusionPreview(): void {
  const input = elements.exclusionInput.value.trim();
  const entry = input ? exclusionCandidate() : null;
  const saved = snapshot?.siteExclusions.saved;
  // The address alone: the list can hold a site which could no longer be added with its
  // subdomains, and typing it again is a repetition, not a mistake.
  let address: string | null = null;
  try {
    if (input) address = normalizeSiteExclusion(input, false).domain;
  } catch {
    // Not the address of a site: there is no entry either.
  }
  const duplicate = saved?.entries.some(({ domain }) => domain === address) ?? false;
  const limit = (saved?.entries.length ?? 0) >= MAX_SITE_EXCLUSIONS;
  const error = limit
    ? "siteExclusionsLimit"
    : duplicate
      ? "siteExclusionDuplicate"
      : input && !entry
        ? "siteExclusionInvalid"
        : "";
  elements.exclusionPreview.classList.toggle("hidden", entry === null);
  setContent(elements.exclusionPreview, JSON.stringify([locale, entry?.domain]), () => {
    if (!entry) return [];
    const marker = "\uFFFC";
    const parts = message("siteExclusionPreview", [marker]).split(marker);
    return parts.flatMap((part, index) =>
      index > 0 ? [isolatedText(entry.domain, "ltr"), part] : [part],
    );
  });
  elements.exclusionInputError.classList.toggle("hidden", !error);
  setText(elements.exclusionInputError, error ? message(error) : "");
  elements.exclusionInput.setAttribute("aria-invalid", String(Boolean(input && error)));
  setDisabled(
    elements.addExclusionButton,
    !snapshot ||
      !entry ||
      Boolean(error) ||
      exclusionRequestPending ||
      snapshot.siteExclusions.pending,
  );
}

function renderSiteExclusions(next: PopupSnapshot): void {
  setDisabled(elements.manageExclusionsButton, !next.siteExclusionsAvailable);
  const preferencesReset =
    next.siteExclusionsAvailable && next.siteExclusions.recoveryNotice === "preferences_reset";
  elements.exclusionsRecoveryNotice.classList.toggle("hidden", !preferencesReset);
  elements.exclusionsDialogRecoveryNotice.classList.toggle("hidden", !preferencesReset);
  if (!next.siteExclusionsAvailable) {
    setText(elements.exclusionsSummary, message("siteExclusionsReloadRequired"));
    elements.exclusionsDialog.close();
    return;
  }
  const state = next.siteExclusions;
  const saved = state.saved;
  const busy = exclusionRequestPending || state.pending;
  const unread = exclusionsUnread(state);
  // As for the ad blocker, the choice on its way is shown until its reply.
  const wanted = exclusionRequestPending ? failedExclusionIntent?.target : null;
  elements.exclusionsEnabled.checked = (wanted ?? saved).enabled;
  setDisabled(elements.exclusionsEnabled, busy || saved.entries.length === 0);
  elements.exclusionsEnabled.setAttribute("aria-busy", String(busy));
  const trouble = exclusionTrouble(state);
  elements.exclusionsError.classList.toggle("hidden", !trouble);
  setText(elements.exclusionsErrorMessage, trouble);
  setDisabled(
    elements.retryExclusionsButton,
    exclusionRequestPending || (state.pending && !state.error),
  );
  renderExclusionSummary();
  setDisabled(elements.exclusionInput, busy);
  setDisabled(elements.exclusionSubdomains, busy);
  const listKey = JSON.stringify([locale, saved.entries, busy]);
  renderExclusionPreview();
  if (listKey === renderedExclusions) return;
  const rows = saved.entries.map((entry) => {
    const row = document.createElement("article");
    row.className = "exclusion-row";
    const info = document.createElement("div");
    const domain = document.createElement("p");
    domain.className = "exclusion-domain";
    domain.dir = "ltr";
    domain.textContent = entry.domain;
    const scope = document.createElement("p");
    scope.className = "exclusion-scope";
    scope.textContent = message(
      entry.includeSubdomains ? "siteExclusionScopeSubdomains" : "siteExclusionScopeExact",
    );
    info.append(domain, scope);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "exclusion-remove";
    remove.dataset.focusKey = entry.domain;
    remove.textContent = "×";
    const label = message("siteExclusionRemove", [entry.domain]);
    remove.setAttribute("aria-label", label);
    remove.title = label;
    // Unavailable, not disabled: a disabled button loses the keyboard focus, which the
    // one pressed must keep until the list says what became of its site.
    remove.setAttribute("aria-disabled", String(busy));
    remove.addEventListener("click", () => {
      if (!snapshot || exclusionRequestPending || snapshot.siteExclusions.pending) return;
      const current = snapshot.siteExclusions.saved;
      const entries = current.entries.filter(({ domain }) => domain !== entry.domain);
      void updateSiteExclusions(entries.length > 0 && current.enabled, entries);
    });
    row.append(info, remove);
    return row;
  });
  renderedExclusions = listKey;
  // The focus of a site which left goes to its neighbour, and to the field when it
  // was the last one.
  replaceListChildren(
    elements.exclusionsList,
    rows,
    elements.exclusionInput.disabled ? elements.closeExclusionsButton : elements.exclusionInput,
    true,
  );

  function renderExclusionSummary(): void {
    const stateKey = busy
      ? state.error
        ? "siteExclusionsInterrupted"
        : "siteExclusionsPending"
      : saved.enabled && saved.entries.length > 0
        ? "siteExclusionsOn"
        : "siteExclusionsOff";
    // The list which could not be read is not an empty one, nor one which is turned off.
    setText(elements.exclusionsState, unread ? "" : message(stateKey));
    const count = formatCount(saved.entries.length, locale);
    setText(
      elements.exclusionsSummary,
      unread
        ? trouble
        : message(busy ? stateKey : saved.enabled ? "siteExclusionsSummary" : "siteExclusionsOff", [
            count,
          ]),
    );
    setText(
      elements.exclusionsCount,
      unread
        ? ""
        : message("siteExclusionsCount", [count, formatCount(MAX_SITE_EXCLUSIONS, locale)]),
    );
    elements.exclusionsEmpty.classList.toggle("hidden", unread || saved.entries.length > 0);
  }
}

/** Why the exclusions are not what was asked for, or nothing. */
function exclusionTrouble(state: PopupSnapshot["siteExclusions"]): string {
  if (exclusionConflict) return message("siteExclusionsConflict");
  // A refusal which names what to change (a permission, another extension) says so here:
  // "check your settings" alone leaves the user without the one thing to do.
  const refusal = exclusionRefusal(exclusionCommandError);
  if (refusal) return errorMessage(refusal, null);
  if (exclusionsUnread(state)) return message("error_storage_unavailable");
  return exclusionRequestFailed || state.error ? message("siteExclusionsSaveError") : "";
}

/** Reads the choice of the account for the ad blocker. */
async function refreshAdBlocking(): Promise<void> {
  // The first logout publication still shows the outgoing profile. Its new
  // account context resets the panel, but there is no account left to query.
  if (!snapshot?.profile || adBlockingPending) return;
  if (snapshot.status === "disconnecting" && snapshot.logoutOutcome) return;
  await adBlockingRequest({ type: "refresh_ad_blocking" });
}

async function changeAdBlocking(): Promise<void> {
  if (!snapshot) return;
  if (!snapshot.profile || communicationFailed || adBlockingPending) {
    // Nothing is asked: the control returns to what it showed.
    renderAdBlocking(snapshot);
    return;
  }
  const enabled = elements.adBlockingEnabled.checked;
  // A change which another request of the account interrupted may have been recorded
  // all the same: the service is asked what it holds.
  if (await adBlockingRequest({ type: "set_ad_blocking", enabled })) void refreshAdBlocking();
}

async function changeAdBlockingLevel(level: AdBlockingLevel): Promise<void> {
  if (!snapshot) return;
  if (!snapshot.profile || communicationFailed || snapshot.adBlocking.level === null) {
    renderAdBlocking(snapshot);
    return;
  }
  // Sent even while another request is on its way: the popup may close at any time, and
  // the worker puts them in order and leaves out a level which a newer one has replaced.
  if (await adBlockingRequest({ type: "set_ad_blocking_level", level })) void refreshAdBlocking();
}

function levelOption(level: AdBlockingLevel): HTMLInputElement {
  return {
    light: elements.adBlockingLightOption,
    medium: elements.adBlockingMediumOption,
    hard: elements.adBlockingHardOption,
  }[level];
}

/** The level last chosen here, even on its way; otherwise the one which the service holds. */
function shownAdBlockingLevel(next: PopupSnapshot | null): AdBlockingLevel | null {
  if (adBlockingWanted && "level" in adBlockingWanted) return adBlockingWanted.level;
  return next?.adBlocking.level ?? null;
}

/** Sends a request about the ad blocker; answers whether the worker abandoned it. */
async function adBlockingRequest(
  command: Extract<
    ExtensionRequest,
    { type: "refresh_ad_blocking" | "set_ad_blocking" | "set_ad_blocking_level" }
  >,
): Promise<boolean> {
  let epoch = accountEpoch;
  const pending = {};
  const sending = () => {
    epoch = accountEpoch;
    adBlockingPending = pending;
    if (command.type === "set_ad_blocking") adBlockingWanted = { enabled: command.enabled };
    if (command.type === "set_ad_blocking_level") adBlockingWanted = { level: command.level };
    if (snapshot) renderAdBlocking(snapshot);
  };
  sending();
  const release = () => {
    // A newer account or worker may already own a request of its own.
    if (adBlockingPending !== pending) return false;
    adBlockingPending = false;
    adBlockingWanted = null;
    return true;
  };
  try {
    const response = await request(command, release, sending);
    if (epoch !== accountEpoch) return false;
    // A newer level is on its way: its own outcome is the one to show.
    if (adBlockingPending && adBlockingPending !== pending) return false;
    if (response.superseded) return true;
    // The outcome is that of the command, even when the state it answers with was
    // already displayed: a browser may deliver the publication before the reply.
    adBlockingFailed = !response.ok && !response.effectConfirmed;
    return false;
  } finally {
    release();
    if (snapshot) renderAdBlocking(snapshot);
  }
}

/**
 * The ad blocker is a choice of the account, which the service applies. Its control is
 * usable once that choice has been read; a note says when the service has turned the
 * blocker off for everyone, or when the last read or change failed. The level is offered
 * while the blocker is on.
 */
function renderAdBlocking(next: PopupSnapshot): void {
  const { enabled, available } = next.adBlocking;
  const wanted = adBlockingWanted && "enabled" in adBlockingWanted ? adBlockingWanted : null;
  const on = wanted ? wanted.enabled : enabled;
  elements.adBlockingRow.classList.toggle("hidden", next.profile === null);
  elements.adBlockingEnabled.checked = on ?? false;
  setDisabled(
    elements.adBlockingEnabled,
    communicationFailed || Boolean(adBlockingPending) || enabled === null,
  );
  elements.adBlockingEnabled.setAttribute("aria-busy", String(Boolean(adBlockingPending)));
  const note = adBlockingFailed
    ? "adBlockerFailed"
    : enabled !== null && !available
      ? "adBlockerPaused"
      : null;
  const text = note === null ? "" : message(note);
  elements.adBlockingNote.classList.toggle("hidden", !text);
  setText(elements.adBlockingNote, text);
  renderLevelSelector();

  function renderLevelSelector(): void {
    const level = shownAdBlockingLevel(next);
    elements.adBlockingLevelRow.classList.toggle("hidden", !next.profile || !on || level === null);
    setDisabled(elements.adBlockingLevelButton, communicationFailed || wanted !== null);
    setText(elements.adBlockingLevelValue, level === null ? "" : message(LEVEL_NAMES[level]));
    // The dialog waits for a choice which is being read again, and ends with the blocker.
    if (!next.profile || on === false) elements.adBlockingLevelDialog.close();
    for (const each of AD_BLOCKING_LEVELS) {
      levelOption(each).checked = each === level;
      setDisabled(levelOption(each), communicationFailed || level === null);
    }
    const levelText = communicationFailed
      ? message("extensionCommunicationError")
      : abandonedNotice(next, ["set_ad_blocking_level"]) || text;
    elements.adBlockingLevelNote.classList.toggle("hidden", !levelText);
    setText(elements.adBlockingLevelNote, levelText);
  }
}

async function refreshDevices(): Promise<void> {
  if (!snapshot?.profile || devicesRefreshPending) return;
  const epoch = accountEpoch;
  const pending = {};
  const action = ++devicesAction;
  devicesRefreshPending = pending;
  devicesFailure = null;
  renderDevices(snapshot);
  try {
    const response = await request({ type: "refresh_devices" });
    if (epoch !== accountEpoch || action !== devicesAction || response.superseded) return;
    devicesFailure = deviceFailure(response);
    renderSnapshot(response.snapshot);
  } finally {
    // A newer account or worker may already own a refresh of its own.
    if (devicesRefreshPending === pending) {
      devicesRefreshPending = false;
      renderDevices(snapshot);
    }
  }
}

function deviceFailure(response: PopupResponse): DeviceFailure | null {
  return response.ok || response.effectConfirmed
    ? null
    : {
        transport: response.transportFailed === true,
        code: response.commandError ?? response.snapshot.error ?? "unknown_error",
        retryAfter: response.commandRetryAfterSeconds ?? null,
      };
}

async function initializePopup(): Promise<void> {
  initialAccountRefreshDue = true;
  initialReadPending = true;
  try {
    await request({ type: "get_snapshot" });
  } finally {
    initialReadPending = false;
    if (accountKnown && !communicationFailed) initialAccountRefreshDue = false;
  }
}

async function refreshAccount(): Promise<void> {
  if (accountRefreshPending) return;
  const epoch = accountEpoch;
  const pending = {};
  accountRefreshPending = pending;
  if (snapshot) renderSnapshot(snapshot);
  try {
    const response = await request({ type: "refresh_account" });
    if (epoch !== accountEpoch || accountRefreshPending !== pending || response.stale) return;
    renderSnapshot(response.snapshot);
  } catch {
    // The service worker publishes a localized state when the API request itself fails.
  } finally {
    if (epoch === accountEpoch && accountRefreshPending === pending) {
      accountRefreshPending = false;
      if (snapshot) renderSnapshot(snapshot);
    }
  }
}

async function refreshLocations(): Promise<void> {
  if (!snapshot?.profile || locationsRefreshPending) return;
  const epoch = accountEpoch;
  const pending = {};
  locationsRefreshPending = pending;
  locationsRefreshFailed = false;
  renderLocations(snapshot);
  try {
    const response = await request({ type: "refresh_locations" });
    if (epoch !== accountEpoch || response.stale || response.superseded) return;
    locationsRefreshFailed = !response.ok;
  } catch {
    if (epoch === accountEpoch) locationsRefreshFailed = true;
  } finally {
    // A newer account or worker may already own a refresh of its own. A reply from the
    // replacement worker releases the marker itself, yet its stored result must be shown.
    if (locationsRefreshPending === pending) locationsRefreshPending = false;
    if (epoch === accountEpoch) renderLocations(snapshot);
  }
}

function locationCommandFailure(response: PopupResponse): typeof locationPreferenceFailure {
  if (response.ok || response.effectConfirmed) return null;
  if (response.commandError === "request_timeout") return response.commandError;
  if (response.transportFailed) return "transport";
  return response.commandError ?? response.snapshot.error ?? "save";
}

function render(value: unknown, confirmed = false): boolean {
  let next: PopupSnapshot;
  try {
    next = popupSnapshot(value);
  } catch {
    renderCommunicationFailure();
    return false;
  }
  return renderSnapshot(next, confirmed);
}

/** Both publications and replies have already passed popupSnapshot here. */
function renderSnapshot(next: PopupSnapshot, confirmed = false): boolean {
  if (!snapshotOrder.accept(next)) return false;
  // Keep the worker/revision ordering, but a language or favourite publication
  // during restoration cannot establish a signed-out account or end boot.
  if (next.accountRestoring) return false;
  const accountChanged = accountHasChanged();
  if (accountChanged || snapshot?.snapshotVersion?.workerId !== next.snapshotVersion?.workerId)
    releasePendingRequests();
  if (accountChanged) resetAccountView(next);
  if (snapshot?.effectiveLanguage !== next.effectiveLanguage) languageCatalogFailed = false;
  snapshot = next;
  // Rendering a local fallback again (e.g. after changing language) cannot identify the account.
  if (confirmed) accountKnown = true;
  if (accountChanged) resetAccountSettings();
  if (confirmed) confirmSnapshot(next);
  const sequence = ++renderSequence;
  // Apply the account and protection state immediately, using the last available
  // translations (native browser messages on first open) until localization finishes.
  try {
    if (loadedLocale === next.effectiveLanguage) languageCatalogFailed = false;
    renderCurrent(next);
  } catch {
    renderCommunicationFailure();
    return false;
  }
  if (loadedLocale !== next.effectiveLanguage) loadSnapshotLanguage(next, sequence);
  return true;

  function accountHasChanged(): boolean {
    return (
      (snapshot?.profile?.userId ?? null) !== (next.profile?.userId ?? null) ||
      (snapshot?.accountContext !== undefined && snapshot.accountContext !== next.accountContext)
    );
  }
}

// Every PendingRequest marker is released here: a reply still owed by a previous
// account or worker cannot block the current one.
function releasePendingRequests(): void {
  accountRefreshPending = false;
  devicesRefreshPending = false;
  adBlockingPending = false;
  adBlockingWanted = null;
  adBlockingFailed = false;
  locationsRefreshPending = false;
  connectionRetryPending = false;
  stopRequestPending = false;
  securityPreferencesPending = false;
  securityPreferencesWanted = null;
  automaticSelectionPending = false;
  // verificationRequest still guards the old send's finally against a newer send.
  verificationPending = false;
}

function resetAccountView(next: PopupSnapshot): void {
  ++accountEpoch;
  timedOutCommand = null;
  elements.confirmationDialog.close("cancel");
  // Reopening the dialog loads the replacement account's own devices.
  if (snapshot?.profile && next.profile && elements.devicesDialog.open)
    elements.devicesDialog.close();
  ++devicesAction;
  ++locationSelectionRequest;
  devicesFailure = null;
  deviceRefusals.clear();
  locationPreferenceFailure = null;
  locationFavoriteFailure = null;
  locationsRefreshFailed = false;
  locationSelectionPending = false;
  expandedLocationCountries.clear();
  expandedLocationCities.clear();
  resetVerificationFeedback();
}

function confirmSnapshot(next: PopupSnapshot): void {
  // From here on, the states of the extension say how that stop goes.
  if (next.status === "disconnecting") stopRequestPending = false;
  ++confirmedSnapshotSequence;
  snapshotOrder.cancelNetworkExpiry();
  communicationFailed = false;
  // The operation may finish after the bounded read. A publication of its
  // actual effect must retire the invitation to try it again.
  if (timedOutCommand && connectionRequestState(next, timedOutCommand) !== null)
    timedOutCommand = null;
  if (next.locationsStatus === "ready") locationsRefreshFailed = false;
  // The first valid state may come from a retry or a publication while the initial
  // read is still pending. Consume this once, before refreshAccount can render again.
  // A publication before the initial read completes may still lack the profile.
  if (initialAccountRefreshDue && (next.profile !== null || !initialReadPending)) {
    initialAccountRefreshDue = false;
    const epoch = accountEpoch;
    queueMicrotask(() => {
      if (
        epoch === accountEpoch &&
        !communicationFailed &&
        snapshot?.profile &&
        !isBusy(snapshot.status) &&
        !(snapshot.autoConnect && !snapshot.protected)
      )
        void refreshAccount();
    });
  }
}

function loadSnapshotLanguage(next: PopupSnapshot, sequence: number): void {
  void translator
    .forLanguage(next.effectiveLanguage)
    .then(
      (selected) => {
        if (sequence !== renderSequence) return;
        // A screen reader is told the wait again, once, in the language now shown.
        if (locale !== next.effectiveLanguage) verificationWait = "none";
        locale = next.effectiveLanguage;
        loadedLocale = locale;
        translate = selected;
        languageCatalogFailed = false;
        countryNames = new Intl.DisplayNames([locale], { type: "region" });
        dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
        localizeDocument();
        renderCurrent(next);
      },
      () => {
        // Only a catalog failure belongs to the language error path.
        if (sequence !== renderSequence) return;
        languageCatalogFailed = true;
        renderCurrent(next);
      },
    )
    .catch(() => {
      if (sequence === renderSequence) renderCommunicationFailure();
    });
}

/** The first state, or failure, is about to be shown: the views may appear. */
function endBoot(): void {
  clearTimeout(bootReveal);
  clearTimeout(bootDeadline);
  shell?.removeAttribute("data-boot");
  shell?.removeAttribute("aria-busy");
  // A failure before any state leaves the account unknown: the sign-in view then shows
  // the failure alone, without its welcome and its form.
  shell?.toggleAttribute("data-account-unknown", !accountKnown);
}

function renderCommunicationFailure(): void {
  endBoot();
  communicationFailed = true;
  ++renderSequence;
  const current = snapshot ?? popupSnapshot({ ...EMPTY_SNAPSHOT, siteExclusions: undefined });
  snapshot ??= current;
  // Preserve the authoritative state for subsequent commands. Only the display
  // loses its protection claim when the current state cannot be verified.
  renderError(current);
  renderAdBlocking(current);
  renderSecurity({
    ...current,
    protected: false,
    blockingScope: "unverified",
    webRtcProtected: false,
  });
  renderWebLogin(current);
  elements.statusOrb.className = "status-orb unverified";
  setText(elements.statusLabel, message("securityBlockUnverified"));
  setText(elements.publicIp, message("ipUnavailable"));
  elements.logoutResult.classList.add("hidden");
  keepFocus();
}

async function changeLanguage(): Promise<void> {
  const preference = elements.languageSelect.value;
  if (!isLanguagePreference(preference)) return;
  const requestId = ++languageRequest;
  const confirmation = confirmedSnapshotSequence;
  languagePending = true;
  languageFailed = null;
  try {
    const response = await request({ type: "set_language_preference", preference });
    if (requestId !== languageRequest || response.superseded) return;
    if (!response.ok) {
      languageFailed = response.transportFailed
        ? { preference, after: confirmation, key: "languageSaveUnconfirmed" }
        : { preference, after: confirmedSnapshotSequence, key: "languageSaveError" };
    }
    renderSnapshot(response.snapshot);
  } catch {
    if (requestId !== languageRequest) return;
    languageFailed = { preference, after: confirmation, key: "languageSaveUnconfirmed" };
  } finally {
    if (requestId === languageRequest) {
      languagePending = false;
      if (snapshot) renderSnapshot(snapshot);
    }
  }
}

function renderCurrent(next: PopupSnapshot): void {
  if (communicationFailed) {
    next = { ...next, protected: false, blockingScope: "unverified", webRtcProtected: false };
  }
  const route = networkRouteKey(next);
  if (!communicationFailed && route !== observedNetworkRoute) {
    observedNetworkRoute = route;
    if (next.profile) refreshNetwork();
  }
  if (!languagePending) elements.languageSelect.value = next.languagePreference;
  // A publication can confirm the choice before or after a lost command reply.
  if (
    languageFailed &&
    confirmedSnapshotSequence > languageFailed.after &&
    next.languagePreference === languageFailed.preference
  )
    languageFailed = null;
  const languageError = languageFailed
    ? languageFailed.key
    : languageCatalogFailed && "languageLoadError";
  setText(elements.languageError, languageError ? message(languageError) : "");
  elements.languageError.classList.toggle("hidden", !languageError);
  const loggedIn = next.profile !== null;
  const lostAccount = !loggedIn && !elements.mainView.classList.contains("hidden");
  elements.loginView.classList.toggle("hidden", loggedIn);
  elements.mainView.classList.toggle("hidden", !loggedIn);
  endBoot();
  elements.settingsButton.classList.remove("hidden");
  renderWebLogin(next);
  renderError(next);
  renderLogoutOutcome(next);
  renderSecurity(next);
  renderAdBlocking(next);
  renderSiteExclusions(next);
  if (!loggedIn) {
    clearSignedInView(lostAccount);
    keepFocus();
    return;
  }
  setText(elements.accountEmail, next.profile?.email ?? "");
  renderConnection(next);
  renderSubscription(next);
  renderLocations(next);
  renderDevices(next);
  keepFocus();
}

function clearSignedInView(lostAccount: boolean): void {
  returnToSettingsAfterDevices = false;
  setText(elements.statusLabel, "");
  elements.statusOrb.className = "status-orb";
  elements.locationDialog.close();
  elements.devicesDialog.close();
  if (lostAccount) elements.settingsPanel.close();
  elements.locationList.replaceChildren();
  renderedLocations = "";
  elements.locationSearch.value = "";
  locationFilter = "all";
  locationPreferenceFailure = null;
  locationFavoriteFailure = null;
  elements.deviceList.replaceChildren();
  renderedDevices = "";
  setText(elements.deviceCount, "");
  setText(elements.locationName, message("noLocation"));
  setText(elements.publicIp, "");
  setText(elements.subscriptionStatus, "");
  setText(elements.subscriptionExpiry, "");
  if (lostAccount) {
    elements.loginButton.focus();
  }
}

function renderConnection(next: PopupSnapshot): void {
  const exclusionCount = next.siteExclusions.applied.enabled
    ? next.siteExclusions.applied.entries.length
    : 0;
  const shown = withRequestedStop(next);
  const status = statusKey(shown);
  setText(
    elements.statusLabel,
    status === "statusProtected" && exclusionCount > 0
      ? message("statusProtectedExceptions", [formatCount(exclusionCount, locale)])
      : message(status),
  );
  elements.statusOrb.className = `status-orb ${
    communicationFailed
      ? "unverified"
      : isConnectionProgress(shown)
        ? "reconnecting"
        : statusClass(shown.status, shown.protected)
  }`;
  setText(elements.statusDetail, message(stopSlow ? "disconnectSlow" : "browserOnlyDetail"));
  const selected = displayedLocation(next);
  const selectedLabel = selected
    ? locationLabel(selected, next)
    : message(missingLocationMessage(next));
  const locationLine = next.locationPreferences.automatic
    ? message("automaticLocationName", [selectedLabel])
    : selectedLabel;
  setContent(
    elements.locationName,
    JSON.stringify([selected?.countryCode ?? null, locationLine]),
    () => {
      const locationText = document.createElement("span");
      locationText.textContent = locationLine;
      return [...(selected ? [countryFlag(selected.countryCode)] : []), locationText];
    },
  );
  renderNetwork(next);
  const stoppable = Boolean(stopRequestPending) || canDisconnect(next);
  setText(elements.protectButton, message(stoppable ? "disconnect" : "protectBrowser"));
  setDisabled(
    elements.protectButton,
    stoppable
      ? stopUnderWay(shown)
      : isBusy(next.status) || !selected || !next.subscription?.hasAccess,
  );
  setDisabled(elements.changeLocationButton, isBusy(shown.status));
}

function renderSubscription(next: PopupSnapshot): void {
  setText(
    elements.subscriptionStatus,
    message(
      next.subscription === null
        ? "subscriptionUnavailable"
        : next.subscription.hasAccess
          ? "subscriptionActive"
          : "subscriptionInactive",
    ),
  );
  elements.subscriptionExpiry.classList.toggle("hidden", next.subscription === null);
  setText(elements.subscriptionExpiry, subscriptionExpiry(next));
  setDisabled(
    elements.refreshSubscriptionButton,
    Boolean(accountRefreshPending) || isBusy(next.status),
  );
  elements.refreshSubscriptionButton.classList.toggle("refreshing", Boolean(accountRefreshPending));
  elements.refreshSubscriptionButton.setAttribute(
    "aria-busy",
    String(Boolean(accountRefreshPending)),
  );
  const refreshLabel = message(
    accountRefreshPending ? "refreshingSubscription" : "refreshSubscription",
  );
  elements.refreshSubscriptionButton.setAttribute("aria-label", refreshLabel);
  elements.refreshSubscriptionButton.title = refreshLabel;
}

/** Where the keyboard goes on from in the view which is shown. */
function standingControl(): HTMLElement {
  if (!elements.recoveryPanel.classList.contains("hidden"))
    return elements.retryButton.disabled ? elements.recoveryStatus : elements.retryButton;
  // The main button may by then disconnect what the key just pressed has connected: the
  // status takes the focus, and pressing the key again does nothing.
  return elements.mainView.classList.contains("hidden")
    ? elements.loginButton
    : elements.statusLabel;
}

/** Follows the keyboard focus from a control which left with its state to what replaced it. */
function keepFocus(): void {
  replaceFocus([elements.retryExclusionsButton], () =>
    elements.exclusionInput.disabled ? elements.closeExclusionsButton : elements.exclusionInput,
  );
  replaceFocus(
    [
      elements.retryButton,
      elements.recoveryDisconnectButton,
      elements.recoveryStatus,
      elements.retryUncertainConnectionButton,
      elements.resendButton,
      elements.protectButton,
      elements.statusLabel,
    ],
    standingControl,
  );
}

function webLoginRequiresDisconnect(next: AppSnapshot): boolean {
  return (
    next.profile === null && (next.trafficBlocked || next.protectionRequested || next.protected)
  );
}

function renderWebLogin(next: AppSnapshot): void {
  // Once the worker has acknowledged the attempt, its publications also decide
  // when the attempt is over, even if the command response is delayed.
  if (next.webLoginPending) loginPending = null;
  const pending = Boolean(loginPending) || next.webLoginPending === true;
  const finalizing = pending && next.webLoginFinalizing === true;
  const canCancel = pending && !finalizing;
  const disconnectFirst = webLoginRequiresDisconnect(next);
  const cancelFocused = document.activeElement === elements.webLoginCancelButton;
  const statusFocused = document.activeElement === elements.webLoginStatus;
  elements.loginForm.dataset.pending = String(pending);
  elements.loginForm.dataset.disconnect = String(disconnectFirst);
  renderLoginButton();
  elements.webLoginHelp.classList.toggle("hidden", finalizing);
  setText(
    elements.webLoginHelp,
    finalizing ? "" : message(disconnectFirst ? "webSignInDisconnectHelp" : "webSignInHelp"),
  );
  elements.webLoginStatus.classList.toggle("hidden", !pending);
  setText(
    elements.webLoginStatus,
    pending ? message(finalizing ? "signingIn" : "webSignInStatus") : "",
  );
  elements.webLoginCancelButton.classList.toggle("hidden", !canCancel);
  setDisabled(elements.webLoginCancelButton, !canCancel || communicationFailed);
  if (finalizing && cancelFocused) elements.webLoginStatus.focus();
  if (!pending && (statusFocused || cancelFocused)) elements.loginButton.focus();

  function renderLoginButton(): void {
    // Mark only the sign-in button busy so screen readers can still offer cancellation.
    const warningLoading =
      disconnectFirst && loadedLocale !== next.effectiveLanguage && !languageCatalogFailed;
    elements.loginButton.setAttribute("aria-busy", String(pending || warningLoading));
    setDisabled(
      elements.loginButton,
      pending ||
        communicationFailed ||
        next.profile !== null ||
        Boolean(next.profileRetry) ||
        next.error === "storage_unavailable" ||
        next.status === "disconnecting",
    );
    setText(
      elements.webLoginButtonLabel,
      message(
        canCancel
          ? "webSignInPending"
          : disconnectFirst && !pending
            ? "webSignInDisconnect"
            : "webSignIn",
      ),
    );
  }
}

async function signInOnWeb(): Promise<void> {
  const current = snapshot;
  if (current?.profile !== null || elements.loginButton.disabled) return;
  const disconnectFirst = webLoginRequiresDisconnect(current);
  // Show the new state immediately, but never treat a click during translation
  // as consent to disconnect. After the catalog deadline the fallback is final.
  if (disconnectFirst && loadedLocale !== current.effectiveLanguage && !languageCatalogFailed)
    return;
  // A state change must display the disconnection warning before accepting its consent.
  if (elements.loginForm.dataset.disconnect !== String(disconnectFirst)) {
    renderWebLogin(current);
    return;
  }
  const attempt = Symbol();
  loginPending = attempt;
  renderWebLogin(current);
  try {
    await request({ type: "web_login", disconnectFirst });
  } finally {
    if (loginPending === attempt) loginPending = null;
    if (snapshot) renderWebLogin(snapshot);
  }
}

function refreshNetwork(): void {
  const confirmation = confirmedSnapshotSequence;
  const requestedAt = Date.now();
  void request({ type: "refresh_network" }).then((response) => {
    if (!response.transportFailed || response.stale || confirmation !== confirmedSnapshotSequence)
      return;
    const observation = snapshot?.network;
    if (!observation || (observation.ip === null && observation.status !== "checking")) return;
    // Let a recent result finish its cache lifetime. A preview or a check has only
    // the probe deadline. A newer publication always supersedes the failed request.
    snapshotOrder.expireNetworkAfterFailure(observation, requestedAt, () => {
      if (confirmation !== confirmedSnapshotSequence || !snapshot) return;
      snapshot = {
        ...snapshot,
        network: {
          ...observation,
          status: "unavailable",
          ip: null,
          latencyMs: null,
          checkedAt: null,
        },
      };
      renderNetwork(snapshot);
    });
  });
}

function pollVisiblePopup(): void {
  if (document.visibilityState !== "visible") return;
  if (snapshot?.profile) refreshNetwork();
  else if (snapshot?.profileRetry && !communicationFailed) {
    renderSecurity(snapshot);
    if (snapshot.profileRetry.automatic && !snapshotOrder.profileRetryRemaining())
      void retryConnection();
  } else if (
    snapshot?.error === "storage_unavailable" &&
    typeof snapshot.profileRetryAt === "number" &&
    Date.now() >= snapshot.profileRetryAt &&
    !communicationFailed
  )
    void retryConnection();
  // The first diagnostics read may have found the worker starting. Nothing else asks
  // again: without this the automatic-reporting control stays disabled until the worker
  // happens to broadcast.
  if (
    (!diagnostics.available || diagnostics.state?.autoReportingUnavailable) &&
    !diagnosticsPending
  )
    refreshDiagnosticsState();
}

/** Reads the diagnostics state, one request at a time. */
function refreshDiagnosticsState(): void {
  if (diagnosticsStateRequest) return;
  const pending = diagnostics.request({ type: "diagnostics_state" }).finally(() => {
    if (diagnosticsStateRequest === pending) diagnosticsStateRequest = null;
  });
  diagnosticsStateRequest = pending;
}

function renderNetwork(next: AppSnapshot): void {
  const observation = next.network;
  const isVpn = next.protected;
  const measured = observation.status === "ready" || observation.status === "checking";
  const matchesRoute =
    observation.ip !== null &&
    (isVpn
      ? // The IPv4 last measured through this location is known before its check starts.
        (measured || observation.status === "idle") &&
        observation.mode === "vpn" &&
        observation.locationId === next.activeLocationId
      : measured &&
        observation.mode === "direct" &&
        !next.protectionRequested &&
        !next.trafficBlocked);
  const label = message(isVpn ? "vpnIp" : "publicIp");
  const value = communicationFailed
    ? message("ipUnavailable")
    : matchesRoute
      ? (observation.ip ?? message("ipUnavailable"))
      : message(observation.status === "checking" ? "ipChecking" : "ipUnavailable");
  const isolated = matchesRoute && !communicationFailed && observation.ip !== null;
  // Screen readers read this line again whenever it is written. The popup asks for the
  // address every few seconds: the line is written when it changes, not at each answer.
  setContent(elements.publicIp, JSON.stringify([label, value, isolated]), () => [
    `${label} · `,
    isolated ? isolatedText(value, "ltr") : value,
  ]);
  // An address known from the previous measurement of this location is still being
  // checked on the new route.
  elements.publicIp.setAttribute(
    "aria-busy",
    String(
      !communicationFailed && (observation.status === "checking" || (matchesRoute && !measured)),
    ),
  );
  elements.publicIp.title = message("ipLookupExplanation");
}

/** Whether the recovery panel takes the place of the status card. */
function showsRecovery(next: AppSnapshot): boolean {
  const recovering = next.protectionRequested && !next.protected;
  // Without an account there is no status card to say that a stop is under way.
  const progress =
    isConnectionProgress(next) && (next.profile !== null || next.status !== "disconnecting");
  return (
    communicationFailed ||
    (next.profile === null &&
      (Boolean(next.profileRetry) || next.error === "storage_unavailable")) ||
    next.blockingScope === "unverified" ||
    (!progress && (recovering || next.trafficBlocked))
  );
}

/**
 * Another extension holds the proxy of the browser, which lets one extension at a time
 * set it. FuzeVPN can do nothing about it, and trying again fails for as long as the
 * other one is active: the recovery panel then says what happens and what the user can
 * do, in place of its usual text and of the error banner. The panel belongs to the view
 * of an account: without one, the banner of the sign-in view still says the error.
 */
function showsProxyConflict(next: AppSnapshot): boolean {
  return (
    !communicationFailed &&
    next.profile !== null &&
    next.error === "proxy_controlled_by_extension" &&
    showsRecovery(next)
  );
}

/** Whether a stop leaves nothing to ask for: one which the extension did not take up can be. */
function stopUnderWay(next: AppSnapshot): boolean {
  return next.status === "disconnecting" && !(stopRequestPending && stopSlow);
}

function renderSecurity(state: PopupSnapshot): void {
  const next = withRequestedStop(state);
  followStop(next.status === "disconnecting");
  setDisabled(elements.logoutButton, communicationFailed || !next.profile);
  setDisabled(elements.manageDevicesButton, communicationFailed || !next.profile);
  renderRecovery(next);
  renderProtectionSettings(next);
  // Everything in the account group needs an account: it leaves with the session.
  elements.accountSettings.classList.toggle("hidden", next.profile === null);
  setText(elements.accountEmail, next.profile?.email ?? "");
}

function renderRecovery(next: PopupSnapshot): void {
  const showRecovery = showsRecovery(next);
  const proxyConflict = showsProxyConflict(next);
  const action = recoveryAction(next);
  const waiting =
    !communicationFailed && next.profileRetry ? snapshotOrder.profileRetryRemaining() : 0;
  const accountOnly = awaitingFirstProfile();
  // An extension which no longer answers may not be stopping anything, unless it was just asked.
  const stopping =
    next.status === "disconnecting" && (!communicationFailed || Boolean(stopRequestPending));
  const stopHelp = stopAnnouncement();
  elements.recoveryPanel.classList.toggle("hidden", !showRecovery);
  elements.recoveryDisconnectButton.classList.toggle("hidden", accountOnly);
  elements.recoveryHelp.classList.toggle("hidden", accountOnly || (stopping && !stopHelp));
  elements.statusCard.classList.toggle("hidden", showRecovery);
  // Recovery must retain access to the selector so an empty catalogue can be refreshed.
  elements.locationCard.classList.remove("hidden");
  elements.protectButton.classList.toggle("hidden", showRecovery);
  renderRetryLabel();
  setText(elements.recoveryStatus, message(recoveryStatusKey(next, proxyConflict)));
  setText(elements.recoveryHelp, stopping ? stopHelp : recoveryHelp(next, proxyConflict, action));
  // It worked for days, then this: the reason is one question away, closed by default.
  elements.recoveryWhy.classList.toggle("hidden", !proxyConflict);
  if (!proxyConflict && elements.recoveryWhy.open) elements.recoveryWhy.open = false;
  setDisabled(elements.retryButton, retryDisabled());
  setDisabled(elements.recoveryDisconnectButton, stopUnderWay(next));

  function awaitingFirstProfile(): boolean {
    return (
      !communicationFailed &&
      next.profile === null &&
      action === "read_account" &&
      next.blockingScope === "none" &&
      !next.protectionRequested &&
      !next.trafficBlocked &&
      !next.protected
    );
  }

  function stopAnnouncement(): string {
    // The panel is read out: a stop which its title already announces is not said twice.
    const announced = !proxyConflict && !communicationFailed && next.blockingScope !== "unverified";
    if (stopSlow) return message("disconnectSlow");
    return announced ? "" : message("statusDisconnecting");
  }

  function renderRetryLabel(): void {
    const signIn = !communicationFailed && action === "sign_in";
    const retryLabel = message(signIn ? "signIn" : "retryConnection");
    // The panel is read out when it changes: its countdown is seen, and heard when it ends.
    elements.retryButton.setAttribute("aria-live", waiting ? "off" : "polite");
    setText(
      elements.retryButton,
      waiting
        ? `${retryLabel} (${String(Math.floor(waiting / 60))}:${String(waiting % 60).padStart(2, "0")})`
        : retryLabel,
    );
  }

  function retryDisabled(): boolean {
    // A communication failure offers a new state read regardless of the previous state.
    if (communicationFailed) return stateReadPending;
    if (connectionRetryPending || waiting > 0) return true;
    if (action === "resume_exclusions") return exclusionRequestPending;
    if (action === "reconnect") {
      // Resuming a start-up interrupted by storage needs no location.
      return (
        (!next.selectedLocationId && next.error !== "storage_unavailable") || isBusy(next.status)
      );
    }
    return action === "sign_in" && isBusy(next.status);
  }
}

function recoveryStatusKey(next: PopupSnapshot, proxyConflict: boolean): string {
  if (proxyConflict) return "proxyConflictTitle";
  if (communicationFailed || next.blockingScope === "unverified") return "securityBlockUnverified";
  if (next.status === "disconnecting") return "statusDisconnecting";
  if (next.blockingScope === "except_excluded") return "statusBlockedExceptions";
  if (!next.trafficBlocked) return "statusProtectionUnavailable";
  return next.nextRetryAt !== null || next.status === "connecting"
    ? "statusBlockedRetry"
    : "statusBlockedAction";
}

function recoveryHelp(
  next: PopupSnapshot,
  proxyConflict: boolean,
  action: ReturnType<typeof recoveryAction>,
): string {
  // Protection comes back by itself: the button named here is the one that gives it up.
  if (proxyConflict && next.protectionRequested)
    return message("proxyConflictHelp", [message("disconnect")]);
  if (communicationFailed) return message("recoveryHelp");
  if (action === "sign_in") return message("sessionRefusedHelp");
  // Reconnecting finishes an interrupted change of exclusions first.
  if (
    action === "resume_exclusions" ||
    (next.siteExclusionsAvailable &&
      next.siteExclusions.error &&
      (next.error === null ||
        (!next.protectionRequested && !exclusionsUnread(next.siteExclusions))))
  )
    return exclusionRequestFailed
      ? exclusionTrouble(next.siteExclusions)
      : message("siteExclusionsInterrupted");
  return message("recoveryHelp");
}

function renderProtectionSettings(next: PopupSnapshot): void {
  const preferences = securityPreferencesWanted ?? next.securityPreferences;
  // Choices which could not be read are neither on nor off, and cannot be changed blindly.
  const unread = next.securityPreferencesUnread === true;
  for (const [control, enabled] of [
    [elements.killSwitchEnabled, preferences.killSwitchEnabled],
    [elements.webRtcProtectionEnabled, preferences.webRtcProtectionEnabled],
  ] as const) {
    control.checked = enabled && !unread;
    control.indeterminate = unread;
    setDisabled(control, communicationFailed || unread || Boolean(securityPreferencesPending));
  }
  setText(
    elements.securityState,
    communicationFailed
      ? message("extensionCommunicationError")
      : message("securityEffectiveState", [
          message(
            next.blockingScope === "unverified"
              ? "securityBlockUnverified"
              : next.blockingScope === "except_excluded"
                ? "securityBlockedExceptions"
                : next.trafficBlocked
                  ? "securityBlocked"
                  : "securityNotBlocked",
          ),
          message(next.webRtcProtected ? "securityWebRtcActive" : "securityWebRtcInactive"),
        ]),
  );
}

function canDisconnect(next: AppSnapshot): boolean {
  return (
    next.protected ||
    next.protectionRequested ||
    next.trafficBlocked ||
    next.status === "connecting" ||
    next.status === "refreshing"
  );
}

function renderError(next: AppSnapshot): void {
  // Only the verification panel counts down. A second, static alert goes stale.
  const error =
    next.profile && next.error === "verification_email_cooldown" && next.retryAfterSeconds !== null
      ? null
      : next.error;
  const stateText = communicationFailed
    ? message("extensionCommunicationError")
    : error
      ? errorMessage(error, next.retryAfterSeconds)
      : "";
  // What became of a command is another matter than the error of the state, which may
  // have been there before it and stay after it.
  const notice = abandonedNotice(next);
  const commandText =
    notice ||
    (timedOutCommand && !communicationFailed && !error ? message("error_request_timeout") : "");
  const lines = (...texts: string[]) => [...new Set(texts.filter(Boolean))].join("\n");
  const text = lines(stateText, commandText);
  renderErrorBanners();
  elements.retryUncertainConnectionButton.classList.toggle(
    "hidden",
    next.error !== "proxy_creation_uncertain",
  );
  setDisabled(
    elements.retryUncertainConnectionButton,
    communicationFailed || Boolean(connectionRetryPending) || isBusy(next.status),
  );
  renderVerification(next);
  elements.errorManageDevicesButton.classList.toggle(
    "hidden",
    communicationFailed || (next.error !== "device_limit" && next.error !== "device_revoked_limit"),
  );
  setDisabled(elements.errorManageDevicesButton, communicationFailed || isBusy(next.status));

  function renderErrorBanners(): void {
    // The recovery panel says a conflict over the proxy itself, with what to do. The stop which
    // takes the place of that panel ends the conflict: it is no news to alert to by then.
    const conflictTold =
      showsProxyConflict(next) ||
      (!communicationFailed &&
        next.status === "disconnecting" &&
        error === "proxy_controlled_by_extension");
    const bannerText = conflictTold ? commandText : text;
    elements.errorBanner.classList.toggle("hidden", !bannerText || next.profile === null);
    elements.loginErrorBanner.classList.toggle("hidden", !text || next.profile !== null);
    setText(elements.errorMessage, bannerText);
    setText(elements.loginErrorMessage, text);
    setText(elements.settingsError, text);
    elements.settingsError.classList.toggle("hidden", !text);
  }
}

/**
 * What to say of the command which was given up, or nothing while a state under way may
 * still show what it asked for. `types` limits it to the commands of one dialog.
 */
function abandonedNotice(next: AppSnapshot, types?: readonly CommandType[]): string {
  if (abandoned && isSettled(abandoned, next)) abandoned = null;
  if (
    !abandoned ||
    communicationFailed ||
    (isBusy(next.status) && followsConnection(abandoned.type)) ||
    (next.webLoginPending && abandoned.type === "web_login") ||
    // The service is asked again what it holds before anything is said of this choice.
    ((abandoned.type === "set_ad_blocking" || abandoned.type === "set_ad_blocking_level") &&
      adBlockingPending) ||
    (types && !types.includes(abandoned.type))
  )
    return "";
  return message(abandonedMessage(abandoned, next));
}

function renderLogoutOutcome(next: AppSnapshot): void {
  const outcome = next.profile === null && !communicationFailed ? next.logoutOutcome : null;
  elements.logoutResult.classList.toggle("hidden", !outcome);
  if (!outcome) {
    setText(elements.logoutApiStatus, "");
    setText(elements.logoutProxyStatus, "");
    return;
  }
  const keys = {
    pending: "logoutRevocationPending",
    confirmed: "logoutRevocationConfirmed",
    unconfirmed: "logoutRevocationUnconfirmed",
  };
  setText(elements.logoutApiStatus, message(keys[outcome.apiSession]));
  setText(elements.logoutProxyStatus, message(keys[outcome.proxySessions]));
  elements.logoutUnconfirmedHelp.classList.toggle(
    "hidden",
    outcome.apiSession !== "unconfirmed" && outcome.proxySessions !== "unconfirmed",
  );
}

function renderLocations(next: AppSnapshot): void {
  const loading = next.locationsStatus === "loading" || Boolean(locationsRefreshPending);
  // A refresh in flight replaces the failure of the previous one: never both at once.
  const failed = !loading && (next.locationsStatus === "error" || locationsRefreshFailed);
  const unknown = next.locations.length === 0 && next.locationsStatus !== "ready";
  renderLoadingStatus();
  const preferences = next.locationPreferences;
  const query = elements.locationSearch.value;
  const search = normalizeLocationSearch(query, locale).split(/\s+/).filter(Boolean);
  const hierarchical = locationFilter === "all" && search.length === 0;
  renderFilters();
  const failureText = locationFailureText();
  elements.locationPreferenceError.classList.toggle("hidden", !failureText);
  setText(elements.locationPreferenceError, failureText);
  // A closed dialog keeps its rows and flags until the next opening.
  if (!elements.locationDialog.open) return;
  const listKey = JSON.stringify([
    locale,
    accountEpoch,
    next.locations,
    // The end of a refresh must leave any row being pressed in place.
    unknown,
    preferences,
    next.selectedLocationId,
    isBusy(next.status),
    locationFilter,
    query,
    [...favoriteChanges],
    [...expandedLocationCountries],
    [...expandedLocationCities],
  ]);
  if (listKey === renderedLocations) return;
  const favoriteIds = new Set(preferences.favoriteIds);
  const visible = visibleLocations(next, favoriteIds, query, search.length > 0);
  elements.locationEmpty.classList.toggle("hidden", visible.length > 0 || unknown);
  setText(elements.locationEmpty, message(emptyLocationKey(next, search.length > 0)));
  const rows: HTMLElement[] = hierarchical
    ? buildLocationGroups(visible, locale).map((group) =>
        locationCountryGroup(group, next, favoriteIds),
      )
    : visible.map((location) => locationServerRow(location, next, favoriteIds));
  // An empty catalogue being restored cannot distinguish retired servers from saved ones.
  if (!unknown && locationFilter === "favorites" && search.length === 0) {
    rows.push(
      ...(preferences.unavailableFavoriteIds ?? []).map((id, index) =>
        unavailableFavoriteRow(id, index),
      ),
    );
  }
  const fallback =
    locationFilters().find(([filter]) => filter === locationFilter)?.[1] ??
    elements.closeLocationButton;
  renderedLocations = listKey;
  replaceListChildren(elements.locationList, rows, fallback);

  function renderLoadingStatus(): void {
    setDisabled(elements.refreshLocationsButton, loading || !next.profile);
    elements.refreshLocationsButton.setAttribute("aria-busy", String(loading));
    const refreshLabel = message(loading ? "refreshingLocations" : "refreshLocations");
    elements.refreshLocationsButton.setAttribute("aria-label", refreshLabel);
    elements.refreshLocationsButton.title = refreshLabel;
    elements.refreshLocationsButton.classList.toggle("refreshing", loading);
    elements.locationList.setAttribute("aria-busy", String(loading));
    elements.locationLoadStatus.classList.toggle("hidden", !loading && !failed);
    // Read out only: shown, it would move the rows which are already there.
    elements.locationLoadStatus.classList.toggle("sr-only", loading && next.locations.length > 0);
    setText(
      elements.locationLoadStatus,
      message(failed ? "locationsRefreshError" : "refreshingLocations"),
    );
  }

  function renderFilters(): void {
    elements.locationHierarchyHelp.classList.toggle(
      "hidden",
      !hierarchical || !next.locations.length,
    );
    for (const [filter, button] of locationFilters()) {
      button.setAttribute("aria-pressed", String(filter === locationFilter));
    }
    elements.automaticLocationButton.setAttribute("aria-pressed", String(preferences.automatic));
    setDisabled(
      elements.automaticLocationButton,
      isBusy(next.status) || Boolean(automaticSelectionPending) || !next.locations.length,
    );
  }

  function locationFailureText(): string {
    const failure =
      locationFavoriteFailure ??
      locationPreferenceFailure ??
      (next.error === "server_full" || next.error === "capacity_unavailable" ? next.error : null);
    if (failure === "transport") return message("extensionCommunicationError");
    if (failure === "save") return message("locationSaveError");
    if (failure) return errorMessage(failure, next.retryAfterSeconds);
    // The banner is behind this dialog for as long as it is open.
    return abandonedNotice(next, LOCATION_DIALOG_COMMANDS);
  }
}

function visibleLocations(
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
  query: string,
  searching: boolean,
): Location[] {
  const preferences = next.locationPreferences;
  const recentIds = new Set(preferences.recentIds);
  const visible = next.locations.filter((location) => {
    if (locationFilter === "favorites" && !favoriteIds.has(location.id)) return false;
    if (locationFilter === "recent" && !recentIds.has(location.id)) return false;
    if (!searching) return true;
    const text = [
      location.displayName,
      locationLabel(location, next, true),
      location.city,
      countryLabel(location.countryCode, countryNames),
    ].join(" ");
    return matchesLocationSearch(text, location.countryCode, query, locale);
  });
  const rank = (location: Location): number => {
    if (locationFilter === "recent") return preferences.recentIds.indexOf(location.id);
    if (favoriteIds.has(location.id)) return -1;
    const recent = preferences.recentIds.indexOf(location.id);
    return recent >= 0 ? recent : preferences.recentIds.length;
  };
  visible.sort((left, right) => rank(left) - rank(right));
  return visible;
}

function emptyLocationKey(next: AppSnapshot, searching: boolean): string {
  const preferences = next.locationPreferences;
  // A failed read cannot establish that the account has no favorites.
  if (preferences.unavailable && locationFilter !== "all" && !searching)
    return "error_storage_unavailable";
  if (
    locationFilter === "favorites" &&
    !preferences.favoriteIds.length &&
    preferences.unavailableFavoriteIds?.length
  )
    return "noAvailableFavoriteLocations";
  if (!next.locations.length) return "noAvailableLocations";
  if (searching) return "noMatchingLocations";
  if (locationFilter === "favorites") return "noFavoriteLocations";
  if (locationFilter === "recent") return "noRecentLocations";
  return "noAvailableLocations";
}

function unavailableFavoriteRow(id: string, index: number): HTMLElement {
  const row = document.createElement("div");
  row.className = "location-row location-unavailable-favorite";
  const label = message("unavailableFavoriteLocation", [formatCount(index + 1, locale)]);
  const title = document.createElement("span");
  title.className = "location-unavailable-label";
  title.textContent = label;
  row.append(title, favoriteButton(id, label, true));
  return row;
}

function locationServerRow(
  location: Location,
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
): HTMLElement {
  const preferences = next.locationPreferences;
  const row = document.createElement("div");
  row.className = "location-row location-server-row";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "location-option";
  button.dataset.focusKey = location.id;
  const selected = location.id === next.selectedLocationId && !preferences.automatic;
  button.classList.toggle("selected", selected);
  button.setAttribute("aria-pressed", String(selected));
  const title = document.createElement("span");
  title.className = "option-title";
  title.dir = "auto";
  title.textContent = locationLabel(location, next, true);
  const country = document.createElement("span");
  country.className = "option-country";
  country.textContent = [countryLabel(location.countryCode, countryNames), location.city]
    .filter(Boolean)
    .join(" · ");
  // Nested rows hide the geography, but the control must still stand on its own.
  button.setAttribute("aria-label", `${title.textContent} · ${country.textContent}`);
  button.append(countryFlag(location.countryCode), title, country);
  // As for the exclusions: a disabled row would lose the keyboard focus of its own click.
  button.setAttribute("aria-disabled", String(isBusy(next.status)));
  button.addEventListener("click", () => selectLocation(location.id));
  row.append(
    button,
    favoriteButton(location.id, locationLabel(location, next), favoriteIds.has(location.id)),
  );
  return row;
}

function selectLocation(locationId: string): void {
  const current = snapshot;
  if (
    !current?.profile ||
    isBusy(current.status) ||
    !current.locations.some(({ id }) => id === locationId)
  )
    return;
  if (
    locationId === current.selectedLocationId &&
    !current.selectedLocationProvisional &&
    !current.locationPreferences.unavailable &&
    !locationSelectionPending &&
    !automaticSelectionPending &&
    !current.locationPreferences.automatic &&
    current.error !== "server_full" &&
    (!current.protected || locationId === current.activeLocationId)
  ) {
    elements.locationDialog.close();
    return;
  }
  const type = current.protected ? "change_location" : "select_location";
  let epoch = accountEpoch;
  const opening = locationDialogEpoch;
  let selection = locationSelectionRequest;
  const sending = () => {
    epoch = accountEpoch;
    selection = ++locationSelectionRequest;
    locationSelectionPending = true;
    locationPreferenceFailure = null;
    locationFavoriteFailure = null;
  };
  sending();
  void request({ type, locationId }, undefined, sending)
    .then((response) => {
      if (
        epoch !== accountEpoch ||
        opening !== locationDialogEpoch ||
        selection !== locationSelectionRequest ||
        response.superseded
      )
        return;
      locationPreferenceFailure = locationCommandFailure(response);
      if (response.ok || response.effectConfirmed) elements.locationDialog.close();
      renderSnapshot(response.snapshot);
    })
    .catch(() => {
      if (
        epoch !== accountEpoch ||
        opening !== locationDialogEpoch ||
        selection !== locationSelectionRequest
      )
        return;
      locationPreferenceFailure = "transport";
      if (snapshot) renderLocations(snapshot);
    })
    .finally(() => {
      if (epoch !== accountEpoch || selection !== locationSelectionRequest) return;
      locationSelectionPending = false;
    });
}

function locationCountryGroup(
  group: ReturnType<typeof buildLocationGroups>[number],
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
): HTMLElement {
  const section = document.createElement("section");
  section.className = "location-country-group";
  section.dataset.countryCode = group.countryCode;
  const label = countryLabel(group.countryCode, countryNames);
  const content = document.createElement("div");
  content.className = "location-group-children location-cities";
  content.id = `location-cities-${encodeURIComponent(group.countryCode)}`;
  content.hidden = !expandedLocationCountries.has(group.countryCode);
  content.append(
    ...group.cities.map((city) => locationCityGroup(group.countryCode, city, next, favoriteIds)),
  );
  const row = document.createElement("div");
  row.className = "location-group-row";
  const select = locationGroupSelect(label, group.locations, next, "locationCountrySelect", () => {
    const current = snapshot;
    if (!current) return;
    const locations =
      buildLocationGroups(current.locations, locale).find(
        (currentGroup) => currentGroup.countryCode === group.countryCode,
      )?.locations ?? [];
    const selected = chooseGroupLocation(locations, current);
    if (selected) selectLocation(selected.id);
  });
  select.dataset.countryCode = group.countryCode;
  select.dataset.focusKey = `country:${group.countryCode}`;
  select.prepend(countryFlag(group.countryCode));
  row.append(
    select,
    locationDisclosure(
      `country:${group.countryCode}`,
      label,
      content,
      expandedLocationCountries,
      group.countryCode,
      "locationShowCities",
      "locationHideCities",
    ),
  );
  section.append(row, content);
  return section;
}

function locationCityGroup(
  countryCode: string,
  city: ReturnType<typeof buildLocationGroups>[number]["cities"][number],
  next: AppSnapshot,
  favoriteIds: ReadonlySet<string>,
): HTMLElement {
  const section = document.createElement("section");
  section.className = "location-city-group";
  section.dataset.cityKey = city.key;
  const onlyLocation = city.locations.length === 1 ? city.locations[0] : undefined;
  const label =
    city.city || (onlyLocation ? locationLabel(onlyLocation, next, true) : message("location"));
  const row = document.createElement("div");
  row.className = "location-group-row";
  const select = locationGroupSelect(label, city.locations, next, "locationCitySelect", () => {
    const current = snapshot;
    if (!current) return;
    const candidates =
      buildLocationGroups(current.locations, locale)
        .find((group) => group.countryCode === countryCode)
        ?.cities.find((group) => group.key === city.key)?.locations ?? [];
    const selected = chooseGroupLocation(candidates, current);
    if (selected) selectLocation(selected.id);
  });
  select.classList.add("location-city-select");
  select.dataset.countryCode = countryCode;
  select.dataset.cityKey = city.key;
  select.dataset.focusKey = `city:${city.key}`;
  row.append(select);
  if (onlyLocation) {
    const location = onlyLocation;
    row.classList.add("location-single-server");
    row.append(
      favoriteButton(location.id, locationLabel(location, next), favoriteIds.has(location.id)),
    );
    section.append(row);
  } else {
    const content = document.createElement("div");
    content.className = "location-group-children location-servers";
    content.id = `location-servers-${encodeURIComponent(city.key)}`;
    content.hidden = !expandedLocationCities.has(city.key);
    content.append(
      ...city.locations.map((location) => locationServerRow(location, next, favoriteIds)),
    );
    row.append(
      locationDisclosure(
        `city:${city.key}`,
        city.sharedName ? `${label} · ${countryLabel(countryCode, countryNames)}` : label,
        content,
        expandedLocationCities,
        city.key,
        "locationShowServers",
        "locationHideServers",
      ),
    );
    section.append(row, content);
  }
  return section;
}

function locationGroupSelect(
  label: string,
  locations: Location[],
  next: AppSnapshot,
  labelKey: string,
  select: () => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "location-option location-group-select";
  const first = locations[0];
  const target =
    labelKey === "locationCitySelect" && first
      ? `${label} · ${countryLabel(first.countryCode, countryNames)}`
      : label;
  button.title = message(labelKey, [target]);
  button.setAttribute("aria-label", button.title);
  // As for the exclusions: a disabled row would lose the keyboard focus of its own click.
  button.setAttribute("aria-disabled", String(isBusy(next.status)));
  const selected =
    !next.locationPreferences.automatic &&
    locations.some((location) => location.id === next.selectedLocationId);
  button.classList.toggle("selected", selected);
  button.setAttribute("aria-pressed", String(selected));
  const title = document.createElement("span");
  title.className = "option-title";
  title.dir = "auto";
  title.textContent = label;
  const count = document.createElement("span");
  count.className = "option-country";
  count.textContent = message("locationAvailableServers", [formatCount(locations.length, locale)]);
  if (first) {
    count.id = `${labelKey}-count-${encodeURIComponent(JSON.stringify(first.id))}`;
    button.setAttribute("aria-describedby", count.id);
  }
  button.append(title, count);
  button.addEventListener("click", select);
  return button;
}

function locationDisclosure(
  focusKey: string,
  label: string,
  content: HTMLElement,
  expanded: Set<string>,
  key: string,
  showKey: string,
  hideKey: string,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "location-disclosure";
  button.dataset.focusKey = `expand:${focusKey}`;
  button.setAttribute("aria-expanded", String(!content.hidden));
  button.setAttribute("aria-controls", content.id);
  const title = message(content.hidden ? showKey : hideKey, [label]);
  button.setAttribute("aria-label", title);
  button.title = title;
  const chevron = document.createElement("span");
  chevron.className = "location-chevron";
  chevron.setAttribute("aria-hidden", "true");
  button.append(chevron);
  button.addEventListener("click", () => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    if (snapshot) renderLocations(snapshot);
  });
  return button;
}

function favoriteButton(id: string, label: string, selected: boolean): HTMLButtonElement {
  const favorite = document.createElement("button");
  favorite.type = "button";
  favorite.className = "location-favorite";
  favorite.dataset.focusKey = `favorite:${id}`;
  favorite.setAttribute("aria-pressed", String(selected));
  const favoriteLabel = message(selected ? "removeFavorite" : "addFavorite", [label]);
  favorite.setAttribute("aria-label", favoriteLabel);
  favorite.title = favoriteLabel;
  favorite.textContent = selected ? "★" : "☆";
  const key = JSON.stringify([accountEpoch, id]);
  const pending = favoriteChanges.has(key);
  favorite.setAttribute("aria-disabled", String(pending));
  favorite.setAttribute("aria-busy", String(pending));
  favorite.addEventListener("click", () => {
    if (!snapshot?.profile || favoriteChanges.has(key)) return;
    let epoch = accountEpoch;
    const opening = locationDialogEpoch;
    let selection = locationSelectionRequest;
    let change = key;
    const current = () =>
      epoch === accountEpoch &&
      opening === locationDialogEpoch &&
      selection === locationSelectionRequest;
    const sending = () => {
      favoriteChanges.delete(change);
      epoch = accountEpoch;
      selection = locationSelectionRequest;
      change = JSON.stringify([epoch, id]);
      favoriteChanges.add(change);
      // A new toggle replaces the failure of an earlier one, never a refused selection.
      locationFavoriteFailure = null;
      if (snapshot) renderLocations(snapshot);
    };
    const preferences = snapshot.locationPreferences;
    const value = ![
      ...preferences.favoriteIds,
      ...(preferences.unavailableFavoriteIds ?? []),
    ].includes(id);
    sending();
    void request(
      { type: "set_location_favorite", locationId: id, favorite: value },
      undefined,
      sending,
    )
      .then((response) => {
        if (!current() || response.superseded) return;
        const failure = locationCommandFailure(response);
        if (failure) locationFavoriteFailure = failure;
        renderSnapshot(response.snapshot);
      })
      .catch(() => {
        if (current()) locationFavoriteFailure = "transport";
      })
      .finally(() => {
        favoriteChanges.delete(change);
        if (epoch === accountEpoch && snapshot) renderLocations(snapshot);
      });
  });
  return favorite;
}

function locationFilters(): ["all" | "favorites" | "recent", HTMLButtonElement][] {
  return [
    ["all", elements.allLocationsFilter],
    ["favorites", elements.favoriteLocationsFilter],
    ["recent", elements.recentLocationsFilter],
  ];
}

function isolatedText(value: string, direction: "auto" | "ltr" = "auto"): HTMLElement {
  const node = document.createElement("bdi");
  node.dir = direction;
  node.textContent = value;
  return node;
}

function renderDevices(next: AppSnapshot): void {
  const limit = next.deviceLimit;
  const quotaUnknown = limit === null || next.deviceListIncomplete;
  // Only a complete list can establish that a refused device has since gone.
  if (!quotaUnknown) {
    for (const deviceId of deviceRefusals.keys())
      if (!next.devices.some((device) => device.deviceId === deviceId))
        deviceRefusals.delete(deviceId);
  }
  const refreshing = Boolean(devicesRefreshPending);
  // Every failure which still stands is reported, each reason once.
  const failures = [
    ...new Set(
      [...(devicesFailure ? [devicesFailure] : []), ...deviceRefusals.values()].map((failure) =>
        failure.transport
          ? message("extensionCommunicationError")
          : errorMessage(failure.code, failure.retryAfter),
      ),
    ),
  ].join("\n");
  const devicesText = [failures, abandonedNotice(next, ["delete_device"])]
    .filter(Boolean)
    .join("\n");
  elements.devicesError.classList.toggle("hidden", !devicesText);
  // An alert is read when it is written: it is written when it changes.
  setText(elements.devicesError, devicesText);
  setText(
    elements.deviceCount,
    quotaUnknown
      ? message(refreshing ? "deviceQuotaLoading" : "deviceQuotaUnknown")
      : message("deviceCount", [
          formatCount(next.devices.length, locale),
          formatCount(limit, locale),
        ]),
  );
  setDisabled(elements.refreshDevicesButton, refreshing || isBusy(next.status));
  elements.refreshDevicesButton.classList.toggle("refreshing", refreshing);
  elements.refreshDevicesButton.setAttribute("aria-busy", String(refreshing));
  // As for the locations: rows are built for a list which is shown. The dialog renders
  // its list when it opens, with the refresh it starts.
  if (!elements.devicesDialog.open) return;
  const listKey = JSON.stringify([
    locale,
    accountEpoch,
    next.devices,
    next.currentDeviceId,
    isBusy(next.status) && next.status,
    // Only the empty list renders a loading message. Keep the original buttons
    // for the browser to restore focus when a confirmation closes.
    next.devices.length === 0 && refreshing,
    next.devices.length === 0 && quotaUnknown,
    [...deviceDeletions],
  ]);
  if (listKey === renderedDevices) return;
  const entries = buildDeviceRows();
  renderedDevices = listKey;
  replaceListChildren(
    elements.deviceList,
    entries,
    elements.refreshDevicesButton.disabled
      ? elements.closeDevicesButton
      : elements.refreshDevicesButton,
  );

  function buildDeviceRows(): HTMLElement[] {
    const rows: HTMLElement[] = [];
    if (next.devices.length === 0) {
      if (refreshing || !quotaUnknown) {
        const empty = document.createElement("p");
        empty.className = "muted";
        empty.textContent = refreshing ? message("loadingDevices") : message("noDevices");
        rows.push(empty);
      }
      return rows;
    }
    const displayNames = deviceRowNames(next);
    for (const device of next.devices)
      rows.push(
        deviceElement(
          device,
          next,
          displayNames.get(device.deviceId) ?? displayDeviceName(device, next.currentDeviceId),
        ),
      );
    return rows;
  }
}

/**
 * Replaces the rows of a list and keeps the keyboard focus which one of its buttons had.
 * When that button is gone, `neighbours` gives the focus to the nearest row which
 * remains; otherwise, and when none remains, `fallbackFocus` takes it.
 */
function replaceListChildren(
  list: HTMLElement,
  children: HTMLElement[],
  fallbackFocus: HTMLElement,
  neighbours = false,
): void {
  const active = document.activeElement;
  const focusKey =
    active instanceof HTMLButtonElement && list.contains(active) ? active.dataset.focusKey : null;
  const focusKeys = (): string[] =>
    Array.from(list.querySelectorAll<HTMLButtonElement>("button[data-focus-key]")).map(
      (button) => button.dataset.focusKey ?? "",
    );
  const previousKeys = neighbours && focusKey ? focusKeys() : [];
  const cityKey =
    active instanceof HTMLElement
      ? active.closest<HTMLElement>(".location-city-group")?.dataset.cityKey
      : null;
  const countryCode =
    active instanceof HTMLElement
      ? active.closest<HTMLElement>(".location-country-group")?.dataset.countryCode
      : null;
  const previousBounds =
    focusKey && list === elements.locationList ? active?.getBoundingClientRect() : undefined;
  list.replaceChildren(...children);
  if (focusKey !== null && focusKey !== undefined) restoreListFocus(focusKey);

  function restoreListFocus(previousKey: string): void {
    const visibleButtons = Array.from(list.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => !button.disabled && button.getClientRects().length > 0,
    );
    const replacement = [
      previousKey,
      cityKey ? `city:${cityKey}` : null,
      countryCode ? `country:${countryCode}` : null,
      neighbours ? focusNeighbour(previousKeys, previousKey, focusKeys()) : null,
    ]
      .map((key) => visibleButtons.find((button) => button.dataset.focusKey === key))
      .find(Boolean);
    const target = replacement ?? fallbackFocus;
    target.focus({ preventScroll: true });
    if (previousBounds && document.activeElement === target) {
      // The dialog scrolls, not its grid. Allow room for the sticky heading and focus ring.
      const dialog = elements.locationDialog;
      const bounds = dialog.getBoundingClientRect();
      const header = dialog.querySelector(".dialog-head")?.getBoundingClientRect();
      const offset = focusScrollOffset(previousBounds, target.getBoundingClientRect(), {
        top: (header?.bottom ?? bounds.top) + 6,
        bottom: bounds.bottom - 6,
      });
      if (offset) dialog.scrollTop += offset;
    }
  }
}

function displayDeviceName(device: Device, currentDeviceId: string | null): string {
  const currentLabel =
    currentBrowserName === "Firefox"
      ? message("deviceKindFirefox")
      : currentBrowserName === "Browser"
        ? message("deviceKindBrowser")
        : currentBrowserName;
  return deviceDisplayName(device, currentDeviceId, currentLabel, message("deviceKindBrowser"));
}

function deviceElement(device: Device, state: AppSnapshot, displayName: string): HTMLElement {
  const article = document.createElement("article");
  article.className = "device-item";
  const head = document.createElement("div");
  head.className = "device-head";
  const title = document.createElement("p");
  title.className = "device-name";
  title.append(isolatedText(displayName));
  if (device.deviceId === state.currentDeviceId) {
    const current = document.createElement("span");
    current.className = "device-current";
    current.textContent = message("currentDevice");
    title.append(current);
  }
  const kind = document.createElement("p");
  kind.className = "device-meta";
  kind.textContent = message(
    deviceKindMessageKey(device, state.currentDeviceId, currentBrowserName),
  );
  const created = document.createElement("p");
  created.className = "device-meta";
  created.textContent = message("deviceCreatedOn", [dateFormat.format(new Date(device.createdAt))]);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "delete-device-button";
  remove.dataset.focusKey = device.deviceId;
  remove.textContent = message("deleteDevice");
  remove.setAttribute("aria-label", deviceAccessibleName(message("deleteDevice"), displayName));
  const deletionKey = JSON.stringify([accountEpoch, device.deviceId]);
  remove.disabled = deviceIsHeld(device.deviceId, state) || deviceDeletions.has(deletionKey);
  remove.setAttribute("aria-busy", String(deviceDeletions.has(deletionKey)));
  remove.addEventListener("click", () => void deleteDevice(device.deviceId, deletionKey, remove));
  head.append(title);
  article.append(head, kind, created, remove);
  return article;
}

function deviceRowNames(next: AppSnapshot): ReadonlyMap<string, string> {
  return deviceDisplayNames(
    next.devices,
    (device) => displayDeviceName(device, next.currentDeviceId),
    locale,
    (device) => message(deviceKindMessageKey(device, next.currentDeviceId, currentBrowserName)),
  );
}

function restoreDeviceFocus(deviceId: string, remove: HTMLButtonElement, epoch: number): void {
  // A real list change can detach the dialog's native focus target.
  // Leave any focus the user already moved elsewhere alone.
  if (
    epoch === accountEpoch &&
    !remove.isConnected &&
    elements.devicesDialog.open &&
    !elements.confirmationDialog.open &&
    (document.activeElement === document.body ||
      document.activeElement === elements.devicesDialog ||
      elements.confirmationDialog.contains(document.activeElement))
  ) {
    const replacement = Array.from(
      elements.deviceList.querySelectorAll<HTMLButtonElement>("button[data-focus-key]"),
    ).find((button) => !button.disabled && button.dataset.focusKey === deviceId);
    const fallback = elements.refreshDevicesButton.disabled
      ? elements.closeDevicesButton
      : elements.refreshDevicesButton;
    (replacement ?? fallback).focus({ preventScroll: true });
  }
}

async function deleteDevice(
  deviceId: string,
  deletionKey: string,
  remove: HTMLButtonElement,
): Promise<void> {
  const current = snapshot;
  const currentDevice = current?.devices.find((device) => device.deviceId === deviceId);
  if (
    !current?.profile ||
    deviceIsHeld(deviceId, current) ||
    !currentDevice ||
    deviceDeletions.has(deletionKey)
  )
    return;
  const epoch = accountEpoch;
  const confirmationLocale = locale;
  const displayNames = deviceRowNames(current);
  const confirmationDisplayName =
    displayNames.get(deviceId) ?? displayDeviceName(currentDevice, current.currentDeviceId);
  if (
    !(await confirmAction(
      message("deleteDevice"),
      message("confirmDeleteDevice", [confirmationDisplayName]),
    ))
  ) {
    restoreDeviceFocus(deviceId, remove, epoch);
    return;
  }
  const latest = deletionTargetAfterConfirmation();
  if (!latest) return;
  const currentDisplayNames = deviceRowNames(latest);
  // What was confirmed is not what would be deleted, or cannot be deleted now.
  if (
    locale !== confirmationLocale ||
    deviceIsHeld(deviceId, latest) ||
    currentDisplayNames.get(deviceId) !== confirmationDisplayName
  ) {
    abandoned = abandonedCommand(
      { type: "delete_device", deviceId },
      latest.profile?.userId ?? null,
      false,
    );
    renderDevices(latest);
    return;
  }
  if (document.activeElement === remove) {
    const fallback = elements.refreshDevicesButton.disabled
      ? elements.closeDevicesButton
      : elements.refreshDevicesButton;
    fallback.focus({ preventScroll: true });
  }
  await sendDeviceDeletion(deviceId, deletionKey);

  function deletionTargetAfterConfirmation(): AppSnapshot | null {
    // Nothing is left to delete, or this account has nothing to do with it any more.
    if (
      epoch !== accountEpoch ||
      !snapshot?.profile ||
      !snapshot.devices.some((device) => device.deviceId === deviceId) ||
      deviceDeletions.has(deletionKey)
    )
      return null;
    return snapshot;
  }
}

function sendDeviceDeletion(deviceId: string, deletionKey: string): Promise<void> {
  let epoch = accountEpoch;
  let deletion = deletionKey;
  const sending = () => {
    deviceDeletions.delete(deletion);
    epoch = accountEpoch;
    deletion = JSON.stringify([epoch, deviceId]);
    ++devicesAction;
    deviceDeletions.add(deletion);
    devicesFailure = null;
    deviceRefusals.delete(deviceId);
    if (snapshot) renderDevices(snapshot);
  };
  sending();
  return request({ type: "delete_device", deviceId }, undefined, sending)
    .then((response) => {
      if (epoch !== accountEpoch || response.superseded) return;
      // The outcome of this deletion is its own: a refresh or another deletion started
      // before this reply neither hides its refusal nor is hidden by its success.
      const failure = deviceFailure(response);
      // A failure which left the device listed stays reported until it is gone. One
      // which followed its removal names no device: the next device command replaces it.
      const listed = response.snapshot.devices.some((device) => device.deviceId === deviceId);
      if (failure && listed) deviceRefusals.set(deviceId, failure);
      else if (failure) devicesFailure = failure;
      renderSnapshot(response.snapshot);
    })
    .finally(() => {
      deviceDeletions.delete(deletion);
      if (epoch === accountEpoch && snapshot) renderDevices(snapshot);
    });
}

function countryFlag(code: string): HTMLImageElement {
  const flag = document.createElement("img");
  flag.className = "country-flag";
  flag.alt = "";
  flag.setAttribute("aria-hidden", "true");
  flag.width = 24;
  flag.height = 18;
  flag.decoding = "async";
  flag.src = extensionApi.runtime.getURL(countryFlagPath(code));
  flag.addEventListener(
    "error",
    () => {
      flag.src = extensionApi.runtime.getURL("flags/unknown.svg");
    },
    { once: true },
  );
  return flag;
}

/** A change under way, whose end the state will say: nothing has to be recovered yet. */
function isConnectionProgress(next: AppSnapshot): boolean {
  return (
    !communicationFailed &&
    next.blockingScope !== "unverified" &&
    // An error beside a stop or a change of the exclusions was there before it.
    (next.status === "disconnecting" ||
      appliesExclusions(next) ||
      (next.error === null && isBusy(next.status)))
  );
}

function statusKey(next: AppSnapshot): string {
  const { status, protected: protectedState } = next;
  if (isConnectionProgress(next)) {
    if (status === "refreshing") return "statusRefreshing";
    if (status === "disconnecting") return "statusDisconnecting";
    if (appliesExclusions(next)) return "applyingChange";
    return protectedState ? "statusChanging" : "statusConnecting";
  }
  if (next.trafficBlocked)
    return next.nextRetryAt !== null || status === "connecting"
      ? "statusBlockedRetry"
      : "statusBlockedAction";
  if (status === "refreshing") return "statusRefreshing";
  if (status === "connecting") return protectedState ? "statusChanging" : "statusConnecting";
  if (status === "disconnecting") return "statusDisconnecting";
  if (protectedState) return "statusProtected";
  if (status === "error") return "statusError";
  return "statusDisconnected";
}

function statusClass(status: MachineState, protectedState: boolean): string {
  if (status === "blocked") return "blocked";
  if (status === "refreshing" || status === "connecting" || status === "disconnecting")
    return "reconnecting";
  if (protectedState) return "connected";
  return status === "error" ? "error" : "disconnected";
}

function isBusy(status: MachineState): boolean {
  return status === "connecting" || status === "refreshing" || status === "disconnecting";
}

function subscriptionExpiry(state: AppSnapshot): string {
  if (state.subscription === null) return "";
  const expiresAt = state.subscription.expiresAt;
  if (!expiresAt) return message("noExpiry");
  return message("expiresOn", [dateFormat.format(new Date(expiresAt))]);
}

function locationLabel(location: Location, next: AppSnapshot, serverOnly = false): string {
  const fallback = message("location");
  const name =
    locationDisplayNames(next.locations, locale, fallback).get(location.id) ??
    (location.displayName.trim() || location.city.trim() || fallback);
  if (serverOnly) return name;
  const country = countryLabel(location.countryCode, countryNames);
  return `${country} · ${name}`;
}

function errorMessage(code: AppErrorCode, retryAfter: number | null): string {
  if (code === "verification_email_cooldown" && retryAfter)
    return message("errorVerificationCooldown", [String(retryAfter)]);
  const key = errorKey(code, snapshot, firefoxPopup);
  const translated = message(key);
  return translated && translated !== key ? translated : message("error_unknown_error");
}

function connectionRequestState(
  next: AppSnapshot | null,
  command: ExtensionRequest,
): string | null {
  // A sign-in given up is reported as an error: its cancellation took effect all the same.
  if (command.type === "cancel_web_login")
    return next && !next.webLoginPending ? "no_web_login" : null;
  if (!next || next.error || isBusy(next.status)) return null;
  const { type } = command;
  switch (type) {
    case "connect":
    case "change_location":
    case "retry_connection":
    case "select_location":
    case "select_automatic_location":
      return confirmedLocationState(next, command);
    case "delete_device":
      return confirmedDeletion(next, command);
    case "set_ad_blocking":
    case "set_ad_blocking_level":
    case "update_security_preferences":
    case "update_site_exclusions":
    case "retry_site_exclusions":
      return confirmedPreferenceState(next, command);
    default:
      return confirmedSessionState(next, type);
  }

  function confirmedDeletion(
    state: AppSnapshot,
    deletion: Extract<ExtensionRequest, { type: "delete_device" }>,
  ): string | null {
    if (state.deviceLimit === null || state.deviceListIncomplete) return null;
    return state.devices.some(({ deviceId }) => deviceId === deletion.deviceId) ? null : "deleted";
  }

  function confirmedSessionState(state: AppSnapshot, kind: CommandType): string | null {
    switch (kind) {
      case "logout":
        return state.profile === null && !state.protected && !state.protectionRequested
          ? "logged_out"
          : null;
      case "disconnect":
        return !state.protected && !state.protectionRequested && state.activeLocationId === null
          ? "disconnected"
          : null;
      case "web_login":
        return state.profile && !state.webLoginPending ? state.profile.userId : null;
      case "reset_device_identity":
        return state.currentDeviceId === null && !state.protected && !state.protectionRequested
          ? "identity_reset"
          : null;
      default:
        return null;
    }
  }
}

/** Capture the view at the click, and compare it with the live view only at decision time. */
function beginPopupRequest(messageValue: ExtensionRequest) {
  const epoch = accountEpoch;
  const workerId = snapshot?.snapshotVersion?.workerId ?? null;
  const owner = snapshot?.profile?.userId ?? null;
  const accountContext = requiresAccountContext(messageValue.type) && snapshot?.accountContext;
  const rank = ++commandsSent;
  lastCommands = { ...lastCommands, [messageValue.type]: rank };
  const interrupted = snapshot && interruptedCommand(messageValue.type, snapshot);
  const initialRead = messageValue.type === "get_snapshot" && snapshot === null;
  const confirmation = confirmedSnapshotSequence;
  const previousState = connectionRequestState(snapshot, messageValue);
  const changesConnection = CONNECTION_CHANGES.includes(messageValue.type);
  const intent = changesConnection ? ++connectionRequestIntent : connectionRequestIntent;
  // A newer account or worker supersedes every reply. A newer connection command supersedes
  // only older connection commands; any other reply keeps its own outcome.
  const isSuperseded = () =>
    epoch !== accountEpoch ||
    workerId !== (snapshot?.snapshotVersion?.workerId ?? null) ||
    // These commands can change the connection, but their results belong to
    // the device or exclusion policy and are checked by their own callers.
    (changesConnection &&
      messageValue.type !== "delete_device" &&
      messageValue.type !== "update_site_exclusions" &&
      messageValue.type !== "retry_site_exclusions" &&
      intent !== connectionRequestIntent);
  // Kept only for the account which asked, and never over a second change of account.
  const announce = (command: AbandonedCommand) => {
    if (!snapshot || accountEpoch > epoch + 1 || isSettled(command, snapshot)) return;
    abandoned = command;
    renderCurrent(snapshot);
  };
  const giveUp = () => {
    if (!isAnswered(messageValue.type, rank, lastCommands))
      announce(
        abandonedCommand(
          messageValue,
          owner,
          epoch !== accountEpoch || workerId !== (snapshot?.snapshotVersion?.workerId ?? null),
        ),
      );
  };
  // Whether the command still stands in the view of the worker which replaced the one
  // asked: the same account, no newer command and nothing which already grants it.
  const stillStands = () =>
    snapshot !== null &&
    owner !== null &&
    snapshot.accountContext !== accountContext &&
    accountEpoch <= epoch + 1 &&
    (!changesConnection || intent === connectionRequestIntent) &&
    !isAnswered(messageValue.type, rank, lastCommands) &&
    // A disconnection asked elsewhere ended the protection which this one would move.
    (messageValue.type !== "change_location" || snapshot.protectionRequested) &&
    !isSettled(abandonedCommand(messageValue, owner, true), snapshot);
  return {
    messageValue,
    workerId,
    accountContext,
    initialRead,
    confirmation,
    previousState,
    interrupted,
    isSuperseded,
    announce,
    giveUp,
    stillStands,
  };
}

type PopupRequest = ReturnType<typeof beginPopupRequest>;

/**
 * Sends a command to the worker and renders the state it answers with. `replied` is
 * called when the reply is here, before it is rendered: there a caller releases what
 * it shows as pending, which that first render would otherwise still show. `resending`
 * is called when the command is sent again to a worker which replaced the first one:
 * there a caller takes back what the state of the new worker released.
 */
async function request(
  messageValue: ExtensionRequest,
  replied?: () => void,
  resending?: () => void,
  resent = false,
): Promise<PopupResponse> {
  const pending = beginPopupRequest(messageValue);
  const { accountContext, workerId, initialRead } = pending;
  try {
    clearPreviousNotices();
    // Bind the command to the state actually displayed. A later refresh must
    // never turn an old click into a command for the next account.
    const reply = extensionApi.runtime.sendMessage(
      accountContext ? { ...messageValue, accountContext } : messageValue,
    );
    // The boot deadline reports a silent worker without discarding its initial view.
    const response = initialRead ? await reply : await awaitPopupReply(messageValue.type, reply);
    const { command, next } = readPopupResponse(response);
    // A worker refuses the view of another one before it starts anything: only then can
    // the command be sent again without being carried out twice.
    if (
      !resent &&
      accountContext &&
      !command.ok &&
      command.superseded &&
      next.snapshotVersion?.workerId !== workerId
    ) {
      renderSnapshot(next, true);
      if (pending.stillStands()) {
        resending?.();
        return await request(messageValue, replied, resending, true);
      }
    }
    return acceptPopupResponse(pending, command, next, replied);
  } catch (error) {
    const timedOut = error instanceof PopupReplyTimeout;
    // Reconcile before releasing a control. There is one bounded state read,
    // never an automatic replay of a write whose result we do not know.
    const checkState = shouldCheckState(timedOut);
    const beforeCheck = confirmedSnapshotSequence;
    const checked = checkState ? await request({ type: "get_snapshot" }) : null;
    return reconcileLostReply(pending, timedOut, checkState, beforeCheck, checked);
  }

  function clearPreviousNotices(): void {
    if (snapshot && timedOutCommand?.type === messageValue.type) {
      timedOutCommand = null;
      renderError(snapshot);
    }
    if (snapshot && abandoned && isAnnounced(messageValue.type)) {
      abandoned = null;
      renderCurrent(snapshot);
    }
  }

  function shouldCheckState(timedOut: boolean): boolean {
    return (
      timedOut &&
      messageValue.type !== "get_snapshot" &&
      messageValue.type !== "refresh_network" &&
      snapshot !== null &&
      !pending.isSuperseded()
    );
  }
}

function readPopupResponse(response: unknown) {
  if (
    !response ||
    typeof response !== "object" ||
    !("ok" in response) ||
    typeof response.ok !== "boolean" ||
    !("snapshot" in response)
  )
    throw new Error("invalid_extension_response");
  const next = popupSnapshot(response.snapshot);
  const command = response as ExtensionResponse;
  return { command, next };
}

function acceptPopupResponse(
  pending: PopupRequest,
  command: ExtensionResponse,
  next: PopupSnapshot,
  replied?: () => void,
): PopupResponse {
  const { initialRead, isSuperseded, interrupted, announce, giveUp } = pending;
  // A worker can introduce itself by publication while preparing the first
  // reply. Its own revision order still decides which view to display.
  const sameStartupWorker =
    initialRead &&
    next.snapshotVersion !== undefined &&
    next.snapshotVersion.workerId === snapshot?.snapshotVersion?.workerId;
  const superseded = isSuperseded() && !sameStartupWorker;
  if (!superseded) replied?.();
  const accepted = !superseded && renderSnapshot(next, true);
  if (interrupted) announce(interrupted);
  // The refusal may arrive before or after the state of the worker which replaced the
  // one asked: neither order may leave the click without an answer.
  if (!command.ok && (command.superseded || superseded)) giveUp();
  if (superseded) return { ok: false, stale: true, superseded: true, snapshot: snapshot ?? next };
  return {
    ok: command.ok,
    ...(command.commandError ? { commandError: command.commandError } : {}),
    ...(command.commandRetryAfterSeconds !== undefined
      ? { commandRetryAfterSeconds: command.commandRetryAfterSeconds }
      : {}),
    ...(command.superseded ? { superseded: true } : {}),
    snapshot: snapshot ?? next,
    ...(!accepted ? { stale: true } : {}),
  };
}

function reconcileLostReply(
  pending: PopupRequest,
  timedOut: boolean,
  checkState: boolean,
  beforeCheck: number,
  checked: PopupResponse | null,
): PopupResponse {
  const { messageValue, confirmation, previousState, isSuperseded, giveUp } = pending;
  const superseded = isSuperseded();
  const currentState = connectionRequestState(snapshot, messageValue);
  // Unrelated IP observations or lists never confirm the effect of a command.
  const newerStateSuffices = NEWER_STATE_SUFFICES.includes(messageValue.type);
  const newerState =
    confirmation !== confirmedSnapshotSequence && snapshot !== null && !isBusy(snapshot.status);
  // The command's own effect is published: its caller treats it as done.
  const effectConfirmed = newerState && currentState !== null && previousState !== currentState;
  const stateConfirmed = newerState && (newerStateSuffices || effectConfirmed);
  const verified = stateVerified();
  reportTimeout();
  if (superseded) giveUp();
  // Public IP is optional; its message channel cannot change the connection UI.
  if (messageValue.type !== "refresh_network" && !superseded && !stateConfirmed && !verified)
    renderCommunicationFailure();
  return {
    ok: false,
    transportFailed: true,
    ...(timedOut ? { commandError: "request_timeout" as const } : {}),
    ...(effectConfirmed && !superseded ? { effectConfirmed: true } : {}),
    ...(superseded ? { stale: true, superseded: true } : {}),
    snapshot: snapshot ?? popupSnapshot({ ...EMPTY_SNAPSHOT, siteExclusions: undefined }),
  };

  function stateVerified(): boolean {
    // A concurrent publication can supersede the read, including while a
    // real operation is still busy. Preserve that state and its controls.
    return (
      (checked !== null && checked.ok && !checked.stale) ||
      (timedOut &&
        !communicationFailed &&
        ((checkState && beforeCheck !== confirmedSnapshotSequence) ||
          (messageValue.type === "get_snapshot" && confirmation !== confirmedSnapshotSequence)))
    );
  }

  function reportTimeout(): void {
    const needsTimeoutNotice = TIMEOUT_NOTICE.includes(messageValue.type);
    if (
      verified &&
      needsTimeoutNotice &&
      !superseded &&
      !effectConfirmed &&
      snapshot &&
      !isBusy(snapshot.status)
    ) {
      timedOutCommand = messageValue;
      renderError(snapshot);
    }
  }
}

function localizeDocument(): void {
  configureLegalLinks(locale);
  renderDiagnostics();
  document.documentElement.lang = locale;
  document.documentElement.dir = languageDirection(locale);
  document.title = message("extensionName");
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((node) => {
    node.textContent = message(node.dataset.i18n ?? "");
  });
  document.querySelectorAll<HTMLElement>("[data-i18n-placeholder]").forEach((node) => {
    node.setAttribute("placeholder", message(node.dataset.i18nPlaceholder ?? ""));
  });
  document.querySelectorAll<HTMLElement>("[data-i18n-aria-label]").forEach((node) => {
    node.setAttribute("aria-label", message(node.dataset.i18nAriaLabel ?? ""));
  });
  document.querySelectorAll<HTMLElement>("[data-i18n-title]").forEach((node) => {
    node.setAttribute("title", message(node.dataset.i18nTitle ?? ""));
  });
  renderTheme();
}

function setThemePreference(preference: ThemePreference): void {
  themePreference = preference;
  writeThemePreference(preference);
  renderTheme();
}

function renderTheme(): void {
  const theme = resolveTheme(themePreference, systemDarkTheme.matches);
  document.documentElement.dataset.theme = theme;
  elements.themeSystemOption.checked = themePreference === "system";
  elements.themeLightOption.checked = themePreference === "light";
  elements.themeDarkOption.checked = themePreference === "dark";
  const label = message(theme === "dark" ? "switchToLightTheme" : "switchToDarkTheme");
  elements.themeToggleButton.setAttribute("aria-label", label);
  elements.themeToggleButton.title = label;
}

function configureLinks(): void {
  elements.diagnosticsLink.href = extensionApi.runtime.getURL("diagnostics-page/diagnostics.html");
  elements.dashboardLink.href = SITE_URLS.dashboard;
}

function renderDiagnostics(): void {
  const state = diagnostics.state;
  const unknown = state?.signedIn === true && state.autoReportingUnavailable === true;
  elements.diagnosticsAuto.indeterminate = !state || unknown;
  elements.diagnosticsAuto.checked = !unknown && state?.signedIn === true && state.autoReporting;
  const description =
    state?.signedIn !== false
      ? "diagnosticsAutoHelp diagnosticsError"
      : "diagnosticsAutoHelp diagnosticsAccountRequired diagnosticsError";
  if (elements.diagnosticsAuto.getAttribute("aria-describedby") !== description)
    elements.diagnosticsAuto.setAttribute("aria-describedby", description);
  setDisabled(
    elements.diagnosticsAuto,
    unknown || !diagnostics.available || diagnosticsPending || !state?.signedIn,
  );
  elements.diagnosticsAccountRequired.classList.toggle("hidden", state?.signedIn !== false);
  const error = diagnostics.error ?? (unknown ? "storage_unavailable" : null);
  elements.diagnosticsError.classList.toggle("hidden", error === null);
  setText(elements.diagnosticsError, error ? message(diagnosticErrorKey(error)) : "");
}

function message(key: string, substitutions?: string[]): string {
  return translate(key, substitutions);
}

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error("Missing popup element");
  return value as T;
}
