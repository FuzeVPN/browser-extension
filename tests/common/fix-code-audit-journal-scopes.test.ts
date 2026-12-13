// SPDX-License-Identifier: MPL-2.0

import type { DeviceList, ProxySession } from "../../src/core/api/types";
import type { ConnectionEvent } from "../../src/core/background/connection-journal";
import type { DiagnosticResponse, DiagnosticUiState } from "../../src/core/shared/diagnostics-ui";
import type { ExtensionRequest, ExtensionResponse } from "../../src/core/shared/messages";
import type { PersistedState } from "../../src/core/storage/storage";
import {
  authenticatedState,
  clearDiagnosticHistory,
  createHarness,
  LOCATIONS,
  NOW,
} from "./helpers";

const shared = vi.hoisted<{ harness: ReturnType<typeof createHarness> | null }>(() => ({
  harness: null,
}));

// Run the real worker, controller, journal and diagnostics. Only their platform
// and transport dependencies use the in-memory services shared by common tests.
vi.mock("../../src/core/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/api/client")>()),
  ApiClient: function () {
    return shared.harness!.api;
  },
}));
vi.mock("../../src/core/storage/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/storage/storage")>()),
  ExtensionStorageService: function () {
    return shared.harness!.storage;
  },
}));
vi.mock("../../src/core/device/device-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/device/device-identity")>()),
  IndexedDbDeviceIdentityService: function () {
    return shared.harness!.identity;
  },
}));
vi.mock("../../src/core/background/proxy-controller", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/background/proxy-controller")>()),
  PlatformProxyService: function () {
    return shared.harness!.proxy;
  },
}));
vi.mock("../../src/core/background/network-safety", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/background/network-safety")>()),
  PlatformNetworkSafetyService: function () {
    return shared.harness!.safety;
  },
}));
vi.mock("../../src/core/background/session-refresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/background/session-refresh")>()),
  ExtensionAlarmService: function () {
    return shared.harness!.alarms;
  },
}));
vi.mock("../../src/core/storage/security-storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/storage/security-storage")>()),
  ExtensionSecurityStorage: function () {
    return shared.harness!.securityStorage;
  },
}));

const ROOT = "moz-extension://73d102e4-2b97-4f79-a2ca-c2449b331970/";
const EXTENSION_ID = "fuzevpn-firefox@vpn1euro.com";
const JOURNAL_KEY = "fuzevpnConnectionJournal";
const REMOTE = {
  deviceId: "scope-remote-device",
  name: "remote",
  kind: "browser_extension" as const,
  createdAt: "2026-08-26T12:00:00Z",
  profiles: [],
};
type MessageListener = (
  request: unknown,
  sender: browser.runtime.MessageSender,
  respond: (response: unknown) => void,
) => unknown;
interface JournalResponse {
  ok: boolean;
  error?: string;
  journal?: { events: ConnectionEvent[] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function settle() {
  await new Promise<void>((done) => setImmediate(done));
}

async function startWorker(
  options: {
    session?: Record<string, unknown>;
    persistedLocal?: Record<string, unknown>;
    onIp?: (url: string) => Response;
    readPersisted?: () => Promise<PersistedState>;
    beforeRead?: (key: string) => Promise<void>;
    beforeWrite?: (change: Record<string, unknown>) => Promise<void>;
    rejectJournalWrites?: boolean;
  } = {},
) {
  vi.resetModules();
  const h = createHarness({ persisted: authenticatedState() });
  if (options.readPersisted)
    vi.spyOn(h.storage, "readPersisted").mockImplementation(options.readPersisted);
  shared.harness = h;
  const publications: { type: string; state?: DiagnosticUiState }[] = [];
  const session = options.session ?? {};
  const local = options.persistedLocal ?? {};
  const alarms = new Map<string, number>();
  let listener: MessageListener | undefined;
  let onAlarm: ((alarm: { name: string }) => void) | undefined;
  const event = () => ({ addListener: vi.fn() });
  const area = (values: Record<string, unknown>) => ({
    get: async (key: string) => {
      if (options.beforeRead) await options.beforeRead(key);
      return { [key]: structuredClone(values[key]) };
    },
    set: async (change: Record<string, unknown>) => {
      if (options.beforeWrite) await options.beforeWrite(change);
      if (options.rejectJournalWrites && JOURNAL_KEY in change)
        throw new Error("scope-journal-write-unavailable");
      Object.assign(values, structuredClone(change));
    },
    remove: async (key: string) => {
      Reflect.deleteProperty(values, key);
    },
  });
  vi.stubGlobal("browser", {
    runtime: {
      id: EXTENSION_ID,
      getManifest: () => ({ version: "0.9.2" }),
      getURL: (path: string) => `${ROOT}${path}`,
      onMessage: { addListener: (callback: MessageListener) => (listener = callback) },
      onStartup: event(),
      onInstalled: event(),
      sendMessage: async (message: (typeof publications)[number]) => {
        publications.push(structuredClone(message));
      },
    },
    i18n: { getUILanguage: () => "fr", getMessage: (key: string) => key },
    storage: { local: area(local), session: area(session) },
    alarms: {
      onAlarm: { addListener: (callback: typeof onAlarm) => (onAlarm = callback) },
      create: async (name: string, info: { when: number }) => {
        alarms.set(name, info.when);
      },
      get: async (name: string) =>
        alarms.has(name) ? { name, scheduledTime: alarms.get(name) } : undefined,
      clear: async (name: string) => alarms.delete(name),
    },
    proxy: {
      settings: {
        get: async () => ({
          value: { proxyType: "system" },
          levelOfControl: "controllable_by_this_extension",
        }),
        onChange: event(),
      },
      onError: event(),
    },
    permissions: {
      onRemoved: event(),
      onAdded: event(),
      getAll: async () => ({ data_collection: [] }),
    },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: { onChange: event() },
        networkPredictionEnabled: { onChange: event() },
      },
    },
    webRequest: {
      onBeforeRequest: event(),
      onBeforeSendHeaders: event(),
      onAuthRequired: event(),
      onCompleted: event(),
      onErrorOccurred: event(),
    },
    extension: { isAllowedIncognitoAccess: async () => true },
    action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (
      options.onIp &&
      ["https://api.ipify.org?format=json", "https://ipv4.icanhazip.com/"].includes(url)
    )
      return options.onIp(url);
    if (!url.startsWith(ROOT)) throw new Error("No external transport in journal scope tests");
    return url.includes("/_locales/")
      ? new Response("{}", { status: 200 })
      : new Response(null, { status: 404 });
  });
  await import("../../src/core/background/service-worker");
  const send = <T>(request: unknown) =>
    new Promise<T>((resolve, reject) => {
      const accepted = listener?.(
        request,
        { id: EXTENSION_ID, url: `${ROOT}diagnostics-page/diagnostics.html` },
        (response) => resolve(response as T),
      );
      if (accepted !== true) reject(new Error("Worker rejected trusted request"));
    });
  const command = (request: ExtensionRequest) => send<ExtensionResponse>(request);
  const journal = async () => {
    const response = await send<JournalResponse>({ type: "get_connection_journal" });
    expect(response.ok).toBe(true);
    return response.journal!.events;
  };
  const state = () => send<DiagnosticResponse>({ type: "diagnostics_state" });
  const clear = async () => {
    expect((await clearDiagnosticHistory({ send })).ok).toBe(true);
    expect(await journal()).toEqual([]);
  };
  return { h, send, command, journal, state, clear, publications, alarm: () => onAlarm! };
}

type Worker = Awaited<ReturnType<typeof startWorker>>;
const operationEvents = (events: ConnectionEvent[]) => events.filter((e) => e.event !== "state");

async function ready() {
  const worker = await startWorker();
  const view = await worker.command({ type: "get_snapshot" });
  expect(view.ok).toBe(true);
  expect((await worker.state()).state.signedIn).toBe(true);
  await settle();
  return {
    ...worker,
    command: (request: ExtensionRequest) =>
      worker.command({ ...request, accountContext: view.snapshot.accountContext }),
  };
}

async function expectFreshCatalog(worker: Worker) {
  expect((await worker.command({ type: "refresh_locations" })).ok).toBe(true);
  const events = await worker.journal();
  expect(events).toContainEqual(expect.objectContaining({ event: "catalog", count: 2 }));
  expect(events).toContainEqual(
    expect.objectContaining({ event: "command", phase: "start", action: "refresh_locations" }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({ event: "command", phase: "end", action: "refresh_locations" }),
  );
  expect((await worker.state()).state.connectionHistoryCount).toBe(events.length);
  return operationEvents(events);
}

describe("optional storage in the worker", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("answers the popup and starts observation while the address cache is still loading", async () => {
    const reading = deferred<undefined>();
    let attempts = 0;
    const worker = await startWorker({
      beforeRead: async (key) => {
        if (key === "fuzevpnVpnAddresses") {
          attempts++;
          await reading.promise;
        }
      },
    });
    expect((await worker.state()).state.signedIn).toBe(true);
    const { NetworkObserver } = await import("../../src/core/background/network-observer");
    const measurement = vi.spyOn(NetworkObserver.prototype, "refresh");
    // Neither command requires the clock to advance to the cache timeout.
    const snapshot = await worker.command({ type: "get_snapshot" });
    expect(snapshot.ok).toBe(true);
    expect((await worker.command({ type: "refresh_network" })).ok).toBe(true);
    expect(measurement).toHaveBeenCalledOnce();
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await worker.command({ type: "get_snapshot" })).ok).toBe(true);
    expect(attempts).toBe(2);
    reading.resolve(undefined);
  });

  it("keeps current events and answers diagnostics and export despite a silent journal read", async () => {
    const reading = deferred<undefined>();
    const old = { event: "catalog", at: NOW - 1_000, sequence: 20, count: 15 };
    const worker = await startWorker({
      session: { [JOURNAL_KEY]: [old] },
      beforeRead: async (key) => {
        if (key === JOURNAL_KEY) await reading.promise;
      },
      rejectJournalWrites: true,
    });
    expect((await worker.command({ type: "get_snapshot" })).ok).toBe(true);
    const journal = worker.journal();
    const diagnostics = worker.state();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await diagnostics).ok).toBe(true);
    const events = await journal;
    expect(events.length).toBeGreaterThan(0);
    expect(events).not.toContainEqual(old);
    reading.resolve(undefined);
    await settle();
    expect(await worker.journal()).toEqual(events);
    await expectFreshCatalog(worker);
  });

  it("reports an incomplete journal purge and retries it on the next maintenance alarm", async () => {
    const session: Record<string, unknown> = {};
    const options = { session, rejectJournalWrites: false };
    const worker = await startWorker(options);
    await worker.state();
    await expectFreshCatalog(worker);
    await settle();
    const before = structuredClone(session[JOURNAL_KEY]);
    expect(before).toContainEqual(
      expect.objectContaining({ action: "refresh_locations", phase: "end" }),
    );
    options.rejectJournalWrites = true;
    expect(await clearDiagnosticHistory(worker)).toMatchObject({
      ok: false,
      error: "storage_unavailable",
      state: { historyClearPending: true, connectionHistoryCount: 0 },
    });
    expect(await worker.journal()).toEqual([]);
    expect(session[JOURNAL_KEY]).toEqual(before);
    options.rejectJournalWrites = false;
    await vi.advanceTimersByTimeAsync(60_000);
    worker.alarm()({ name: "fuzevpn-diagnostics-history" });
    await settle();
    expect(session[JOURNAL_KEY]).toEqual([]);
    const retried = await clearDiagnosticHistory(worker);
    expect(retried.ok).toBe(true);
    expect(retried.state.historyClearPending).toBeFalsy();
  });

  it.each([JOURNAL_KEY, "fuzevpnDiagnosticHistory"])(
    "bounds the manual confirmation when the write of %s is silent",
    async (key) => {
      const release = deferred<undefined>();
      const started = deferred<undefined>();
      let blocked = false;
      const worker = await startWorker({
        beforeWrite: async (change) => {
          if (blocked && key in change) {
            started.resolve(undefined);
            await release.promise;
          }
        },
      });
      await worker.state();
      await expectFreshCatalog(worker);
      await settle();
      blocked = true;
      const replied = vi.fn();
      const clearing = clearDiagnosticHistory(worker).then((response) => {
        replied();
        return response;
      });
      await started.promise;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(replied).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await clearing).toMatchObject({
        ok: false,
        error: "storage_unavailable",
        state: { historyClearPending: true },
      });
      blocked = false;
      release.resolve(undefined);
      await settle();
      await worker.clear();
    },
  );
});

describe("CODE-08 independent worker journal scopes", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["connect", "change_location", "select_automatic_location"] as const)(
    "allows a fresh refresh during erased %s preparation without reviving its traces",
    async (type) => {
      const worker = await ready();
      if (type !== "connect")
        expect((await worker.command({ type: "connect", locationId: LOCATIONS[0]!.id })).ok).toBe(
          true,
        );
      const { LocationPreferences } =
        await import("../../src/core/background/location-preferences");
      const wait = deferred<undefined>();
      const preparing = vi
        .spyOn(LocationPreferences.prototype, "initialize")
        .mockImplementationOnce(() => wait.promise);
      const pending = worker.command(
        type === "select_automatic_location" ? { type } : { type, locationId: LOCATIONS[1]!.id },
      );
      await vi.waitFor(() => expect(preparing).toHaveBeenCalled());
      await worker.clear();
      const acceptedAfterClear = await expectFreshCatalog(worker);
      wait.resolve(undefined);
      expect((await pending).ok).toBe(true);
      expect(operationEvents(await worker.journal())).toEqual(acceptedAfterClear);
    },
  );

  it("does not rebind an automatic target resolver after its preparation has already finished", async () => {
    const worker = await ready();
    expect((await worker.command({ type: "connect", locationId: LOCATIONS[0]!.id })).ok).toBe(true);
    const { LocationPreferences } = await import("../../src/core/background/location-preferences");
    const initialize = LocationPreferences.prototype.initialize;
    const wait = deferred<undefined>();
    const preparing = vi
      .spyOn(LocationPreferences.prototype, "initialize")
      .mockImplementationOnce(initialize)
      .mockImplementationOnce(() => wait.promise);
    const pending = worker.command({ type: "select_automatic_location" });
    await vi.waitFor(() => expect(preparing).toHaveBeenCalledTimes(2));
    await worker.clear();
    wait.resolve(undefined);
    expect((await pending).ok).toBe(true);
    expect(operationEvents(await worker.journal())).toEqual([]);
    await expectFreshCatalog(worker);
  });

  it.each(["connect", "change_location"] as const)(
    "drops delayed %s API failure after clear and accepts a new failure",
    async (type) => {
      const worker = await ready();
      if (type === "change_location")
        expect((await worker.command({ type: "connect", locationId: LOCATIONS[0]!.id })).ok).toBe(
          true,
        );
      const { ApiError } = await import("../../src/core/api/client");
      const late = deferred<ProxySession>();
      const creating = vi
        .spyOn(worker.h.api, "createProxySession")
        .mockReturnValueOnce(late.promise);
      const pending = worker.command({ type, locationId: LOCATIONS[1]!.id });
      await vi.waitFor(() => expect(creating).toHaveBeenCalledOnce());
      expect(await worker.journal()).toContainEqual(expect.objectContaining({ event: "target" }));
      await worker.clear();
      late.reject(new ApiError("invalid_location", 400));
      expect(await pending).toMatchObject({ ok: false, commandError: "invalid_location" });
      expect(operationEvents(await worker.journal())).toEqual([]);
      creating.mockRejectedValueOnce(new ApiError("invalid_location", 400));
      expect(await worker.command({ type: "connect", locationId: LOCATIONS[1]!.id })).toMatchObject(
        { ok: false, commandError: "invalid_location" },
      );
      expect(await worker.journal()).toContainEqual(
        expect.objectContaining({ event: "failure", source: "api", error: "invalid_location" }),
      );
    },
  );

  it("captures an alarm before initialize and keeps its late capacity refresh erased", async () => {
    const worker = await ready();
    expect((await worker.command({ type: "connect", locationId: LOCATIONS[0]!.id })).ok).toBe(true);
    const { AppController } = await import("../../src/core/background/state-machine");
    const { ApiError } = await import("../../src/core/api/client");
    const { ALARM_REFRESH } = await import("../../src/core/shared/config");
    const wait = deferred<undefined>();
    vi.spyOn(AppController.prototype, "initialize").mockImplementationOnce(() => wait.promise);
    const handling = vi.spyOn(AppController.prototype, "handleAlarm");
    const creating = vi
      .spyOn(worker.h.api, "createProxySession")
      .mockRejectedValueOnce(new ApiError("server_full", 409));
    worker.alarm()({ name: ALARM_REFRESH });
    await vi.waitFor(() => expect(handling).toHaveBeenCalledOnce());
    await worker.clear();
    wait.resolve(undefined);
    await handling.mock.results[0]!.value;
    expect(creating).toHaveBeenCalledOnce();
    expect(operationEvents(await worker.journal())).toEqual([]);
    await expectFreshCatalog(worker);
  });

  for (const revoked of [false, true]) {
    it.each(["DELETE", "GET"] as const)(
      `keeps quota recovery erased across pending %s, revoked=${String(revoked)}`,
      async (stage) => {
        const worker = await ready();
        const { ApiError } = await import("../../src/core/api/client");
        worker.h.api.devices.devices = [structuredClone(REMOTE)];
        if (revoked) {
          worker.h.identity.deviceId = "scope-revoked";
          const create = worker.h.api.createProxySession.bind(worker.h.api);
          vi.spyOn(worker.h.api, "createProxySession").mockImplementation(async (...args) => {
            if (args[2].deviceId === "scope-revoked")
              throw new ApiError("device_identity_revoked", 403);
            return create(...args);
          });
        }
        worker.h.api.enrollError = new ApiError("device_limit", 409);
        expect(
          await worker.command({ type: "connect", locationId: LOCATIONS[0]!.id }),
        ).toMatchObject({
          ok: false,
          snapshot: { error: revoked ? "device_revoked_limit" : "device_limit" },
        });
        expect((await worker.command({ type: "refresh_devices" })).ok).toBe(true);
        worker.h.api.enrollError = null;
        const deleting = deferred<undefined>();
        const listing = deferred<DeviceList>();
        const originalDelete = worker.h.api.deleteDevice.bind(worker.h.api);
        const deleteRequest = vi
          .spyOn(worker.h.api, "deleteDevice")
          .mockImplementationOnce(async (...args) => {
            if (stage === "DELETE") await deleting.promise;
            await originalDelete(...args);
          });
        const getRequest = vi.spyOn(worker.h.api, "getDevices");
        if (stage === "GET") getRequest.mockReturnValueOnce(listing.promise);
        const pending = worker.command({ type: "delete_device", deviceId: REMOTE.deviceId });
        await vi.waitFor(() => {
          expect(stage === "DELETE" ? deleteRequest : getRequest).toHaveBeenCalledOnce();
        });
        await worker.clear();
        if (stage === "DELETE") deleting.resolve(undefined);
        else listing.resolve(structuredClone(worker.h.api.devices));
        expect(await pending).toMatchObject({ ok: true, snapshot: { protected: true } });
        expect(worker.h.api.deletedDevices).toEqual([REMOTE.deviceId]);
        expect(operationEvents(await worker.journal())).toEqual([]);
        await expectFreshCatalog(worker);
      },
    );
  }

  it.each([0, 1, 3])(
    "publishes zero diagnostic count with %s restored entries while account ownership is unknown",
    async (oldCount) => {
      const oldEvents: ConnectionEvent[] = Array.from({ length: oldCount }, (_, index) => ({
        event: "command",
        action: "connect",
        phase: "end",
        at: NOW - 1000,
        sequence: index + 1,
      }));
      const session = {
        [JOURNAL_KEY]: structuredClone(oldEvents),
        fuzevpnDiagnosticHistory: { owner: "user-test", items: [], losses: [] },
      };
      let readable = false;
      const worker = await startWorker({
        session,
        rejectJournalWrites: true,
        readPersisted: async () => {
          if (!readable) throw new Error("scope-account-unavailable");
          return authenticatedState();
        },
      });
      const unknown = await worker.state();
      expect(unknown.state).toMatchObject({ signedIn: false, connectionHistoryCount: 0 });
      expect(await worker.send({ type: "get_connection_journal" })).toEqual({
        ok: false,
        error: "storage_unavailable",
      });
      const changed = worker.publications.filter(
        (message) => message.type === "diagnostics_changed",
      );
      expect(changed.length).toBeGreaterThan(0);
      for (const message of changed)
        expect(message.state).toMatchObject({ signedIn: false, connectionHistoryCount: 0 });
      expect(session[JOURNAL_KEY]).toEqual(oldEvents);
      readable = true;
      expect((await worker.command({ type: "get_snapshot" })).snapshot.profile?.userId).toBe(
        "user-test",
      );
      await expectFreshCatalog(worker);
      expect((await worker.journal()).some((event) => event.at === NOW - 1000)).toBe(false);
    },
  );

  it("waits for pending account restoration before answering count and journal requests", async () => {
    const reading = deferred<PersistedState>();
    const oldEvent: ConnectionEvent = {
      event: "command",
      action: "connect",
      phase: "end",
      at: NOW - 1000,
      sequence: 1,
    };
    const worker = await startWorker({
      session: { [JOURNAL_KEY]: [oldEvent] },
      readPersisted: () => reading.promise,
    });
    const answers: unknown[] = [];
    const state = worker.state();
    const exported = worker.send<JournalResponse>({ type: "get_connection_journal" });
    void state.then((response) => answers.push(response));
    void exported.then((response) => answers.push(response));
    await settle();
    expect(answers).toEqual([]);
    reading.resolve(authenticatedState());
    const known = await state;
    const journal = await exported;
    expect(known.state.signedIn).toBe(true);
    expect(journal.ok).toBe(true);
    expect(journal.journal!.events).not.toContainEqual(oldEvent);
    await expectFreshCatalog(worker);
  });
});

describe("Effacement pendant la sauvegarde du démarrage", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("OK JR9 - le bilan antérieur à l’effacement ne repeuple pas le nouvel historique", async () => {
    const previous = {
      at: NOW - 10_000,
      event: { source: "controller", stage: "recovery", event: "end", offset_ms: 0 },
    };
    const session: {
      fuzevpnDiagnosticHistory?: { owner: null; items: unknown[]; losses: unknown[] };
    } = { fuzevpnDiagnosticHistory: { owner: null, items: [previous], losses: [] } };
    const hold = deferred<undefined>();
    const started = deferred<unknown>();
    const worker = await startWorker({
      session,
      readPersisted: async () => {
        throw new Error("storage_unavailable");
      },
      beforeWrite: async (change) => {
        const drafts = change.fuzevpnDiagnosticDrafts;
        if (drafts && typeof drafts === "object" && "startup" in drafts && drafts.startup) {
          started.resolve(drafts.startup);
          await hold.promise;
        }
      },
    });
    try {
      const startup = await started.promise;
      if (!startup || typeof startup !== "object" || !("outcome" in startup))
        throw new Error("Missing startup outcome");
      expect(startup.outcome).toContain("storage_unavailable");
      const before = await worker.state();
      expect(before.ok).toBe(true);
      expect(before.state.historyCount).toBeGreaterThan(0);
      const answer = await clearDiagnosticHistory(worker);
      expect(answer).toMatchObject({ ok: true, state: { historyCount: 0 } });
      expect(session.fuzevpnDiagnosticHistory?.items ?? []).toEqual([]);
    } finally {
      hold.resolve(undefined);
    }
    await settle();
    expect(
      session.fuzevpnDiagnosticHistory?.items ?? [],
      "La sauvegarde tardive du bilan doit respecter la purge confirmée",
    ).toEqual([]);
    expect((await worker.state()).state.historyCount).toBe(0);
  });
});

describe("les réponses simulées de limitation IP dans le worker", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const primary = "https://api.ipify.org?format=json",
    fallback = "https://ipv4.icanhazip.com/";
  const options = () => ({
    persistedLocal: {},
    session: {},
    onIp: vi.fn<(url: string) => Response>(
      () => new Response("", { status: 429, headers: { "retry-after": "600" } }),
    ),
  });
  const start = async (memory: ReturnType<typeof options>) => {
    const w = await startWorker(memory);
    const first = await w.command({ type: "get_snapshot" });
    expect(first).toMatchObject({ ok: true, snapshot: { status: "disconnected" } });
    await settle();
    return w;
  };
  const measure = async (w: Worker) => {
    expect((await w.command({ type: "refresh_network" })).ok).toBe(true);
    await settle();
    expect((await w.command({ type: "get_snapshot" })).snapshot.network).toMatchObject({
      mode: "direct",
      status: "unavailable",
      ip: null,
    });
  };
  const verifyRecovery = async (w: Worker, memory: ReturnType<typeof options>) => {
    // Une attente qui ne se termine jamais ne satisfait pas le contrat.
    const remaining = NOW + 600_000 - Date.now();
    await vi.advanceTimersByTimeAsync(remaining - 1);
    await measure(w);
    expect(memory.onIp.mock.calls).toEqual([[primary], [fallback]]);
    memory.onIp.mockImplementation((url) =>
      url === primary ? new Response("", { status: 502 }) : new Response("8.8.8.8\n"),
    );
    await vi.advanceTimersByTimeAsync(1);
    expect((await w.command({ type: "refresh_network" })).ok).toBe(true);
    await settle();
    expect(memory.onIp.mock.calls).toEqual([[primary], [fallback], [primary], [fallback]]);
    expect((await w.command({ type: "get_snapshot" })).snapshot.network).toMatchObject({
      mode: "direct",
      status: "ready",
      ip: "8.8.8.8",
    });
  };
  it("OK IP2 un nouveau worker respecte le délai restant des deux fournisseurs et reprend à échéance", async () => {
    const memory = options();
    const first = await start(memory);
    await measure(first);
    expect(memory.onIp.mock.calls).toEqual([[primary], [fallback]]);
    await vi.advanceTimersByTimeAsync(60_000);
    await measure(first);
    expect(memory.onIp.mock.calls).toHaveLength(2);
    const second = await start(memory);
    await measure(second);
    expect(Date.now() - NOW).toBe(60_000);
    expect(
      memory.onIp.mock.calls,
      "La pause initiale vaut encore 540 secondes après redémarrage",
    ).toEqual([[primary], [fallback]]);
    await verifyRecovery(second, memory);
  });
  it("OK IP2 deux diagnostics pendant la pause génèrent leurs rapports sans redemander les fournisseurs", async () => {
    const memory = options();
    const first = await start(memory);
    await measure(first);
    expect(memory.onIp.mock.calls).toEqual([[primary], [fallback]]);
    for (let i = 0; i < 2; ++i) {
      await vi.advanceTimersByTimeAsync(10_000);
      const { state } = await first.state();
      const run = await first.send<DiagnosticResponse>({
        type: "diagnostics_run",
        workerId: state.workerId,
        accountEpoch: state.accountEpoch,
      });
      expect(run.ok).toBe(true);
      expect(run.reportId).toBeTruthy();
      const report = await first.send<DiagnosticResponse>({
        type: "diagnostics_report",
        reportId: run.reportId,
      });
      expect(report.ok).toBe(true);
      expect(report.report?.chrome?.probe_result).toBe("not_run");
      expect(report.report?.checks).toContainEqual(
        expect.objectContaining({ id: "connectivity", result: "skipped" }),
      );
    }
    await measure(first);
    expect(Date.now() - NOW).toBe(20_000);
    expect(
      memory.onIp.mock.calls,
      "Les deux diagnostics doivent respecter la pause du popup",
    ).toEqual([[primary], [fallback]]);
    await verifyRecovery(first, memory);
  });
});

describe("Résultats des choix de lieu dans l’export", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("OK JR6 - le journal distingue la sélection acceptée de celle que la nouvelle demande a remplacée", async () => {
    const worker = await ready();
    await worker.clear();
    const { LocationPreferences } = await import("../../src/core/background/location-preferences");
    const gate = deferred<undefined>();
    const hold = vi
      .spyOn(LocationPreferences.prototype, "initialize")
      .mockImplementationOnce(() => gate.promise);
    const old = worker.command({ type: "select_location", locationId: LOCATIONS[0]!.id });
    try {
      await settle();
      expect(hold).toHaveBeenCalledOnce();
      const fresh = await worker.command({ type: "select_location", locationId: LOCATIONS[1]!.id });
      expect(fresh).toMatchObject({ ok: true, snapshot: { selectedLocationId: LOCATIONS[1]!.id } });
    } finally {
      gate.resolve(undefined);
    }
    expect(await old).toMatchObject({
      ok: false,
      superseded: true,
      snapshot: { selectedLocationId: LOCATIONS[1]!.id },
    });
    await settle();
    const choices = (await worker.journal()).filter(
      (e) => e.event === "command" && e.action === "select_location",
    );
    const starts = choices.filter((e) => e.phase === "start");
    expect(starts).toHaveLength(2);
    const ends = choices.filter((e) => e.phase === "end");
    expect(ends).toHaveLength(2);
    expect(starts.map((event) => event.commandId)).toEqual([
      expect.any(Number),
      expect.any(Number),
    ]);
    expect(starts[0]!.commandId).not.toBe(starts[1]!.commandId);
    expect(ends).toMatchObject([
      { commandId: starts[1]!.commandId, outcome: "success" },
      { commandId: starts[0]!.commandId, outcome: "superseded" },
    ]);
    // L’action récente termine en premier. Les seuls numéros de corrélation,
    // horaires, durées et champs du catalogue ne suffisent pas à dire son issue.
    const result = (event: ConnectionEvent) =>
      Object.fromEntries(
        Object.entries(event).filter(
          ([key]) =>
            ![
              "event",
              "action",
              "phase",
              "at",
              "sequence",
              "operation",
              "status",
              "count",
              "selectedPresent",
              "requestedPresent",
              "protected",
              "protectionRequested",
              "trafficBlocked",
            ].includes(key) && !/(id|index|sequence|timestamp|duration|duration_ms|ms)$/i.test(key),
        ),
      );
    expect(
      result(ends[1]!),
      "L’export doit distinguer l’abandon du succès à état final identique",
    ).not.toEqual(result(ends[0]!));
  });
});
