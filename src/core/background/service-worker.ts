// SPDX-License-Identifier: MPL-2.0

import {
  ALARMS_CAN_BE_SILENT,
  extensionApi,
  registerPlatformEvents,
  inspectWebRtc,
} from "@platform/bridge";
import { ApiClient } from "../api/client";
import { ExtensionWebAuthService } from "../auth/web-auth";
import { IndexedDbDeviceIdentityService } from "../device/device-identity";
import {
  isExtensionRequest,
  requiresAccountContext,
  type ExtensionRequest,
  type CommandResult,
  type ExtensionResponse,
  type StateChangedMessage,
} from "../shared/messages";
import { EMPTY_SNAPSHOT, type AppSnapshot, type MachineState } from "../shared/state";
import {
  PROXY_AUTH_RESTORE_TIMEOUT_MS,
  ROUTE_GUARD_RESTORE_TIMEOUT_MS,
  STARTUP_PREFLIGHT_TIMEOUT_MS,
  SITE_URLS,
} from "../shared/config";
import { boundedRead, diskRead, withReadDeadline } from "../shared/read-deadline";
import { ExtensionStorageService } from "../storage/storage";
import { ExtensionAccountSessionStorage } from "../storage/account-session-storage";
import { AccountSessions, RenewingApi } from "./account-sessions";
import { ProxyAuthHandler } from "./proxy-auth";
import { PlatformProxyService } from "./proxy-controller";
import { ExtensionAlarmService } from "./session-refresh";
import { SilentAlarmWatch } from "./silent-alarms";
import { AppController, failedCommand } from "./state-machine";
import { PlatformNetworkSafetyService } from "./network-safety";
import { PlatformRouteGuard, type RouteGuardState } from "./route-guard";
import { ExtensionSecurityStorage } from "../storage/security-storage";

import { LanguageController } from "./language-controller";
import { ExtensionLanguageStorage } from "../storage/language-storage";
import { NetworkCooldowns, NetworkObserver } from "./network-observer";
import { PreferenceOwner, preferenceMark, preferenceOwnerDigest } from "./preference-owner";
import { VpnAddressBook } from "./vpn-addresses";
import { LocationPreferences } from "./location-preferences";
import { ConnectionJournal, type ConnectionTrace } from "./connection-journal";
import { ExtensionSiteExclusionStorage } from "../storage/site-exclusion-storage";
import { ExtensionProxyCleanupStorage } from "../storage/proxy-cleanup-storage";
import { ExtensionAccountCacheStorage } from "../storage/account-cache-storage";
import {
  DiagnosticService,
  DIAGNOSTIC_ALARM,
  DIAGNOSTIC_HISTORY_ALARM,
} from "../diagnostics/service";
import { isDiagnosticRequest } from "../shared/diagnostics-ui";
import type { DiagnosticReadModel } from "../diagnostics/collector";
import { readDiagnosticProbe } from "../diagnostics/probe";
import { canSendDiagnostics } from "../shared/data-consent";

const language = new LanguageController(new ExtensionLanguageStorage(), () =>
  extensionApi.i18n.getUILanguage(),
);
let publicationRequested = false;
let publicationScheduled = false;
let locationIntent = 0;
// Before the controller takes over, a sign-in may still be waiting for its language.
let cancelLoginPreparation: (() => void) | null = null;
const snapshotWorkerId = crypto.randomUUID();
let snapshotRevision = 0;
let viewOwner: string | null = null;
let viewGeneration = 0;

function accountContext(snapshot: AppSnapshot): string {
  const owner = snapshot.profile?.userId ?? null;
  if (owner !== viewOwner) {
    viewOwner = owner;
    viewGeneration++;
  }
  return `${snapshotWorkerId}:${String(viewGeneration)}`;
}

function isCurrentView(message: ExtensionRequest, snapshot = controller.getSnapshot()): boolean {
  return message.accountContext === accountContext(snapshot);
}

/**
 * The account which this sign-out closes has ended by itself, refused by the server for
 * instance. There is no other to close by mistake, and what protects it is still to be
 * released: the user has asked for that as well.
 */
function closesEndedAccount(message: ExtensionRequest): boolean {
  return message.type === "logout" && !cancelLoginPreparation && controller.isSignedOut();
}
/** Moves whenever something a route decision rests on has changed. */
let routingRevision = 0;
/** What the last published state means for routing: its changes move the revision. */
let routingKey = "";
/**
 * The basis of route decisions, kept while nothing it was read from has changed. Every
 * request asks for it twice: reading the proxy settings and building the configuration
 * to compare them with, each time, delayed each request for the same answer. Changes
 * are reported by events; the settings are still read again after this long, should an
 * event ever be missing.
 */
const ROUTE_GUARD_MEMO_MS = 1_000;
let routeGuardMemo: { state: RouteGuardState; readAt: number } | null = null;
let routeGuardRead: Promise<RouteGuardState> | null = null;
const proxy = new PlatformProxyService();
const safety = new PlatformNetworkSafetyService();
const siteExclusionStorage = new ExtensionSiteExclusionStorage();
const CONNECTION_JOURNAL_KEY = "fuzevpnConnectionJournal";
const connectionJournal = new ConnectionJournal({
  storage: {
    async read() {
      return (await extensionApi.storage.session.get(CONNECTION_JOURNAL_KEY))[
        CONNECTION_JOURNAL_KEY
      ];
    },
    async write(events) {
      await extensionApi.storage.session.set({ [CONNECTION_JOURNAL_KEY]: events });
    },
  },
  now: Date.now,
  onChanged: () => diagnosticObserver.current?.connectionHistoryChanged(),
});
let lastConnectionState = "";
let connectionHistoryOwnerEstablished = false;
/** When this worker's script started: an alarm due before it is what started the worker. */
const workerStartedAt = Date.now();
/**
 * True while this worker has only served the history purge alarm which started it.
 * Technical history is retained ten minutes and purged by that alarm. Whatever the
 * start-up of such a worker recorded would need a purge of its own ten minutes later,
 * which would start the next worker, and so on for as long as the browser stays open.
 * This start-up therefore records nothing; history is kept again from the first event
 * which is not the purge itself.
 */
let purgeOnlyWorker = false;
let workerActivity = false;
const diagnosticObserver: { current: DiagnosticService | null } = { current: null };
let signalDiagnosticReady: () => void = () => undefined;
const diagnosticReady = new Promise<void>((resolve) => {
  signalDiagnosticReady = resolve;
});
let webAuthService: ExtensionWebAuthService | null = null;
const apiClient = new ApiClient();
const accountSessions = new AccountSessions({
  api: apiClient,
  storage: new ExtensionAccountSessionStorage(),
  now: () => Date.now(),
});
const accountStorage = new ExtensionStorageService({
  // A renewable session is known before the account it belongs to is restored.
  ready: () => accountSessions.initialize(),
  // No token of an account which storage no longer holds stays stored.
  stored: (auth) => {
    accountSessions.follow(auth?.accessToken ?? null);
  },
});
const controller = new AppController({
  webAuth: {
    authorize(signal, locale) {
      webAuthService ??= new ExtensionWebAuthService({ startUrl: SITE_URLS.extensionConnect });
      return webAuthService.authorize(signal, locale);
    },
  },
  api: new RenewingApi(apiClient, accountSessions),
  storage: accountStorage,
  accountSessions,
  identity: new IndexedDbDeviceIdentityService(),
  proxy,
  alarms: new ExtensionAlarmService(),
  safety,
  securityStorage: new ExtensionSecurityStorage(),
  siteExclusionStorage,
  preferences: {
    matches: (userId) => preferenceOwner.matches(userId),
    invalidate: () => preferenceOwner.invalidate(),
    ready: (userId) => preferenceOwner.isSettled(userId),
    async adopt(userId, state, reset, transferring) {
      await preferenceOwner.adopt(userId, { ...exclusionReset(state, reset), transferring });
      // Not before: a reset still to be done knows the previous owner's list by its content.
      if (preferenceOwner.isSettled(userId))
        void siteExclusionStorage.saveReduction().catch(() => undefined);
    },
    selectLocation: (automatic, commit) => locations.select(automatic, commit),
  },
  cleanupStorage: new ExtensionProxyCleanupStorage(),
  accountCache: new ExtensionAccountCacheStorage(preferenceOwnerDigest),
  now: Date.now,
  onStateChanged: publishSnapshot,
  // A connection made after a restoration is a real attempt: its outcome is recorded
  // as its own event, whatever started the worker.
  onStartupConnection: (ended) => runBackgroundEvent("startup_connection", () => ended),
  onConnectionEvent: recordConnectionEvent,
  captureConnectionEvents: () => {
    const record = connectionJournal.capture();
    return (event) => {
      if (!purgeOnlyWorker) record(event);
    };
  },
  onDiagnosticAccountChanged: () => {
    // A replacement session can have the same owner, including A → B → A.
    viewGeneration++;
    lastConnectionState = "";
    // Without an account before or after it, as when a sign-in fails, the operation
    // replaced nothing: its failure belongs to the history which it found.
    const replaced =
      !connectionHistoryOwnerEstablished || controller.getSnapshot().profile !== null;
    if (diagnosticObserver.current) diagnosticObserver.current.syncAccount(replaced);
    else connectionJournal.clear();
  },
  resolveAutomaticLocation: async (catalog, requestedMode) => {
    await locations.initialize();
    const preferences = locations.getState(catalog);
    return (requestedMode ?? preferences.automatic) ? preferences.recommendedLocationId : undefined;
  },
});
const LAST_ALARM_KEY = "fuzevpnLastAlarm";
const silentAlarms = ALARMS_CAN_BE_SILENT
  ? new SilentAlarmWatch({
      storage: {
        async read() {
          return (await extensionApi.storage.session.get(LAST_ALARM_KEY))[LAST_ALARM_KEY];
        },
        async write(at) {
          await extensionApi.storage.session.set({ [LAST_ALARM_KEY]: at });
        },
      },
      inUse: () => controller.isSessionInUse(),
      relieve: () => {
        noteWorkerActivity();
        return controller.relieveSilentAlarms();
      },
      now: Date.now,
    })
  : null;
new PlatformRouteGuard({
  readState: readRouteGuardState,
  extensionRoot: () => extensionApi.runtime.getURL(""),
}).register();
const VPN_ADDRESSES_KEY = "fuzevpnVpnAddresses";
const vpnAddresses = new VpnAddressBook({
  storage: {
    async read() {
      const stored = await extensionApi.storage.local.get(VPN_ADDRESSES_KEY);
      const addresses: unknown = stored[VPN_ADDRESSES_KEY];
      return addresses;
    },
    async write(value) {
      await extensionApi.storage.local.set({ [VPN_ADDRESSES_KEY]: value });
    },
  },
});
const NETWORK_COOLDOWNS_KEY = "fuzevpnNetworkCooldowns";
const networkCooldowns = new NetworkCooldowns({
  async read() {
    return (await extensionApi.storage.session.get(NETWORK_COOLDOWNS_KEY))[NETWORK_COOLDOWNS_KEY];
  },
  async write(value) {
    await extensionApi.storage.session.set({ [NETWORK_COOLDOWNS_KEY]: value });
  },
});
const network = new NetworkObserver({
  getSnapshot: () => controller.getSnapshot(),
  verifyRoute: verifyObservationRoute,
  cooldowns: networkCooldowns,
  useFallback: true,
  recall: (locationId) => vpnAddresses.recall(locationId),
  onChanged: () => {
    const observation = network.getState();
    locations.recordObservation(observation);
    // A provider cooldown alone does not invalidate a remembered VPN address.
    if (observation.checkedAt !== null) vpnAddresses.record(observation);
    queuePublication();
  },
});
// Warm up the optional cache once per worker and retry failed reads on demand.
// Neither the popup nor an actual measurement waits for a remembered address.
function loadVpnAddresses(): void {
  void vpnAddresses.initialize().then(() => network.remind());
}
loadVpnAddresses();
const LOCATION_PREFERENCES_KEY = "fuzevpnLocationPreferences";
const locations = new LocationPreferences({
  storage: {
    async read() {
      const stored = await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) =>
        wait(extensionApi.storage.local.get(LOCATION_PREFERENCES_KEY)),
      ).catch(() => {
        throw new Error("storage_unavailable");
      });
      const preferences: unknown = stored[LOCATION_PREFERENCES_KEY];
      return preferences;
    },
    async write(value, selection) {
      await extensionApi.storage.local.set({ ...selection, [LOCATION_PREFERENCES_KEY]: value });
    },
  },
  onChanged: queuePublication,
});
const PREFERENCE_OWNER_KEY = "fuzevpnPreferenceOwner";
/** The saved site exclusions, once nothing can change them but a new choice. */
function settledSiteExclusions({ saved, pending }: AppSnapshot["siteExclusions"]) {
  // Unread, or changed without the change being applied yet: cancelled, it gives way
  // to what was applied before it.
  if (pending) throw new Error("site_exclusions_unsettled");
  return saved;
}
/** Tells whether the exclusions are what they were, whatever happened in between. */
function siteExclusionsMark(saved: ReturnType<typeof settledSiteExclusions>): Promise<string> {
  return preferenceMark(
    JSON.stringify([
      saved.enabled,
      saved.entries.map(({ domain, includeSubdomains }) => [domain, includeSubdomains]),
    ]),
  );
}
const preferenceOwner = new PreferenceOwner({
  storage: {
    async read() {
      const stored = await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) =>
        wait(extensionApi.storage.local.get(PREFERENCE_OWNER_KEY)),
      );
      const owner: unknown = stored[PREFERENCE_OWNER_KEY];
      return owner;
    },
    async write(record) {
      await extensionApi.storage.local.set({ [PREFERENCE_OWNER_KEY]: record });
    },
  },
  digest: preferenceOwnerDigest,
  resetLocations: (token) => locations.reset(token),
});

function exclusionReset(
  state: AppSnapshot["siteExclusions"],
  reset: (revision: number) => Promise<void>,
) {
  return {
    exclusionsMark: async () => siteExclusionsMark(settledSiteExclusions(state)),
    async currentMark(mark: string) {
      const stored = siteExclusionStorage.storedBeforeReduction;
      return stored && (await siteExclusionsMark(stored)) === mark
        ? siteExclusionsMark(settledSiteExclusions(state))
        : mark;
    },
    async resetExclusions(mark: string) {
      const saved = settledSiteExclusions(state);
      // Another content was saved by the account now signed in: it is not the previous
      // one's. The revision does not tell, which a failed attempt of this reset moves too.
      if ((await siteExclusionsMark(saved)) !== mark) return;
      if (!saved.enabled && saved.entries.length === 0) return;
      // A change made meanwhile is refused by its revision, and the reset tried again.
      await reset(saved.revision);
    },
  };
}

const diagnosticController: Partial<
  Pick<AppController, "getDiagnosticAccount" | "getDiagnosticReadState" | "verifyDiagnosticProxy">
> = controller;
const diagnostics = new DiagnosticService({
  whenReady: () => diagnosticReady,
  connectionHistory: {
    initialize: () => connectionJournal.initialize(),
    clear: () => connectionJournal.clear(),
    confirmPersistence: () => connectionJournal.confirmPersistence(),
    establish: () => connectionJournal.establish(),
    // A restored journal has no trusted owner until account restoration and purge finish.
    count: () =>
      connectionHistoryOwnerEstablished && controller.hasRestoredAccount()
        ? connectionJournal.count()
        : 0,
    pruneExpired: () => connectionJournal.pruneExpired(),
    nextExpiry: () => connectionJournal.nextExpiry(),
  },
  read: diagnosticReadState,
  getAccount: () => diagnosticController.getDiagnosticAccount?.() ?? null,
  fetch: accountSessions.fetcher(globalThis.fetch.bind(globalThis)),
  canSendDiagnostics,
  inspectSafety: () => safety.inspect(),
  inspectWebRtc,
  getProxyControl: () => proxy.getControlLevel(),
  verifyProxy: () => diagnosticController.verifyDiagnosticProxy?.() ?? Promise.resolve(null),
  probe: () =>
    readDiagnosticProbe({
      getSnapshot: () => controller.getSnapshot(),
      verifyRoute: verifyDiagnosticRoute,
      cooldowns: networkCooldowns,
    }),
  language: () => language.getState().effectiveLanguage,
  version: () => extensionApi.runtime.getManifest().version,
  now: Date.now,
  onChanged: (state) => {
    void extensionApi.runtime
      .sendMessage({ type: "diagnostics_changed", state })
      .catch(() => undefined);
  },
});
diagnosticObserver.current = diagnostics;
void diagnostics.initialize().catch(() => undefined);

/** The popup is in the foreground: the access token its account needs next is renewed. */
function renewAccountSession(): void {
  const account = diagnosticController.getDiagnosticAccount?.();
  if (account) accountSessions.touch(account.token);
}

const actionIconCache = new Map<string, ImageData>();

new ProxyAuthHandler({
  getSession: () => controller.getActiveSession(),
  isConfiguredProxyChallenge: (challenger) => proxy.isConfiguredProxyChallenge(challenger),
  wasUsedProxyChallenge: (challenger) => proxy.wasUsedProxyChallenge(challenger),
  isSessionCurrent: (session) => controller.isSessionCurrentForProxyAuth(session),
  onAuthenticationFailure: async (session) => {
    noteWorkerActivity();
    const record = diagnostics.capture("proxy_authentication");
    const started = Date.now();
    try {
      await controller.handleProxyAuthenticationFailure(session);
      const error = controller.getSnapshot().error;
      if (error) record({ ok: false, commandError: error }, Date.now() - started);
    } catch (error) {
      record(failedCommand(error), Date.now() - started);
      throw error;
    }
  },
  onRequest: () => {
    if (controller.noteRequest()) noteWorkerActivity();
    // The clock may just have been set back.
    silentAlarms?.check();
  },
  now: Date.now,
  restoreTimeoutMs: PROXY_AUTH_RESTORE_TIMEOUT_MS,
}).register();

extensionApi.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (
    sender.id !== extensionApi.runtime.id ||
    !sender.url?.startsWith(extensionApi.runtime.getURL(""))
  )
    return false;
  noteWorkerActivity();
  if (
    message &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "get_connection_journal" &&
    Object.keys(message).length === 1
  ) {
    void readConnectionJournal().then(sendResponse);
    return true;
  }
  if (isDiagnosticRequest(message)) {
    void diagnostics
      .handle(message)
      .then(sendResponse)
      .catch(() => undefined);
    return true;
  }
  if (!isExtensionRequest(message)) return false;
  if (
    requiresAccountContext(message.type) &&
    !isCurrentView(message) &&
    !closesEndedAccount(message)
  ) {
    // Reject before a stale logout can clear the new owner's histories, or a stale
    // location command can cancel an operation. The popup alone knows whether the
    // command still stands: nothing of it is started here.
    const reject = () =>
      sendResponse({
        ok: false,
        superseded: true,
        snapshot: localizedSnapshot(),
      } satisfies ExtensionResponse);
    // A restart may first hear from an older popup. Resolve the new worker's
    // selected location before returning the view which the command is sent again from.
    // Preferences which cannot be read do not keep an ended account from being closed.
    const settle = () => (closesEndedAccount(message) ? carryOut(message, sendResponse) : reject());
    void restoreForPopup().then(settle, settle);
    return true;
  }
  carryOut(message, sendResponse);
  return true;
});

function carryOut(
  message: ExtensionRequest,
  sendResponse: (response: ExtensionResponse) => void,
): void {
  if (message.type === "logout") diagnostics.syncAccount(true);
  const recordConnection = connectionJournal.capture();
  const finishTrace = beginConnectionCommand(message, recordConnection);
  const diagnosticStarted = Date.now();
  const recordDiagnostic = diagnostics.capture(message.type);
  const respond = (result: CommandResult) => {
    finishTrace?.(result);
    if (message.type !== "get_snapshot" && message.type !== "set_language_preference")
      recordDiagnostic(result, Date.now() - diagnosticStarted);
    sendResponse({ ...result, snapshot: localizedSnapshot() });
  };
  void handleMessage(message, recordConnection)
    .then(respond)
    .catch((error: unknown) => respond(messageFailure(error)));
}

extensionApi.alarms.onAlarm.addListener((alarm) => {
  silentAlarms?.delivered();
  if (alarm.name === DIAGNOSTIC_HISTORY_ALARM) {
    // Due before this worker existed: the purge started it, and nothing else has.
    if (alarm.scheduledTime <= workerStartedAt && !workerActivity && !purgeOnlyWorker) {
      purgeOnlyWorker = true;
      // What this start-up has already recorded is dropped with the rest.
      connectionJournal.clear();
    }
    void diagnostics.historyAlarm().catch(() => undefined);
    return;
  }
  if (alarm.name === DIAGNOSTIC_ALARM) {
    void diagnostics.alarm().catch(() => undefined);
    return;
  }
  runBackgroundEvent("alarms.onAlarm", () => controller.handleAlarm(alarm.name));
});
extensionApi.runtime.onStartup.addListener(() => {
  runBackgroundEvent("runtime.onStartup", () => controller.initialize());
});
extensionApi.runtime.onInstalled.addListener(() => {
  runBackgroundEvent("runtime.onInstalled", () => controller.initialize());
});

registerPlatformEvents({
  proxyChanged(level) {
    routingRevision++;
    // The controller reads the settings again. A read here which failed, or never answered,
    // would leave it unaware of the loss, with traffic allowed on the route of another.
    runBackgroundEvent("proxy.settings.onChange", () => controller.handleProxyControlLost(level));
  },
  proxyError(message, provenance) {
    const handling = provenance
      ? controller.handleProxyError(message, false, provenance)
      : controller.handleProxyError(message, false);
    runBackgroundEvent("proxy.error", () => handling);
  },
  permissionsChanged() {
    routingRevision++;
    runBackgroundEvent("permissions.changed", () => controller.handleProxyPermissionsChanged());
  },
  diagnosticsConsentRemoved() {
    diagnostics.permissionsRemoved();
  },
  diagnosticsConsentAdded() {
    diagnostics.permissionsChanged();
  },
  privacyChanged() {
    routingRevision++;
    runBackgroundEvent("privacy.changed", () => controller.handlePrivacyChange());
  },
});

void silentAlarms?.restore();
runBackgroundEvent("initialize", async () => {
  try {
    await controller.initialize();
    establishConnectionHistoryOwner();
  } finally {
    // Diagnostics wait for the existing startup to establish the local owner.
    // Restoring history before this point would mistake a sleeping worker for logout.
    signalDiagnosticReady();
  }
});

function establishConnectionHistoryOwner(): boolean {
  if (!controller.hasRestoredAccount()) return false;
  if (!connectionHistoryOwnerEstablished) {
    // Restored arrays have no owner. Start a known account/guest boundary before
    // publishing or exporting them, including after an unread-storage recovery.
    if (diagnosticObserver.current) diagnosticObserver.current.establishAccount();
    else connectionJournal.establish();
    connectionHistoryOwnerEstablished = true;
    lastConnectionState = "";
  }
  return true;
}

async function readConnectionJournal() {
  try {
    await diagnosticReady;
    await controller.ready();
    if (!establishConnectionHistoryOwner()) return { ok: false, error: "storage_unavailable" };
    diagnostics.syncAccount();
    return {
      ok: true,
      journal: {
        schemaVersion: 1,
        extensionVersion: extensionApi.runtime.getManifest().version,
        events: await connectionJournal.snapshot(),
      },
    };
  } catch {
    return { ok: false, error: "storage_unavailable" };
  }
}

/** Anything but the purge alarm and the start-up it caused: history is kept again. */
function noteWorkerActivity(): void {
  workerActivity = true;
  if (!purgeOnlyWorker) return;
  purgeOnlyWorker = false;
  // The journal starts from the state this activity found.
  lastConnectionState = "";
  if (connectionHistoryOwnerEstablished) recordConnectionState(controller.getSnapshot());
}

/**
 * A worker starts at the first request after each pause, and for the purge of its own
 * history. What it finds is most often what the previous worker left: recorded again
 * each time, it would fill the history, and the record of a worker which only purges
 * would need a purge of its own, for as long as the browser stays open. A start-up is
 * therefore recorded when what it leaves is not what the previous one left, for the
 * account it restored: a failure which is new is never lost, whatever started the
 * worker, and one which lasts is recorded once.
 */
function recordStartup(result: CommandResult, elapsed: number): void {
  // The result belongs to the account and history established by this start-up,
  // even when a purge or account change overtakes the storage of its outcome.
  const record = diagnostics.capture("initialize", { at: Date.now(), tick: performance.now() });
  let outcome: string;
  try {
    const snapshot = controller.getSnapshot();
    outcome = JSON.stringify([
      result.commandError ?? snapshot.error,
      snapshot.status,
      snapshot.protected,
      snapshot.trafficBlocked,
      snapshot.protectionRequested,
    ]);
  } catch {
    outcome = JSON.stringify([result.commandError ?? "unknown_error"]);
  }
  void diagnostics
    .startupNews(outcome)
    .then((news) => {
      if (!news) return;
      // History is kept from here on, starting from the state this start-up left.
      noteWorkerActivity();
      record(result, elapsed);
    })
    .catch(() => undefined);
}

function runBackgroundEvent(event: string, operation: () => Promise<unknown>): void {
  const startup = event === "initialize";
  if (!startup && event !== "state_publication") noteWorkerActivity();
  const started = Date.now();
  const capturedDiagnostic = diagnostics.capture(event);
  const recordDiagnostic: typeof capturedDiagnostic = (result, elapsed) => {
    if (startup) recordStartup(result, elapsed ?? 0);
    else capturedDiagnostic(result, elapsed);
  };
  const readSignature = () => {
    try {
      const model = diagnosticController.getDiagnosticReadState?.();
      const snapshot = model?.snapshot ?? controller.getSnapshot();
      return {
        error: snapshot.error,
        value: JSON.stringify([
          snapshot.error,
          snapshot.status,
          snapshot.nextRetryAt,
          model?.reconnectAttempts ?? null,
        ]),
      };
    } catch {
      // An unavailable diagnostic read must neither fail the operation nor invent an incident.
      return null;
    }
  };
  const before = event === "state_publication" ? null : readSignature();
  void Promise.resolve()
    .then(operation)
    .then(() => {
      if (event === "state_publication") return;
      const after = readSignature();
      if (!before || !after) return;
      // Void handlers can legitimately do nothing. A persistent error is not a new
      // failure, while a changed retry deadline/count still identifies another attempt.
      if (after.error && before.value === after.value) return;
      recordDiagnostic(
        after.error ? { ok: false, commandError: after.error } : { ok: true },
        Date.now() - started,
      );
    })
    .catch((error: unknown) => {
      const result = failedCommand(error);
      if (event !== "state_publication") recordDiagnostic(result, Date.now() - started);
      if (result.superseded) return;
      // Event details, exception messages and stacks may contain URLs or credentials.
      console.warn("Background event failed", {
        event,
        code: result.commandError ?? "unknown_error",
      });
    });
}

type RecordConnection = (event: ConnectionTrace) => void;
type LocationRequest = Extract<
  ExtensionRequest,
  { type: "select_automatic_location" | "select_location" | "change_location" | "connect" }
>;
type PopupRequest = Extract<
  ExtensionRequest,
  {
    type:
      | "get_snapshot"
      | "refresh_network"
      | "set_language_preference"
      | "cancel_web_login"
      | "set_location_favorite";
  }
>;
type ControllerRequest = Exclude<
  ExtensionRequest,
  LocationRequest | PopupRequest | { type: "web_login" }
>;

function handleMessage(
  message: ExtensionRequest,
  recordConnection: RecordConnection,
): Promise<CommandResult> {
  switch (message.type) {
    case "web_login":
      return startWebLogin(message.disconnectFirst);
    case "select_automatic_location":
    case "select_location":
    case "connect":
    case "change_location":
      return handleLocationAction(message, ++locationIntent, recordConnection);
    case "get_snapshot":
    case "refresh_network":
    case "set_language_preference":
    case "cancel_web_login":
    case "set_location_favorite":
      return handlePopupRequest(message, recordConnection);
    default:
      return handleControllerRequest(message, recordConnection);
  }
}

async function startWebLogin(disconnectFirst: boolean): Promise<CommandResult> {
  // A refused second login must leave the first one's intent intact.
  if (cancelLoginPreparation || controller.getSnapshot().webLoginPending)
    return { ok: false, commandError: "web_login_busy" };
  const intent = ++locationIntent;
  const preparation = { cancelled: false };
  const cancellation = new Promise<void>((resolve) => {
    cancelLoginPreparation = () => {
      preparation.cancelled = true;
      resolve();
    };
  });
  try {
    await Promise.race([initializeLanguageForPublication(), cancellation]);
  } finally {
    cancelLoginPreparation = null;
  }
  // Hand over synchronously. A late language read must never release protection
  // or open a window after a cancellation has been accepted.
  if (preparation.cancelled) return { ok: false, commandError: "web_login_cancelled" };
  assertLocationIntent(intent);
  return controller.webLogin(disconnectFirst, language.getState().effectiveLanguage);
}

async function handlePopupRequest(
  message: PopupRequest,
  recordConnection: RecordConnection,
): Promise<CommandResult> {
  switch (message.type) {
    case "get_snapshot":
      loadVpnAddresses();
      await restoreForPopup({ retryProfile: true });
      network.remind();
      renewAccountSession();
      return { ok: true };
    case "refresh_network":
      loadVpnAddresses();
      // The first popup read may have failed. Recover on its normal polling cycle
      // without delaying a response or blocking the stop command.
      if (!locations.available) void locations.initialize().then(queuePublication, () => undefined);
      await controller.ready();
      network.observe(controller.getSnapshot());
      network.remind();
      // Publish the IP later without holding the command response open.
      void network.refresh().catch(() => undefined);
      return { ok: true };
    case "set_language_preference":
      await language.setPreference(message.preference);
      publishSnapshot(controller.getSnapshot());
      return { ok: true };
    case "cancel_web_login":
      if (cancelLoginPreparation) {
        cancelLoginPreparation();
        return { ok: true };
      }
      // An older popup can still show Cancel while the returned code is being exchanged.
      if (controller.getSnapshot().webLoginFinalizing) return { ok: false, superseded: true };
      return controller.cancelWebLogin();
    case "set_location_favorite": {
      await controller.initialize(recordConnection);
      const snapshot = controller.getSnapshot();
      if (!isCurrentView(message, snapshot)) return { ok: false, superseded: true };
      requirePreferences(snapshot);
      if (message.favorite) assertAvailableLocation(snapshot, message.locationId, recordConnection);
      await locations.setFavorite(message.locationId, message.favorite, () =>
        isCurrentView(message),
      );
      return { ok: true };
    }
  }
}

const SUPERSEDES_LOCATION: ReadonlySet<ControllerRequest["type"]> = new Set([
  "logout",
  "disconnect",
  "retry_connection",
  "reset_device_identity",
  "delete_device",
  "update_security_preferences",
  "update_site_exclusions",
  "retry_site_exclusions",
]);

async function handleControllerRequest(
  message: ControllerRequest,
  recordConnection: RecordConnection,
): Promise<CommandResult> {
  if (SUPERSEDES_LOCATION.has(message.type)) locationIntent++;
  switch (message.type) {
    case "update_site_exclusions":
      await controller.updateSiteExclusions(
        message.expectedRevision,
        message.enabled,
        message.entries,
        message.expectedUserId,
      );
      return { ok: true };
    case "retry_site_exclusions":
      await controller.retrySiteExclusions(message.expectedUserId);
      return { ok: true };
    case "disconnect":
      return controller.disconnect();
    case "retry_connection":
      return controller.retryConnection(false, recordConnection);
    case "update_security_preferences":
      return controller.updateSecurityPreferences(
        message.killSwitchEnabled,
        message.webRtcProtectionEnabled,
        recordConnection,
      );
    case "logout":
      return controller.logout();
    case "resend_verification":
      return controller.resendVerification();
    case "refresh_account":
      return controller.refreshAccount();
    case "refresh_locations":
      return controller.refreshLocations();
    case "refresh_devices":
      return controller.refreshDevices();
    case "delete_device":
      return controller.deleteDevice(message.deviceId, recordConnection);
    case "refresh_ad_blocking":
      return controller.refreshAdBlocking();
    case "set_ad_blocking":
      return controller.setAdBlocking({ enabled: message.enabled });
    case "set_ad_blocking_level":
      return controller.setAdBlocking({ level: message.level });
    case "reset_device_identity":
      return controller.resetDeviceIdentity();
  }
}

async function handleLocationAction(
  message: LocationRequest,
  intent: number,
  recordConnection: RecordConnection,
): Promise<CommandResult> {
  const expectedMode =
    message.type === "connect"
      ? (message.automatic ?? locations.getState(controller.getSnapshot().locations).automatic)
      : undefined;
  await prepareLocationAction(intent, recordConnection);
  // One fresh copy after preparation. Pending writes still recheck the account at commit time.
  const snapshot = controller.getSnapshot();
  if (!isCurrentView(message, snapshot)) return { ok: false, superseded: true };
  if (message.type === "connect") {
    const state = locations.getState(snapshot.locations);
    // Older popups supplied only the displayed ID. If it no longer agrees with
    // Auto, refresh their view instead of substituting an unseen recommendation.
    if (
      state.automatic !== expectedMode ||
      (message.automatic === undefined &&
        state.automatic &&
        message.locationId !== state.recommendedLocationId)
    )
      return { ok: false, superseded: true };
    return controller.connect(state.automatic ? null : message.locationId, recordConnection);
  }
  if (message.type === "select_automatic_location")
    return selectAutomaticLocation(message, snapshot, intent, recordConnection);

  assertAvailableLocation(snapshot, message.locationId, recordConnection);
  if (message.type === "select_location")
    return controller.selectLocation(message.locationId, recordConnection, false);
  return locations.withStagedMode(
    false,
    () => intent === locationIntent && isCurrentView(message),
    () => controller.changeLocation(message.locationId, recordConnection),
  );
}

function selectAutomaticLocation(
  message: Extract<LocationRequest, { type: "select_automatic_location" }>,
  snapshot: AppSnapshot,
  intent: number,
  recordConnection: RecordConnection,
): Promise<CommandResult> {
  if (snapshot.protected)
    return locations.withStagedMode(
      true,
      () => intent === locationIntent && isCurrentView(message),
      // Not a mere connection: the mode is saved even if the session ends meanwhile.
      // The refreshed catalogue decides of the location, not the one given here.
      () =>
        controller.changeLocation(
          snapshot.activeLocationId ?? snapshot.selectedLocationId ?? "",
          recordConnection,
          true,
        ),
    );
  const recommended = locations.getState(snapshot.locations).recommendedLocationId;
  if (!recommended) {
    recordConnection({
      event: "failure",
      source: "local",
      reason: "automatic_empty",
      error: "invalid_location",
      count: snapshot.locations.length,
      requestedPresent: false,
    });
    throw new Error("invalid_location");
  }
  return controller.selectLocation(recommended, recordConnection, true);
}

function messageFailure(error: unknown): CommandResult {
  if (error instanceof Error) {
    if (error.message === "location_selection_superseded") return { ok: false, superseded: true };
    if (
      error.message === "unauthorized" ||
      error.message === "invalid_location" ||
      error.message === "storage_unavailable"
    )
      return { ok: false, commandError: error.message };
  }
  return failedCommand(error);
}

/**
 * What the popup shows. The controller waits for the disk to open: read at the same time,
 * the locations and the language would give up first, and the popup be answered without them.
 */
async function restoreForPopup(options?: { retryProfile: boolean }): Promise<void> {
  // For the states which are published before that answer.
  void diskRead(() => accountStorage.opened())
    .then(() => Promise.all([initializeLanguageForPublication(), locations.initialize()]))
    .catch(() => undefined);
  await controller.ready(options);
  await Promise.all([initializeLanguageForPublication(), locations.initialize()]);
}

async function initializeLanguageForPublication(): Promise<void> {
  try {
    await language.initialize();
  } catch {
    // Native Chrome messages remain available; subsequent publications retry loading.
    console.warn("Language preferences unavailable; using browser messages.");
  }
}

async function prepareLocationAction(
  intent: number,
  recordConnection: RecordConnection,
): Promise<void> {
  // A restoration retried here belongs to the command, like the one it would retry itself.
  await Promise.all([controller.initialize(recordConnection), locations.initialize()]);
  // A restoration leaves the connection it found due to be made after it, and that
  // connection reads the catalogue. An action on a location needs the catalogue: while
  // none is known, it waits for the one being read.
  const snapshot = controller.getSnapshot();
  const waitingForCatalog = snapshot.locations.length === 0;
  if (waitingForCatalog) await controller.startupConnectionSettled();
  assertLocationIntent(intent);
  requirePreferences(waitingForCatalog ? controller.getSnapshot() : snapshot);
}

function requirePreferences(snapshot: AppSnapshot): void {
  const userId = snapshot.profile?.userId;
  if (!userId) throw new Error("unauthorized");
  if (!preferenceOwner.isSettled(userId)) throw new Error("storage_unavailable");
}

function assertLocationIntent(intent: number): void {
  if (intent !== locationIntent) throw new Error("location_selection_superseded");
}

function assertAvailableLocation(
  snapshot: AppSnapshot,
  id: string,
  recordConnection: RecordConnection,
): void {
  if (!snapshot.profile || !snapshot.locations.some((location) => location.id === id)) {
    recordConnection({
      event: "failure",
      source: "local",
      reason: "select_missing",
      error: "invalid_location",
      count: snapshot.locations.length,
      requestedPresent: false,
    });
    throw new Error("invalid_location");
  }
}

function recordConnectionEvent(event: ConnectionTrace): void {
  if (purgeOnlyWorker) return;
  try {
    connectionJournal.record(event);
  } catch {
    /* Local tracing must never affect a VPN command or publication. */
  }
}

function commandOutcome(result: CommandResult): NonNullable<ConnectionTrace["outcome"]> {
  if (result.superseded) return "superseded";
  return result.ok ? "success" : "failure";
}

function beginConnectionCommand(
  message: ExtensionRequest,
  recordConnection: RecordConnection,
): ((result: CommandResult) => void) | undefined {
  const action = message.type;
  if (
    action !== "connect" &&
    action !== "disconnect" &&
    action !== "retry_connection" &&
    action !== "change_location" &&
    action !== "select_location" &&
    action !== "select_automatic_location" &&
    action !== "refresh_account" &&
    action !== "refresh_locations"
  )
    return;
  const commandId = connectionJournal.nextCommandId();
  let finished = false;
  const trace = (result?: CommandResult) => {
    // A response failure after completion must not give this command a second outcome.
    if (finished) return;
    finished = result !== undefined;
    const snapshot = controller.getSnapshot();
    recordConnection({
      event: "command",
      commandId,
      phase: result ? "end" : "start",
      ...(result ? { outcome: commandOutcome(result) } : {}),
      action,
      status: snapshot.status,
      error: result?.commandError ?? null,
      count: snapshot.locations.length,
      selectedPresent: snapshot.locations.some(
        (location) => location.id === snapshot.selectedLocationId,
      ),
      ...("locationId" in message
        ? {
            requestedPresent: snapshot.locations.some(
              (location) => location.id === message.locationId,
            ),
          }
        : {}),
    });
  };
  trace();
  return trace;
}

function localizedSnapshot(): AppSnapshot {
  const snapshot = controller.getSnapshot();
  const ready = snapshot.profile && preferenceOwner.isSettled(snapshot.profile.userId);
  return {
    ...snapshot,
    ...language.getState(),
    snapshotVersion: { workerId: snapshotWorkerId, revision: ++snapshotRevision },
    accountContext: accountContext(snapshot),
    network: network.getState(),
    siteExclusions:
      ready || !snapshot.profile
        ? snapshot.siteExclusions
        : {
            ...EMPTY_SNAPSHOT.siteExclusions,
            pending: snapshot.siteExclusions.pending,
            error: true,
            ...(snapshot.siteExclusions.recoveryNotice
              ? { recoveryNotice: snapshot.siteExclusions.recoveryNotice }
              : {}),
          },
    locationPreferences:
      ready && locations.available
        ? locations.getState(snapshot.locations)
        : snapshot.profile
          ? { ...EMPTY_SNAPSHOT.locationPreferences, unavailable: true }
          : EMPTY_SNAPSHOT.locationPreferences,
  };
}

/** Records a published state once, however many publications repeat it. */
function recordConnectionState(snapshot: AppSnapshot): void {
  const connectionState: ConnectionTrace = {
    event: "state",
    status: snapshot.status,
    error: snapshot.error,
    protected: snapshot.protected,
    protectionRequested: snapshot.protectionRequested,
    trafficBlocked: snapshot.trafficBlocked,
    count: snapshot.locations.length,
    selectedPresent: snapshot.locations.some(
      (location) => location.id === snapshot.selectedLocationId,
    ),
  };
  const stateKey = JSON.stringify(connectionState);
  if (stateKey === lastConnectionState) return;
  lastConnectionState = stateKey;
  recordConnectionEvent(connectionState);
}

function publishSnapshot(snapshot: AppSnapshot): void {
  accountContext(snapshot);
  // First, and whatever follows fails: a route decision must not outlive this state.
  noteRouting(snapshot);
  try {
    establishConnectionHistoryOwner();
  } catch {
    /* A failing history observer cannot interrupt state publication. */
  }
  recordConnectionState(snapshot);
  try {
    diagnosticObserver.current?.syncAccount();
    diagnosticObserver.current?.observeRecovery();
  } catch {
    /* Diagnostics cannot interrupt state publication. */
  }
  network.observe(snapshot);
  silentAlarms?.check();
  if (
    snapshot.profile &&
    preferenceOwner.isSettled(snapshot.profile.userId) &&
    snapshot.protected &&
    snapshot.activeLocationId &&
    snapshot.status === "connected"
  ) {
    void locations.recordConnected(snapshot.activeLocationId).catch(() => undefined);
  }
  queuePublication();
}

function readRouteGuardState(): Promise<RouteGuardState> {
  // Requests which arrive together share one read. One begun before a change answers a
  // state which is no longer current: its callers read again.
  // The per-request timer alone cannot release a stuck shared read. Only a result
  // that won this race may fill the memo, even if a later read finished first.
  routeGuardRead ??= withReadDeadline(ROUTE_GUARD_RESTORE_TIMEOUT_MS, async (wait) => {
    await wait(controller.ready());
    // Let tabs restored at startup wait for the connection within this same deadline.
    await wait(controller.startupConnectionSettled());
    const memo = routeGuardMemo;
    if (memo?.state.isCurrent() && performance.now() - memo.readAt < ROUTE_GUARD_MEMO_MS)
      return memo.state;
    const state = await wait(computeRouteGuardState());
    routeGuardMemo = { state, readAt: performance.now() };
    return state;
  }).finally(() => {
    routeGuardRead = null;
  });
  return routeGuardRead;
}

async function computeRouteGuardState(): Promise<RouteGuardState> {
  // The state this read starts from, should no publication have reported it yet.
  noteRouting(controller.getSnapshot());
  const revision = routingRevision;
  const session = await controller.getActiveSession();
  const owned = (await proxy.getControlLevel()) === "controlled_by_this_extension";
  const configured = !!session && owned && (await proxy.isActiveConfiguration(session));
  const snapshot = controller.getSnapshot();
  const exclusions = safety.getRouteExclusions();
  const exclusionGuard = safety.hasExclusionGuard();
  const policy = JSON.stringify(exclusions);
  // The published state moves the revision when its routing changes: see publishSnapshot.
  const isCurrent = () =>
    revision === routingRevision &&
    exclusionGuard === safety.hasExclusionGuard() &&
    policy === JSON.stringify(safety.getRouteExclusions());
  if (exclusionGuard || snapshot.trafficBlocked) {
    return { mode: "block", exclusions, isCurrent };
  }
  if (configured && controller.isSessionCurrentForProxyAuth(session)) {
    return {
      mode: "proxy",
      exclusions,
      endpoint: { host: session.host, port: session.port },
      isCurrent: () => isCurrent() && controller.isSessionCurrentForProxyAuth(session),
    };
  }
  if (owned || (snapshot.protectionRequested && snapshot.securityPreferences.killSwitchEnabled)) {
    return { mode: "block", exclusions, isCurrent };
  }
  return { mode: "off", isCurrent };
}

/** Moves the revision when what a state means for routing differs from the last one. */
function noteRouting(snapshot: AppSnapshot): void {
  const key = routingSnapshotKey(snapshot);
  if (key === routingKey) return;
  routingKey = key;
  routingRevision++;
}

/** Account/catalog/UI publications must not invalidate an otherwise unchanged decision. */
function routingSnapshotKey(snapshot: AppSnapshot): string {
  return JSON.stringify([
    snapshot.protectionRequested,
    snapshot.protected,
    snapshot.trafficBlocked,
    snapshot.blockingScope,
    snapshot.securityPreferences.killSwitchEnabled,
    snapshot.securityPreferences.webRtcProtectionEnabled,
    snapshot.webRtcProtected,
    snapshot.activeLocationId,
    snapshot.profile?.userId ?? null,
    snapshot.siteExclusions.pending,
    snapshot.siteExclusions.error,
    ["connecting", "refreshing", "disconnecting"].includes(snapshot.status)
      ? snapshot.status
      : null,
  ]);
}

function queuePublication(): void {
  publicationRequested = true;
  if (publicationScheduled) return;
  publicationScheduled = true;
  runBackgroundEvent("state_publication", async () => {
    try {
      while (publicationRequested) {
        publicationRequested = false;
        await initializeLanguageForPublication();
        const message: StateChangedMessage = {
          type: "state_changed",
          snapshot: localizedSnapshot(),
        };
        updateAction(message.snapshot);
        // A page may never answer. Allow the next revision through even then.
        await boundedRead(extensionApi.runtime.sendMessage(message)).catch(() => undefined);
        diagnostics.syncAccount();
      }
    } finally {
      publicationScheduled = false;
      // A failure must not strand a newer change that arrived during an await.
      if (publicationRequested) queuePublication();
    }
  });
}

function diagnosticReadState(): DiagnosticReadModel {
  if (diagnosticController.getDiagnosticReadState)
    return diagnosticController.getDiagnosticReadState();
  return {
    snapshot: structuredClone(EMPTY_SNAPSHOT),
    safety: {
      trafficBlocked: false,
      webRtcProtected: false,
      filterActive: false,
      blockingScope: "unverified",
    },
    reconnectAttempts: 0,
    proxyCreationUncertain: false,
    proxyCleanupUncertain: false,
  };
}

async function verifyDiagnosticRoute(mode: "direct" | "vpn"): Promise<boolean> {
  const snapshot = controller.getSnapshot();
  if (snapshot.siteExclusions.pending || snapshot.siteExclusions.error || snapshot.trafficBlocked)
    return false;
  const status = await safety.inspect();
  if (status.blockingScope === "unverified" || status.trafficBlocked) return false;
  if (mode === "direct") {
    if (snapshot.protectionRequested || snapshot.protected) return false;
    const level = await proxy.getControlLevel();
    return level === "controllable_by_this_extension" && status.blockingScope === "none";
  }
  if (!snapshot.protected || !status.filterActive) return false;
  return (
    (await diagnosticController.verifyDiagnosticProxy?.()) === true &&
    (!snapshot.securityPreferences.webRtcProtectionEnabled || status.webRtcProtected)
  );
}

async function verifyObservationRoute(mode: "direct" | "vpn"): Promise<boolean> {
  const snapshot = controller.getSnapshot();
  if (snapshot.siteExclusions.pending || snapshot.siteExclusions.error) return false;
  if (mode === "direct") {
    if (snapshot.protectionRequested || snapshot.protected || snapshot.trafficBlocked) return false;
    const [level, status] = await Promise.all([proxy.getControlLevel(), safety.inspect()]);
    return level !== "controlled_by_this_extension" && !status.trafficBlocked;
  }
  if (!snapshot.protected || snapshot.trafficBlocked) return false;
  const session = await controller.getActiveSession();
  if (session?.locationId !== snapshot.activeLocationId) return false;
  const [configured, status] = await Promise.all([
    proxy.isActiveConfiguration(session),
    safety.inspect(),
  ]);
  return (
    configured &&
    controller.isSessionCurrentForProxyAuth(session) &&
    status.filterActive &&
    !status.trafficBlocked &&
    (!snapshot.securityPreferences.webRtcProtectionEnabled || status.webRtcProtected)
  );
}

/**
 * Each toolbar field advances independently of other fields and of page broadcasts.
 * Skip duplicate writes, including pending ones. A late native write may have
 * replaced a more recent one, so reapply the current value when that happens.
 */
function toolbarField(write: (value: string, current: () => boolean) => Promise<boolean>) {
  let latest: string;
  let issued: { value: string } | undefined;
  const update = (value: string): void => {
    if (issued?.value === value) return;
    latest = value;
    const request = { value };
    issued = request;
    void write(value, () => issued === request).then(
      (applied) => {
        if (!applied || value === latest) return;
        issued = undefined;
        update(latest);
      },
      () => {
        // A refused write can be retried on the next publication.
        if (issued === request) issued = undefined;
      },
    );
  };
  return update;
}

const showIcon = toolbarField(updateActionIcon);
const showTitle = toolbarField(async (title) => {
  await extensionApi.action.setTitle({ title });
  return true;
});

// The status indicator is built into the local icon. Chrome's own badge
// obscures most of the 16 px mark, so only ever request its removal.
let badgeClearRequested = false;
async function clearBadge(): Promise<void> {
  if (badgeClearRequested) return;
  badgeClearRequested = true;
  try {
    await extensionApi.action.setBadgeText({ text: "" });
  } catch {
    badgeClearRequested = false;
  }
}

function updateAction(snapshot: AppSnapshot): void {
  const visual = statusVisual(snapshot.status);
  showIcon(visual.icon);
  void clearBadge();
  // Without the kill switch, pages open unprotected until the connection is back, whether it
  // failed, waits for its turn or needs a new sign-in. A change of location which failed is
  // an error too, over the protection which it left in place.
  const exposed =
    ["error", "disconnected", "logged_out"].includes(snapshot.status) &&
    snapshot.protectionRequested &&
    !snapshot.protected &&
    snapshot.blockingScope === "none";
  showTitle(language.message(exposed ? "statusProtectionUnavailable" : visual.titleKey));
}

async function updateActionIcon(name: string, current: () => boolean): Promise<boolean> {
  const imageData: Record<number, ImageData> = {};
  for (const size of [16, 32]) {
    const cacheKey = `${name}-${String(size)}`;
    let icon = actionIconCache.get(cacheKey);
    if (!icon) {
      icon = await loadActionIcon(name, size);
      actionIconCache.set(cacheKey, icon);
      if (!current()) return false;
    }
    imageData[size] = icon;
  }
  await extensionApi.action.setIcon({ imageData });
  return true;
}

async function loadActionIcon(name: string, size: number): Promise<ImageData> {
  const response = await globalThis.fetch(
    extensionApi.runtime.getURL(`icons/${name}-${String(size)}.png`),
    { cache: "force-cache" },
  );
  if (!response.ok) throw new Error("action_icon_unavailable");
  const bitmap = await createImageBitmap(await response.blob());
  try {
    const canvas = new OffscreenCanvas(size, size);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("action_icon_context_unavailable");
    context.drawImage(bitmap, 0, 0, size, size);
    return context.getImageData(0, 0, size, size);
  } finally {
    bitmap.close();
  }
}

function statusVisual(status: MachineState): {
  icon: string;
  titleKey: string;
} {
  if (status === "connected") return { icon: "connected", titleKey: "actionConnected" };
  if (status === "disconnecting") return { icon: "reconnecting", titleKey: "actionDisconnecting" };
  if (status === "connecting" || status === "refreshing")
    return { icon: "reconnecting", titleKey: "actionReconnecting" };
  if (status === "error") return { icon: "error", titleKey: "actionError" };
  if (status === "blocked") return { icon: "error", titleKey: "actionBlocked" };
  return { icon: "disconnected", titleKey: "actionDisconnected" };
}
