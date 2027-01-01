// SPDX-License-Identifier: MPL-2.0

import {
  popupDeletionFunctions,
  popupDom,
  popupRequestFunctions,
  popupEventFunctions,
} from "./popup-dom";
import { runPopup } from "./popup-source";
import { requiresAccountContext, type ExtensionRequest } from "../../src/core/shared/messages";
import { isLanguagePreference } from "../../src/core/shared/language";
import { networkRouteKey } from "../../src/core/shared/network";
import { normalizeSiteExclusion } from "../../src/core/shared/site-exclusions";
import { EMPTY_SNAPSHOT, type AppSnapshot } from "../../src/core/shared/state";
import { deviceDisplayNames } from "../../src/ui/popup/device-accessible-name";
import { deviceDisplayName, deviceKindMessageKey } from "../../src/ui/popup/device-display";
import { exclusionRefusal, exclusionRetry } from "../../src/ui/popup/exclusion-retry";
import { PopupSnapshotOrder, popupSnapshot } from "../../src/ui/popup/snapshot";

interface Subject {
  snapshot: AppSnapshot | null;
  communicationFailed: boolean;
  accountKnown: boolean;
  stateReadPending: boolean;
  exclusionRequestFailed: boolean;
  exclusionRequestPending: boolean;
  failedExclusionIntent: unknown;
  submittedExclusionDraft: unknown;
  diagnostics: { available: boolean };
  message(key: string, substitutions?: string[]): string;
  translate(key: string, substitutions?: string[]): string;
  loadedLocale: string | null;
  extensionApi: { runtime: { sendMessage(message: ExtensionRequest): Promise<unknown> } };
  refreshDevices(): void;
  bindEvents(): void;
  pollVisiblePopup(): void;
  initializePopup(): Promise<void>;
  render(value: unknown, confirmed?: boolean): boolean;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** The few DOM members the popup uses on its own elements. */
export class FakeElement {
  textContent = "";
  value = "";
  className = "";
  disabled = false;
  checked = false;
  open = false;
  hidden = false;
  dataset: Record<string, string> = {};
  focus = vi.fn();
  scrollIntoView = vi.fn();
  private readonly classes = new Set<string>();
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  readonly classList = {
    add: (name: string) => void this.classes.add(name),
    remove: (name: string) => void this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, force?: boolean) => {
      if (force ?? !this.classes.has(name)) this.classes.add(name);
      else this.classes.delete(name);
    },
  };

  get visible(): boolean {
    return !this.classes.has("hidden");
  }

  readonly attributes = new Map<string, string>();

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
  }

  replaceChildren = vi.fn<(...parts: (string | FakeElement)[]) => void>();
  append = vi.fn();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  dispatch(type: string, detail?: number, preventDefault = () => {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ preventDefault, detail });
  }

  /** A disabled control ignores activation, as in a browser. `detail` counts the clicks. */
  click(detail?: number): void {
    if (!this.disabled) this.dispatch("click", detail);
  }
}

const real = [
  "openDevices",
  ...popupEventFunctions,
  "resetAccountSettings",
  "updateSiteExclusions",
  "sendExclusionsUpdate",
  "completeExclusionIntent",
  "renderExclusionPreview",
  "renderSiteExclusions",
  "exclusionCandidate",
  "isolatedText",
  "locationFilters",
  "changeLanguage",
  "renderVerification",
  "resetVerificationFeedback",
  "initializePopup",
  "refreshAccount",
  "retryConnection",
  "requestStop",
  "withRequestedStop",
  "followStop",
  "stopUnderWay",
  "pollVisiblePopup",
  "readStateAgain",
  "signInOnWeb",
  ...popupRequestFunctions,
  "renderCommunicationFailure",
  "renderCurrent",
  "clearSignedInView",
  "renderConnection",
  "renderSubscription",
  "subscriptionExpiry",
  "renderWebLogin",
  "renderError",
  "abandonedNotice",
  "exclusionTrouble",
  "renderLogoutOutcome",
  "renderSecurity",
  "renderRecovery",
  "recoveryStatusKey",
  "recoveryHelp",
  "renderProtectionSettings",
  "renderAdBlocking",
  "refreshAdBlocking",
  "changeAdBlocking",
  "changeAdBlockingLevel",
  "levelOption",
  "shownAdBlockingLevel",
  "adBlockingRequest",
  "showsRecovery",
  "showsProxyConflict",
  "webLoginRequiresDisconnect",
  "updateSecurityPreferences",
  "statusKey",
  "statusClass",
  "isConnectionProgress",
  "errorMessage",
];

export function signedOut(revision: number): AppSnapshot {
  return {
    ...structuredClone(EMPTY_SNAPSHOT),
    snapshotVersion: { workerId: "worker-a", revision },
  };
}

export const version = (revision: number) => ({ workerId: "worker-a", revision });

export function signedIn(revision: number): AppSnapshot {
  return {
    ...signedOut(revision),
    status: "connected",
    protected: true,
    protectionRequested: true,
    activeLocationId: "fr",
    selectedLocationId: "fr",
    profile: {
      userId: "user",
      email: "user@example.invalid",
      firstName: "Test",
      lastName: "User",
      countryCode: "FR",
    },
  };
}

/** A popup that has just been opened, with its real event handlers and view rendering. */
export function setup() {
  const pending: (ReturnType<typeof deferred<unknown>> & { message: ExtensionRequest })[] = [];
  const created: Record<string, FakeElement> = {};
  const elements = new Proxy(created, {
    get: (target, name) => (target[String(name)] ??= new FakeElement()),
  });
  // The initial markup: the recovery panel and the main view hidden, sign-in disabled.
  elements.recoveryPanel!.classList.add("hidden");
  elements.mainView!.classList.add("hidden");
  elements.accountSettings!.classList.add("hidden");
  elements.loginButton!.disabled = true;
  // Until its first state or failure the popup shows neither view: this ends that.
  const endBoot = vi.fn();
  const context = {
    // No element has the focus in this popup.
    document: {
      visibilityState: undefined as string | undefined,
      activeElement: null as FakeElement | null,
      createElement: () => new FakeElement(),
    },
    // Of the main view, these tests read which view is shown and its recovery panel.
    displayedLocation: () => null,
    missingLocationMessage: () => "noLocation",
    canDisconnect: () => true,
    dateFormat: new Intl.DateTimeFormat("en", { dateStyle: "medium" }),
    renderNetwork: vi.fn(),
    refreshNetwork: vi.fn(),
    renderLocations: vi.fn(),
    renderDevices: vi.fn(),
    requiresAccountContext,
    snapshot: null,
    BOOT_FAILURE_MS: 10_000,
    get setTimeout() {
      return setTimeout;
    },
    get clearTimeout() {
      return clearTimeout;
    },
    structuredClone,
    queueMicrotask,
    exclusionRetry,
    exclusionRefusal,
    renderedExclusions: "",
    normalizeSiteExclusion,
    locale: "en",
    exclusionRequestPending: false,
    exclusionRequestFailed: false,
    failedExclusionIntent: null,
    submittedExclusionDraft: null,
    exclusionConflict: false,
    exclusionCommandError: null,
    accountEpoch: 0,
    accountRefreshPending: false,
    devicesRefreshPending: false,
    adBlockingPending: false,
    adBlockingWanted: null,
    LEVEL_NAMES: { light: "adBlockerLight", medium: "adBlockerMedium", hard: "adBlockerHard" },
    adBlockingFailed: false,
    locationsRefreshPending: false,
    connectionRetryPending: false,
    stateReadPending: false,
    securityPreferencesPending: false,
    automaticSelectionPending: false,
    verificationPending: false,
    loginPending: null,
    communicationFailed: false,
    accountKnown: false,
    renderSequence: 0,
    confirmedSnapshotSequence: 0,
    connectionRequestIntent: 0,
    devicesAction: 0,
    locationSelectionRequest: 0,
    isLanguagePreference,
    languageRequest: 0,
    loadedLocale: "en",
    languagePending: false,
    languageFailed: null,
    languageCatalogFailed: false,
    observedNetworkRoute: null,
    returnToSettingsAfterDevices: false,
    returnToSettingsAfterLevel: false,
    renderedLocations: "",
    renderedDevices: "",
    locationFilter: "all",
    devicesFailure: null,
    deviceRefusals: new Map<string, unknown>(),
    locationPreferenceFailure: null,
    locationsRefreshFailed: false,
    locationSelectionPending: false,
    snapshotOrder: new PopupSnapshotOrder(),
    popupSnapshot,
    networkRouteKey,
    EMPTY_SNAPSHOT,
    expandedLocationCountries: new Set<string>(),
    expandedLocationCities: new Set<string>(),
    elements,
    systemDarkTheme: new FakeElement(),
    message: (key: string, substitutions?: string[]) =>
      substitutions ? `${key}[${substitutions.join(",")}]` : key,
    extensionApi: {
      runtime: {
        sendMessage: vi.fn((message: ExtensionRequest) => {
          const response = { ...deferred<unknown>(), message };
          pending.push(response);
          return response.promise;
        }),
      },
    },
    verificationAvailable: false,
    verificationRequest: 0,
    verificationCooldownUntil: 0,
    verificationObservedCooldown: null,
    verificationSent: false,
    verificationFailure: null,
    verificationTimer: undefined,
    get Date() {
      return Date;
    },
    replaceListChildren: vi.fn(),
    renderTheme: vi.fn(),
    refreshDevices: vi.fn(),
    endBoot,
  };
  // Execute the production functions, with only messaging and unrelated rendering replaced.
  runPopup(Object.assign(context, popupDom), real);
  const subject = context as unknown as Subject;
  subject.bindEvents();
  return {
    subject,
    elements,
    page: context.document,
    pending,
    endBoot,
    sent: () => pending.map(({ message }) => message.type),
    // The sign-in button submits its form.
    pressSignIn() {
      if (!elements.loginButton!.disabled) elements.loginForm!.dispatch("submit");
    },
  };
}

export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export { setup as pfSetupPopup };

export function openAuditPopup() {
  const p = setup();
  const shell = {
    removeAttribute: vi.fn<(name: string) => void>(),
    toggleAttribute: vi.fn<(name: string, force: boolean) => void>(),
  };
  runPopup(Object.assign(p.subject, { shell, bootReveal: undefined, bootDeadline: undefined }), [
    "endBoot",
    "resendVerification",
    "canDisconnect",
  ]);
  return { ...p, shell };
}

const actionFunctions = [
  "selectLocation",
  "locationCommandFailure",
  ...popupDeletionFunctions,
  "deviceFailure",
  "displayDeviceName",
];
/** The same popup, with the commands its lists of locations and devices send. */
export function openActionPopup() {
  const p = openAuditPopup();
  const actions = {
    deviceDisplayNames,
    deviceDisplayName,
    deviceKindMessageKey,
    currentBrowserName: "Chrome",
    deviceDeletions: new Set<string>(),
    locationLabel: () => "location",
    countryFlag: () => new FakeElement(),
    confirmAction: vi.fn(async () => true),
  };
  runPopup(Object.assign(p.subject, actions), actionFunctions);
  const commands = p.subject as unknown as {
    selectLocation(id: string): void;
    deleteDevice(id: string, key: string, remove: FakeElement): Promise<void>;
  };
  return { ...p, commands, confirmAction: actions.confirmAction };
}

export function openNetworkPopup() {
  const p = setup();
  runPopup(p.subject, ["refreshNetwork", "renderNetwork"]);
  return p;
}
