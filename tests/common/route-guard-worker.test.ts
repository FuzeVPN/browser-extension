// SPDX-License-Identifier: MPL-2.0

import { settleWorker, watched } from "./worker-settle";
import type { ExtensionResponse } from "../../src/core/shared/messages";
import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../src/core/shared/config";
import type { SiteExclusion } from "../../src/core/shared/site-exclusions";
import { authenticatedState, createHarness, FakeSafety, LOCATIONS, NOW } from "./helpers";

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
const LOCATION = LOCATIONS[0]!.id;

interface Decision {
  cancel?: boolean;
}
type RequestListener = (details: {
  url: string;
  type: string;
  proxyInfo?: unknown;
}) => Promise<Decision>;
type MessageListener = (
  message: unknown,
  sender: browser.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => unknown;

/** The Firefox guard as the worker reads it: the exclusions which routes may bypass. */
class RouteSafety extends FakeSafety {
  routeExclusions: SiteExclusion[] = [];
  getRouteExclusions(): SiteExclusion[] {
    return this.routeExclusions.map((entry) => ({ ...entry }));
  }
  hasExclusionGuard(): boolean {
    return false;
  }
}

/** Lets the worker finish what it started: see `settleWorker`. */
const settle = () => settleWorker();

async function startWorker(
  local: Record<string, unknown> = {},
  ownerRead?: () => void | Promise<void>,
  autoConnect = false,
  failFavorites = false,
  beforeRead?: (key: string) => void | Promise<void>,
) {
  vi.resetModules();
  const safety = new RouteSafety();
  const harness = createHarness({ persisted: authenticatedState({ autoConnect }), safety });
  shared.harness = harness;
  const session: Record<string, unknown> = {};
  let onMessage: MessageListener | undefined;
  let onBeforeRequest: RequestListener | undefined;
  let onBeforeSendHeaders: RequestListener | undefined;
  let proxyChanged: (() => void) | undefined;
  const event = () => ({ addListener: vi.fn() });
  const area = (values: Record<string, unknown>) => ({
    get: async (key: string) => {
      if (key === "fuzevpnPreferenceOwner") await ownerRead?.();
      const read = { [key]: structuredClone(values[key]) };
      if (beforeRead) await beforeRead(key);
      return read;
    },
    set: async (written: Record<string, unknown>) => {
      if (failFavorites && "fuzevpnLocationPreferences" in written) throw new Error("storage");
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
      onMessage: {
        addListener: (registered: MessageListener) => {
          onMessage = registered;
        },
      },
      onStartup: event(),
      onInstalled: event(),
      sendMessage: async () => undefined,
    },
    i18n: { getUILanguage: () => "fr", getMessage: (key: string) => key },
    storage: { local: watched(area(local)), session: watched(area(session)) },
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
        onChange: {
          addListener: (registered: () => void) => {
            proxyChanged = registered;
          },
        },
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
      onBeforeRequest: {
        addListener: (registered: RequestListener, _filter: unknown, extra?: string[]) => {
          // Other listeners only observe: the guard is the one which may block.
          if (extra?.includes("blocking")) onBeforeRequest = registered;
        },
      },
      onBeforeSendHeaders: {
        addListener: (registered: RequestListener, _filter: unknown, extra?: string[]) => {
          // Other listeners only observe: the guard is the one which may block.
          if (extra?.includes("blocking")) onBeforeSendHeaders = registered;
        },
      },
      onAuthRequired: event(),
      onCompleted: event(),
      onErrorOccurred: event(),
    },
    extension: { isAllowedIncognitoAccess: async () => true },
    action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(EXTENSION_ROOT))
      throw new Error("External transport forbidden in route guard tests");
    return url.includes("/_locales/")
      ? new Response("{}", { status: 200 })
      : new Response(null, { status: 404 });
  });
  await import("../../src/core/background/service-worker");
  await settle();
  const send = <T>(request: unknown) =>
    new Promise<T>((resolve, reject) => {
      const accepted = onMessage?.(
        request,
        { id: EXTENSION_ID, url: `${EXTENSION_ROOT}popup/popup.html` },
        (response) => resolve(response as T),
      );
      if (accepted !== true) reject(new Error("Trusted request was rejected"));
    });
  /** One web request, as Firefox reports it: before it is sent, then with its route. */
  const request = async (url = "https://example.com/") => {
    const active = harness.proxy.active;
    const proxyInfo = active ? { type: "https", host: active.host, port: active.port } : null;
    const details = { url, type: "main_frame", proxyInfo };
    return [await onBeforeRequest!(details), await onBeforeSendHeaders!(details)];
  };
  return {
    harness,
    safety,
    send,
    request,
    headers: (url = "https://example.com/") => {
      const active = harness.proxy.active;
      return onBeforeSendHeaders!({
        url,
        type: "main_frame",
        proxyInfo: active ? { type: "https", host: active.host, port: active.port } : null,
      });
    },
    /** Firefox reports any change of the proxy settings, ours included. */
    proxyChanged: () => proxyChanged!(),
  };
}

async function connectFromPopup(worker: Awaited<ReturnType<typeof startWorker>>) {
  const { snapshot } = await worker.send<{ snapshot: { accountContext: string } }>({
    type: "get_snapshot",
  });
  return worker.send({
    type: "connect",
    locationId: LOCATION,
    accountContext: snapshot.accountContext,
  });
}

async function connectedWorker() {
  const worker = await startWorker();
  expect(await connectFromPopup(worker)).toMatchObject({ ok: true });
  await settle();
  // The settings changed when the session was applied.
  worker.proxyChanged();
  await settle();
  return worker;
}

describe("stopping while a disconnected selection is being saved", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it.each([
    ["logout", "select_automatic_location"],
    ["logout", "select_location"],
    ["disconnect", "select_automatic_location"],
    ["disconnect", "select_location"],
  ] as const)("preserves %s during %s verification", async (stop, choice) => {
    const worker = await startWorker();
    const { api, storage, securityStorage } = worker.harness;
    const read = () => worker.send<ExtensionResponse>({ type: "get_snapshot" });
    const { snapshot } = await read();
    expect(snapshot).toMatchObject({ status: "disconnected", protectionRequested: false });
    const accountContext = snapshot.accountContext;
    let release!: () => void;
    const verify = new Promise<void>((done) => {
      release = done;
    });
    const original = securityStorage.write.bind(securityStorage);
    const held = vi.fn();
    vi.spyOn(securityStorage, "write").mockImplementationOnce(async (state, commit) => {
      await original(state, commit);
      held();
      await verify;
    });
    const changing = worker.send<ExtensionResponse>({
      type: choice,
      accountContext,
      ...(choice === "select_location" ? { locationId: LOCATIONS[1]!.id } : {}),
    });
    await vi.waitFor(() => expect(held).toHaveBeenCalledOnce());
    const stopping = worker.send<ExtensionResponse>(
      stop === "logout" ? { type: stop, accountContext } : { type: stop },
    );
    try {
      await settle();
      expect((await read()).snapshot.status).toBe("disconnecting");
    } finally {
      release();
    }
    const [changed, stopped] = await Promise.all([changing, stopping]);
    const after = await read();
    expect(stopped.ok).toBe(true);
    expect(after.snapshot).toMatchObject({
      protected: false,
      protectionRequested: false,
      autoConnect: false,
    });
    expect(securityStorage.state?.protectionRequested).toBe(false);
    expect(api.proofs).toHaveLength(0);
    if (stop === "logout") {
      expect(changed).toMatchObject({ ok: false, superseded: true });
      expect(after.snapshot).toMatchObject({ status: "logged_out", profile: null });
      expect(storage.persisted.auth).toBeNull();
      expect.soft(api.logoutCalls).toBe(1);
      expect.soft(after.snapshot.logoutOutcome?.apiSession).toBe("confirmed");
      Object.assign(browser, { identity: {} });
      const { ExtensionWebAuthService } = await import("../../src/core/auth/web-auth");
      vi.spyOn(ExtensionWebAuthService.prototype, "authorize").mockResolvedValue({
        clientId: "fuzevpn-browser-extension",
        code: "synthetic",
        redirectUri: "https://example.invalid/auth",
        codeVerifier: "synthetic",
      });
      api.auth = { ...api.auth, accessToken: "second-account-test" };
      api.profile = { ...api.profile, userId: "second" };
      const signedIn = await worker.send<ExtensionResponse>({
        type: "web_login",
        disconnectFirst: false,
      });
      expect(signedIn.commandError).toBeUndefined();
      expect(signedIn).toMatchObject({ ok: true, snapshot: { profile: { userId: "second" } } });
    } else {
      expect(after.snapshot).toMatchObject({
        status: "disconnected",
        profile: { userId: "user-test" },
      });
      expect(storage.persisted.autoConnect).toBe(false);
    }
    expect(api.proofs).toHaveLength(0);
    expect(securityStorage.state?.protectionRequested).toBe(false);
  });
});

const ALLOWED = [{}, {}];
const CANCELLED = [{ cancel: true }, { cancel: true }];

describe("the basis of the route decisions of Firefox", () => {
  let clock = 10_000;
  beforeEach(() => {
    clock = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    // The account of the fixture is valid at that time.
    vi.spyOn(Date, "now").mockImplementation(() => NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function previousPreferences() {
    const { preferenceOwnerDigest } = await import("../../src/core/background/preference-owner");
    const policy = {
      revision: 3,
      enabled: true,
      entries: [{ domain: "example.com", includeSubdomains: true }],
    };
    return {
      fuzevpnPreferenceOwner: { owner: await preferenceOwnerDigest("previous-account") },
      fuzevpnSiteExclusions: { version: 1, saved: policy, applied: policy, pending: false },
    };
  }

  async function awaitingOwner() {
    let unreadable = false;
    const ownerRead = vi.fn(() => {
      if (unreadable) throw new Error("storage");
    });
    const worker = await startWorker({}, ownerRead);
    const { snapshot } = await worker.send<{ snapshot: { accountContext: string } }>({
      type: "get_snapshot",
    });
    const signOut = await worker.send({ type: "logout", accountContext: snapshot.accountContext });
    expect(signOut).toMatchObject({ ok: true });
    Object.assign(browser, { identity: {} });
    const { ExtensionWebAuthService } = await import("../../src/core/auth/web-auth");
    vi.spyOn(ExtensionWebAuthService.prototype, "authorize").mockResolvedValue({
      clientId: "fuzevpn-browser-extension",
      code: "synthetic",
      redirectUri: "https://example.invalid/auth",
      codeVerifier: "synthetic",
    });
    const api = worker.harness.api;
    api.auth = { ...api.auth, accessToken: "second-account-test" };
    api.profile = { ...api.profile, userId: "second" };
    unreadable = true;
    expect(await worker.send({ type: "web_login", disconnectFirst: false })).toMatchObject({
      ok: false,
      commandError: "storage_unavailable",
      snapshot: {
        profile: null,
        error: "storage_unavailable",
        protectionRequested: false,
        profileRetryAt: NOW + 30_000,
      },
    });
    const profileRead = vi.spyOn(api, "getProfile");
    ownerRead.mockClear();
    const read = () => worker.send({ type: "get_snapshot" });
    const recoverStorage = () => {
      unreadable = false;
    };
    return { worker, api, profileRead, ownerRead, read, recoverStorage };
  }

  it("retries a signed-in profile after an ownership read fails, only on a due popup read", async () => {
    const { worker, api, profileRead, ownerRead, read, recoverStorage } = await awaitingOwner();
    vi.mocked(Date.now).mockReturnValue(NOW + 29_999);
    await read();
    expect(profileRead).not.toHaveBeenCalled();
    vi.mocked(Date.now).mockReturnValue(NOW + 30_001);
    await worker.request();
    expect(profileRead).not.toHaveBeenCalled();
    const waiting = await Promise.all([read(), read()]);
    for (const response of waiting) {
      expect(response).toMatchObject({ snapshot: { profile: null, error: "storage_unavailable" } });
      expect(response).not.toHaveProperty("snapshot.profileRetryAt");
    }
    expect(ownerRead).toHaveBeenCalledOnce();
    expect(profileRead).toHaveBeenCalledOnce();
    recoverStorage();
    vi.mocked(Date.now).mockReturnValue(NOW + 60_002);
    const recovered = await Promise.all([read(), read()]);
    for (const response of recovered)
      expect(response).toMatchObject({
        ok: true,
        snapshot: {
          profile: { userId: "second" },
          error: null,
          status: "disconnected",
          protectionRequested: false,
        },
      });
    vi.mocked(Date.now).mockReturnValue(NOW + 100_000);
    await read();
    expect(profileRead).toHaveBeenCalledTimes(2);
    expect(ownerRead).toHaveBeenCalledTimes(2);
    expect(api.exchangedCodes).toHaveLength(1);
    expect(worker.harness.proxy.active).toBeNull();
  });

  it("respects a server delay when reloading the missing profile", async () => {
    const { profileRead, read, recoverStorage } = await awaitingOwner();
    const { ApiError } = await import("../../src/core/api/client");
    recoverStorage();
    profileRead.mockRejectedValueOnce(new ApiError("rate_limited", 429, 120));
    vi.mocked(Date.now).mockReturnValue(NOW + 30_000);
    expect(await read()).not.toHaveProperty("snapshot.profileRetryAt");
    vi.mocked(Date.now).mockReturnValue(NOW + 149_999);
    expect(await read()).toMatchObject({ snapshot: { profile: null } });
    expect(profileRead).toHaveBeenCalledOnce();
    vi.mocked(Date.now).mockReturnValue(NOW + 150_000);
    expect(await read()).toMatchObject({ snapshot: { profile: { userId: "second" } } });
    expect(profileRead).toHaveBeenCalledTimes(2);
  });

  it("discards a delayed ownership retry once a newer refresh has established the profile", async () => {
    const { worker, api, profileRead, ownerRead, read, recoverStorage } = await awaitingOwner();
    recoverStorage();
    vi.mocked(Date.now).mockReturnValue(NOW + 30_001);
    let release!: (profile: typeof api.profile) => void;
    const delayed = new Promise<typeof api.profile>((resolve) => {
      release = resolve;
    });
    profileRead.mockImplementationOnce(() => delayed);
    const retry = read();
    try {
      await vi.waitFor(() => expect(profileRead).toHaveBeenCalledOnce());
      expect(await worker.send({ type: "refresh_account" })).toMatchObject({
        ok: true,
        snapshot: { profile: { userId: "second" }, status: "disconnected", error: null },
      });
    } finally {
      release({ ...api.profile, userId: "stale" });
    }
    expect(await retry).toMatchObject({ snapshot: { profile: { userId: "second" } } });
    expect(worker.harness.storage.persisted.profile?.userId).toBe("second");
    expect(ownerRead).toHaveBeenCalledOnce();
  });

  it.each(["fuzevpnAccountCache", "fuzevpnLocationPreferences"])(
    "allows an explicit stop during a stalled %s read and ignores its late answer",
    async (key) => {
      const transfer = key === "fuzevpnLocationPreferences";
      const local = {
        ...(transfer ? await previousPreferences() : {}),
        fuzevpnLocationPreferences: { favoriteIds: [LOCATION], recentIds: [], automatic: true },
      };
      let release!: () => void;
      const waiting = new Promise<void>((done) => {
        release = done;
      });
      const started = vi.fn(() => waiting);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      try {
        const worker = await startWorker(local, undefined, true, false, (name) =>
          name === key ? started() : undefined,
        );
        await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
        const snapshot = worker.send<ExtensionResponse>({ type: "get_snapshot" });
        const stopped = worker.send<ExtensionResponse>({ type: "disconnect" });
        await vi.advanceTimersByTimeAsync(STARTUP_PREFLIGHT_TIMEOUT_MS + 100);
        const result = await snapshot;
        expect(await stopped).toMatchObject({ ok: true, snapshot: { protected: false } });
        expect(worker.harness.storage.persisted.autoConnect).toBe(false);
        if (transfer) {
          expect(result.snapshot.locationPreferences.favoriteIds).toEqual([]);
          expect(local.fuzevpnPreferenceOwner).toHaveProperty("pending.locations");
          expect(local.fuzevpnLocationPreferences.automatic).toBe(true);
          clock += 30_001;
          vi.mocked(Date.now).mockReturnValue(NOW + 30_001);
          started.mockResolvedValue(undefined);
          await worker.send({ type: "get_snapshot" });
          expect(local.fuzevpnPreferenceOwner).not.toHaveProperty("pending");
          expect(local.fuzevpnLocationPreferences.automatic).toBe(false);
        }
        release();
        await settle();
        expect(worker.harness.storage.persisted.autoConnect).toBe(false);
        if (transfer) {
          const current = await worker.send<ExtensionResponse>({ type: "get_snapshot" });
          expect(current.snapshot.locationPreferences).toMatchObject({
            favoriteIds: [],
            automatic: false,
          });
        }
      } finally {
        release();
        vi.useRealTimers();
      }
    },
  );

  it.each([false, true])(
    "keeps the previous mode (%s) and target together when the selection is refused",
    async (initial) => {
      const local = {
        fuzevpnLocationPreferences: { favoriteIds: [], recentIds: [], automatic: initial },
      };
      const worker = await startWorker(local);
      const read = () => worker.send<ExtensionResponse>({ type: "get_snapshot" });
      const { accountContext } = (await read()).snapshot;
      const manual = { type: "select_location", locationId: LOCATIONS[1]!.id, accountContext };
      const auto = { type: "select_automatic_location", accountContext };
      expect(await worker.send(initial ? auto : manual)).toMatchObject({ ok: true });
      const target = LOCATIONS[initial ? 0 : 1]!.id;
      const saved = { selectedLocationId: target, locationPreferences: { automatic: initial } };
      expect((await read()).snapshot).toMatchObject(saved);
      vi.spyOn(worker.harness.securityStorage, "write").mockRejectedValueOnce(new Error("storage"));
      expect(await worker.send(initial ? manual : auto)).toMatchObject({
        ok: false,
        snapshot: saved,
      });
      expect((await read()).snapshot).toMatchObject(saved);
      expect(worker.harness.storage.persisted.selectedLocationId).toBe(target);
      expect(worker.harness.securityStorage.state?.selectedLocationId).toBe(target);
      expect(local.fuzevpnLocationPreferences.automatic).toBe(initial);
      expect(await worker.send(initial ? manual : auto)).toMatchObject({
        ok: true,
        snapshot: {
          selectedLocationId: LOCATIONS[initial ? 1 : 0]!.id,
          locationPreferences: { automatic: !initial },
        },
      });
      expect(local.fuzevpnLocationPreferences.automatic).toBe(!initial);
    },
  );

  it("restores a failed verification before committing the next selection", async () => {
    const local = {
      fuzevpnLocationPreferences: { favoriteIds: [], recentIds: [], automatic: false },
    };
    const worker = await startWorker(local);
    const { snapshot } = await worker.send<ExtensionResponse>({ type: "get_snapshot" });
    const manual = {
      type: "select_location",
      locationId: LOCATIONS[1]!.id,
      accountContext: snapshot.accountContext,
    };
    const auto = { type: "select_automatic_location", accountContext: snapshot.accountContext };
    expect(await worker.send(manual)).toMatchObject({ ok: true });
    let release!: () => void;
    const verify = new Promise<void>((done) => {
      release = done;
    });
    const { securityStorage } = worker.harness;
    const original = securityStorage.write.bind(securityStorage);
    const writing = vi
      .spyOn(securityStorage, "write")
      .mockImplementationOnce(async (state, commit) => {
        await original(state, commit);
        await verify;
        throw new Error("verification");
      });
    const rejected = worker.send(auto);
    await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
    expect(local.fuzevpnLocationPreferences.automatic).toBe(true);
    const later = worker.send(auto);
    release();
    expect(await rejected).toMatchObject({ ok: false });
    expect(await later).toMatchObject({ ok: true });
    expect(writing).toHaveBeenCalledTimes(3);
    expect(local.fuzevpnLocationPreferences.automatic).toBe(true);
    expect(securityStorage.state?.selectedLocationId).toBe(LOCATION);
    expect(worker.harness.storage.persisted.selectedLocationId).toBe(LOCATION);
  });

  it("does not start using a late answer once the ownership read has expired", async () => {
    const local = await previousPreferences();
    let release!: () => void;
    const read = new Promise<void>((done) => {
      release = done;
    });
    const worker = await startWorker(local, () => read);
    expect(await worker.send({ type: "get_snapshot" })).toMatchObject({
      snapshot: {
        protected: false,
        error: "storage_unavailable",
        siteExclusions: { saved: { entries: [] } },
      },
    });
    release();
    await settle();
    expect(local.fuzevpnSiteExclusions.saved.entries).toHaveLength(1);
    expect(worker.safety.exclusions).toEqual([]);
  });

  it("holds automatic connections through a failed reset and resumes without bypasses on restart", async () => {
    const local = await previousPreferences();
    const worker = await startWorker(local, undefined, true, true);
    expect(await worker.send({ type: "get_snapshot" })).toMatchObject({
      snapshot: { protected: false, error: "storage_unavailable", trafficBlocked: true },
    });
    expect(worker.safety.events).not.toContain("allow");
    expect(worker.safety.exclusions).toEqual([]);
    expect(local.fuzevpnPreferenceOwner).toHaveProperty("pending");
    const next = await startWorker(local, undefined, true);
    await vi.waitFor(() => expect(next.safety.events).toContain("allow"));
    expect(next.harness.proxy.activeExclusions).toEqual([]);
    expect(local.fuzevpnSiteExclusions.saved.entries).toEqual([]);
    expect(local.fuzevpnPreferenceOwner).not.toHaveProperty("pending");
  });

  it("refuses a connection until the stored exclusions belong to this account", async () => {
    const local = await previousPreferences();
    let unavailable = true;
    const worker = await startWorker(local, () => {
      if (unavailable) throw new Error("storage");
    });
    expect(await connectFromPopup(worker)).toMatchObject({
      ok: false,
      commandError: "storage_unavailable",
      snapshot: { protected: false, siteExclusions: { applied: { entries: [] } } },
    });
    expect(worker.harness.proxy.active).toBeNull();
    expect(worker.safety.exclusions).toEqual([]);
    unavailable = false;
    vi.spyOn(Date, "now").mockImplementation(() => NOW + 30_001);
    expect(await connectFromPopup(worker)).toMatchObject({
      ok: true,
      snapshot: { protected: true },
    });
    expect(worker.harness.proxy.activeExclusions).toEqual([]);
    expect(worker.safety.exclusions).toEqual([]);
    expect(local.fuzevpnSiteExclusions.saved.entries).toEqual([]);
  });

  it("is read once for the requests of a page", async () => {
    const worker = await connectedWorker();
    const settings = vi.spyOn(worker.harness.proxy, "getControlLevel");
    const configuration = vi.spyOn(worker.harness.proxy, "isActiveConfiguration");

    for (let sent = 0; sent < 50; sent++) expect(await worker.request()).toEqual(ALLOWED);

    expect(settings).toHaveBeenCalledTimes(1);
    expect(configuration).toHaveBeenCalledTimes(1);
  });

  it("rejects exclusion commands sent before the popup learned of an account change", async () => {
    const worker = await startWorker();
    for (const command of [
      {
        type: "update_site_exclusions",
        expectedRevision: 0,
        enabled: true,
        entries: [{ domain: "example.com", includeSubdomains: true }],
      },
      { type: "retry_site_exclusions" },
    ]) {
      expect(await worker.send({ ...command, expectedUserId: "previous-account" })).toMatchObject({
        ok: false,
        snapshot: { siteExclusions: { saved: { revision: 0, entries: [] } } },
      });
    }
  });

  it("is read once by requests which arrive together", async () => {
    const worker = await connectedWorker();
    const settings = vi.spyOn(worker.harness.proxy, "getControlLevel");

    const decisions = await Promise.all(Array.from({ length: 20 }, () => worker.headers()));

    expect(decisions).toEqual(Array.from({ length: 20 }, () => ({})));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("retires a stalled shared read and ignores its answer after recovery", async () => {
    const worker = await startWorker();
    let release!: () => void;
    const settings = vi.spyOn(worker.harness.proxy, "getControlLevel").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve("controlled_by_this_extension");
        }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = worker.headers();
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await first).toEqual({ cancel: true });
      expect(settings).toHaveBeenCalledTimes(1);
      expect(await worker.headers()).toEqual({});
      expect(settings).toHaveBeenCalledTimes(2);
      // The late read would report ownership and block the disconnected route.
      release();
      await vi.advanceTimersByTimeAsync(1);
      expect(await worker.headers()).toEqual({});
      expect(settings).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is read again when the proxy settings change", async () => {
    const worker = await connectedWorker();
    expect(await worker.request()).toEqual(ALLOWED);

    // Another extension takes the proxy: Firefox reports the change.
    worker.harness.proxy.level = "controlled_by_other_extensions";
    worker.proxyChanged();

    expect(await worker.headers()).toEqual({ cancel: true });
  });

  it("is read again when the published state changes what is routed", async () => {
    const worker = await connectedWorker();
    expect(await worker.request()).toEqual(ALLOWED);
    const settings = vi.spyOn(worker.harness.proxy, "getControlLevel");

    expect(await worker.send({ type: "disconnect" })).toMatchObject({ ok: true });
    await settle();
    settings.mockClear();

    // Disconnected, nothing is guarded: the proxy route is no longer asked for.
    expect(await worker.request()).toEqual(ALLOWED);
    expect(settings).toHaveBeenCalledTimes(1);
    expect(worker.harness.proxy.active).toBeNull();
  });

  it("is not read again by a publication which changes nothing of the routing", async () => {
    const worker = await connectedWorker();
    expect(await worker.request()).toEqual(ALLOWED);
    const settings = vi.spyOn(worker.harness.proxy, "getControlLevel");

    // The popup refreshes the catalogue: the account is published, the routes are the same.
    expect(await worker.send({ type: "refresh_locations" })).toMatchObject({ ok: true });
    await settle();
    settings.mockClear();

    expect(await worker.request()).toEqual(ALLOWED);
    expect(settings).not.toHaveBeenCalled();
  });

  it("is read again when the exclusions which routes may bypass change", async () => {
    const worker = await connectedWorker();
    expect(await worker.request("https://example.org/")).toEqual(ALLOWED);
    const settings = vi.spyOn(worker.harness.proxy, "getControlLevel");

    worker.safety.routeExclusions = [{ domain: "example.org", includeSubdomains: true }];

    expect(await worker.request("https://example.org/")).toEqual(ALLOWED);
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("is read again after a second, should a change ever go unreported", async () => {
    const worker = await connectedWorker();
    expect(await worker.request()).toEqual(ALLOWED);
    // The proxy is taken, and no event says so.
    worker.harness.proxy.level = "controlled_by_other_extensions";

    clock += 999;
    expect(await worker.request()).toEqual(ALLOWED);
    clock += 1;
    expect(await worker.request()).toEqual(CANCELLED);
  });

  it("decides a request by the state which replaced the one being read", async () => {
    const worker = await connectedWorker();
    clock += 1_000;
    // The settings are being read when Firefox reports a change of them: a renewal.
    let answer!: () => void;
    const read = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const level = worker.harness.proxy.getControlLevel.bind(worker.harness.proxy);
    vi.spyOn(worker.harness.proxy, "getControlLevel").mockImplementationOnce(async () => {
      await read;
      return level();
    });
    const decision = worker.headers();
    await settle();
    worker.proxyChanged();
    answer();

    // The request is not failed for it: the state read next allows it.
    expect(await decision).toEqual({});
  });

  it("refuses a request whose state changed into one which blocks it", async () => {
    const worker = await connectedWorker();
    clock += 1_000;
    let answer!: () => void;
    const read = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const level = worker.harness.proxy.getControlLevel.bind(worker.harness.proxy);
    vi.spyOn(worker.harness.proxy, "getControlLevel").mockImplementationOnce(async () => {
      await read;
      return level();
    });
    const decision = worker.headers();
    await settle();
    worker.harness.proxy.level = "controlled_by_other_extensions";
    worker.proxyChanged();
    answer();

    expect(await decision).toEqual({ cancel: true });
  });
});
