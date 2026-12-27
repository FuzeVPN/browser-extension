// SPDX-License-Identifier: MPL-2.0

import {
  abandonedCommand,
  abandonedMessage,
  isSettled,
} from "../../src/ui/popup/abandoned-command";
import type { ExtensionRequest, ExtensionResponse } from "../../src/core/shared/messages";
import type { AppSnapshot } from "../../src/core/shared/state";
import { settleWorker, watched } from "./worker-settle";
import { authenticatedState, createHarness, FakeSafety, LOCATIONS, NOW, PROFILE } from "./helpers";

/** The real worker and its real location preferences, around the controller they share. */
const shared = vi.hoisted<{ harness: ReturnType<typeof createHarness> | null }>(() => ({
  harness: null,
}));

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

const EXTENSION_ID = "fuzevpn-firefox@vpn1euro.com";
const EXTENSION_ROOT = "moz-extension://73d102e4-2b97-4f79-a2ca-c2449b331970/";
const FIRST = LOCATIONS[0]!.id;
const SECOND = LOCATIONS[1]!.id;
const PREFERENCES = "fuzevpnLocationPreferences";

type Harness = ReturnType<typeof createHarness>;
type MessageListener = (
  message: unknown,
  sender: { id: string; url: string },
  sendResponse: (response: ExtensionResponse) => void,
) => unknown;

/** The Firefox guard as the worker reads it. */
class RouteSafety extends FakeSafety {
  getRouteExclusions() {
    return [];
  }
  hasExclusionGuard() {
    return false;
  }
}

/** `previous` is the worker whose stores this one finds. */
async function startWorker(local: Record<string, unknown>, previous?: Harness) {
  vi.resetModules();
  const harness = createHarness({
    persisted: previous?.storage.persisted ?? authenticatedState(),
    ...(previous?.securityStorage.state ? { security: previous.securityStorage.state } : {}),
    safety: new RouteSafety(),
  });
  harness.identity.deviceId = "browser-device-1";
  if (previous) harness.securityStorage.stopOrder = previous.securityStorage.stopOrder;
  shared.harness = harness;
  let onMessage: MessageListener | undefined;
  const event = () => ({ addListener: vi.fn() });
  const area = (values: Record<string, unknown>) =>
    watched({
      get: async (key: string) => (key in values ? { [key]: structuredClone(values[key]) } : {}),
      set: async (written: Record<string, unknown>) => {
        Object.assign(values, structuredClone(written));
      },
      remove: async (key: string) => {
        Reflect.deleteProperty(values, key);
      },
    });
  vi.stubGlobal("browser", {
    runtime: {
      id: EXTENSION_ID,
      getManifest: () => ({ version: "1.1.1" }),
      getURL: (path: string) => `${EXTENSION_ROOT}${path}`,
      onMessage: { addListener: (registered: MessageListener) => (onMessage = registered) },
      onStartup: event(),
      onInstalled: event(),
      sendMessage: async () => undefined,
    },
    i18n: { getUILanguage: () => "fr", getMessage: (key: string) => key },
    storage: { local: area(local), session: area({}) },
    alarms: {
      onAlarm: event(),
      create: async () => undefined,
      get: async () => undefined,
      clear: async () => true,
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
    if (!url.startsWith(EXTENSION_ROOT)) throw new Error("External transport forbidden");
    return new Response("{}", { status: url.includes("/_locales/") ? 200 : 404 });
  });
  await import("../../src/core/background/service-worker");
  await settleWorker();
  const send = (request: unknown) =>
    new Promise<ExtensionResponse>((resolve, reject) => {
      const sender = { id: EXTENSION_ID, url: `${EXTENSION_ROOT}popup/popup.html` };
      if (onMessage?.(request, sender, resolve) !== true)
        reject(new Error("Trusted request was rejected"));
    });
  const snapshot = async () => (await send({ type: "get_snapshot" })).snapshot;
  return {
    harness,
    local,
    send,
    snapshot,
    /** What a popup sends: with the account it shows. */
    ask: async (request: Record<string, unknown>) =>
      send({ ...request, accountContext: (await snapshot()).accountContext }),
  };
}

type Worker = Awaited<ReturnType<typeof startWorker>>;

/** Connected to the first location, in the mode given. */
async function connectedWorker(automatic = false) {
  const w = await startWorker({
    [PREFERENCES]: { favoriteIds: [FIRST], recentIds: [FIRST], automatic },
  });
  expect(await w.ask({ type: "connect", locationId: FIRST })).toMatchObject({
    ok: true,
    snapshot: { protected: true, activeLocationId: FIRST },
  });
  await settleWorker();
  return w;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/** Suspends the next call of a method which `matches`, until it is let go. */
function holdNext(
  target: object,
  method: string,
  matches: (first: unknown) => boolean = () => true,
) {
  const methods = target as Record<string, (...parameters: unknown[]) => Promise<unknown>>;
  const original = methods[method]!.bind(target);
  const reached = deferred();
  const released = deferred();
  let held = false;
  vi.spyOn(methods, method).mockImplementation(async (...parameters) => {
    if (!held && matches(parameters[0])) {
      held = true;
      reached.resolve();
      await released.promise;
    }
    return original(...parameters);
  });
  return { reached: reached.promise, release: released.resolve };
}

const writesPreferences = (items: unknown) =>
  typeof items === "object" && items !== null && PREFERENCES in items;

/** What the popup which asked for the location says once the stop has ended, if anything. */
function notice(request: ExtensionRequest, snapshot: AppSnapshot): string {
  const abandoned = abandonedCommand(request, PROFILE.userId, false);
  return isSettled(abandoned, snapshot) ? "" : abandonedMessage(abandoned, snapshot);
}

/** Nothing protects the browser any longer, nor will do so by itself. */
async function expectStopped(w: Worker) {
  const { harness } = w;
  expect(await w.snapshot()).toMatchObject({
    status: "disconnected",
    protected: false,
    protectionRequested: false,
    autoConnect: false,
    activeLocationId: null,
    error: null,
  });
  expect(harness.proxy.active).toBeNull();
  expect(harness.safety.status).toMatchObject({ trafficBlocked: false, filterActive: false });
  expect(harness.storage.persisted.autoConnect).toBe(false);
  expect(harness.storage.transient.proxySession).toBeNull();
  expect(harness.securityStorage.state?.protectionRequested).toBe(false);
  expect(harness.securityStorage.stopOrder).toBeNull();
  expect(harness.alarms).toMatchObject({ session: null, retryAt: null, reconnectAt: null });
}

/** The location shown is the one which every store holds. */
async function expectLocation(w: Worker, locationId: string, automatic = false) {
  expect(await w.snapshot()).toMatchObject({
    selectedLocationId: locationId,
    locationPreferences: { automatic },
  });
  expect(w.harness.storage.persisted.selectedLocationId).toBe(locationId);
  expect(w.harness.securityStorage.state?.selectedLocationId).toBe(locationId);
  expect(w.local[PREFERENCES]).toMatchObject({ automatic });
  expect(w.local[PREFERENCES]).not.toHaveProperty("previousAutomatic");
}

const TO_SECOND = { type: "change_location", locationId: SECOND } as const;

/** The steps of a change of location which the worker carries out, in their order. */
const STEPS: [string, (w: Worker) => ReturnType<typeof holdNext>][] = [
  ["the check of the proxy", (w) => holdNext(w.harness.proxy, "assertControllable")],
  ["the reading of the subscription", (w) => holdNext(w.harness.api, "getSubscription")],
  ["the reading of the locations", (w) => holdNext(w.harness.api, "getLocations")],
  ["the proof of the device", (w) => holdNext(w.harness.identity, "createProof")],
  ["the creation of the session", (w) => holdNext(w.harness.api, "createProxySession")],
  ["the recording of the session", (w) => holdNext(w.harness.storage, "writeTransient")],
  ["the routing", (w) => holdNext(w.harness.proxy, "apply")],
  ["the scheduling of the session", (w) => holdNext(w.harness.alarms, "scheduleSession")],
  ["the opening of the traffic", (w) => holdNext(w.harness.safety, "allow")],
  ["the recording of the choice", () => holdNext(browser.storage.local, "set", writesPreferences)],
];

describe("a stop during a change of location", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await settleWorker();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("OK IP3 a stop received at any step of the change keeps the location asked for", async () => {
    for (const [step, hold] of STEPS) {
      const w = await connectedWorker();
      const held = hold(w);
      const change = w.ask(TO_SECOND);
      await held.reached;
      const stop = w.send({ type: "disconnect" });
      await settleWorker();
      held.release();
      const [changed, stopped] = await Promise.all([change, stop]);
      await settleWorker();
      expect([step, stopped.ok]).toEqual([step, true]);
      await expectStopped(w);
      await expectLocation(w, SECOND);
      const state = await w.snapshot();
      expect([step, notice(TO_SECOND, state)]).toEqual([step, ""]);
      expect(state.locationPreferences.favoriteIds).toEqual([FIRST]);
      // Only a location which was really used is a recent one.
      expect([step, state.locationPreferences.recentIds]).toEqual([
        step,
        changed.ok ? [SECOND, FIRST] : [FIRST],
      ]);
    }
  }, 30_000);

  it("OK IP3 the mode asked for is kept with its location", async () => {
    const precise = await connectedWorker(true);
    const creation = holdNext(precise.harness.api, "createProxySession");
    const change = precise.ask(TO_SECOND);
    await creation.reached;
    expect(await precise.send({ type: "disconnect" })).toMatchObject({ ok: true });
    creation.release();
    await change;
    await expectStopped(precise);
    await expectLocation(precise, SECOND, false);
    expect(notice(TO_SECOND, await precise.snapshot())).toBe("");

    const automatic = await connectedWorker(false);
    const reading = holdNext(automatic.harness.api, "getLocations");
    const choice = automatic.ask({ type: "select_automatic_location" });
    await reading.reached;
    expect(await automatic.send({ type: "disconnect" })).toMatchObject({ ok: true });
    reading.release();
    await choice;
    await expectStopped(automatic);
    await expectLocation(automatic, FIRST, true);
    const state = await automatic.snapshot();
    expect(notice({ type: "select_automatic_location" }, state)).toBe("");
    expect(state.locationPreferences).toMatchObject({ favoriteIds: [FIRST], recentIds: [FIRST] });
  }, 30_000);

  it("a change refused before the stop leaves the previous location, and says so", async () => {
    const w = await connectedWorker(true);
    // The mode is still being prepared: the controller was not asked for anything yet.
    const staging = holdNext(browser.storage.local, "set", writesPreferences);
    const change = w.ask(TO_SECOND);
    await staging.reached;
    expect(await w.send({ type: "disconnect" })).toMatchObject({ ok: true });
    staging.release();
    expect(await change).toMatchObject({ ok: false });
    await settleWorker();
    await expectStopped(w);
    await expectLocation(w, FIRST, true);
    expect(notice(TO_SECOND, await w.snapshot())).toBe("previousLocationKept");
  });

  it("OK IP3 the next connection goes there, and a restart makes none by itself", async () => {
    const w = await connectedWorker();
    const creation = holdNext(w.harness.api, "createProxySession");
    const change = w.ask(TO_SECOND);
    await creation.reached;
    expect(await w.send({ type: "disconnect" })).toMatchObject({ ok: true });
    creation.release();
    await change;
    await settleWorker();
    const next = await startWorker(w.local, w.harness);
    await expectStopped(next);
    await expectLocation(next, SECOND);
    expect(next.harness.api.proofs).toHaveLength(0);
    expect(next.harness.proxy.applyCalls).toBe(0);
    const { selectedLocationId } = await next.snapshot();
    expect(await next.ask({ type: "connect", locationId: selectedLocationId })).toMatchObject({
      ok: true,
      snapshot: { protected: true, activeLocationId: SECOND },
    });
  });

  it("OK IP3 a preference being written holds the stop for three seconds at most", async () => {
    const w = await connectedWorker();
    const creation = holdNext(w.harness.api, "createProxySession");
    const change = w.ask(TO_SECOND);
    await creation.reached;
    const { accountContext } = await w.snapshot();
    const favourite = holdNext(browser.storage.local, "set", writesPreferences);
    const marking = w.send({
      type: "set_location_favorite",
      locationId: SECOND,
      favorite: true,
      accountContext,
    });
    await favourite.reached;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let ended: ExtensionResponse | undefined;
    void w.send({ type: "disconnect" }).then((response) => (ended = response));
    await vi.advanceTimersByTimeAsync(2_900);
    // Nothing is routed any longer, whatever is still waited for.
    expect(w.harness.proxy.active).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(ended).toMatchObject({
      ok: true,
      snapshot: { status: "disconnected", protected: false, selectedLocationId: FIRST },
    });
    vi.useRealTimers();
    creation.release();
    await change;
    expect(notice(TO_SECOND, await w.snapshot())).toBe("previousLocationKept");
    // Written at last, the favourite does not let the location given up follow it.
    favourite.release();
    expect(await marking).toMatchObject({ ok: true });
    await settleWorker();
    await expectStopped(w);
    await expectLocation(w, FIRST);
    expect((await w.snapshot()).locationPreferences.favoriteIds).toEqual([FIRST, SECOND]);
  }, 30_000);

  it("OK IP3 a refused recording of the location does not prevent the stop", async () => {
    const w = await connectedWorker(true);
    const creation = holdNext(w.harness.api, "createProxySession");
    const change = w.ask(TO_SECOND);
    await creation.reached;
    const save = browser.storage.local.set.bind(browser.storage.local);
    let refused = 0;
    vi.spyOn(browser.storage.local, "set").mockImplementation(async (items: object) => {
      const written = (items as Record<string, { automatic?: boolean } | undefined>)[PREFERENCES];
      if (written?.automatic === false) {
        refused += 1;
        throw new Error("synthetic_storage_refusal");
      }
      await save(items);
    });
    expect(await w.send({ type: "disconnect" })).toMatchObject({ ok: true });
    creation.release();
    await change;
    await settleWorker();
    expect(refused).toBe(1);
    await expectStopped(w);
    await expectLocation(w, FIRST, true);
    expect(notice(TO_SECOND, await w.snapshot())).toBe("previousLocationKept");
  });

  it("OK IP3 the account closed during a change does not leave that location to another one", async () => {
    const w = await connectedWorker();
    const { api } = w.harness;
    const creation = holdNext(api, "createProxySession");
    const change = w.ask(TO_SECOND);
    await creation.reached;
    const { accountContext } = await w.snapshot();
    const stop = w.send({ type: "disconnect" });
    const closure = w.send({ type: "logout", accountContext });
    const [stopped, closed] = await Promise.all([stop, closure]);
    creation.release();
    await change;
    expect(stopped.ok || stopped.superseded).toBe(true);
    expect(closed.ok).toBe(true);
    await settleWorker();
    expect(await w.snapshot()).toMatchObject({ status: "logged_out", trafficBlocked: false });
    expect(w.harness.proxy.active).toBeNull();
    Object.assign(browser, { identity: {} });
    const { ExtensionWebAuthService } = await import("../../src/core/auth/web-auth");
    vi.spyOn(ExtensionWebAuthService.prototype, "authorize").mockResolvedValue({
      clientId: "fuzevpn-browser-extension",
      code: "synthetic",
      redirectUri: "https://example.invalid/auth",
      codeVerifier: "synthetic",
    });
    api.auth = { ...api.auth, accessToken: "next-sign-in-test" };
    api.profile = { ...api.profile, userId: "another-account" };
    expect(await w.send({ type: "web_login", disconnectFirst: false })).toMatchObject({ ok: true });
    await settleWorker();
    expect(await w.snapshot()).toMatchObject({
      profile: { userId: "another-account" },
      selectedLocationId: FIRST,
      protected: false,
    });
  }, 30_000);
});
