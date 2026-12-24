// SPDX-License-Identifier: MPL-2.0

import { PlatformProxyService, proxyConfig } from "../../../src/platform/chromium/proxy-controller";
import { proxySession } from "./helpers";

const ENDPOINTS_KEY = "fuzevpnProxyEndpoints";
const EXCLUSIONS = [{ domain: "example.com", includeSubdomains: false }];

function browserFixture() {
  type Setting = chrome.types.ChromeSettingGetResult<chrome.proxy.ProxyConfig>;
  const underlying: Setting = {
    value: { mode: "system" },
    levelOfControl: "controllable_by_this_extension",
  };
  const state = { setting: structuredClone(underlying) };
  let stored: Record<string, unknown> = {};
  const readHistory = vi.fn(async () => structuredClone(stored));
  const set = vi.fn(async ({ value }: { value: chrome.proxy.ProxyConfig }) => {
    state.setting = { value, levelOfControl: "controlled_by_this_extension" };
  });
  vi.stubGlobal("chrome", {
    extension: { isAllowedIncognitoAccess: async () => false },
    permissions: { contains: async () => true },
    proxy: {
      settings: {
        get: async () => structuredClone(state.setting),
        set,
        clear: async () => {
          state.setting = structuredClone(underlying);
        },
      },
    },
    storage: {
      session: {
        get: readHistory,
        set: async (items: Record<string, unknown>) => {
          Object.assign(stored, structuredClone(items));
        },
      },
    },
  });
  return {
    state,
    set,
    readHistory,
    endpoints: () => stored[ENDPOINTS_KEY],
    // The owned proxy setting persists; session storage does not.
    restartBrowser() {
      stored = {};
    },
  };
}

describe("history of a session endpoint kept by the blocking route", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("releases the proxy during a stalled history lookup and ignores its late answer", async () => {
    vi.useFakeTimers();
    const f = browserFixture();
    const session = proxySession();
    await new PlatformProxyService().apply(session);
    const proxy = new PlatformProxyService();
    const previous = { host: "previous.example", port: 443 };
    let release!: () => void;
    const suspended = new Promise<void>((done) => {
      release = done;
    });
    f.readHistory.mockClear().mockImplementationOnce(async () => {
      await suspended;
      return { [ENDPOINTS_KEY]: [previous] };
    });
    const results = Promise.allSettled([
      proxy.wasUsedProxyChallenge(previous),
      proxy.wasUsedProxyChallenge(previous),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readHistory).toHaveBeenCalledOnce();
    const clearing = proxy.clear();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state.setting.levelOfControl).toBe("controllable_by_this_extension");
    await clearing;
    expect(await proxy.wasUsedProxyChallenge(session)).toBe(true);

    await vi.advanceTimersByTimeAsync(16_000);
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await proxy.wasUsedProxyChallenge(previous)).toBe(false);
    expect(f.endpoints()).toEqual([{ host: session.host, port: session.port }]);
  });

  it("finishes removal if its own history read stalls and permits a later save", async () => {
    vi.useFakeTimers();
    const f = browserFixture();
    const session = proxySession();
    const proxy = new PlatformProxyService();
    await proxy.apply(session);
    f.readHistory.mockImplementationOnce(() => new Promise(() => {}));
    const clearing = proxy.clear();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(f.state.setting.levelOfControl).toBe("controllable_by_this_extension");
    await clearing;
    await proxy.apply(proxySession("replacement-session", "frankfurt-02"));
    expect(f.set).toHaveBeenCalledTimes(2);
    expect(await new PlatformProxyService().wasUsedProxyChallenge(session)).toBe(true);
  });

  it("still recognizes the kept endpoint once a later worker replaced it", async () => {
    const browser = browserFixture();
    const session = proxySession();
    const replacement = proxySession("replacement-session", "frankfurt-02");
    await new PlatformProxyService().apply(session);
    expect(browser.endpoints()).toEqual([{ host: session.host, port: session.port }]);

    browser.restartBrowser();
    const restored = new PlatformProxyService();
    restored.configureExclusions(EXCLUSIONS);
    await restored.ensureBlockingConfiguration();
    expect(browser.state.setting.value).toEqual(proxyConfig(session, EXCLUSIONS));
    expect(await restored.wasUsedProxyChallenge(session)).toBe(true);

    // The worker is suspended; its successor connects to another node.
    const resumed = new PlatformProxyService();
    resumed.configureExclusions(EXCLUSIONS);
    await resumed.apply(replacement);
    expect(browser.state.setting.value).toEqual(proxyConfig(replacement, EXCLUSIONS));
    expect(await resumed.isConfiguredProxyChallenge(session)).toBe(false);
    expect(await resumed.wasUsedProxyChallenge(replacement)).toBe(true);

    // A request still in flight through the kept endpoint may answer 407 only now.
    expect(await resumed.wasUsedProxyChallenge(session)).toBe(true);
  });

  it("recognizes the kept endpoint in the worker that kept it", async () => {
    const browser = browserFixture();
    const session = proxySession();
    const replacement = proxySession("replacement-session", "frankfurt-02");
    await new PlatformProxyService().apply(session);

    browser.restartBrowser();
    const restored = new PlatformProxyService();
    restored.configureExclusions(EXCLUSIONS);
    await restored.ensureBlockingConfiguration();
    await restored.apply(replacement);

    expect(await restored.isConfiguredProxyChallenge(session)).toBe(false);
    expect(await restored.wasUsedProxyChallenge(session)).toBe(true);
  });

  it("recognizes the kept endpoint after a worker restart within one browser session", async () => {
    const browser = browserFixture();
    const session = proxySession();
    const replacement = proxySession("replacement-session", "frankfurt-02");
    await new PlatformProxyService().apply(session);

    const restored = new PlatformProxyService();
    restored.configureExclusions(EXCLUSIONS);
    await restored.ensureBlockingConfiguration();
    expect(browser.state.setting.value).toEqual(proxyConfig(session, EXCLUSIONS));

    const resumed = new PlatformProxyService();
    resumed.configureExclusions(EXCLUSIONS);
    await resumed.apply(replacement);

    expect(await resumed.isConfiguredProxyChallenge(session)).toBe(false);
    expect(await resumed.wasUsedProxyChallenge(session)).toBe(true);
  });

  it("still recognizes an already guarded endpoint of the previous browser session", async () => {
    const browser = browserFixture();
    const session = proxySession();
    const replacement = proxySession("replacement-session", "frankfurt-02");
    await new PlatformProxyService().apply(session);

    browser.restartBrowser();
    browser.set.mockClear();
    const restored = new PlatformProxyService();
    await restored.ensureBlockingConfiguration();
    // The inherited route already is a guarded one: it is kept without any write.
    expect(browser.set).not.toHaveBeenCalled();
    expect(browser.state.setting.value).toEqual(proxyConfig(session));
    await restored.apply(replacement);

    expect(await restored.isConfiguredProxyChallenge(session)).toBe(false);
    expect(await restored.wasUsedProxyChallenge(session)).toBe(true);
  });
});
