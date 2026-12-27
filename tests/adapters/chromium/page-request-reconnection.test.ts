// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../../src/core/api/client";
import { DEFAULT_SECURITY_STATE } from "../../../src/core/shared/security";
import { settleWorker, watched } from "../../common/worker-settle";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

const shared = vi.hoisted<{ harness: ReturnType<typeof createHarness> | null }>(() => ({
  harness: null,
}));

vi.mock("../../../src/core/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/api/client")>()),
  ApiClient: function () {
    return shared.harness!.api;
  },
}));
vi.mock("../../../src/core/storage/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/storage/storage")>()),
  ExtensionStorageService: function () {
    return shared.harness!.storage;
  },
}));
vi.mock("../../../src/core/device/device-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/device/device-identity")>()),
  IndexedDbDeviceIdentityService: function () {
    return shared.harness!.identity;
  },
}));
vi.mock("../../../src/core/background/proxy-controller", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/background/proxy-controller")>()),
  PlatformProxyService: function () {
    return shared.harness!.proxy;
  },
}));
vi.mock("../../../src/core/background/network-safety", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/background/network-safety")>()),
  PlatformNetworkSafetyService: function () {
    return shared.harness!.safety;
  },
}));
vi.mock("../../../src/core/background/session-refresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/background/session-refresh")>()),
  ExtensionAlarmService: function () {
    return shared.harness!.alarms;
  },
}));
vi.mock("../../../src/core/storage/security-storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/storage/security-storage")>()),
  ExtensionSecurityStorage: function () {
    return shared.harness!.securityStorage;
  },
}));

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const SECOND = 1_000;
const HOUR = 3_600 * SECOND;

describe("the requests of pages in a browser without a window of the extension", () => {
  let now = NOW;
  let elapsed = 0;
  beforeEach(() => {
    now = NOW;
    elapsed = 0;
    // The clock of the system, which may be set, and the time which really passes.
    vi.spyOn(Date, "now").mockImplementation(() => now);
    // The middle of the spread: delays are exactly their nominal value.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const started = performance.now.bind(performance);
    const origin = started();
    vi.spyOn(performance, "now").mockImplementation(() => started() - origin + elapsed);
  });
  afterEach(async () => {
    await settleWorker();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function startWorker(kept: Record<string, unknown> = {}) {
    vi.resetModules();
    const { AppController } = await import("../../../src/core/background/state-machine");
    const watchedSession = vi.spyOn(AppController.prototype, "relieveSilentAlarms");
    const harness = createHarness({ persisted: authenticatedState() });
    shared.harness = harness;
    let page: ((details: { requestId: string; tabId: number }) => unknown) | undefined;
    let alarm: ((alarm: { name: string; scheduledTime: number }) => void) | undefined;
    const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
    const area = (values: Record<string, unknown> = {}) =>
      watched({
        get: async (key: string) => ({ [key]: structuredClone(values[key]) }),
        set: async (written: Record<string, unknown>) => {
          Object.assign(values, structuredClone(written));
        },
        remove: async (key: string) => {
          Reflect.deleteProperty(values, key);
        },
        setAccessLevel: async () => undefined,
      });
    const setting = () => ({
      get: async () => ({ value: {}, levelOfControl: "controllable_by_this_extension" }),
      onChange: event(),
    });
    vi.stubGlobal("chrome", {
      runtime: {
        id: EXTENSION_ID,
        getManifest: () => ({ version: "1.1.1" }),
        getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path}`,
        onMessage: event(),
        onStartup: event(),
        onInstalled: event(),
        sendMessage: async () => undefined,
        getPlatformInfo: async () => ({ os: "win", arch: "x86-64" }),
      },
      i18n: { getUILanguage: () => "fr", getMessage: (key: string) => key },
      storage: { local: area(), session: area(kept) },
      // Set again as often as may be, this alarm is never delivered.
      alarms: {
        onAlarm: { addListener: (listener: typeof alarm) => (alarm = listener) },
        create: async () => undefined,
        get: async () => undefined,
        clear: async () => true,
      },
      proxy: { settings: setting(), onProxyError: event() },
      permissions: { onRemoved: event(), onAdded: event(), getAll: async () => ({}) },
      privacy: {
        network: { webRTCIPHandlingPolicy: setting(), networkPredictionEnabled: setting() },
      },
      declarativeNetRequest: { onRuleMatchedDebug: event() },
      tabs: { get: async () => ({ incognito: false }), onCreated: event(), onRemoved: event() },
      webRequest: {
        onBeforeRequest: {
          addListener: (listener: typeof page) => {
            page ??= listener;
          },
        },
        onBeforeSendHeaders: event(),
        onAuthRequired: event(),
        onCompleted: event(),
        onErrorOccurred: event(),
      },
      extension: { isAllowedIncognitoAccess: async () => false },
      action: watched({
        setBadgeText: async () => undefined,
        setTitle: async () => undefined,
        setIcon: async () => undefined,
      }),
    });
    vi.stubGlobal("fetch", async (input: string | URL | Request) =>
      String(input instanceof Request ? input.url : input).includes("/_locales/")
        ? new Response("{}", { status: 200 })
        : new Response(null, { status: 404 }),
    );
    return {
      harness,
      watchedSession,
      async deliver(name: string) {
        alarm!({ name, scheduledTime: now });
        await settleWorker();
      },
      async start() {
        await import("../../../src/core/background/service-worker");
        await settleWorker();
      },
      async request(id: number) {
        page!({ requestId: String(id), tabId: 1 });
        await settleWorker();
      },
    };
  }

  it("make a reconnection which is due when the browser keeps its alarm silent", async () => {
    const { harness: h, start, request } = await startWorker();
    h.identity.deviceId = "browser-device-1";
    h.securityStorage.state = {
      ...DEFAULT_SECURITY_STATE,
      protectionRequested: true,
      selectedLocationId: "frankfurt-01",
    };
    const reads = vi.spyOn(h.api, "getSubscription").mockRejectedValue(new NetworkError("network"));
    await start();
    expect(h.proxy.active).toBeNull();
    expect(h.alarms.reconnectAt).toBe(NOW + 30 * SECOND);
    const attempts = reads.mock.calls.length;

    // The clock goes back an hour, then half a minute passes with a page every ten seconds.
    now -= HOUR;
    for (const id of [1, 2]) {
      now += 10 * SECOND;
      elapsed += 10 * SECOND;
      await request(id);
    }
    expect(reads).toHaveBeenCalledTimes(attempts);
    reads.mockRestore();
    now += 12 * SECOND;
    elapsed += 12 * SECOND;
    h.api.sessions = [
      proxySession(
        "resumed",
        "frankfurt-01",
        new Date(now).toISOString(),
        new Date(now + 600 * SECOND).toISOString(),
      ),
    ];
    await request(3);
    expect(h.proxy.active?.id).toBe("resumed");
    expect(h.api.proofs).toHaveLength(1);
  });

  it("OK ATT1 a page begins the watch of a session whose alarms the browser keeps silent", async () => {
    const { harness: h, start, request, deliver, watchedSession } = await startWorker();
    const issued = (id: string) =>
      proxySession(
        id,
        "frankfurt-01",
        new Date(NOW + elapsed).toISOString(),
        new Date(NOW + elapsed + 600 * SECOND).toISOString(),
      );
    h.identity.deviceId = "browser-device-1";
    h.securityStorage.state = {
      ...DEFAULT_SECURITY_STATE,
      protectionRequested: true,
      selectedLocationId: "frankfurt-01",
    };
    h.api.sessions = [issued("first")];
    await start();
    expect(h.proxy.active?.id).toBe("first");
    const pass = (seconds: number) => {
      now += seconds * SECOND;
      elapsed += seconds * SECOND;
    };
    // Any alarm of the extension counts, whatever it was for.
    pass(60);
    await deliver("fuzevpn-anything");
    pass(60);
    await request(1);
    expect(watchedSession).not.toHaveBeenCalled();

    now -= HOUR;
    await request(2);
    expect(watchedSession).toHaveBeenCalledTimes(1);
    expect(h.api.proofs).toHaveLength(1);
    await request(3);
    expect(watchedSession).toHaveBeenCalledTimes(1);

    // An alarm which comes nonetheless ends the watch: they are silent no more.
    await deliver("fuzevpn-anything");
    await request(4);
    expect(watchedSession).toHaveBeenCalledTimes(1);
  });

  it("OK ATT1 a worker which starts after the clock was set back begins the watch by itself", async () => {
    // What the worker before it noted, an hour from now by the clock which was set back.
    const kept: Record<string, unknown> = { fuzevpnLastAlarm: NOW + HOUR };
    const { harness: h, start, deliver, watchedSession } = await startWorker(kept);
    h.identity.deviceId = "browser-device-1";
    h.securityStorage.state = {
      ...DEFAULT_SECURITY_STATE,
      protectionRequested: true,
      selectedLocationId: "frankfurt-01",
    };
    h.api.sessions = [
      proxySession(
        "first",
        "frankfurt-01",
        new Date(NOW).toISOString(),
        new Date(NOW + 600 * SECOND).toISOString(),
      ),
    ];
    await start();
    expect(h.proxy.active?.id).toBe("first");
    expect(watchedSession).toHaveBeenCalledTimes(1);
    await deliver("fuzevpn-anything");
    expect(kept.fuzevpnLastAlarm).toBe(NOW);
  });
});
