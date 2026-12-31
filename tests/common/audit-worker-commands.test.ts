// SPDX-License-Identifier: MPL-2.0

import type { ControllerDependencies } from "../../src/core/background/state-machine";
import type { DiagnosticsChangedMessage } from "../../src/core/shared/diagnostics-ui";
import { requiresAccountContext } from "../../src/core/shared/messages";
import type {
  CommandResult,
  ExtensionRequest,
  ExtensionResponse,
  StateChangedMessage,
} from "../../src/core/shared/messages";
import { EMPTY_SNAPSHOT, type AppSnapshot } from "../../src/core/shared/state";
import type { ProxySession } from "../../src/core/api/types";
import type { ProxySettingsResult } from "../../src/core/background/proxy-controller";
import { preferenceMark, preferenceOwnerDigest } from "../../src/core/background/preference-owner";
import { proxySession } from "./helpers";

const worker = vi.hoisted<{
  controller: Record<string, unknown>;
  preferences?: ControllerDependencies["preferences"];
  publish: ControllerDependencies["onStateChanged"] | undefined;
  apiFailure: (() => Error) | undefined;
  accountChanged?: ControllerDependencies["onDiagnosticAccountChanged"];
  captureConnectionEvents?: ControllerDependencies["captureConnectionEvents"];
}>(() => ({
  controller: {},
  publish: undefined,
  apiFailure: undefined,
}));

vi.mock("../../src/core/background/state-machine", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/core/background/state-machine")>();
  // Keep the error constructor from the same module generation as failedCommand.
  const { ApiError } = await import("../../src/core/api/client");
  worker.apiFailure = () => new ApiError("rate_limited", 429, 23);
  return {
    ...original,
    AppController: vi.fn(function (this: Record<string, unknown>, deps: ControllerDependencies) {
      Object.assign(this, worker.controller);
      worker.preferences = deps.preferences;
      worker.publish = (snapshot) => {
        if (snapshot.profile)
          void deps.preferences
            ?.adopt(snapshot.profile.userId, snapshot.siteExclusions, async (revision) => {
              await (
                this.updateSiteExclusions as (
                  revision: number,
                  enabled: boolean,
                  entries: [],
                ) => Promise<void>
              )(revision, false, []);
            })
            .catch(() => undefined);
        deps.onStateChanged(snapshot);
      };
      worker.accountChanged = deps.onDiagnosticAccountChanged;
      worker.captureConnectionEvents = deps.captureConnectionEvents;
    }),
  };
});

type MessageListener = (
  message: unknown,
  sender: browser.runtime.MessageSender,
  sendResponse: (response: ExtensionResponse) => void,
) => boolean | undefined;
const EXTENSION_ID = "fuzevpn-firefox@vpn1euro.com";
const EXTENSION_HOST = "73d102e4-2b97-4f79-a2ca-c2449b331970";
const LOCATION_KEY = "fuzevpnLocationPreferences";
const OWNER_KEY = "fuzevpnPreferenceOwner";
const LOCATION_ID = "frankfurt-01";
const EXCLUDED = { domain: "example.com", includeSubdomains: false };
const COMMAND_METHODS = [
  "webLogin",
  "selectLocation",
  "connect",
  "changeLocation",
  "disconnect",
  "retryConnection",
  "updateSecurityPreferences",
  "logout",
  "resendVerification",
  "refreshAccount",
  "refreshLocations",
  "refreshDevices",
  "refreshAdBlocking",
  "setAdBlocking",
  "deleteDevice",
  "resetDeviceIdentity",
] as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  options: {
    catalogsUnavailable?: boolean;
    catalogGate?: Promise<void>;
    favorites?: string[];
    deferOwnership?: boolean;
    initializationFailure?: Error;
    diagnosticRecorder?: boolean;
    diagnosticMaintenance?: boolean;
  } = {},
) {
  vi.resetModules();
  const { DiagnosticService } = await import("../../src/core/diagnostics/service");
  const diagnosticPermissionsRemoved = vi
    .spyOn(DiagnosticService.prototype, "permissionsRemoved")
    .mockImplementation(() => undefined);
  const diagnosticPermissionsChanged = vi
    .spyOn(DiagnosticService.prototype, "permissionsChanged")
    .mockImplementation(() => undefined);
  const diagnosticRecords =
    vi.fn<(event: string, result: CommandResult, elapsed?: number) => void>();
  if (options.diagnosticRecorder) {
    vi.spyOn(DiagnosticService.prototype, "capture").mockImplementation(
      (event) => (result, elapsed) => diagnosticRecords(event, result, elapsed),
    );
  }
  const snapshot: AppSnapshot = {
    ...structuredClone(EMPTY_SNAPSHOT),
    status: "disconnected",
    profile: {
      userId: "test-account",
      email: "user@example.com",
      firstName: "Test",
      lastName: "User",
      countryCode: "FR",
    },
    locations: [
      {
        id: LOCATION_ID,
        city: "Frankfurt",
        countryCode: "DE",
        displayName: "Frankfurt 1",
        supportedProtocols: ["browser_proxy"],
      },
    ],
  };
  const stored: Record<string, unknown> = {
    [LOCATION_KEY]: {
      favoriteIds: options.favorites ?? [],
      recentIds: [],
      automatic: false,
    },
  };
  const business = vi.fn<(...args: unknown[]) => Promise<CommandResult>>(async () => ({
    ok: true,
  }));
  const initialize = vi.fn<() => Promise<void>>(async () => undefined);
  if (options.initializationFailure)
    initialize.mockRejectedValueOnce(options.initializationFailure);
  const lifecycle = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
  const getSnapshot = vi.fn(() => structuredClone(snapshot));
  const getActiveSession = vi.fn<() => Promise<ProxySession | null>>(async () => null);
  const isSessionCurrentForProxyAuth = vi.fn(() => true);
  const retries = { attempts: 0 };
  const diagnosticAlarms = new Map<string, number>();
  worker.controller = {
    initialize,
    // Those who only read are given the same restoration.
    ready: initialize,
    // No restoration of this controller leaves a connection to be made.
    startupConnectionSettled: async () => undefined,
    hasRestoredAccount: () => true,
    isSignedOut: () => snapshot.profile === null,
    getSnapshot,
    getActiveSession,
    isSessionCurrentForProxyAuth,
    ...(options.diagnosticRecorder
      ? {
          getDiagnosticReadState: () => ({
            snapshot: structuredClone(snapshot),
            reconnectAttempts: retries.attempts,
            safety: {},
            proxyCreationUncertain: false,
            proxyCleanupUncertain: false,
          }),
        }
      : {}),
    ...Object.fromEntries(
      [
        "handleAlarm",
        "handleProxyControlLost",
        "handleProxyError",
        "handlePrivacyChange",
        "handleProxyPermissionsChanged",
      ].map((name) => [name, (...args: unknown[]) => lifecycle(name, ...args)]),
    ),
    ...Object.fromEntries(
      COMMAND_METHODS.map((name) => [name, (...args: unknown[]) => business(name, ...args)]),
    ),
    updateSiteExclusions: (...args: unknown[]) => business("updateSiteExclusions", ...args),
  };
  worker.publish = undefined;
  let listener: MessageListener | undefined;
  const events = new Map<string, (...args: unknown[]) => unknown>();
  const event = (name: string) => ({
    addListener: vi.fn((registered: (...args: unknown[]) => unknown) => {
      events.set(name, registered);
    }),
  });
  const sendMessage = vi.fn<(message: StateChangedMessage) => Promise<void>>(async () => undefined);
  const sendDiagnostics = vi.fn<(message: DiagnosticsChangedMessage) => Promise<void>>(
    async () => undefined,
  );
  const setTitle = vi.fn<(details: { title: string }) => Promise<void>>(async () => undefined);
  const setBadgeText = vi.fn<(details: { text: string }) => Promise<void>>(async () => undefined);
  const setIcon = vi.fn<
    (details: { imageData: Record<number, { name: string }> }) => Promise<void>
  >(async () => undefined);
  const storageWrite = vi.fn(async (value: Record<string, unknown>) => {
    Object.assign(stored, structuredClone(value));
  });
  const proxyGet = vi.fn<() => Promise<ProxySettingsResult>>(async () => ({
    value: { proxyType: "system" },
    levelOfControl: "controlled_by_other_extensions",
  }));
  vi.stubGlobal("browser", {
    runtime: {
      id: EXTENSION_ID,
      getManifest: () => ({ version: "0.9.2" }),
      getURL: (path: string) => `moz-extension://${EXTENSION_HOST}/${path}`,
      onMessage: {
        addListener: vi.fn((registered: MessageListener) => {
          listener = registered;
        }),
      },
      onStartup: event("runtime.onStartup"),
      onInstalled: event("runtime.onInstalled"),
      // Route deferred responses to the intended channel even when diagnostics also change.
      sendMessage: (message: StateChangedMessage | DiagnosticsChangedMessage) =>
        message.type === "diagnostics_changed" ? sendDiagnostics(message) : sendMessage(message),
    },
    i18n: { getUILanguage: () => "fr", getMessage: (key: string) => `native:${key}` },
    alarms: {
      onAlarm: event("alarms.onAlarm"),
      ...(options.diagnosticMaintenance
        ? {
            create: vi.fn(async (name: string, details: { when: number }) => {
              diagnosticAlarms.set(name, details.when);
            }),
            get: vi.fn(async (name: string) =>
              diagnosticAlarms.has(name)
                ? { name, scheduledTime: diagnosticAlarms.get(name) }
                : undefined,
            ),
            clear: vi.fn(async (name: string) => diagnosticAlarms.delete(name)),
          }
        : {}),
    },
    proxy: {
      settings: {
        get: proxyGet,
        onChange: event("proxy.settings.onChange"),
      },
      onError: event("proxy.onError"),
    },
    permissions: {
      onRemoved: event("permissions.onRemoved"),
      onAdded: event("permissions.onAdded"),
      getAll: vi.fn(async () => ({ data_collection: [] })),
    },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: { onChange: event("privacy.webRTCIPHandlingPolicy.onChange") },
        networkPredictionEnabled: { onChange: event("privacy.networkPredictionEnabled.onChange") },
      },
    },
    webRequest: {
      onBeforeRequest: event("webRequest.onBeforeRequest"),
      onBeforeSendHeaders: event("webRequest.onBeforeSendHeaders"),
      onAuthRequired: event("webRequest.onAuthRequired"),
      onCompleted: event("webRequest.onCompleted"),
      onErrorOccurred: event("webRequest.onErrorOccurred"),
    },
    storage: {
      session: {
        get: async (key: string) => ({ [key]: structuredClone(stored[key]) }),
        set: async (value: Record<string, unknown>) => {
          Object.assign(stored, structuredClone(value));
        },
      },
      local: {
        get: async (key: string) => ({ [key]: structuredClone(stored[key]) }),
        set: storageWrite,
      },
    },
    action: { setBadgeText, setTitle, setIcon },
  });
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(`moz-extension://${EXTENSION_HOST}/`))
      throw new Error("External network access is forbidden in worker tests");
    if (url.includes("/_locales/") && options.catalogGate) await options.catalogGate;
    if (url.includes("/_locales/") && !options.catalogsUnavailable)
      return new Response(JSON.stringify({}), { status: 200 });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetcher);
  await import("../../src/core/background/service-worker");
  if (!options.deferOwnership) {
    stored[OWNER_KEY] = { owner: await preferenceOwnerDigest("test-account") };
    await worker.preferences!.adopt("test-account", snapshot.siteExclusions, async () => {});
  }
  const sender: browser.runtime.MessageSender = {
    id: EXTENSION_ID,
    url: `moz-extension://${EXTENSION_HOST}/popup.html`,
  };
  const dispatch = (
    message: unknown,
    from: browser.runtime.MessageSender,
    respond: (response: ExtensionResponse) => void,
  ) => {
    if (!listener) throw new Error("Worker message listener was not registered");
    return listener(message, from, respond);
  };
  const raw = (message: ExtensionRequest) =>
    new Promise<ExtensionResponse>((resolve, reject) => {
      if (dispatch(message, sender, resolve) !== true) reject(new Error("Message was rejected"));
    });
  const send = async (message: ExtensionRequest) => {
    if (!requiresAccountContext(message.type)) return raw(message);
    const view = await raw({ type: "get_snapshot" });
    return raw({ ...message, accountContext: view.snapshot.accountContext! });
  };
  const emitEvent = (name: string, ...args: unknown[]) => {
    const registered = events.get(name);
    if (!registered) throw new Error(`Event ${name} was not registered`);
    return registered(...args);
  };
  return {
    snapshot,
    stored,
    business,
    fetcher,
    send,
    raw,
    dispatch,
    sender,
    sendMessage,
    sendDiagnostics,
    setTitle,
    setBadgeText,
    setIcon,
    storageWrite,
    initialize,
    getSnapshot,
    getActiveSession,
    isSessionCurrentForProxyAuth,
    proxyGet,
    lifecycle,
    emitEvent,
    diagnosticRecords,
    diagnosticPermissionsRemoved,
    diagnosticPermissionsChanged,
    retries,
    diagnosticAlarms,
  };
}

describe("worker command responses and fallback publication", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => undefined));
  afterEach(async () => {
    // Let detached publication promises finish before replacing Chrome globals.
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("exports a separate local connection trace and refuses foreign or expanded requests", async () => {
    const f = await fixture();
    await f.send({ type: "connect", locationId: LOCATION_ID });
    const response = await new Promise<unknown>((resolve) => {
      expect(f.dispatch({ type: "get_connection_journal" }, f.sender, resolve)).toBe(true);
    });
    expect(response).toMatchObject({
      ok: true,
      journal: {
        schemaVersion: 1,
        extensionVersion: "0.9.2",
        events: expect.arrayContaining([
          expect.objectContaining({ event: "command", phase: "start", action: "connect" }),
          expect.objectContaining({ event: "command", phase: "end", action: "connect" }),
        ]) as unknown,
      },
    });
    expect(JSON.stringify(response)).not.toMatch(
      /user@example|frankfurt-01|https?:|password|token/i,
    );
    const ignored = vi.fn();
    expect(f.dispatch({ type: "get_connection_journal", extra: true }, f.sender, ignored)).toBe(
      false,
    );
    expect(
      f.dispatch({ type: "get_connection_journal" }, { id: "foreign", url: f.sender.url }, ignored),
    ).toBe(false);
    expect(ignored).not.toHaveBeenCalled();
    expect(f.business).toHaveBeenCalledExactlyOnceWith(
      "connect",
      LOCATION_ID,
      expect.any(Function),
    );
  });

  it("keeps connection commands and state publications usable if local tracing fails", async () => {
    const f = await fixture();
    const { ConnectionJournal } = await import("../../src/core/background/connection-journal");
    vi.spyOn(ConnectionJournal.prototype, "record").mockImplementation(() => {
      throw new Error("Local trace unavailable");
    });
    await expect(f.send({ type: "connect", locationId: LOCATION_ID })).resolves.toMatchObject({
      ok: true,
    });
    worker.publish?.(f.snapshot);
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalled());
    await expect(f.send({ type: "disconnect" })).resolves.toMatchObject({ ok: true });
  });

  it("clears both histories and ignores a connection that completes after the clear", async () => {
    const f = await fixture({ diagnosticMaintenance: true });
    const sendDiagnostic = (type: string, context?: { workerId: string; accountEpoch: number }) =>
      new Promise<unknown>((resolve) => {
        f.dispatch({ type, ...context }, f.sender, resolve);
      });
    const pending = deferred();
    f.business.mockImplementationOnce(async () => {
      await pending.promise;
      return { ok: true };
    });
    const connecting = f.send({ type: "connect", locationId: LOCATION_ID });
    await vi.waitFor(() =>
      expect(f.business).toHaveBeenCalledWith("connect", LOCATION_ID, expect.any(Function)),
    );
    const recordOperation = worker.captureConnectionEvents?.();
    recordOperation?.({ event: "target", operation: 7, source: "requested" });
    const state = await sendDiagnostic("diagnostics_state");
    expect(state).toMatchObject({ ok: true, state: { connectionHistoryCount: 2 } });
    const { workerId, accountEpoch } = (
      state as { state: { workerId: string; accountEpoch: number } }
    ).state;
    expect(
      await sendDiagnostic("diagnostics_clear_history", { workerId, accountEpoch }),
    ).toMatchObject({
      ok: true,
      state: { historyCount: 0, connectionHistoryCount: 0 },
    });
    pending.resolve();
    await connecting;
    recordOperation?.({ event: "failure", operation: 7, error: "network_error" });
    expect(await sendDiagnostic("get_connection_journal")).toMatchObject({
      journal: { events: [] },
    });
    await f.send({ type: "disconnect" });
    const current = await sendDiagnostic("get_connection_journal");
    expect(current).toMatchObject({
      journal: {
        events: [
          expect.objectContaining({ action: "disconnect", phase: "start" }),
          expect.objectContaining({ action: "disconnect", phase: "end" }),
        ],
      },
    });
  });

  it.each(["account", "logout"] as const)(
    "purges the connection journal on %s and ignores an old command completion",
    async (boundary) => {
      const f = await fixture({ diagnosticMaintenance: true });
      const pending = deferred();
      f.business.mockImplementationOnce(async () => {
        await pending.promise;
        return { ok: true };
      });
      const connecting = f.send({ type: "connect", locationId: LOCATION_ID });
      await vi.waitFor(() =>
        expect(f.business).toHaveBeenCalledWith("connect", LOCATION_ID, expect.any(Function)),
      );
      if (boundary === "account") {
        f.snapshot.profile = { ...f.snapshot.profile!, userId: "other-account" };
        worker.accountChanged?.();
      } else await f.send({ type: "logout" });
      pending.resolve();
      await connecting;
      const response = await new Promise<unknown>((resolve) => {
        f.dispatch({ type: "get_connection_journal" }, f.sender, resolve);
      });
      expect(response).toMatchObject({ journal: { events: [] } });
    },
  );

  it("expires the connection journal without another command or a maintenance alarm", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const f = await fixture({ diagnosticMaintenance: true });
    const ask = (type: string) =>
      new Promise<unknown>((resolve) => {
        f.dispatch({ type }, f.sender, resolve);
      });
    await f.send({ type: "connect", locationId: LOCATION_ID });
    clock.mockReturnValue(now + 600_000);
    expect(await ask("diagnostics_state")).toMatchObject({ state: { connectionHistoryCount: 2 } });
    expect(await ask("get_connection_journal")).toMatchObject({
      journal: { events: [{ phase: "start" }, { phase: "end" }] },
    });
    clock.mockReturnValue(now + 600_001);
    expect(await ask("diagnostics_state")).toMatchObject({ state: { connectionHistoryCount: 0 } });
    expect(await ask("get_connection_journal")).toMatchObject({ journal: { events: [] } });
  });

  const commands: { request: ExtensionRequest; method: string; args: unknown[] }[] = [
    {
      request: { type: "web_login", disconnectFirst: false },
      method: "webLogin",
      args: [false, "fr"],
    },
    {
      request: { type: "select_automatic_location" },
      method: "selectLocation",
      args: [LOCATION_ID, expect.any(Function), true],
    },
    {
      request: { type: "select_location", locationId: LOCATION_ID },
      method: "selectLocation",
      args: [LOCATION_ID, expect.any(Function), false],
    },
    {
      request: { type: "connect", locationId: LOCATION_ID },
      method: "connect",
      args: [LOCATION_ID, expect.any(Function)],
    },
    {
      request: { type: "change_location", locationId: LOCATION_ID },
      method: "changeLocation",
      args: [LOCATION_ID, expect.any(Function)],
    },
    { request: { type: "disconnect" }, method: "disconnect", args: [] },
    {
      request: { type: "retry_connection" },
      method: "retryConnection",
      args: [false, expect.any(Function)],
    },
    {
      request: {
        type: "update_security_preferences",
        killSwitchEnabled: true,
        webRtcProtectionEnabled: false,
      },
      method: "updateSecurityPreferences",
      args: [true, false, expect.any(Function)],
    },
    { request: { type: "logout" }, method: "logout", args: [] },
    { request: { type: "resend_verification" }, method: "resendVerification", args: [] },
    { request: { type: "refresh_account" }, method: "refreshAccount", args: [] },
    { request: { type: "refresh_locations" }, method: "refreshLocations", args: [] },
    { request: { type: "refresh_devices" }, method: "refreshDevices", args: [] },
    { request: { type: "refresh_ad_blocking" }, method: "refreshAdBlocking", args: [] },
    {
      request: { type: "set_ad_blocking", enabled: true },
      method: "setAdBlocking",
      args: [{ enabled: true }],
    },
    {
      request: { type: "set_ad_blocking_level", level: "hard" },
      method: "setAdBlocking",
      args: [{ level: "hard" }],
    },
    {
      request: { type: "delete_device", deviceId: "old-device" },
      method: "deleteDevice",
      args: ["old-device", expect.any(Function)],
    },
    { request: { type: "reset_device_identity" }, method: "resetDeviceIdentity", args: [] },
  ];

  it.each(commands)(
    "preserves the business failure for $request.type",
    async ({ request, method, args }) => {
      const f = await fixture();
      const failure: CommandResult = {
        ok: false,
        commandError: "rate_limited",
        commandRetryAfterSeconds: 17,
      };
      f.business.mockResolvedValue(failure);
      await expect(f.send(request)).resolves.toMatchObject({
        ...failure,
        snapshot: { status: "disconnected", error: null },
      });
      expect(f.business).toHaveBeenCalledExactlyOnceWith(method, ...args);
    },
  );

  it("preserves a superseded result without changing it into success", async () => {
    const f = await fixture();
    f.business.mockResolvedValue({ ok: false, superseded: true });
    await expect(f.send({ type: "disconnect" })).resolves.toMatchObject({
      ok: false,
      superseded: true,
    });
  });

  it("answers an optional IP refresh before its lookup settles and absorbs a late failure", async () => {
    const f = await fixture();
    const { NetworkObserver } = await import("../../src/core/background/network-observer");
    let rejectLookup!: (error: Error) => void;
    const lookup = new Promise<void>((_resolve, reject) => {
      rejectLookup = reject;
    });
    vi.spyOn(NetworkObserver.prototype, "refresh").mockReturnValue(lookup);
    let response: ExtensionResponse | undefined;
    const answered = f.send({ type: "refresh_network" }).then((value) => {
      response = value;
    });
    try {
      await vi.waitFor(() => expect(response?.ok).toBe(true));
      expect(response?.snapshot).toMatchObject({
        status: "disconnected",
        protected: false,
        trafficBlocked: false,
        error: null,
      });
      await expect(f.send({ type: "disconnect" })).resolves.toMatchObject({ ok: true });
      expect(f.business).toHaveBeenCalledExactlyOnceWith("disconnect");
    } finally {
      rejectLookup(new Error("IP lookup failed after the response"));
      await answered;
    }
    await expect(f.send({ type: "get_snapshot" })).resolves.toMatchObject({
      ok: true,
      snapshot: { status: "disconnected", error: null },
    });
  });

  it("leaves automatic selection to the refreshed catalog while already protected", async () => {
    const f = await fixture();
    f.snapshot.protected = true;
    f.snapshot.locations = [];
    f.snapshot.activeLocationId = "frankfurt-01";
    await expect(f.send({ type: "select_automatic_location" })).resolves.toMatchObject({
      ok: true,
    });
    // The mode is what is asked for: the location in place only stands for no preference.
    expect(f.business).toHaveBeenCalledExactlyOnceWith(
      "changeLocation",
      "frankfurt-01",
      expect.any(Function),
      true,
    );
  });

  it("avoids copying the catalog for every synchronous check during location selection", async () => {
    const f = await fixture();
    const { snapshot } = await f.raw({ type: "get_snapshot" });
    f.getSnapshot.mockClear();
    const response = await f.raw({
      type: "select_location",
      locationId: LOCATION_ID,
      accountContext: snapshot.accountContext!,
    });
    expect(response.ok).toBe(true);
    // Account context, start trace, preparation, selection, end trace and response.
    expect(f.getSnapshot.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("checks the current catalog after a location request waits for initialization", async () => {
    const f = await fixture();
    const { snapshot } = await f.raw({ type: "get_snapshot" });
    const ready = deferred();
    f.initialize.mockReturnValueOnce(ready.promise);
    const selecting = f.raw({
      type: "select_location",
      locationId: LOCATION_ID,
      accountContext: snapshot.accountContext!,
    });
    f.snapshot.locations = [];
    ready.resolve();
    await expect(selecting).resolves.toMatchObject({ ok: false, commandError: "invalid_location" });
    expect(f.business).not.toHaveBeenCalled();
  });

  it("preserves a capacity refusal through a catalog refresh response", async () => {
    const f = await fixture();
    f.snapshot.error = "server_full";
    await expect(f.send({ type: "refresh_locations" })).resolves.toMatchObject({
      ok: true,
      snapshot: { error: "server_full" },
    });
    expect(f.business).toHaveBeenCalledExactlyOnceWith("refreshLocations");
  });

  it("maps thrown API failures to command diagnostics independently of snapshot.error", async () => {
    const f = await fixture();
    if (!worker.apiFailure) throw new Error("API failure factory was not initialized");
    f.business.mockRejectedValue(worker.apiFailure());
    await expect(f.send({ type: "refresh_devices" })).resolves.toMatchObject({
      ok: false,
      commandError: "rate_limited",
      commandRetryAfterSeconds: 23,
      snapshot: { error: null },
    });
  });

  it("answers and publishes a protection change even when language catalogs never answer", async () => {
    const gate = deferred();
    const f = await fixture({ catalogGate: gate.promise });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const done = vi.fn();
      const reply = f.send({ type: "get_snapshot" }).then(done);
      f.snapshot.status = "blocked";
      f.snapshot.error = "proxy_authentication_failed";
      worker.publish?.(f.snapshot);
      await vi.advanceTimersByTimeAsync(1_501);
      expect(
        f.fetcher.mock.calls.some(
          ([input]) => typeof input === "string" && input.includes("/_locales/"),
        ),
      ).toBe(true);
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
      expect(f.sendMessage.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "state_changed",
        snapshot: { status: "blocked", error: "proxy_authentication_failed" },
      });
      await reply;
    } finally {
      gate.resolve();
      vi.useRealTimers();
    }
  });

  it("keeps snapshots and state publications available when both language catalogs fail", async () => {
    const f = await fixture({ catalogsUnavailable: true });
    await expect(f.send({ type: "get_snapshot" })).resolves.toMatchObject({
      ok: true,
      snapshot: { effectiveLanguage: "fr" },
    });
    f.snapshot.status = "blocked";
    f.snapshot.error = "proxy_authentication_failed";
    worker.publish?.(f.snapshot);
    await vi.waitFor(() =>
      expect(f.sendMessage.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "state_changed",
        snapshot: { status: "blocked", error: "proxy_authentication_failed" },
      }),
    );
    expect(f.setTitle).toHaveBeenCalledWith({ title: "native:actionBlocked" });
    expect(
      f.fetcher.mock.calls.some(
        ([input]) => typeof input === "string" && input.includes("/_locales/en/"),
      ),
    ).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(
      "Language preferences unavailable; using browser messages.",
    );
  });

  it("removes an unavailable favorite durably for an active account", async () => {
    const f = await fixture({ favorites: ["retired-location", LOCATION_ID] });
    await expect(
      f.send({ type: "set_location_favorite", locationId: "retired-location", favorite: false }),
    ).resolves.toMatchObject({
      ok: true,
      snapshot: { locationPreferences: { favoriteIds: [LOCATION_ID] } },
    });
    expect(f.stored[LOCATION_KEY]).toMatchObject({ favoriteIds: [LOCATION_ID] });
    expect(f.storageWrite).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalled());
  });

  it("refuses account mutations from an unbound view, a previous account or an earlier visit to the same account", async () => {
    const f = await fixture();
    const a = (await f.raw({ type: "get_snapshot" })).snapshot;
    expect(a.accountContext).toBeTruthy();
    const mutations: ExtensionRequest[] = [
      { type: "logout" },
      { type: "resend_verification" },
      { type: "set_ad_blocking", enabled: true },
      { type: "set_ad_blocking_level", level: "hard" },
      { type: "delete_device", deviceId: "one" },
      { type: "reset_device_identity" },
      { type: "set_location_favorite", locationId: LOCATION_ID, favorite: true },
      { type: "select_location", locationId: LOCATION_ID },
      { type: "select_automatic_location" },
      { type: "change_location", locationId: LOCATION_ID },
      { type: "connect", locationId: LOCATION_ID },
    ];
    for (const command of mutations)
      expect(await f.raw(command)).toMatchObject({ ok: false, superseded: true });
    for (const userId of ["other-account", a.profile!.userId]) {
      f.snapshot.profile = { ...a.profile!, userId };
      for (const command of mutations) {
        const reply = await f.raw({ ...command, accountContext: a.accountContext! });
        expect(reply).toMatchObject({
          ok: false,
          superseded: true,
          snapshot: { profile: { userId } },
        });
        expect(reply.snapshot.accountContext).not.toBe(a.accountContext);
      }
    }
    expect(f.business).not.toHaveBeenCalled();
    expect(f.storageWrite).not.toHaveBeenCalled();
    expect(await f.send({ type: "set_ad_blocking", enabled: false })).toMatchObject({ ok: true });
  });

  it("refuses adding an unavailable favorite without writing preferences", async () => {
    const f = await fixture();
    await expect(
      f.send({ type: "set_location_favorite", locationId: "retired-location", favorite: true }),
    ).resolves.toMatchObject({ ok: false, commandError: "invalid_location" });
    expect(f.storageWrite).not.toHaveBeenCalled();
  });

  it("requires an active account even when removing an unavailable favorite", async () => {
    const f = await fixture({ favorites: ["retired-location"] });
    f.snapshot.profile = null;
    await expect(
      f.send({ type: "set_location_favorite", locationId: "retired-location", favorite: false }),
    ).resolves.toMatchObject({ ok: false, commandError: "unauthorized" });
    expect(f.storageWrite).not.toHaveBeenCalled();
  });

  it.each([
    { id: "other-extension", url: `moz-extension://${EXTENSION_HOST}/popup.html` },
    { id: EXTENSION_ID, url: "https://example.com/" },
    { id: EXTENSION_ID },
    { id: EXTENSION_ID, url: `moz-extension://${EXTENSION_HOST}.attacker/popup.html` },
  ])("rejects messages from a sender outside the extension: $url", async (sender) => {
    const f = await fixture();
    const response = vi.fn();
    expect(f.dispatch({ type: "disconnect" }, sender, response)).toBe(false);
    expect(response).not.toHaveBeenCalled();
    expect(f.business).not.toHaveBeenCalled();
  });

  it.each([
    { type: "set_location_favorite", locationId: LOCATION_ID, favorite: "false" },
    { type: "login", email: "alice@example.test", password: "fixture-password" },
    { type: "web_login", disconnectFirst: false, password: "fixture-password" },
  ])("rejects malformed or obsolete commands from a trusted extension sender", async (request) => {
    const f = await fixture();
    const response = vi.fn();
    expect(f.dispatch(request, f.sender, response)).toBe(false);
    expect(response).not.toHaveBeenCalled();
    expect(f.storageWrite).not.toHaveBeenCalled();
  });

  it.each(["logout", "disconnect"] as const)(
    "does not open web authentication after a newer %s during language initialization",
    async (type) => {
      const f = await fixture();
      const { snapshot } = await f.raw({ type: "get_snapshot" });
      const { LanguageController } = await import("../../src/core/background/language-controller");
      const reading = deferred();
      const initializeLanguage = vi
        .spyOn(LanguageController.prototype, "initialize")
        .mockImplementation(() => reading.promise);
      const pending = f.send({ type: "web_login", disconnectFirst: true });
      expect(initializeLanguage).toHaveBeenCalled();
      const newer = f.raw({ type, accountContext: snapshot.accountContext! });
      expect(f.business).toHaveBeenCalledWith(type);
      reading.resolve();
      const result = await pending;
      await newer;
      expect(result).toMatchObject({ ok: false, superseded: true });
      expect(f.business.mock.calls.some(([method]) => method === "webLogin")).toBe(false);
    },
  );

  it.each([false, true])(
    "cancels a web sign-in before language initialization releases it (disconnectFirst=%s)",
    async (disconnectFirst) => {
      const f = await fixture();
      f.snapshot.profile = null;
      const { LanguageController } = await import("../../src/core/background/language-controller");
      const reading = deferred();
      const language = vi
        .spyOn(LanguageController.prototype, "initialize")
        .mockImplementationOnce(() => reading.promise);
      const pending = f.send({ type: "web_login", disconnectFirst });
      expect(language).toHaveBeenCalledOnce();
      expect(await f.send({ type: "web_login", disconnectFirst })).toMatchObject({
        ok: false,
        commandError: "web_login_busy",
      });
      expect(await f.send({ type: "cancel_web_login" })).toMatchObject({ ok: true });
      // The cancelled command settles even if language storage never answers.
      expect(await pending).toMatchObject({ ok: false, commandError: "web_login_cancelled" });
      expect(f.business).not.toHaveBeenCalled();
      expect(await f.send({ type: "web_login", disconnectFirst: false })).toMatchObject({
        ok: true,
      });
      reading.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.business).toHaveBeenCalledExactlyOnceWith("webLogin", false, "fr");
    },
  );

  it("does not confirm a cancellation sent from a view that missed finalization", async () => {
    const f = await fixture();
    f.snapshot.webLoginPending = true;
    f.snapshot.webLoginFinalizing = true;
    expect(await f.send({ type: "cancel_web_login" })).toMatchObject({
      ok: false,
      superseded: true,
      snapshot: { webLoginPending: true, webLoginFinalizing: true },
    });
    expect(f.business).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps an in-flight request valid during catalog, device and language publications (protected=%s)",
    async (protectedMode) => {
      const f = await fixture();
      const session = proxySession();
      if (protectedMode) {
        const { proxyConfig } = await import("../../src/core/background/proxy-controller");
        Object.assign(f.snapshot, {
          status: "connected",
          protected: true,
          protectionRequested: true,
          activeLocationId: session.locationId,
          webRtcProtected: true,
        });
        f.proxyGet.mockResolvedValue({
          value: proxyConfig(session),
          levelOfControl: "controlled_by_this_extension",
        });
      }
      const reading = deferred();
      f.getActiveSession.mockImplementationOnce(async () => {
        await reading.promise;
        return protectedMode ? session : null;
      });
      const pending = f.emitEvent("webRequest.onBeforeSendHeaders", {
        url: "https://example.com/",
        type: "main_frame",
        ...(protectedMode
          ? { proxyInfo: { type: "https", host: session.host, port: session.port } }
          : {}),
      });
      await vi.waitFor(() => expect(f.getActiveSession).toHaveBeenCalled());
      f.snapshot.locations.push({ ...f.snapshot.locations[0]!, id: "another-location" });
      f.snapshot.deviceLimit = 99;
      f.snapshot.effectiveLanguage = "ar";
      f.snapshot.profile!.firstName = "Updated name";
      f.snapshot.error = "network_error";
      f.snapshot.status = "error";
      worker.publish?.(f.snapshot);
      reading.resolve();
      await expect(pending).resolves.toEqual({});
    },
  );

  it.each([
    [
      "protection intent",
      (snapshot: AppSnapshot): void => {
        snapshot.protectionRequested = true;
      },
      { cancel: true },
    ],
    [
      "traffic guard",
      (snapshot: AppSnapshot): void => {
        snapshot.trafficBlocked = true;
      },
      { cancel: true },
    ],
    [
      "blocking scope",
      (snapshot: AppSnapshot): void => {
        snapshot.blockingScope = "unverified";
      },
      {},
    ],
    [
      "protected status",
      (snapshot: AppSnapshot): void => {
        snapshot.protected = true;
      },
      {},
    ],
    [
      "kill switch",
      (snapshot: AppSnapshot): void => {
        snapshot.securityPreferences.killSwitchEnabled = false;
      },
      {},
    ],
    [
      "WebRTC preference",
      (snapshot: AppSnapshot): void => {
        snapshot.securityPreferences.webRtcProtectionEnabled = false;
      },
      {},
    ],
    [
      "WebRTC control",
      (snapshot: AppSnapshot): void => {
        snapshot.webRtcProtected = true;
      },
      {},
    ],
    [
      "active location",
      (snapshot: AppSnapshot): void => {
        snapshot.activeLocationId = "replacement";
      },
      {},
    ],
    [
      "account owner",
      (snapshot: AppSnapshot): void => {
        snapshot.profile!.userId = "replacement";
      },
      {},
    ],
    [
      "exclusion transaction",
      (snapshot: AppSnapshot): void => {
        snapshot.siteExclusions.pending = true;
      },
      {},
    ],
    [
      "exclusion error",
      (snapshot: AppSnapshot): void => {
        snapshot.siteExclusions.error = true;
      },
      {},
    ],
    [
      "connection transition",
      (snapshot: AppSnapshot): void => {
        snapshot.status = "connecting";
      },
      {},
    ],
  ] as const)(
    "reads the route again after a %s change, and decides by what it then finds",
    async (_name, mutate, decision) => {
      const f = await fixture();
      const reading = deferred();
      f.getActiveSession.mockImplementationOnce(async () => {
        await reading.promise;
        return null;
      });
      const pending = f.emitEvent("webRequest.onBeforeSendHeaders", {
        url: "https://example.com/",
        type: "main_frame",
      });
      await vi.waitFor(() => expect(f.getActiveSession).toHaveBeenCalled());
      mutate(f.snapshot);
      worker.publish?.(f.snapshot);
      reading.resolve();
      // The request is neither decided by the state read before the change, nor failed
      // for having met it: it is decided as one which arrives after the change.
      await expect(pending).resolves.toEqual(decision);
      expect(f.getActiveSession).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    "proxy.settings.onChange",
    "permissions.onRemoved",
    "privacy.webRTCIPHandlingPolicy.onChange",
    "privacy.networkPredictionEnabled.onChange",
  ])(
    "discards a route read immediately on %s, before controller recovery finishes",
    async (event) => {
      for (const blockedSince of [true, false]) {
        const f = await fixture();
        const reading = deferred();
        f.getActiveSession.mockImplementationOnce(async () => {
          await reading.promise;
          return null;
        });
        const pending = f.emitEvent("webRequest.onBeforeSendHeaders", {
          url: "https://example.com/",
          type: "main_frame",
        });
        await vi.waitFor(() => expect(f.getActiveSession).toHaveBeenCalled());
        f.emitEvent(event, {});
        // What the controller holds once the event has reached it, not yet published.
        f.snapshot.trafficBlocked = blockedSince;
        reading.resolve();
        // The route is read again at once: the request follows what is found then.
        await expect(pending).resolves.toEqual(blockedSince ? { cancel: true } : {});
        expect(f.getActiveSession).toHaveBeenCalledTimes(2);
      }
    },
  );

  it("suspends diagnostics synchronously without invalidating VPN routing when only Mozilla diagnostic consent is removed", async () => {
    const f = await fixture();
    const reading = deferred();
    f.getActiveSession.mockImplementationOnce(async () => {
      await reading.promise;
      return null;
    });
    const pending = f.emitEvent("webRequest.onBeforeSendHeaders", {
      url: "https://example.com/",
      type: "main_frame",
    });
    await vi.waitFor(() => expect(f.getActiveSession).toHaveBeenCalled());
    f.emitEvent("permissions.onRemoved", { data_collection: ["technicalAndInteraction"] });
    expect(f.diagnosticPermissionsRemoved).toHaveBeenCalledTimes(1);
    reading.resolve();
    await expect(pending).resolves.toEqual({});
    expect(f.lifecycle).not.toHaveBeenCalled();
  });

  it("rechecks diagnostics on Mozilla consent grant without calling VPN lifecycle handlers", async () => {
    const f = await fixture();
    f.emitEvent("permissions.onAdded", { data_collection: ["technicalAndInteraction"] });
    expect(f.diagnosticPermissionsChanged).toHaveBeenCalledTimes(1);
    expect(f.lifecycle).not.toHaveBeenCalled();
    f.emitEvent("permissions.onAdded", { permissions: ["proxy"] });
    expect(f.diagnosticPermissionsChanged).toHaveBeenCalledTimes(1);
    // A permission of the connection which is granted back is verified again.
    await vi.waitFor(() =>
      expect(f.lifecycle).toHaveBeenCalledWith("handleProxyPermissionsChanged"),
    );
  });

  it("still repairs VPN permissions when the same event also removes Mozilla diagnostic consent", async () => {
    const f = await fixture();
    f.emitEvent("permissions.onRemoved", {
      data_collection: ["technicalAndInteraction"],
      permissions: ["proxy"],
    });
    expect(f.diagnosticPermissionsRemoved).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(f.lifecycle).toHaveBeenCalledWith("handleProxyPermissionsChanged"),
    );
  });

  it("still rejects a proxy session revoked after its route was read", async () => {
    const f = await fixture();
    const session = proxySession();
    const { proxyConfig } = await import("../../src/core/background/proxy-controller");
    f.proxyGet.mockResolvedValue({
      value: proxyConfig(session),
      levelOfControl: "controlled_by_this_extension",
    });
    f.getActiveSession.mockResolvedValue(session);
    f.isSessionCurrentForProxyAuth.mockReturnValueOnce(true).mockReturnValue(false);
    await expect(
      f.emitEvent("webRequest.onBeforeSendHeaders", {
        url: "https://example.com/",
        type: "main_frame",
        proxyInfo: { type: "https", host: session.host, port: session.port },
      }),
    ).resolves.toEqual({ cancel: true });
    // Asked when the route is read, then when that read is about to be used: refused
    // there, the kept read is asked once more and the route is read again, where the
    // session is refused too. Nothing is routed to it.
    expect(f.isSessionCurrentForProxyAuth).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["no longer excludes its destination", [EXCLUDED], [], { cancel: true }],
    ["now excludes its destination", [], [EXCLUDED], {}],
  ] as const)(
    "decides a request by an exclusion policy which %s, before it is published",
    async (_name, read, since, decision) => {
      const f = await fixture();
      // Everything is blocked but the excluded destinations.
      f.snapshot.trafficBlocked = true;
      const { PlatformNetworkSafetyService } =
        await import("../../src/core/background/network-safety");
      vi.spyOn(PlatformNetworkSafetyService.prototype, "getRouteExclusions")
        .mockReturnValueOnce([...read])
        .mockReturnValue([...since]);
      await expect(
        f.emitEvent("webRequest.onBeforeSendHeaders", {
          url: "https://example.com/",
          type: "main_frame",
        }),
      ).resolves.toEqual(decision);
    },
  );

  it("coalesces a synchronous burst into one publication of the latest snapshot", async () => {
    const f = await fixture();
    await f.send({ type: "get_snapshot" });
    for (let index = 0; index < 50; index += 1) {
      f.snapshot.status = "blocked";
      f.snapshot.trafficBlocked = true;
      f.snapshot.error = index === 49 ? "network_error" : "proxy_unavailable";
      worker.publish?.(f.snapshot);
    }
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.sendMessage).toHaveBeenCalledOnce();
    expect(f.setTitle).toHaveBeenCalledOnce();
    expect(f.sendMessage.mock.calls[0]?.[0].snapshot).toMatchObject({
      status: "blocked",
      error: "network_error",
      trafficBlocked: true,
    });
  });

  it("tells by its title that pages open without protection, only when they do", async () => {
    const f = await fixture();
    await f.send({ type: "get_snapshot" });
    const titles = async (patch: Partial<AppSnapshot>) => {
      f.setTitle.mockClear();
      Object.assign(f.snapshot, patch);
      const publications = f.sendMessage.mock.calls.length;
      worker.publish?.(f.snapshot);
      await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(publications + 1));
      return f.setTitle.mock.calls.map(([details]) => details.title);
    };
    const waiting = {
      protectionRequested: true,
      protected: false,
      error: "network_error",
    } as const;
    // The kill switch blocks them, then is turned off, then on again.
    const blocked = { status: "blocked", trafficBlocked: true, blockingScope: "all" } as const;
    expect(await titles({ ...waiting, ...blocked })).toEqual(["actionBlocked"]);
    expect(await titles({ status: "error", trafficBlocked: false, blockingScope: "none" })).toEqual(
      ["statusProtectionUnavailable"],
    );
    expect(await titles(blocked)).toEqual(["actionBlocked"]);
    // What cannot be read is not said to be open.
    expect(
      await titles({ status: "error", trafficBlocked: true, blockingScope: "unverified" }),
    ).toEqual(["actionError"]);
    expect(await titles(blocked)).toEqual(["actionBlocked"]);
    // A change of location which failed leaves the connection in place.
    expect(
      await titles({
        status: "error",
        trafficBlocked: false,
        blockingScope: "none",
        protected: true,
      }),
    ).toEqual(["actionError"]);
    // The wait which follows a setting given back by another extension is no failure, and the
    // end of the account session leaves no status of its own: pages open all the same.
    const open = { trafficBlocked: false, blockingScope: "none", protected: false } as const;
    for (const status of ["disconnected", "logged_out"] as const) {
      expect(await titles({ ...open, status })).toEqual(["statusProtectionUnavailable"]);
      expect(await titles(blocked)).toEqual(["actionBlocked"]);
    }
    expect(
      await titles({
        status: "disconnected",
        protectionRequested: false,
        protected: false,
        error: null,
      }),
    ).toEqual(["actionDisconnected"]);
  });

  it("gives the toolbar button its title when it changes, not at each publication", async () => {
    const f = await fixture();
    await f.send({ type: "get_snapshot" });
    const published = async (patch: Partial<AppSnapshot>, count: number) => {
      Object.assign(f.snapshot, patch);
      worker.publish?.(f.snapshot);
      await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(count));
    };

    await published({ status: "blocked", trafficBlocked: true, error: "proxy_unavailable" }, 1);
    // The same status, for other reasons: the pages are told, the button is not touched.
    await published({ error: "network_error" }, 2);
    await published({ error: "request_timeout" }, 3);
    expect(f.setTitle.mock.calls).toEqual([[{ title: "actionBlocked" }]]);

    await published({ status: "connected", trafficBlocked: false, error: null }, 4);
    await published({ status: "blocked", trafficBlocked: true, error: "network_error" }, 5);
    expect(f.setBadgeText).toHaveBeenCalledExactlyOnceWith({ text: "" });
    expect(f.setTitle.mock.calls.map(([details]) => details.title)).toEqual([
      "actionBlocked",
      "actionConnected",
      "actionBlocked",
    ]);
  });

  it("gives the toolbar button again a title which the browser refused", async () => {
    const f = await fixture();
    await f.send({ type: "get_snapshot" });
    f.setTitle.mockRejectedValueOnce(new Error("action_unavailable"));
    f.setBadgeText.mockRejectedValueOnce(new Error("action_unavailable"));
    f.snapshot.status = "blocked";
    worker.publish?.(f.snapshot);
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(1));

    f.snapshot.error = "network_error";
    worker.publish?.(f.snapshot);
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(2));
    // Nothing says that the button shows this status: it is given again.
    expect(f.setBadgeText.mock.calls).toEqual([[{ text: "" }], [{ text: "" }]]);
    expect(f.setTitle.mock.calls).toEqual([
      [{ title: "actionBlocked" }],
      [{ title: "actionBlocked" }],
    ]);
  });

  it("coalesces changes during an action update into one subsequent publication with ordered versions", async () => {
    const f = await fixture();
    await f.send({ type: "get_snapshot" });
    const action = deferred();
    f.setTitle.mockImplementationOnce(() => action.promise);
    worker.publish?.(f.snapshot);
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledOnce());
    expect(f.setTitle).toHaveBeenCalledExactlyOnceWith({ title: "actionDisconnected" });
    const first = f.sendMessage.mock.calls[0]![0].snapshot;
    expect(first.status).toBe("disconnected");
    const command = await f.send({ type: "get_snapshot" });
    for (let index = 0; index < 50; index += 1) {
      f.snapshot.status = "blocked";
      f.snapshot.trafficBlocked = true;
      f.snapshot.error = index === 49 ? "network_error" : "proxy_unavailable";
      worker.publish?.(f.snapshot);
    }
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(2));
    expect(f.setTitle).toHaveBeenCalledTimes(2);
    expect(f.setTitle.mock.calls[1]).toEqual([{ title: "actionBlocked" }]);
    const second = f.sendMessage.mock.calls[1]![0].snapshot;
    expect(second).toMatchObject({
      status: "blocked",
      error: "network_error",
      trafficBlocked: true,
    });
    const version = command.snapshot.snapshotVersion!;
    expect(first.snapshotVersion!.workerId).toBe(version.workerId);
    expect(second.snapshotVersion!.workerId).toBe(version.workerId);
    expect(first.snapshotVersion!.revision).toBeLessThan(version.revision);
    expect(second.snapshotVersion!.revision).toBeGreaterThan(version.revision);
    action.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.setTitle).toHaveBeenCalledTimes(3);
    expect(f.setTitle).toHaveBeenLastCalledWith({ title: "actionBlocked" });
    expect(f.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("publishes the latest change after a previous broadcast settles", async () => {
    const f = await fixture();
    await f.send({ type: "get_snapshot" });
    const broadcast = deferred();
    f.sendMessage.mockImplementationOnce(() => broadcast.promise);
    worker.publish?.(f.snapshot);
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledOnce());
    f.snapshot.status = "error";
    f.snapshot.error = "proxy_unavailable";
    for (let index = 0; index < 20; index += 1) worker.publish?.(f.snapshot);
    const command = await f.send({ type: "get_snapshot" });
    broadcast.resolve();
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledTimes(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.sendMessage).toHaveBeenCalledTimes(2);
    const latest = f.sendMessage.mock.calls[1]![0].snapshot;
    expect(latest).toMatchObject({ status: "error", error: "proxy_unavailable" });
    expect(latest.snapshotVersion!.revision).toBeGreaterThan(
      command.snapshot.snapshotVersion!.revision,
    );
  });

  it("does not strand subsequent publications after a snapshot capture failure", async () => {
    const f = await fixture();
    f.getSnapshot.mockImplementationOnce(() => {
      throw new Error("sensitive snapshot detail");
    });
    worker.publish?.(f.snapshot);
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith("Background event failed", {
        event: "state_publication",
        code: "unknown_error",
      }),
    );
    f.snapshot.status = "blocked";
    worker.publish?.(f.snapshot);
    await vi.waitFor(() => expect(f.sendMessage).toHaveBeenCalledOnce());
    expect(f.sendMessage.mock.calls[0]?.[0].snapshot.status).toBe("blocked");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("sensitive");
  });

  const lifecycleEvents = [
    {
      event: "alarms.onAlarm",
      args: [{ name: "sensitive-alarm-detail" }],
      controllerArgs: ["handleAlarm", "sensitive-alarm-detail"],
    },
    { event: "runtime.onStartup", args: [], controllerArgs: [] },
    { event: "runtime.onInstalled", args: [{ reason: "update" }], controllerArgs: [] },
    {
      event: "proxy.settings.onChange",
      args: [{ levelOfControl: "controlled_by_other_extensions" }],
      controllerArgs: ["handleProxyControlLost", "controlled_by_other_extensions"],
    },
    {
      event: "proxy.onError",
      args: [{ message: "sensitive-proxy-detail" }],
      controllerArgs: ["handleProxyError", "proxy_configuration_error", false],
    },
    {
      event: "privacy.webRTCIPHandlingPolicy.onChange",
      args: [],
      controllerArgs: ["handlePrivacyChange"],
    },
  ];

  it("does not count three no-op background notifications as failures of an old network error", async () => {
    const f = await fixture({ diagnosticRecorder: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.snapshot.status = "error";
    f.snapshot.error = "network_error";
    f.snapshot.nextRetryAt = 1_000_000;
    f.diagnosticRecords.mockClear();
    f.emitEvent("proxy.settings.onChange", { levelOfControl: "controllable_by_this_extension" });
    f.emitEvent("proxy.onError", { message: "NS_ERROR_ABORT" });
    f.emitEvent("privacy.webRTCIPHandlingPolicy.onChange");
    await vi.waitFor(() => expect(f.lifecycle).toHaveBeenCalledTimes(3));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.diagnosticRecords).not.toHaveBeenCalled();
    expect(f.snapshot).toMatchObject({ status: "error", error: "network_error" });
  });

  it("records a new background failure when the operation changes a previously clean state", async () => {
    const f = await fixture({ diagnosticRecorder: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.diagnosticRecords.mockClear();
    f.lifecycle.mockImplementationOnce(async () => {
      f.snapshot.status = "blocked";
      f.snapshot.error = "webrtc_control_unavailable";
    });
    f.emitEvent("privacy.webRTCIPHandlingPolicy.onChange");
    await vi.waitFor(() =>
      expect(f.diagnosticRecords).toHaveBeenCalledExactlyOnceWith(
        "privacy.changed",
        { ok: false, commandError: "webrtc_control_unavailable" },
        expect.any(Number),
      ),
    );
  });

  it("records another real retry even when its resulting error code and state are unchanged", async () => {
    const f = await fixture({ diagnosticRecorder: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.snapshot.status = "error";
    f.snapshot.error = "network_error";
    f.snapshot.nextRetryAt = 1_000_000;
    f.diagnosticRecords.mockClear();
    f.lifecycle.mockImplementationOnce(async () => {
      f.retries.attempts += 1;
      f.snapshot.nextRetryAt = 1_060_000;
    });
    f.emitEvent("alarms.onAlarm", { name: "fuzevpn-proxy-reconnect" });
    await vi.waitFor(() =>
      expect(f.diagnosticRecords).toHaveBeenCalledExactlyOnceWith(
        "alarms.onAlarm",
        { ok: false, commandError: "network_error" },
        expect.any(Number),
      ),
    );
  });

  it.each(lifecycleEvents)(
    "handles a final $event rejection without logging sensitive details or preventing the next event",
    async ({ event, args, controllerArgs }) => {
      const f = await fixture();
      const original = structuredClone(f.snapshot);
      const handler = event.startsWith("runtime.") ? f.initialize : f.lifecycle;
      handler.mockClear();
      handler.mockRejectedValueOnce(new Error("sensitive-token https://private.invalid/path"));
      f.emitEvent(event, ...args);
      await vi.waitFor(() =>
        expect(console.warn).toHaveBeenCalledExactlyOnceWith("Background event failed", {
          event:
            event === "proxy.onError"
              ? "proxy.error"
              : event.startsWith("privacy.")
                ? "privacy.changed"
                : event,
          code: "unknown_error",
        }),
      );
      expect(handler.mock.calls[0]).toEqual(controllerArgs);
      expect(f.snapshot).toEqual(original);
      expect(f.business).not.toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/sensitive|private/);
      f.emitEvent(event, ...args);
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(console.warn).toHaveBeenCalledOnce();
    },
  );

  it("normalizes a known API event failure without logging the raw exception", async () => {
    const f = await fixture();
    if (!worker.apiFailure) throw new Error("API failure factory was not initialized");
    f.lifecycle.mockRejectedValueOnce(worker.apiFailure());
    f.emitEvent("alarms.onAlarm", { name: "private-alarm" });
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledExactlyOnceWith("Background event failed", {
        event: "alarms.onAlarm",
        code: "rate_limited",
      }),
    );
  });

  it("ignores a legitimate event cancellation and still handles the following event", async () => {
    const f = await fixture();
    f.lifecycle.mockRejectedValueOnce(new DOMException("sensitive cancellation", "AbortError"));
    f.emitEvent("alarms.onAlarm", { name: "test" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(console.warn).not.toHaveBeenCalled();
    f.emitEvent("alarms.onAlarm", { name: "next" });
    await vi.waitFor(() => expect(f.lifecycle).toHaveBeenCalledTimes(2));
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("catches initial startup rejection and permits a later successful initialization", async () => {
    const f = await fixture({ initializationFailure: new Error("sensitive startup failure") });
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledExactlyOnceWith("Background event failed", {
        event: "initialize",
        code: "unknown_error",
      }),
    );
    f.emitEvent("runtime.onStartup");
    await vi.waitFor(() => expect(f.initialize).toHaveBeenCalledTimes(2));
    await expect(f.send({ type: "get_snapshot" })).resolves.toMatchObject({ ok: true });
    expect(console.warn).toHaveBeenCalledOnce();
  });
});

describe("preferences kept in the profile when the signed-in account changes", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => undefined));
  afterEach(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const EXCLUSIONS = {
    saved: {
      revision: 3,
      enabled: true,
      entries: [{ domain: "example.com", includeSubdomains: true }],
    },
    applied: {
      revision: 3,
      enabled: true,
      entries: [{ domain: "example.com", includeSubdomains: true }],
    },
    pending: false,
    error: false,
  };

  const RESET = "00000000-0000-4000-8000-000000000001";
  /** The mark which the worker gives to the exclusions above, whatever their revision. */
  const leftByPrevious = () => preferenceMark(JSON.stringify([true, [["example.com", true]]]));

  async function signedIn(recordedOwner?: { owner: string; pending?: object }) {
    const f = await fixture({ favorites: [LOCATION_ID], deferOwnership: true });
    f.stored[LOCATION_KEY] = {
      favoriteIds: [LOCATION_ID],
      recentIds: [LOCATION_ID],
      automatic: true,
    };
    if (recordedOwner !== undefined) f.stored[OWNER_KEY] = recordedOwner;
    f.snapshot.siteExclusions = structuredClone(EXCLUSIONS);
    return f;
  }

  it("hides another owner's preferences and refuses connection before adoption", async () => {
    const f = await signedIn({ owner: await preferenceOwnerDigest("previous-account") });
    const result = await f.send({ type: "get_snapshot" });
    expect(result.snapshot.siteExclusions.applied.entries).toEqual([]);
    expect(result.snapshot.locationPreferences.favoriteIds).toEqual([]);
    expect(await f.send({ type: "connect", locationId: LOCATION_ID })).toMatchObject({
      ok: false,
      commandError: "storage_unavailable",
    });
    expect(f.business).not.toHaveBeenCalled();
  });

  it("resets favourites, recent locations and site exclusions for another account", async () => {
    const f = await signedIn({ owner: await preferenceOwnerDigest("previous-account") });
    worker.publish?.(structuredClone(f.snapshot));

    await vi.waitFor(async () =>
      expect(f.stored[OWNER_KEY]).toEqual({ owner: await preferenceOwnerDigest("test-account") }),
    );
    const reset = (f.stored[LOCATION_KEY] as { reset?: string }).reset;
    expect(reset).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.stored[LOCATION_KEY]).toEqual({
      favoriteIds: [],
      recentIds: [],
      automatic: false,
      reset,
    });
    expect(f.business).toHaveBeenCalledWith("updateSiteExclusions", 3, false, []);
    expect(JSON.stringify(f.stored[OWNER_KEY])).not.toContain("test-account");
    expect(JSON.stringify(f.stored[OWNER_KEY])).not.toContain("example.com");
  });

  it("keeps them for the account which set them", async () => {
    const f = await signedIn({ owner: await preferenceOwnerDigest("test-account") });
    worker.publish?.(structuredClone(f.snapshot));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(f.stored[LOCATION_KEY]).toEqual({
      favoriteIds: [LOCATION_ID],
      recentIds: [LOCATION_ID],
      automatic: true,
    });
    expect(f.business).not.toHaveBeenCalledWith(
      "updateSiteExclusions",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("keeps them and records the account when no owner was recorded yet", async () => {
    const f = await signedIn();
    worker.publish?.(structuredClone(f.snapshot));

    await vi.waitFor(async () =>
      expect(f.stored[OWNER_KEY]).toEqual({ owner: await preferenceOwnerDigest("test-account") }),
    );
    expect(f.stored[LOCATION_KEY]).toMatchObject({ favoriteIds: [LOCATION_ID] });
    expect(f.business).not.toHaveBeenCalledWith(
      "updateSiteExclusions",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("changes nothing while no account is signed in", async () => {
    const previous = await preferenceOwnerDigest("previous-account");
    const f = await signedIn({ owner: previous });
    worker.publish?.({ ...structuredClone(f.snapshot), profile: null });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(f.stored[OWNER_KEY]).toEqual({ owner: previous });
    expect(f.stored[LOCATION_KEY]).toMatchObject({ favoriteIds: [LOCATION_ID] });
  });

  it("keeps what remains to reset when the exclusions cannot be reset, and does not loop", async () => {
    const f = await signedIn({ owner: await preferenceOwnerDigest("previous-account") });
    f.business.mockImplementation(async (name) => {
      if (name === "updateSiteExclusions") throw new Error("site_exclusion_revision_conflict");
      return { ok: true };
    });
    worker.publish?.(structuredClone(f.snapshot));
    await vi.waitFor(() =>
      expect(f.business).toHaveBeenCalledWith("updateSiteExclusions", 3, false, []),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    // The locations are reset once; only the exclusions remain for a later attempt.
    expect(f.stored[OWNER_KEY]).toEqual({
      owner: await preferenceOwnerDigest("test-account"),
      pending: { exclusions: await leftByPrevious() },
    });
    expect(f.stored[LOCATION_KEY]).toMatchObject({ favoriteIds: [], recentIds: [] });
    worker.publish?.(structuredClone(f.snapshot));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.business.mock.calls.filter(([name]) => name === "updateSiteExclusions")).toHaveLength(
      1,
    );
  });

  it("resumes a reset left by an earlier worker without resetting the locations again", async () => {
    const f = await signedIn({
      owner: await preferenceOwnerDigest("test-account"),
      pending: { exclusions: await leftByPrevious() },
    });
    worker.publish?.(structuredClone(f.snapshot));

    await vi.waitFor(async () =>
      expect(f.stored[OWNER_KEY]).toEqual({ owner: await preferenceOwnerDigest("test-account") }),
    );
    expect(f.business).toHaveBeenCalledWith("updateSiteExclusions", 3, false, []);
    // Favourites which the account has chosen since are its own.
    expect(f.stored[LOCATION_KEY]).toMatchObject({ favoriteIds: [LOCATION_ID] });
  });

  it("resets exclusions which a cancelled attempt restored under a later revision", async () => {
    const f = await signedIn({
      owner: await preferenceOwnerDigest("test-account"),
      pending: { exclusions: await leftByPrevious() },
    });
    // The first attempt was staged as revision 4, failed, and a disconnection cancelled
    // it: the previous account's entries are back, under the revision of the attempt.
    f.snapshot.siteExclusions.saved.revision = 4;
    f.snapshot.siteExclusions.applied.revision = 4;
    worker.publish?.(structuredClone(f.snapshot));

    await vi.waitFor(async () =>
      expect(f.stored[OWNER_KEY]).toEqual({ owner: await preferenceOwnerDigest("test-account") }),
    );
    expect(f.business).toHaveBeenCalledWith("updateSiteExclusions", 4, false, []);
  });

  it("neither resets nor forgets exclusions whose change is not settled", async () => {
    const f = await signedIn({
      owner: await preferenceOwnerDigest("test-account"),
      pending: { exclusions: await leftByPrevious() },
    });
    // The attempt is staged and not applied: the saved list is empty, for now.
    f.snapshot.siteExclusions.saved = { revision: 4, enabled: false, entries: [] };
    f.snapshot.siteExclusions.pending = true;
    worker.publish?.(structuredClone(f.snapshot));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(f.stored[OWNER_KEY]).toEqual({
      owner: await preferenceOwnerDigest("test-account"),
      pending: { exclusions: await leftByPrevious() },
    });
    expect(f.business).not.toHaveBeenCalledWith(
      "updateSiteExclusions",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("does not change the owner while the exclusions are not settled", async () => {
    const previous = await preferenceOwnerDigest("previous-account");
    const f = await signedIn({ owner: previous });
    f.snapshot.siteExclusions.pending = true;
    worker.publish?.(structuredClone(f.snapshot));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(f.stored[OWNER_KEY]).toEqual({ owner: previous });
    expect(f.stored[LOCATION_KEY]).toMatchObject({ favoriteIds: [LOCATION_ID] });
  });

  it("leaves exclusions which the new account has saved since", async () => {
    const f = await signedIn({
      owner: await preferenceOwnerDigest("test-account"),
      pending: {
        exclusions: await preferenceMark(JSON.stringify([true, [["other.example", true]]])),
      },
    });
    worker.publish?.(structuredClone(f.snapshot));

    await vi.waitFor(async () =>
      expect(f.stored[OWNER_KEY]).toEqual({ owner: await preferenceOwnerDigest("test-account") }),
    );
    expect(f.business).not.toHaveBeenCalledWith(
      "updateSiteExclusions",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it("does not reset twice locations whose reset could not be struck off", async () => {
    const f = await signedIn({
      owner: await preferenceOwnerDigest("test-account"),
      pending: { locations: RESET },
    });
    // The reset was done by an earlier worker, and the account chose a favourite since.
    f.stored[LOCATION_KEY] = {
      favoriteIds: [LOCATION_ID],
      recentIds: [],
      automatic: false,
      reset: RESET,
    };
    worker.publish?.(structuredClone(f.snapshot));

    await vi.waitFor(async () =>
      expect(f.stored[OWNER_KEY]).toEqual({ owner: await preferenceOwnerDigest("test-account") }),
    );
    expect(f.stored[LOCATION_KEY]).toMatchObject({ favoriteIds: [LOCATION_ID], reset: RESET });
  });
});

describe("Publication et indicateur de barre d’outils", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function toolbarFixture(connectedImage?: Promise<void>) {
    const f = await fixture();
    await f.send({ type: "get_snapshot" });
    // Les PNG simulés conservent leur nom de ressource dans l'objet image.
    const icons = () => f.setIcon.mock.calls.map(([details]) => details.imageData[16]?.name);
    vi.stubGlobal("createImageBitmap", async (blob: Blob) => ({
      name: await blob.text(),
      close() {},
    }));
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          let name = "";
          return {
            drawImage(image: { name: string }) {
              name = image.name;
            },
            getImageData() {
              return { name };
            },
          };
        }
      },
    );
    const native = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const icon = url.split(`moz-extension://${EXTENSION_HOST}/icons/`)[1];
      if (!icon) return native(input);
      if (icon === "connected-16.png") await connectedImage;
      return new Response(icon);
    });
    const connect = () => {
      Object.assign(f.snapshot, {
        status: "connected",
        protected: true,
        protectionRequested: true,
        activeLocationId: LOCATION_ID,
      });
      worker.publish!(f.snapshot);
    };
    const block = () => {
      Object.assign(f.snapshot, {
        status: "blocked",
        protected: false,
        trafficBlocked: true,
        activeLocationId: null,
        error: "network_error",
      });
      worker.publish!(f.snapshot);
    };
    const expectBlocked = () => {
      expect(icons().at(-1)).toEqual("error-16.png");
      expect(f.sendMessage.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "state_changed",
        snapshot: { status: "blocked", protected: false, trafficBlocked: true },
      });
    };
    return { ...f, icons, connect, block, expectBlocked };
  }

  it("OK LI2 le titre en attente laisse passer le changement d’icône et de notification", async () => {
    const f = await toolbarFixture();
    const action = deferred();
    f.setTitle.mockImplementationOnce(() => action.promise);
    try {
      f.connect();
      await vi.waitFor(() => {
        expect(f.icons()).toEqual(["connected-16.png"]);
        expect(f.setTitle).toHaveBeenCalledWith({ title: "actionConnected" });
      });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      f.block();
      await vi.advanceTimersByTimeAsync(30_000);
      const current = (await f.send({ type: "get_snapshot" })).snapshot;
      expect(current).toMatchObject({ status: "blocked", protected: false, trafficBlocked: true });
      f.expectBlocked();
      expect(f.setTitle).toHaveBeenLastCalledWith({ title: "actionBlocked" });
    } finally {
      vi.useRealTimers();
      action.resolve();
    }
    await vi.waitFor(() => {
      expect(f.setTitle).toHaveBeenCalledTimes(3);
      expect(f.setTitle).toHaveBeenLastCalledWith({ title: "actionBlocked" });
      f.expectBlocked();
    });
  });

  it("diffuse l’état pendant une lecture d’image lente et écarte l’ancienne image", async () => {
    const image = deferred();
    const f = await toolbarFixture(image.promise);
    try {
      f.connect();
      await vi.waitFor(() =>
        expect(f.sendMessage.mock.calls.at(-1)?.[0]).toMatchObject({
          type: "state_changed",
          snapshot: { status: "connected", protected: true },
        }),
      );
      expect(f.fetcher).toHaveBeenCalledWith(
        expect.stringContaining("/icons/connected-16.png"),
        expect.anything(),
      );
      expect(f.setIcon).not.toHaveBeenCalled();
      f.block();
      await vi.waitFor(f.expectBlocked);
    } finally {
      image.resolve();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.icons()).toEqual(["error-16.png"]);
    f.expectBlocked();
  });

  it("réapplique l’icône de blocage si le navigateur termine une écriture périmée", async () => {
    const f = await toolbarFixture();
    const icon = deferred();
    f.setIcon.mockImplementationOnce(() => icon.promise);
    let broadcasts: number;
    try {
      f.connect();
      await vi.waitFor(() => expect(f.icons()).toEqual(["connected-16.png"]));
      expect(f.sendMessage.mock.calls.at(-1)?.[0].snapshot.status).toBe("connected");
      f.block();
      await vi.waitFor(f.expectBlocked);
      // Recording the connected location can also publish the updated recent list.
      broadcasts = f.sendMessage.mock.calls.length;
    } finally {
      icon.resolve();
    }
    await vi.waitFor(() =>
      expect(f.icons()).toEqual(["connected-16.png", "error-16.png", "error-16.png"]),
    );
    f.expectBlocked();
    expect(f.sendMessage).toHaveBeenCalledTimes(broadcasts);
  });

  it("reprend les publications quand une page ne répond jamais", async () => {
    const f = await toolbarFixture();
    const broadcast = deferred();
    f.sendMessage.mockImplementationOnce(() => broadcast.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      f.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sendMessage).toHaveBeenCalledOnce();
      f.block();
      await vi.advanceTimersByTimeAsync(30_000);
      f.expectBlocked();
    } finally {
      broadcast.resolve();
    }
  });
});
