// SPDX-License-Identifier: MPL-2.0

import type { ExtensionResponse } from "../../src/core/shared/messages";
import type { AppSnapshot } from "../../src/core/shared/state";
import { nativeRead } from "../../src/core/shared/read-deadline";
import { DEFAULT_SECURITY_STATE, type SecurityStatus } from "../../src/core/shared/security";
import { authenticatedState, createHarness, FakeSafety, NOW, PROFILE } from "./helpers";

/**
 * The real worker with its real stores, all of which read one disk. A browser which starts
 * while the machine does takes seconds to open it, and every read then waits together.
 */
const shared = vi.hoisted<{ harness: ReturnType<typeof createHarness> | null }>(() => ({
  harness: null,
}));

vi.mock("../../src/core/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/api/client")>()),
  ApiClient: function () {
    return shared.harness!.api;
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

const EXTENSION_ID = "fuzevpn-firefox@vpn1euro.com";
const EXTENSION_ROOT = "moz-extension://73d102e4-2b97-4f79-a2ca-c2449b331970/";

class RouteSafety extends FakeSafety {
  constructor(private readonly disk: Promise<void>) {
    super();
  }
  /** The rules are read from the same disk; their silence is reported, not thrown. */
  override async inspect(): Promise<SecurityStatus> {
    const unread = await nativeRead(() => this.disk).then(
      () => false,
      () => true,
    );
    return unread ? { ...this.status, filterUnread: true } : super.inspect();
  }
  getRouteExclusions() {
    return [];
  }
  hasExclusionGuard() {
    return false;
  }
}

type MessageListener = (
  message: unknown,
  sender: { id: string; url: string },
  sendResponse: (response: ExtensionResponse) => void,
) => unknown;

async function startWorker(local: Record<string, unknown>, opensAfter: number) {
  vi.resetModules();
  const opened = new Promise<void>((resolve) => setTimeout(resolve, opensAfter));
  const harness = createHarness({ safety: new RouteSafety(opened) });
  shared.harness = harness;
  const published: AppSnapshot[] = [];
  let onMessage: MessageListener | undefined;
  const event = () => ({ addListener: vi.fn() });
  const area = (values: Record<string, unknown>, ready?: Promise<unknown>) => ({
    get: async (key: string) => {
      await ready;
      return key in values ? { [key]: structuredClone(values[key]) } : {};
    },
    set: async (written: Record<string, unknown>) => {
      await ready;
      Object.assign(values, structuredClone(written));
    },
    remove: async (key: string) => {
      await ready;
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
      sendMessage: async (message: { type: string; snapshot?: AppSnapshot }) => {
        if (message.type === "state_changed") published.push(message.snapshot!);
      },
    },
    i18n: { getUILanguage: () => "fr", getMessage: (key: string) => key },
    storage: { local: area(local, opened), session: area({}) },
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
    return url.includes("/_locales/")
      ? new Response("{}", { status: 200 })
      : new Response(null, { status: 404 });
  });
  await import("../../src/core/background/service-worker");
  const send = (request: unknown) =>
    new Promise<ExtensionResponse>((resolve) => {
      onMessage!(request, { id: EXTENSION_ID, url: `${EXTENSION_ROOT}popup/popup.html` }, resolve);
    });
  return { harness, send, published };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The clock is simulated, what the worker computes is not: each step leaves it real time.
const realTimeout = globalThis.setTimeout;
const turn = () => new Promise<void>((done) => realTimeout(done, 5));

async function advance(ms: number, check: () => void = () => undefined, step = 250) {
  for (let left = ms; left > 0; left -= step) {
    await turn();
    await vi.advanceTimersByTimeAsync(step);
    check();
  }
  await turn();
}

// The second one opens after the start-up has given its first wait up.
describe.each([5_000, 9_000])("a disk which opens after %i ms", (opensAfter) => {
  it.each([
    ["nobody signed in", {}, { status: "logged_out", profile: null }],
    [
      "an account and no protection",
      { fuzevpnState: authenticatedState(), fuzevpnSecurityState: { ...DEFAULT_SECURITY_STATE } },
      { status: "disconnected" },
    ],
  ])("never closes the browser meanwhile, with %s", async (_, stored, expected) => {
    const worker = await startWorker(structuredClone(stored), opensAfter);
    const open = () => expect(worker.harness.safety.status.trafficBlocked).toBe(false);
    await advance(opensAfter, open);
    await advance(500, open, 25);
    const reply = worker.send({ type: "get_snapshot" });
    await advance(250, open, 25);
    expect((await reply).snapshot).toMatchObject({
      ...expected,
      error: null,
      trafficBlocked: false,
    });
  });

  it("answers the popup which waited for that disk", async () => {
    const worker = await startWorker(
      {
        fuzevpnState: authenticatedState(),
        fuzevpnLanguage: "de",
        fuzevpnLocationPreferences: {
          favoriteIds: ["frankfurt-01"],
          recentIds: [],
          automatic: false,
        },
      },
      opensAfter,
    );
    const answered = vi.fn<(response: ExtensionResponse) => void>();
    void worker.send({ type: "get_snapshot" }).then(answered);
    await advance(opensAfter - 500);
    expect(answered).not.toHaveBeenCalled();
    await advance(500);
    await advance(500, undefined, 25);
    expect(answered).toHaveBeenCalledOnce();
    expect(answered.mock.calls[0]![0].snapshot).toMatchObject({
      status: "disconnected",
      profile: PROFILE,
      error: null,
      languagePreference: "de",
      locationPreferences: { favoriteIds: ["frankfurt-01"] },
    });
    // Nor is it told meanwhile that its favourites cannot be read.
    expect(worker.published.length).toBeGreaterThan(0);
    for (const { locationPreferences } of worker.published)
      expect(locationPreferences.unavailable).toBeFalsy();
  });
});
