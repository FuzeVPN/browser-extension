// SPDX-License-Identifier: MPL-2.0

import { settleWorker, watched } from "./worker-settle";
import { DIAGNOSTIC_HISTORY_ALARM } from "../../src/core/diagnostics/service";
import { ACCOUNT_REFRESH_INTERVAL_MS } from "../../src/core/shared/config";
import { openAuditPopup, deferred } from "./popup-communication-fixture";
import type { AppSnapshot } from "../../src/core/shared/state";
import type {
  ExtensionResponse as Reply,
  ExtensionRequest,
  StateChangedMessage,
} from "../../src/core/shared/messages";
import { ACCOUNT_CACHE_KEY } from "../../src/core/storage/account-cache-storage";
import { authenticatedState, createHarness, LOCATIONS, NOW, PROFILE } from "./helpers";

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

type MessageListener = (
  message: unknown,
  sender: browser.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => unknown;
type AlarmListener = (alarm: { name: string; scheduledTime: number }) => void;

/** What one browser session keeps between two workers. */
function browserSession() {
  return {
    session: {} as Record<string, unknown>,
    local: {} as Record<string, unknown>,
    alarms: new Map<string, number>(),
    account: authenticatedState(),
  };
}

/** Lets the worker finish what it started: see `settleWorker`. */
const settle = () => settleWorker();

async function startWorker(
  kept: ReturnType<typeof browserSession>,
  prepare?: (harness: ReturnType<typeof createHarness>) => void,
) {
  vi.resetModules();
  // The account in local storage outlives a worker, and a browser session.
  const harness = createHarness({ persisted: kept.account });
  prepare?.(harness);
  shared.harness = harness;
  const reads = {
    profile: vi.spyOn(harness.api, "getProfile"),
    subscription: vi.spyOn(harness.api, "getSubscription"),
    locations: vi.spyOn(harness.api, "getLocations"),
  };
  let onMessage: MessageListener | undefined;
  let onPublication: ((snapshot: AppSnapshot) => void) | undefined;
  let onAlarm: AlarmListener | undefined;
  const event = () => ({ addListener: vi.fn() });
  const area = (values: Record<string, unknown>) => ({
    get: async (key: string) => ({ [key]: structuredClone(values[key]) }),
    set: async (valuesToWrite: Record<string, unknown>) => {
      Object.assign(values, structuredClone(valuesToWrite));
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
      sendMessage: async (message: StateChangedMessage | { type: "diagnostics_changed" }) => {
        if (message.type === "state_changed") onPublication?.(message.snapshot);
      },
    },
    i18n: { getUILanguage: () => "fr", getMessage: (key: string) => key },
    storage: { local: watched(area(kept.local)), session: watched(area(kept.session)) },
    alarms: {
      onAlarm: {
        addListener: (registered: AlarmListener) => {
          onAlarm = registered;
        },
      },
      create: async (name: string, info: { when: number }) => {
        kept.alarms.set(name, info.when);
      },
      get: async (name: string) =>
        kept.alarms.has(name) ? { name, scheduledTime: kept.alarms.get(name) } : undefined,
      clear: async (name: string) => kept.alarms.delete(name),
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
    if (!url.startsWith(EXTENSION_ROOT))
      throw new Error("External transport forbidden in worker wake tests");
    return url.includes("/_locales/")
      ? new Response("{}", { status: 200 })
      : new Response(null, { status: 404 });
  });
  await import("../../src/core/background/service-worker");
  return {
    harness,
    onPublication(listener: (snapshot: AppSnapshot) => void) {
      onPublication = listener;
    },
    /** How many times this worker read each part of the account from the API. */
    accountReads: () => ({
      profile: reads.profile.mock.calls.length,
      subscription: reads.subscription.mock.calls.length,
      locations: reads.locations.mock.calls.length,
    }),
    /** What the browser keeps of the account once this worker stops. */
    stop() {
      kept.account = structuredClone(harness.storage.persisted);
    },
    send: <T>(request: unknown) =>
      new Promise<T>((resolve, reject) => {
        const accepted = onMessage?.(
          request,
          { id: EXTENSION_ID, url: `${EXTENSION_ROOT}popup/popup.html` },
          (response) => resolve(response as T),
        );
        if (accepted !== true) reject(new Error("Trusted request was rejected"));
      }),
    /** The browser removes a one-shot alarm when it delivers it. */
    fireHistoryAlarm(scheduledTime: number) {
      kept.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
      onAlarm?.({ name: DIAGNOSTIC_HISTORY_ALARM, scheduledTime });
    },
  };
}

const NONE = { profile: 0, subscription: 0, locations: 0 };
const ONCE = { profile: 1, subscription: 1, locations: 1 };
const FIVE_MINUTES = 5 * 60_000;

type Worker = Awaited<ReturnType<typeof startWorker>>;

describe("the account a worker restores from its browser session", () => {
  let now = NOW;
  beforeEach(() => {
    now = NOW;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** The first worker of a browser session, left to be stopped by the browser. */
  async function firstWorker(kept: ReturnType<typeof browserSession>): Promise<Worker> {
    const worker = await startWorker(kept);
    await vi.waitFor(() => expect(kept.session[ACCOUNT_CACHE_KEY]).toBeDefined());
    await settle();
    expect(worker.accountReads()).toEqual(ONCE);
    worker.stop();
    return worker;
  }

  it("is kept under a digest of the account, in session storage only", async () => {
    const kept = browserSession();
    await firstWorker(kept);

    expect(kept.session[ACCOUNT_CACHE_KEY]).toEqual({
      owner: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      refreshedAt: NOW,
      locations: LOCATIONS,
    });
    expect(JSON.stringify(kept.session[ACCOUNT_CACHE_KEY])).not.toContain(PROFILE.userId);
    expect(kept.local[ACCOUNT_CACHE_KEY]).toBeUndefined();
  });

  it("is not read from the API again by the workers of the following hour", async () => {
    const kept = browserSession();
    await firstWorker(kept);

    for (const elapsed of [FIVE_MINUTES, 30 * 60_000, ACCOUNT_REFRESH_INTERVAL_MS - 1]) {
      now = NOW + elapsed;
      const worker = await startWorker(kept);
      await settle();
      const reply = await worker.send<Reply>({ type: "get_snapshot" });

      expect(worker.accountReads()).toEqual(NONE);
      expect(reply).toMatchObject({
        ok: true,
        snapshot: {
          status: "disconnected",
          profile: PROFILE,
          locations: LOCATIONS,
          locationsStatus: "ready",
        },
      });
      worker.stop();
    }
  });

  it("is read from the API again an hour after its last refresh", async () => {
    const kept = browserSession();
    await firstWorker(kept);

    now = NOW + ACCOUNT_REFRESH_INTERVAL_MS;
    const worker = await startWorker(kept);
    await vi.waitFor(() => expect(worker.accountReads()).toEqual(ONCE));

    await vi.waitFor(() =>
      expect(kept.session[ACCOUNT_CACHE_KEY]).toMatchObject({ refreshedAt: now }),
    );
  });

  it("is read from the API by the first worker of the next browser session", async () => {
    const kept = browserSession();
    await firstWorker(kept);

    // Closing the browser empties session storage; the account stays in local storage.
    const reopened = { ...browserSession(), local: kept.local, account: kept.account };
    now = NOW + FIVE_MINUTES;
    const worker = await startWorker(reopened);
    await vi.waitFor(() => expect(worker.accountReads()).toEqual(ONCE));
  });

  it("costs the purge of the technical history no request to the API", async () => {
    const kept = browserSession();
    await firstWorker(kept);
    const purgeAt = kept.alarms.get(DIAGNOSTIC_HISTORY_ALARM)!;
    expect(purgeAt).toBeGreaterThan(NOW);

    now = purgeAt;
    const worker = await startWorker(kept);
    worker.fireHistoryAlarm(purgeAt);
    await settle();

    expect(worker.accountReads()).toEqual(NONE);
    expect(kept.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
  });

  it("is still refreshed by the popup, whatever its age", async () => {
    const kept = browserSession();
    await firstWorker(kept);

    now = NOW + FIVE_MINUTES;
    const worker = await startWorker(kept);
    await settle();
    expect(worker.accountReads()).toEqual(NONE);
    expect(await worker.send<Reply>({ type: "refresh_account" })).toMatchObject({ ok: true });

    expect(worker.accountReads()).toEqual(ONCE);
    // Kept without making the reply wait for it.
    await vi.waitFor(() =>
      expect(kept.session[ACCOUNT_CACHE_KEY]).toMatchObject({ refreshedAt: now }),
    );
  });

  it("leaves session storage when the account signs out", async () => {
    const kept = browserSession();
    await firstWorker(kept);

    now = NOW + FIVE_MINUTES;
    const worker = await startWorker(kept);
    await settle();
    const { snapshot } = await worker.send<Reply>({ type: "get_snapshot" });
    expect(
      await worker.send<Reply>({ type: "logout", accountContext: snapshot.accountContext }),
    ).toMatchObject({
      snapshot: { status: "logged_out", locations: [] },
    });

    await vi.waitFor(() => expect(kept.session[ACCOUNT_CACHE_KEY]).toBeUndefined());
  });
});

describe("Démarrage du popup et publications du vrai service sur un navigateur simulé", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockImplementation(() => NOW);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("OK PU2 Le clic refusé par le nouveau service lui est renvoyé une fois et le connecte", async () => {
    const { displayedLocation } = await import("../../src/ui/popup/location-state");
    const kept = browserSession();
    const previous = await startWorker(kept);
    await vi.waitFor(() => expect(kept.session[ACCOUNT_CACHE_KEY]).toBeDefined());
    await settle();
    const view = (await previous.send<Reply>({ type: "get_snapshot" })).snapshot;
    previous.stop();
    const p = openAuditPopup();
    Object.assign(p.subject, {
      displayedLocation,
      loadedLocale: "fr",
      locationLabel: (location: { displayName: string }) => location.displayName,
      countryFlag: () => p.page.createElement(),
    });
    expect(p.subject.render(view, true)).toBe(true);
    expect(p.elements.protectButton!.disabled).toBe(false);
    expect(p.elements.protectButton!.visible).toBe(true);
    expect(p.elements.protectButton!.textContent).toBe("protectBrowser");
    // Pas de publication du nouveau worker livrée au popup avant le clic.
    const replacement = await startWorker(kept);
    await settle();
    p.elements.protectButton!.click();
    expect(p.pending[0]!.message).toEqual({
      type: "connect",
      automatic: view.locationPreferences.automatic,
      locationId: LOCATIONS[0]!.id,
      accountContext: view.accountContext,
    });
    const result = await replacement.send<Reply>(p.pending[0]!.message);
    expect(result).toMatchObject({
      ok: false,
      superseded: true,
      snapshot: { profile: PROFILE, error: null, status: "disconnected" },
    });
    expect(result.snapshot.accountContext).not.toEqual(view.accountContext);
    expect(result.snapshot.subscription?.hasAccess).toBe(true);
    expect(displayedLocation(result.snapshot)?.id).toBe(LOCATIONS[0]!.id);
    p.pending[0]!.resolve(result);
    await settle();
    expect(p.subject.snapshot!.accountContext).toBe(result.snapshot.accountContext);
    expect(p.sent()).toEqual(["connect", "connect"]);
    expect(p.pending[1]!.message).toEqual({
      ...p.pending[0]!.message,
      accountContext: result.snapshot.accountContext,
    });
    const again = await replacement.send<Reply>(p.pending[1]!.message);
    p.pending[1]!.resolve(again);
    await settle();
    expect(again).toMatchObject({ ok: true, snapshot: { status: "connected", protected: true } });
    expect(p.subject.snapshot).toMatchObject({ status: "connected", protected: true });
    expect(p.elements.errorBanner!.visible).toBe(false);
    expect(p.sent()).toEqual(["connect", "connect"]);
  });
  it.each(["favori", "langue"])(
    "OK PU1 La première vue attend le compte puis actualise ses données une fois (%s)",
    async (source) => {
      const kept = browserSession();
      const reference = await startWorker(kept);
      await vi.waitFor(() => expect(kept.session[ACCOUNT_CACHE_KEY]).toBeDefined());
      await settle();
      expect(reference.accountReads()).toEqual(ONCE);
      reference.stop();
      if (source === "favori")
        kept.local.fuzevpnLocationPreferences = {
          favoriteIds: [LOCATIONS[0]!.id],
          recentIds: [],
          automatic: false,
        };
      const gate = deferred<undefined>();
      let started = false;
      const w = await startWorker(kept, (h) => {
        const read = h.storage.readPersisted.bind(h.storage);
        vi.spyOn(h.storage, "readPersisted").mockImplementation(async () => {
          started = true;
          await gate.promise;
          return read();
        });
      });
      const p = openAuditPopup();
      const commands: ExtensionRequest["type"][] = [];
      const delayed: AppSnapshot[] = [];
      const subject = p.subject;
      Object.assign(subject, {
        loadedLocale: source === "favori" ? "fr" : "en",
        translator: { forLanguage: async () => subject.message },
        localizeDocument: vi.fn(),
      });
      w.onPublication((snapshot) => {
        if (snapshot.profile && !finished) delayed.push(snapshot);
        else subject.render(snapshot, true);
      });
      subject.extensionApi.runtime.sendMessage = (command) => {
        commands.push(command.type);
        return w.send(command);
      };
      let finished = false;
      const boot = subject.initializePopup().then(() => {
        finished = true;
      });
      try {
        await vi.waitFor(() => expect(started).toBe(true));
        if (source === "langue") {
          p.elements.settingsButton!.click();
          p.elements.languageSelect!.value = "en";
          p.elements.languageSelect!.dispatch("change");
          p.elements.closeSettingsButton!.click();
          expect(commands).toContain("set_language_preference");
        }
        await settle();
        expect(finished).toBe(false);
        const shellHidden = !p.shell.removeAttribute.mock.calls.some(
          ([name]) => name === "data-boot",
        );
        const formHidden =
          p.shell.toggleAttribute.mock.calls
            .filter(([name]) => name === "data-account-unknown")
            .at(-1)?.[1] === true;
        const formVisible = !shellHidden && !formHidden && p.elements.loginView!.visible;
        expect(formVisible, "Aucun formulaire de connexion pendant la restauration").toBe(false);
        expect(commands).not.toContain("refresh_account");
      } finally {
        gate.resolve(undefined);
        await boot;
      }
      for (const state of delayed) subject.render(state, true);
      await vi.waitFor(() => expect(subject.snapshot!.profile).toEqual(PROFILE));
      expect(p.elements.mainView!.visible).toBe(true);
      expect(p.elements.loginView!.visible).toBe(false);
      await settle();
      expect(commands.filter((c) => c === "refresh_account")).toHaveLength(1);
      await vi.waitFor(() => expect(w.accountReads()).toEqual(ONCE));
    },
  );
});
