// SPDX-License-Identifier: MPL-2.0

import labels from "../../assets/_locales/es/messages.json";
import { pfSetupPopup } from "./popup-communication-fixture";
import { settleWorker, watched } from "./worker-settle";
import type { ExtensionResponse } from "../../src/core/shared/messages";
import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../src/core/shared/config";
import { boundedRead } from "../../src/core/shared/read-deadline";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import type { SiteExclusion } from "../../src/core/shared/site-exclusions";
import {
  authenticatedState,
  createHarness,
  FakeSafety,
  LOCATIONS,
  NOW,
  PROFILE,
  proxySession,
} from "./helpers";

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
  sendResponse: (response: ExtensionResponse) => void,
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
  configure?: (h: ReturnType<typeof createHarness>) => void,
) {
  vi.resetModules();
  const safety = new RouteSafety();
  const harness = createHarness({ persisted: authenticatedState({ autoConnect }), safety });
  shared.harness = harness;
  configure?.(harness);
  const session: Record<string, unknown> = {};
  let onMessage: MessageListener | undefined;
  let onBeforeRequest: RequestListener | undefined;
  let onBeforeSendHeaders: RequestListener | undefined;
  let proxyChanged: ((details: { levelOfControl: string }) => void) | undefined;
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
          addListener: (registered: typeof proxyChanged) => {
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
  const send = (request: unknown) =>
    new Promise<ExtensionResponse>((resolve, reject) => {
      const accepted = onMessage?.(
        request,
        { id: EXTENSION_ID, url: `${EXTENSION_ROOT}popup/popup.html` },
        resolve,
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
    /** The first step of a request: its route is not resolved yet. */
    before: (url = "https://example.com/") => onBeforeRequest!({ url, type: "main_frame" }),
    /** Firefox reports any change of the proxy settings, ours included. */
    proxyChanged: () => proxyChanged!({ levelOfControl: harness.proxy.level }),
  };
}

async function connectFromPopup(worker: Awaited<ReturnType<typeof startWorker>>) {
  const { snapshot } = await worker.send({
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
    const read = () => worker.send({ type: "get_snapshot" });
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
    const changing = worker.send({
      type: choice,
      accountContext,
      ...(choice === "select_location" ? { locationId: LOCATIONS[1]!.id } : {}),
    });
    await vi.waitFor(() => expect(held).toHaveBeenCalledOnce());
    const stopping = worker.send(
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
      const signedIn = await worker.send({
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

  function advanceTo(elapsedMs: number) {
    clock = 10_000 + elapsedMs;
    vi.mocked(Date.now).mockReturnValue(NOW + elapsedMs);
  }

  async function prepareNewProfile(ownerRead?: () => void | Promise<void>) {
    const worker = await startWorker({}, ownerRead);
    const { snapshot } = await worker.send({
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
    return worker;
  }

  async function awaitingOwner() {
    let unreadable = false;
    const ownerRead = vi.fn(() => {
      if (unreadable) throw new Error("storage");
    });
    const worker = await prepareNewProfile(ownerRead);
    const api = worker.harness.api;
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

  function pfPopup(snapshot: ExtensionResponse["snapshot"]) {
    const view = pfSetupPopup();
    Object.assign(view.page, { visibilityState: "visible" });
    Object.assign(view.subject, {
      diagnostics: { available: true },
      loadedLocale: snapshot.effectiveLanguage,
      // Rendre les messages distincts de leurs clés, comme un vrai catalogue.
      message: (key: string, values: string[] = []) => "texte-" + key + " " + values.join(" "),
    });
    expect(view.subject.render(snapshot, true)).toBe(true);
    return view;
  }

  it("OK PF2 la reprise prévue du profil aboutit après un changement de réglage", async () => {
    const { worker, read, recoverStorage, profileRead } = await awaitingOwner();
    const waiting = (await read()).snapshot;
    expect(waiting).toMatchObject({ profile: null, profileRetryAt: NOW + 30_000 });
    const p = pfPopup(waiting);
    expect(p.elements.recoveryPanel!.visible).toBe(true);
    recoverStorage();
    p.elements.settingsButton!.click();
    expect(p.elements.killSwitchEnabled!.disabled).toBe(false);
    p.elements.killSwitchEnabled!.checked = !waiting.securityPreferences.killSwitchEnabled;
    p.elements.killSwitchEnabled!.dispatch("change");
    expect(p.sent()).toEqual(["update_security_preferences"]);
    const change = await worker.send(p.pending[0]!.message);
    expect(change).toMatchObject({ ok: true, snapshot: { protectionRequested: false } });
    p.pending[0]!.resolve(change);
    await settle();
    p.elements.closeSettingsButton!.click();

    // Le service peut avoir déjà récupéré le profil. S'il ne l'a pas fait,
    // le popup doit encore le relire quand la première reprise arrive à échéance.
    advanceTo(60_000);
    if (!p.subject.snapshot?.profile) {
      p.subject.pollVisiblePopup();
      p.subject.pollVisiblePopup();
      await settle();
      const pending = p.pending.slice(1);
      expect(pending.map((r) => r.message.type)).toHaveLength(1);
      expect(["get_snapshot", "refresh_account"]).toContain(pending[0]!.message.type);
      pending[0]!.resolve(await worker.send(pending[0]!.message));
      await settle();
    }
    expect(p.subject.snapshot).toMatchObject({
      profile: { userId: "second" },
      error: null,
      protectionRequested: false,
    });
    expect(p.elements.mainView!.visible).toBe(true);
    expect(profileRead).toHaveBeenCalledOnce();
    expect(worker.harness.api.exchangedCodes).toHaveLength(1);
  });

  it("OK PF2 a settings change keeps the reason why the profile is awaited", async () => {
    const { worker, read } = await awaitingOwner();
    const waiting = (await read()).snapshot;
    expect(waiting).toMatchObject({ profile: null, error: "storage_unavailable" });
    const change = await worker.send({
      type: "update_security_preferences",
      killSwitchEnabled: !waiting.securityPreferences.killSwitchEnabled,
      webRtcProtectionEnabled: waiting.securityPreferences.webRtcProtectionEnabled,
    });
    expect(change).toMatchObject({
      ok: true,
      snapshot: {
        profile: null,
        profileRetry: { reason: "storage_unavailable" },
        error: "storage_unavailable",
      },
    });
  });

  it("OK PF2 un refus 429 au nouvel essai ne reste pas attribué au stockage", async () => {
    const { read, recoverStorage, profileRead } = await awaitingOwner();
    recoverStorage();
    const { ApiError } = await import("../../src/core/api/client");
    profileRead.mockRejectedValueOnce(new ApiError("rate_limited", 429, 120));
    let delayed: ExtensionResponse["snapshot"] | undefined;
    for (const ms of [30_000, 39_000, 90_000, 149_999]) {
      advanceTo(ms);
      const response = await read();
      expect(response.snapshot.profile).toBeNull();
      expect(profileRead).toHaveBeenCalledOnce();
      delayed ??= response.snapshot;
    }
    advanceTo(150_000);
    expect(await read()).toMatchObject({
      snapshot: { profile: { userId: "second" }, error: null },
    });
    expect(profileRead).toHaveBeenCalledTimes(2);
    // Vérifier l'information donnée juste après le refus, quel que soit le champ
    // portant le délai. Le résultat de la reprise à 150 s est contrôlé séparément.
    vi.mocked(Date.now).mockReturnValue(NOW + 30_000);
    const p = pfPopup(delayed!);
    const shown = [
      p.elements.loginErrorBanner!.visible && p.elements.loginErrorMessage!.textContent,
      p.elements.recoveryPanel!.visible && p.elements.recoveryStatus!.textContent,
      p.elements.recoveryPanel!.visible &&
        p.elements.recoveryHelp!.visible &&
        p.elements.recoveryHelp!.textContent,
    ]
      .filter(Boolean)
      .join(" ");
    expect(shown).not.toContain("error_storage_unavailable");
    expect(shown.length > 0 || p.elements.retryButton!.disabled).toBe(true);
  });

  it.each(["écriture", "réseau"])(
    "OK PF3 le premier profil revient sans nouvelle connexion après une panne ponctuelle (%s)",
    async (cause) => {
      const worker = await prepareNewProfile();
      const h = worker.harness;
      const { NetworkError } = await import("../../src/core/api/client");
      const write = h.storage.writePersisted.bind(h.storage);
      let refused = 0;
      vi.spyOn(h.storage, "writePersisted").mockImplementation(async (state, commit) => {
        if (cause === "écriture" && state.profile && !refused) {
          refused++;
          throw new Error("temporary storage failure");
        }
        await write(state, commit);
      });
      const reads = vi.spyOn(h.api, "getProfile");
      if (cause === "réseau") reads.mockRejectedValueOnce(new NetworkError("network"));
      await worker.send({ type: "web_login", disconnectFirst: false });
      expect(refused).toBe(cause === "écriture" ? 1 : 0);
      expect(h.storage.persisted.auth).not.toBeNull();
      let snapshot: ExtensionResponse["snapshot"] | undefined;
      for (const ms of [30_000, 60_000, 120_000]) {
        advanceTo(ms);
        snapshot = (await worker.send({ type: "get_snapshot" })).snapshot;
        if (snapshot.profile) break;
      }
      expect(snapshot?.profile).toEqual(h.api.profile);
      expect(h.storage.persisted.profile).toEqual(h.api.profile);
      expect(snapshot).toMatchObject({
        status: "disconnected",
        error: null,
        protectionRequested: false,
      });
      expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(h.api.exchangedCodes).toHaveLength(1);
    },
  );

  it("OK PF4 une correction d’heure ne décale pas la reprise du profil après trente secondes écoulées", async () => {
    const { worker, read, recoverStorage, profileRead, ownerRead } = await awaitingOwner();
    recoverStorage();
    // La fixture démarre à 10 000 ms de temps monotone et à NOW sur l’horloge civile.
    const elapsed = (ms: number) => {
      clock = 10_000 + ms;
      vi.mocked(Date.now).mockReturnValue(NOW - 3_600_000 + ms);
    };
    for (const ms of [20_000, 29_999]) {
      elapsed(ms);
      expect(await read()).toMatchObject({ ok: true, snapshot: { profile: null } });
    }
    expect(profileRead).not.toHaveBeenCalled();
    expect(ownerRead).not.toHaveBeenCalled();
    elapsed(30_000);
    const due = await Promise.all([read(), read()]);
    elapsed(60_000);
    const next = await read();
    expect(worker.harness.api.exchangedCodes).toHaveLength(1);
    expect(worker.harness.proxy.active).toBeNull();
    const state = (reply: ExtensionResponse) => ({
      ok: reply.ok,
      user: reply.snapshot.profile?.userId ?? null,
      error: reply.snapshot.error,
      protectionRequested: reply.snapshot.protectionRequested,
    });
    const ready = { ok: true, user: "second", error: null, protectionRequested: false };
    // Les deux demandes simultanées partagent leur relecture. Le profil récupéré
    // doit rester disponible sans autre requête au contrôle suivant.
    expect({
      states: [...due, next].map(state),
      profileReads: profileRead.mock.calls.length,
      ownerReads: ownerRead.mock.calls.length,
    }).toEqual({ states: [ready, ready, ready], profileReads: 1, ownerReads: 1 });
  });

  it("retries a signed-in profile after an ownership read fails, only on a due popup read", async () => {
    const { worker, api, profileRead, ownerRead, read, recoverStorage } = await awaitingOwner();
    advanceTo(29_999);
    await read();
    expect(profileRead).not.toHaveBeenCalled();
    advanceTo(30_001);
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
    advanceTo(60_002);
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
    advanceTo(100_000);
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
    advanceTo(30_000);
    expect(await read()).not.toHaveProperty("snapshot.profileRetryAt");
    advanceTo(149_999);
    expect(await read()).toMatchObject({ snapshot: { profile: null } });
    expect(profileRead).toHaveBeenCalledOnce();
    advanceTo(150_000);
    expect(await read()).toMatchObject({ snapshot: { profile: { userId: "second" } } });
    expect(profileRead).toHaveBeenCalledTimes(2);
  });

  it("discards a delayed ownership retry once a newer refresh has established the profile", async () => {
    const { worker, api, profileRead, ownerRead, read, recoverStorage } = await awaitingOwner();
    recoverStorage();
    advanceTo(30_001);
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
        const snapshot = worker.send({ type: "get_snapshot" });
        const stopped = worker.send({ type: "disconnect" });
        await vi.advanceTimersByTimeAsync(STARTUP_PREFLIGHT_TIMEOUT_MS + 100);
        const result = await snapshot;
        expect(await stopped).toMatchObject({ ok: true, snapshot: { protected: false } });
        expect(worker.harness.storage.persisted.autoConnect).toBe(false);
        if (transfer) {
          expect(result.snapshot.locationPreferences.favoriteIds).toEqual([]);
          expect(local.fuzevpnPreferenceOwner).toHaveProperty("pending.locations");
          expect(local.fuzevpnLocationPreferences.automatic).toBe(true);
          advanceTo(30_001);
          started.mockResolvedValue(undefined);
          await worker.send({ type: "get_snapshot" });
          expect(local.fuzevpnPreferenceOwner).not.toHaveProperty("pending");
          expect(local.fuzevpnLocationPreferences.automatic).toBe(false);
        }
        release();
        await settle();
        expect(worker.harness.storage.persisted.autoConnect).toBe(false);
        if (transfer) {
          const current = await worker.send({ type: "get_snapshot" });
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
      const read = () => worker.send({ type: "get_snapshot" });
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
    const { snapshot } = await worker.send({ type: "get_snapshot" });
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

  /** A list saved by a version which did not refuse this local name yet. */
  const formerList = [
    { domain: "example.com", includeSubdomains: true },
    { domain: "localhost", includeSubdomains: false },
  ];

  it("saves an exclusion list without the entries which this version refuses", async () => {
    const { preferenceOwnerDigest } = await import("../../src/core/background/preference-owner");
    const policy = { revision: 3, enabled: true, entries: formerList };
    const local = {
      fuzevpnPreferenceOwner: { owner: await preferenceOwnerDigest(PROFILE.userId) },
      fuzevpnSiteExclusions: { version: 1, saved: policy, applied: policy, pending: false },
    };
    const worker = await startWorker(local);

    expect((await worker.send({ type: "get_snapshot" })).snapshot).toMatchObject({
      error: null,
      trafficBlocked: false,
      siteExclusions: { saved: { revision: 3, enabled: true, entries: formerList.slice(0, 1) } },
    });
    await settle();
    expect(local.fuzevpnSiteExclusions).toMatchObject({
      saved: { revision: 3, entries: formerList.slice(0, 1) },
      applied: { revision: 3, entries: formerList.slice(0, 1) },
    });
  });

  it("still withdraws the previous account's exclusions once this version refuses some", async () => {
    const { preferenceMark, preferenceOwnerDigest } =
      await import("../../src/core/background/preference-owner");
    const policy = { revision: 3, enabled: true, entries: formerList };
    const mark = await preferenceMark(
      JSON.stringify([true, formerList.map((entry) => [entry.domain, entry.includeSubdomains])]),
    );
    // The owner changed before the update, which interrupted the reset of the list.
    const local = {
      fuzevpnPreferenceOwner: {
        owner: await preferenceOwnerDigest(PROFILE.userId),
        pending: { exclusions: mark },
      },
      fuzevpnSiteExclusions: { version: 1, saved: policy, applied: policy, pending: false },
    };
    const worker = await startWorker(local);

    expect((await worker.send({ type: "get_snapshot" })).snapshot).toMatchObject({
      siteExclusions: { saved: { enabled: false, entries: [] } },
    });
    await settle();
    expect(local.fuzevpnSiteExclusions.saved.entries).toEqual([]);
    expect(local.fuzevpnPreferenceOwner).not.toHaveProperty("pending");
    expect(worker.safety.exclusions).toEqual([]);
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
    advanceTo(30_001);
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

  it("OK D2 a shared read which expires for its first request is retried for a later one", async () => {
    let answer!: () => void;
    const worker = await startWorker({}, undefined, false, false, undefined, (h) => {
      h.securityStorage.state = {
        ...DEFAULT_SECURITY_STATE,
        protectionRequested: true,
        selectedLocationId: LOCATION,
      };
      h.api.createWait = new Promise((resolve) => {
        answer = resolve;
      });
    });
    expect((await worker.send({ type: "get_snapshot" })).snapshot.status).toBe("connecting");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = worker.before();
      await vi.advanceTimersByTimeAsync(9_000);
      const later = worker.before();
      await vi.advanceTimersByTimeAsync(2_000);
      // The first request has used up its ten seconds, the later one two of its own.
      expect(await first).toEqual({ cancel: true });
      answer();
      await vi.advanceTimersByTimeAsync(500);

      expect((await worker.send({ type: "get_snapshot" })).snapshot.protected).toBe(true);
      expect(await later).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a request at its own deadline, however often the shared read expires", async () => {
    const worker = await startWorker();
    vi.spyOn(worker.harness.proxy, "getControlLevel").mockImplementation(
      () => new Promise(() => undefined),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      void worker.headers();
      await vi.advanceTimersByTimeAsync(9_000);
      const decided = vi.fn();
      void worker.headers().then(decided);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(decided).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(decided).toHaveBeenCalledExactlyOnceWith({ cancel: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("OK ECH6 a takeover of the proxy is handled when the settings cannot be read", async () => {
    for (const unread of [
      () => Promise.reject(new Error("settings_unavailable")),
      // As the adapters answer for a browser which stays silent.
      () => boundedRead(new Promise<never>(() => undefined)),
    ]) {
      const worker = await connectedWorker();
      vi.spyOn(worker.harness.proxy, "getControlLevel").mockImplementation(unread);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        worker.harness.proxy.level = "controlled_by_other_extensions";
        worker.proxyChanged();
        await vi.advanceTimersByTimeAsync(STARTUP_PREFLIGHT_TIMEOUT_MS + 1);
      } finally {
        vi.useRealTimers();
      }
      await settle();

      expect((await worker.send({ type: "get_snapshot" })).snapshot).toMatchObject({
        protected: false,
        error: "proxy_controlled_by_extension",
      });
      // Nothing of what the taken route could carry is let through any more.
      expect(worker.safety.status.trafficBlocked).toBe(true);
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(["getDeviceId", "getRecovery"] as const)(
  "OK AP1 - la lecture %s tardive laisse le worker répondre et enregistrer l'arrêt",
  async (step) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { promise: held, resolve: release } = deferred();
    try {
      const worker = await startWorker({}, undefined, true, false, undefined, (h) => {
        const stalled =
          <T>(read: (userId: string) => Promise<T>) =>
          async (userId: string) => {
            await held;
            return read(userId);
          };
        if (step === "getDeviceId") {
          const read = stalled(h.identity.getDeviceId.bind(h.identity));
          vi.spyOn(h.identity, step).mockImplementationOnce(read);
        } else {
          const read = stalled(h.identity.getRecovery.bind(h.identity));
          vi.spyOn(h.identity, step).mockImplementationOnce(read);
        }
      });
      await vi.waitFor(() => expect(worker.harness.identity[step]).toHaveBeenCalledOnce());
      const completed: string[] = [];
      const read = worker.send({ type: "get_snapshot" }).then((reply) => {
        completed.push("read");
        return reply;
      });
      const stop = worker.send({ type: "disconnect" }).then((reply) => {
        completed.push("stop");
        return reply;
      });
      await vi.advanceTimersByTimeAsync(120_000);
      await settle();
      expect(completed.slice().sort()).toEqual(["read", "stop"]);
      expect(worker.harness.storage.persisted.autoConnect).toBe(false);
      release();
      await settle();
      expect(await stop).toMatchObject({ ok: true, snapshot: { protectionRequested: false } });
      expect(await read).toHaveProperty("snapshot");
      expect(await worker.send({ type: "get_snapshot" })).toMatchObject({
        snapshot: { protectionRequested: false, protected: false },
      });
      expect(worker.harness.api.enrollCalls).toBe(0);
      expect(worker.harness.storage.persisted.autoConnect).toBe(false);
    } finally {
      release();
      await settle();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
  30_000,
);

describe("Acceptation des préférences de lieu sur le worker", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([true, false])(
    "OK LO1 le refus sur VPN actif conserve le lieu et le mode automatique initial %s",
    async (initial) => {
      const local = {
        fuzevpnLocationPreferences: { favoriteIds: [], recentIds: [], automatic: initial },
      };
      const w = await startWorker(local);
      expect(await connectFromPopup(w)).toMatchObject({ ok: true });
      await settle();
      const read = () => w.send({ type: "get_snapshot" });
      const { snapshot: before } = await read();
      const { accountContext } = before;
      const unchanged = {
        selectedLocationId: LOCATION,
        locationPreferences: { automatic: initial },
      };
      expect(accountContext).toBeTruthy();
      expect(before).toMatchObject({
        ...unchanged,
        status: "connected",
        protected: true,
        activeLocationId: LOCATION,
      });
      const { NetworkError } = await import("../../src/core/api/client");
      const catalog = vi
        .spyOn(w.harness.api, "getLocations")
        .mockRejectedValueOnce(new NetworkError("network"));
      const move = initial
        ? { type: "change_location", locationId: LOCATIONS[1]!.id, accountContext }
        : { type: "select_automatic_location", accountContext };
      const result = await w.send(move);
      expect(catalog).toHaveBeenCalled();
      expect(result).toMatchObject({
        ok: false,
        commandError: "network_error",
        snapshot: { protected: true, activeLocationId: LOCATION, selectedLocationId: LOCATION },
      });
      expect(w.harness.api.proofs).toHaveLength(1);
      expect(result.snapshot.locationPreferences.automatic).toBe(initial);
      expect(local.fuzevpnLocationPreferences.automatic).toBe(initial);
      expect(await w.send({ type: "disconnect" })).toMatchObject({ ok: true });
      expect(await read()).toMatchObject({
        ok: true,
        snapshot: { ...unchanged, protected: false },
      });
      expect(local.fuzevpnLocationPreferences.automatic).toBe(initial);
      expect(w.harness.storage.persisted.selectedLocationId).toBe(LOCATION);
      expect(w.harness.securityStorage.state?.selectedLocationId).toBe(LOCATION);
      // Un nouveau choix explicite après le rétablissement du catalogue doit encore fonctionner.
      expect(await connectFromPopup(w)).toMatchObject({ ok: true });
      const target = initial ? LOCATIONS[1]!.id : LOCATION;
      expect(await w.send(move)).toMatchObject({
        ok: true,
        snapshot: {
          protected: true,
          activeLocationId: target,
          selectedLocationId: target,
          locationPreferences: { automatic: !initial },
        },
      });
      expect(local.fuzevpnLocationPreferences.automatic).toBe(!initial);
    },
    30000,
  );

  it("OK LO2 après une lecture refusée aucune connexion ne remplace la cible affichée par une recommandation invisible", async () => {
    const { displayedLocation } = await import("../../src/ui/popup/location-state");
    const alt = LOCATIONS[1]!;
    const local = {
      fuzevpnLocationPreferences: { favoriteIds: [alt.id], recentIds: [], automatic: true },
    };
    let reads = 0;
    const w = await startWorker(local, undefined, false, false, (key) => {
      if (key === "fuzevpnLocationPreferences" && ++reads === 1) throw Error("temporaire");
    });
    const first = await w.send({ type: "get_snapshot" });
    expect(reads).toBeGreaterThanOrEqual(1);
    if (!first.ok) expect(first.commandError).toBe("storage_unavailable");
    w.harness.api.locations = [alt, LOCATIONS[0]!];
    expect(await w.send({ type: "refresh_account" })).toMatchObject({ ok: true });
    const { snapshot: shown } = await w.send({ type: "refresh_network" });
    expect(shown).toMatchObject({ protected: false, locations: [alt, LOCATIONS[0]] });
    expect(w.harness.api.proofs).toHaveLength(0);
    const post = vi.spyOn(w.harness.api, "createProxySession");
    const click = (snapshot: ExtensionResponse["snapshot"]) =>
      w.send({
        type: "connect",
        locationId: displayedLocation(snapshot)!.id,
        accountContext: snapshot.accountContext,
      });
    // Le correctif peut restaurer les préférences avant le clic ou exiger une nouvelle confirmation.
    const target = displayedLocation(shown);
    if (target && !shown.locationPreferences.automatic) {
      expect(target.id).toBe(LOCATION);
      const refused = await click(shown);
      expect(post.mock.calls.map((args) => args[1])).toEqual([]);
      expect(refused).toMatchObject({
        ok: false,
        snapshot: { protected: false, activeLocationId: null },
      });
    }
    const fresh = await w.send({ type: "get_snapshot" });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(fresh).toMatchObject({
      ok: true,
      snapshot: {
        protected: false,
        locations: shown.locations,
        locationPreferences: {
          favoriteIds: [alt.id],
          automatic: true,
          recommendedLocationId: alt.id,
        },
      },
    });
    expect(displayedLocation(fresh.snapshot)?.id).toBe(alt.id);
    expect(await click(fresh.snapshot)).toMatchObject({
      ok: true,
      snapshot: {
        protected: true,
        activeLocationId: alt.id,
        locations: shown.locations,
        locationPreferences: { favoriteIds: [alt.id], automatic: true },
      },
    });
    expect(post.mock.calls.map((args) => args[1])).toEqual([alt.id]);
  }, 30000);

  function interceptModeWrite(automatic: boolean, beforeWrite: () => Promise<void>) {
    const save = browser.storage.local.set.bind(browser.storage.local);
    let handled = false;
    vi.spyOn(browser.storage.local, "set").mockImplementation(
      async (items: Record<string, unknown>) => {
        const preferences = items.fuzevpnLocationPreferences;
        if (
          !handled &&
          typeof preferences === "object" &&
          preferences !== null &&
          "automatic" in preferences &&
          preferences.automatic === automatic
        ) {
          handled = true;
          await beforeWrite();
        }
        await save(items);
      },
    );
  }

  it("reste connecté si l’enregistrement du mode manuel échoue et accepte le second choix", async () => {
    const local: Record<string, unknown> = {};
    const w = await startWorker(local);
    expect(await connectFromPopup(w)).toMatchObject({ ok: true });
    await settle();
    const {
      snapshot: { accountContext },
    } = await w.send({ type: "get_snapshot" });
    const automatic = {
      status: "connected",
      error: null,
      protected: true,
      selectedLocationId: LOCATION,
      activeLocationId: LOCATION,
      locationPreferences: { automatic: true },
    };
    expect(await w.send({ type: "select_automatic_location", accountContext })).toMatchObject({
      ok: true,
      snapshot: automatic,
    });
    await settle();
    const create = vi.spyOn(w.harness.api, "createProxySession");
    const target = LOCATIONS[1]!.id;
    const manual = { type: "change_location", locationId: target, accountContext };
    const rejectManual = vi.fn(async () => {
      throw new Error("synthetic_preferences_storage_failure");
    });
    interceptModeWrite(false, rejectManual);
    const refusal = await w.send(manual);
    expect(rejectManual).toHaveBeenCalledOnce();
    expect(refusal).toMatchObject({
      ok: false,
      commandError: "storage_unavailable",
      snapshot: automatic,
    });
    expect(await w.send({ type: "get_snapshot" })).toMatchObject({ ok: true, snapshot: automatic });
    expect(local.fuzevpnLocationPreferences).toMatchObject({ automatic: true });
    expect(create).not.toHaveBeenCalled();
    expect(await w.send(manual)).toMatchObject({
      ok: true,
      snapshot: {
        status: "connected",
        protected: true,
        selectedLocationId: target,
        activeLocationId: target,
        locationPreferences: { automatic: false },
      },
    });
    expect(local.fuzevpnLocationPreferences).toMatchObject({ automatic: false });
    expect(create.mock.calls.map((args) => args[1])).toEqual([target]);
  });

  it("OK IP4 an accepted automatic choice is saved although the session expires at that moment", async () => {
    const local: Record<string, unknown> = {};
    const w = await startWorker(local);
    const start = await connectFromPopup(w);
    expect(start).toMatchObject({ snapshot: { locationPreferences: { automatic: false } } });
    await settle();
    const later = NOW + 11 * 60_000;
    w.harness.api.sessions = [
      proxySession(
        "later",
        LOCATION,
        new Date(later).toISOString(),
        new Date(later + 600_000).toISOString(),
      ),
    ];
    interceptModeWrite(true, async () => {
      vi.mocked(Date.now).mockReturnValue(later);
    });
    expect(
      await w.send({
        type: "select_automatic_location",
        accountContext: start.snapshot.accountContext,
      }),
    ).toMatchObject({
      ok: true,
      snapshot: { protected: true, locationPreferences: { automatic: true } },
    });
    await settle();
    expect(local.fuzevpnLocationPreferences).toMatchObject({ automatic: true });
    expect(local.fuzevpnLocationPreferences).not.toHaveProperty("previousAutomatic");
  });

  it.each([
    ["the same account", "user-test", LOCATIONS[1]!.id],
    ["another account", "second", LOCATION],
  ])("proposes the last location to %s only", async (_name, userId, expected) => {
    const local: Record<string, unknown> = {};
    const w = await startWorker(local);
    const { api, securityStorage, storage } = w.harness;
    const read = async () => (await w.send({ type: "get_snapshot" })).snapshot;
    expect(
      await w.send({ type: "refresh_account", accountContext: (await read()).accountContext }),
    ).toMatchObject({ ok: true });
    expect(
      await w.send({
        type: "select_location",
        locationId: LOCATIONS[1]!.id,
        accountContext: (await read()).accountContext,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await w.send({ type: "logout", accountContext: (await read()).accountContext }),
    ).toMatchObject({ ok: true });
    Object.assign(browser, { identity: {} });
    const { ExtensionWebAuthService } = await import("../../src/core/auth/web-auth");
    vi.spyOn(ExtensionWebAuthService.prototype, "authorize").mockResolvedValue({
      clientId: "fuzevpn-browser-extension",
      code: "synthetic",
      redirectUri: "https://example.invalid/auth",
      codeVerifier: "synthetic",
    });
    api.auth = { ...api.auth, accessToken: "next-sign-in-test" };
    api.profile = { ...api.profile, userId };
    expect(await w.send({ type: "web_login", disconnectFirst: false })).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ profile: { userId }, selectedLocationId: expected });
    expect(storage.persisted.selectedLocationId).toBe(expected);
    expect(securityStorage.state?.selectedLocationId ?? expected).toBe(expected);
  });

  it("annule une sélection automatique en cours d’écriture quand la protection est arrêtée", async () => {
    const local: Record<string, unknown> = {};
    const w = await startWorker(local);
    const start = await connectFromPopup(w);
    expect(start).toMatchObject({
      ok: true,
      snapshot: { status: "connected", locationPreferences: { automatic: false } },
    });
    await settle();
    const create = vi.spyOn(w.harness.api, "createProxySession");
    const release = deferred();
    const held = vi.fn(() => release.promise);
    interceptModeWrite(true, held);
    const pending = w.send({
      type: "select_automatic_location",
      accountContext: start.snapshot.accountContext,
    });
    const stopped = {
      status: "disconnected",
      protected: false,
      activeLocationId: null,
      protectionRequested: false,
      locationPreferences: { automatic: false },
    };
    try {
      await vi.waitFor(() => expect(held).toHaveBeenCalledOnce());
      const result = await w.send({ type: "disconnect" });
      expect(result).toMatchObject({ ok: true, snapshot: stopped });
    } finally {
      release.resolve();
    }
    expect(await pending).toMatchObject({ ok: false });
    await settle();
    expect(await w.send({ type: "get_snapshot" })).toMatchObject({ ok: true, snapshot: stopped });
    expect(local.fuzevpnLocationPreferences).toMatchObject({ automatic: false });
    expect(local.fuzevpnLocationPreferences).not.toHaveProperty("previousAutomatic");
    expect(create).not.toHaveBeenCalled();
    expect(w.harness.alarms.reconnectAt).toBeNull();
  });
});

it.each(["disconnect", "logout"])(
  "OK TR5 Le titre annonce la déconnexion pendant %s puis confirme l’arrêt",
  async (stop) => {
    const es = JSON.stringify(labels);
    const gate = deferred();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const w = await connectedWorker();
      const initialFetch = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return url === EXTENSION_ROOT + "_locales/es/messages.json"
          ? new Response(es, { status: 200 })
          : initialFetch(input);
      });
      const title = vi.spyOn(browser.action, "setTitle");
      const changed = await w.send({ type: "set_language_preference", preference: "es" });
      expect(changed).toMatchObject({
        ok: true,
        snapshot: { effectiveLanguage: "es", status: "connected" },
      });
      await settle();
      expect(title).toHaveBeenLastCalledWith({ title: labels.actionConnected.message });
      const proxy = w.harness.proxy;
      const clear = proxy.clear.bind(proxy);
      const held = vi.spyOn(proxy, "clear").mockImplementationOnce(async () => {
        await gate.promise;
        await clear();
      });
      const command = w.send(
        stop === "disconnect"
          ? { type: stop }
          : { type: stop, accountContext: changed.snapshot.accountContext },
      );
      await vi.waitFor(() => expect(held).toHaveBeenCalled(), { timeout: 3000 });
      await settle();
      const during = await w.send({ type: "get_snapshot" });
      expect(during.snapshot.status).toBe("disconnecting");
      const duringTitle = title.mock.calls.at(-1)?.[0]?.title;
      gate.resolve();
      const done = await command;
      expect(done).toMatchObject({
        ok: true,
        snapshot: { status: stop === "logout" ? "logged_out" : "disconnected" },
      });
      await settle();
      expect(title).toHaveBeenLastCalledWith({ title: labels.actionDisconnected.message });
      if (typeof duringTitle !== "string") throw new Error("Titre absent pendant la déconnexion");
      expect(duringTitle.trim()).not.toBe("");
      // La formulation espagnole est libre. L’arrêt en cours doit avoir son propre titre.
      const rejected = [
        labels.actionReconnecting.message,
        labels.actionConnected.message,
        labels.actionDisconnected.message,
        labels.actionBlocked.message,
        labels.actionError.message,
      ];
      expect(
        {
          transitionDistincte: !rejected.includes(duringTitle),
          reconnexion: /reconectando|reconexión/iu.test(duringTitle),
          texteLocalise: !/^(?:action|status)[A-Z]/.test(duringTitle),
        },
        duringTitle,
      ).toEqual({ transitionDistincte: true, reconnexion: false, texteLocalise: true });
    } finally {
      gate.resolve();
      await settle();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
  12000,
);
