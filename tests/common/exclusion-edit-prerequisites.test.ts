// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import { SafetyError } from "../../src/core/background/network-safety";
import { SiteExclusionController } from "../../src/core/background/site-exclusion-controller";
import { AppController } from "../../src/core/background/state-machine";
import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../src/core/shared/config";
import type { SiteExclusion } from "../../src/core/shared/site-exclusions";
import {
  emptySiteExclusionRecord,
  InvalidSiteExclusionStorageError,
  type SiteExclusionRecord,
  type SiteExclusionStorage,
} from "../../src/core/storage/site-exclusion-storage";
import {
  PlatformNetworkSafetyService as ChromiumSafety,
  SAFETY_EXCLUSION_GUARD_ID,
} from "../../src/platform/chromium/network-safety";
import { PlatformProxyService as ChromiumProxy } from "../../src/platform/chromium/proxy-controller";
import { ProxyControlError } from "../../src/platform/contracts/proxy";
import { PlatformNetworkSafetyService as FirefoxSafety } from "../../src/platform/firefox/network-safety";
import { PlatformProxyService as FirefoxProxy } from "../../src/platform/firefox/proxy-controller";
import { exclusionRetry } from "../../src/ui/popup/exclusion-retry";
import { authenticatedState, createHarness, FakeProxy, FakeSafety, NOW } from "./helpers";

type Platform = "chromium" | "firefox";
/** What stands between the extension and the blocking route of an exclusion change. */
type Obstacle =
  "none" | "private windows" | "site access" | "foreign proxy" | "foreign WebRTC policy";

interface Setting {
  value: unknown;
  levelOfControl: string;
}

interface NativeRule {
  id: number;
}

interface RuleUpdate {
  removeRuleIds?: number[];
  addRules?: NativeRule[];
}

const ENTRY: SiteExclusion = { domain: "example.com", includeSubdomains: true };
const OURS = "controlled_by_this_extension";
const FREE = "controllable_by_this_extension";
const THEIRS = "controlled_by_other_extensions";

class Policies implements SiteExclusionStorage {
  record: SiteExclusionRecord = emptySiteExclusionRecord();
  writes = 0;

  async read() {
    return structuredClone(this.record);
  }

  async write(record: SiteExclusionRecord) {
    this.writes += 1;
    this.record = structuredClone(record);
  }
}

/** The journal of a change which began and could not finish. */
function interrupted(): SiteExclusionRecord {
  return {
    version: 1,
    saved: { revision: 1, enabled: true, entries: [ENTRY] },
    applied: { revision: 0, enabled: false, entries: [] },
    pending: true,
  };
}

/**
 * Native settings and rule stores under the real platform adapters. A setting which
 * another extension holds stays its own whatever this one asks for, as in a browser.
 */
function installNative(platform: Platform, obstacle: Obstacle) {
  const native = {
    // Chrome does not allow an extension in private windows by default; Firefox needs it.
    privateWindows: platform === "firefox" && obstacle !== "private windows",
    siteAccess: obstacle !== "site access",
    proxy: {
      value: {},
      levelOfControl: obstacle === "foreign proxy" ? THEIRS : FREE,
    } as Setting,
    privacy: {
      value: "default",
      levelOfControl: obstacle === "foreign WebRTC policy" ? THEIRS : FREE,
    } as Setting,
    prediction: { value: true, levelOfControl: FREE } as Setting,
    dynamic: [] as NativeRule[],
    session: [] as NativeRule[],
    sessionStore: {} as Record<string, unknown>,
    proxyWrites: 0,
  };
  const within = (setting: Setting) =>
    setting.levelOfControl === FREE || setting.levelOfControl === OURS;
  const update = (rules: NativeRule[], { removeRuleIds = [], addRules = [] }: RuleUpdate) => [
    ...rules.filter((rule) => !removeRuleIds.includes(rule.id)),
    ...structuredClone(addRules),
  ];
  const setting = (key: "privacy" | "prediction", underlying: unknown) => ({
    get: async () => structuredClone(native[key]),
    set: async ({ value }: { value: unknown }) => {
      if (within(native[key])) native[key] = { value, levelOfControl: OURS };
    },
    clear: async () => {
      if (native[key].levelOfControl === OURS)
        native[key] = { value: underlying, levelOfControl: FREE };
    },
  });
  vi.stubGlobal(platform === "chromium" ? "chrome" : "browser", {
    runtime: {
      id:
        platform === "chromium"
          ? "abcdefghijklmnopabcdefghijklmnop"
          : "fuzevpn-firefox@vpn1euro.com",
      getURL: () => "moz-extension://bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/",
    },
    extension: { isAllowedIncognitoAccess: async () => native.privateWindows },
    permissions: { contains: async () => native.siteAccess },
    storage: {
      session: {
        get: async () => structuredClone(native.sessionStore),
        set: async (value: Record<string, unknown>) => {
          Object.assign(native.sessionStore, structuredClone(value));
        },
      },
    },
    proxy: {
      settings: {
        get: async () => structuredClone(native.proxy),
        set: async ({ value }: { value: unknown }) => {
          // Firefox refuses the write itself without its private-window permission.
          if (platform === "firefox" && !native.privateWindows)
            throw new Error("proxy.settings requires private browsing permission.");
          if (!within(native.proxy)) return;
          native.proxyWrites += 1;
          native.proxy = { value: structuredClone(value), levelOfControl: OURS };
        },
        clear: async () => {
          if (native.proxy.levelOfControl === OURS)
            native.proxy = { value: {}, levelOfControl: FREE };
        },
      },
    },
    declarativeNetRequest: {
      isRegexSupported: async () => ({ isSupported: true }),
      getDynamicRules: async () => structuredClone(native.dynamic),
      getSessionRules: async () => structuredClone(native.session),
      updateDynamicRules: async (options: RuleUpdate) => {
        native.dynamic = update(native.dynamic, options);
      },
      updateSessionRules: async (options: RuleUpdate) => {
        native.session = update(native.session, options);
      },
    },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: setting("privacy", "default"),
        networkPredictionEnabled: setting("prediction", true),
      },
    },
  });
  return native;
}

function realHarness(platform: Platform, obstacle: Obstacle, record?: SiteExclusionRecord) {
  const native = installNative(platform, obstacle);
  const policies = new Policies();
  if (record) policies.record = record;
  const h = createHarness({ persisted: authenticatedState() });
  const worker = () => {
    const proxy = platform === "chromium" ? new ChromiumProxy() : new FirefoxProxy();
    const safety = platform === "chromium" ? new ChromiumSafety() : new FirefoxSafety();
    const controller = new AppController({
      api: h.api,
      storage: h.storage,
      identity: h.identity,
      alarms: h.alarms,
      securityStorage: h.securityStorage,
      proxy,
      safety,
      siteExclusionStorage: policies,
      now: () => NOW,
      onStateChanged: (snapshot) => h.snapshots.push(snapshot),
    });
    return { proxy, safety, controller };
  };
  return { ...h, native, policies, ...worker(), restart: () => worker().controller };
}

/** Nothing of this extension is left in the browser. */
function expectReleased(h: ReturnType<typeof realHarness>) {
  expect(h.native.dynamic).toEqual([]);
  expect(h.native.session).toEqual([]);
  expect(h.native.proxy.levelOfControl).not.toBe(OURS);
  expect(h.native.privacy.levelOfControl).not.toBe(OURS);
  expect(h.native.prediction.levelOfControl).not.toBe(OURS);
}

describe("an exclusion change where the blocking route cannot be written", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["firefox", "privacy", "webrtc_control_unavailable"],
    ["chromium", "privacy", "webrtc_control_unavailable"],
    ["firefox", "prediction", "traffic_guard_failed"],
  ] as const)(
    "refuses a pre-existing %s %s conflict before journaling",
    async (platform, key, code) => {
      const h = realHarness(platform, "none");
      h.native[key].levelOfControl = THEIRS;
      await h.controller.initialize();
      expectReleased(h);
      const before = structuredClone(h.native);
      const arm = vi.spyOn(h.safety, "setExclusionGuard");

      await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
        code,
      });

      expect(arm).not.toHaveBeenCalled();
      expect(h.policies.writes).toBe(0);
      expect(h.native).toEqual(before);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "disconnected",
        protectionRequested: false,
        blockingScope: "none",
        siteExclusions: { pending: false, error: false },
      });
    },
  );

  it.each(["firefox", "chromium"] as const)(
    "keeps the guard if %s loses WebRTC after staging",
    async (platform) => {
      const h = realHarness(platform, "none");
      await h.controller.initialize();
      const write = h.policies.write.bind(h.policies);
      vi.spyOn(h.policies, "write").mockImplementationOnce(async (record) => {
        await write(record);
        h.native.privacy.levelOfControl = THEIRS;
      });
      await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
        code: "webrtc_control_unavailable",
      });
      expect(h.policies.record.pending).toBe(true);
      expect(h.native.dynamic.some((rule) => rule.id === SAFETY_EXCLUSION_GUARD_ID)).toBe(true);
      expect(await h.controller.disconnect()).toMatchObject({ ok: true });
      expectReleased(h);
    },
  );

  const refused: { platform: Platform; obstacle: Obstacle; level: ProxyControlError["level"] }[] = [
    { platform: "firefox", obstacle: "private windows", level: "private_browsing_required" },
    { platform: "firefox", obstacle: "site access", level: "host_permissions_required" },
    { platform: "firefox", obstacle: "foreign proxy", level: THEIRS },
    { platform: "chromium", obstacle: "foreign proxy", level: THEIRS },
  ];

  for (const { platform, obstacle, level } of refused) {
    it(`${platform}, ${obstacle}: is refused before a journal or a guard exists`, async () => {
      const h = realHarness(platform, obstacle);
      await h.controller.initialize();

      await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
        name: "ProxyControlError",
        level,
      });

      expect(h.policies.writes).toBe(0);
      expect(h.policies.record).toEqual(emptySiteExclusionRecord());
      expect(h.native.proxyWrites).toBe(0);
      expectReleased(h);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "disconnected",
        protected: false,
        trafficBlocked: false,
        siteExclusions: { pending: false, error: false, saved: { revision: 0, entries: [] } },
      });
    });
  }

  it("still applies the change once the permission is granted", async () => {
    const h = realHarness("firefox", "private windows");
    await h.controller.initialize();
    await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
      level: "private_browsing_required",
    });

    h.native.privateWindows = true;
    await h.controller.updateSiteExclusions(0, true, [ENTRY]);

    expect(h.policies.record).toMatchObject({
      pending: false,
      saved: { revision: 1, enabled: true, entries: [ENTRY] },
      applied: { revision: 1, enabled: true, entries: [ENTRY] },
    });
    // Nothing was requested: the guards of the transaction are gone with it.
    expectReleased(h);
  });
});

describe("restarting a disconnected exclusion edit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function expectDisconnected(h: ReturnType<typeof realHarness>, next: AppController) {
    await next.initialize();
    await next.startupConnectionSettled();
    expect(next.getSnapshot()).toMatchObject({
      status: "disconnected",
      autoConnect: false,
      protectionRequested: false,
      protected: false,
      siteExclusions: { pending: false, error: false, applied: { entries: [ENTRY] } },
    });
    expect(h.securityStorage.temporaryGuard).toBe(false);
    expect(h.api.proofs).toHaveLength(0);
    expectReleased(h);
  }

  it.each(["firefox", "chromium"] as const)(
    "keeps the original intent after %s loses and regains WebRTC control",
    async (platform) => {
      const h = realHarness(platform, "none");
      await h.controller.initialize();
      const write = h.policies.write.bind(h.policies);
      vi.spyOn(h.policies, "write").mockImplementationOnce(async (record) => {
        expect(h.securityStorage.temporaryGuard).toBe(true);
        await write(record);
        h.native.privacy.levelOfControl = THEIRS;
      });
      await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
        code: "webrtc_control_unavailable",
      });
      const next = h.restart();
      await next.initialize();
      expect(h.policies.record.pending).toBe(true);
      expect(h.securityStorage.state?.protectionRequested).toBe(false);
      expect(h.securityStorage.temporaryGuard).toBe(true);
      expect(h.api.proofs).toHaveLength(0);
      h.native.privacy.levelOfControl = FREE;
      await expectDisconnected(h, next);
      await expectDisconnected(h, h.restart());
    },
  );

  it.each(["firefox", "chromium"] as const)(
    "finishes the %s release after a restart between policy commit and proxy release",
    async (platform) => {
      const h = realHarness(platform, "none");
      await h.controller.initialize();
      const clearing = vi.spyOn(h.proxy, "clear").mockReturnValueOnce(new Promise<void>(() => {}));
      void h.controller.updateSiteExclusions(0, true, [ENTRY]);
      await vi.waitFor(() => expect(clearing).toHaveBeenCalledOnce());
      expect(h.policies.record).toMatchObject({
        pending: false,
        saved: { revision: 1, entries: [ENTRY] },
      });
      expect(h.securityStorage.temporaryGuard).toBe(true);
      expect(h.native.dynamic.length).toBeGreaterThan(0);
      await expectDisconnected(h, h.restart());
      await expectDisconnected(h, h.restart());
    },
  );

  it("marks a recovery begun from a legacy journal before installing its guard", async () => {
    const h = realHarness("firefox", "foreign WebRTC policy", interrupted());
    await h.controller.initialize();
    expect(h.policies.record.pending).toBe(true);
    expect(h.securityStorage.temporaryGuard).toBe(true);
    expect(h.securityStorage.state?.protectionRequested).toBe(false);
    h.native.privacy.levelOfControl = FREE;
    await expectDisconnected(h, h.restart());
  });

  it("does not infer a connection if the temporary marker cannot be read at first", async () => {
    const h = realHarness("firefox", "none");
    await h.controller.initialize();
    const clearing = vi.spyOn(h.proxy, "clear").mockReturnValueOnce(new Promise<void>(() => {}));
    void h.controller.updateSiteExclusions(0, true, [ENTRY]);
    await vi.waitFor(() => expect(clearing).toHaveBeenCalledOnce());
    vi.spyOn(h.securityStorage, "readTemporaryGuard").mockRejectedValueOnce(
      new Error("unavailable"),
    );
    const next = h.restart();
    await next.initialize();
    expect(next.getSnapshot().error).toBe("storage_unavailable");
    expect(h.api.proofs).toHaveLength(0);
    expect(h.securityStorage.state?.protectionRequested).toBe(false);
    expect(h.securityStorage.temporaryGuard).toBe(true);
    await expectDisconnected(h, next);
  });

  it("refuses to stage when the origin of the temporary guard cannot be recorded", async () => {
    const h = realHarness("chromium", "none");
    await h.controller.initialize();
    vi.spyOn(h.securityStorage, "writeTemporaryGuard").mockRejectedValueOnce(new Error("quota"));
    await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    expect(h.policies.writes).toBe(0);
    expectReleased(h);
    await h.controller.updateSiteExclusions(0, true, [ENTRY]);
    await expectDisconnected(h, h.restart());
  });

  it("writes a fresh marker if the previous clear was not confirmed", async () => {
    const h = realHarness("firefox", "none");
    await h.controller.initialize();
    const write = h.securityStorage.writeTemporaryGuard.bind(h.securityStorage);
    const marker = vi
      .spyOn(h.securityStorage, "writeTemporaryGuard")
      .mockImplementation(async (armed) => {
        await write(armed);
        if (!armed) throw new Error("verification failed");
      });
    await h.controller.updateSiteExclusions(0, true, [ENTRY]);
    expect(h.securityStorage.temporaryGuard).toBe(false);
    await h.controller.updateSiteExclusions(1, true, [{ ...ENTRY, includeSubdomains: false }]);
    expect(marker.mock.calls).toEqual([[true], [false], [true], [false]]);
    expectReleased(h);
  });
});

describe("standing allowance and WebRTC at worker startup", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["firefox", "chromium"] as const)(
    "closes %s before identity lookup when required WebRTC control was lost",
    async (platform) => {
      const h = realHarness(platform, "none");
      expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: true });
      expect(h.controller.getSnapshot().securityPreferences.webRtcProtectionEnabled).toBe(true);
      expect(h.native.session.some((r) => r.id === 2001)).toBe(true);
      h.native.privacy = { value: "default", levelOfControl: THEIRS };
      const next = h.restart();
      let release!: (value: string) => void;
      const hold = new Promise<string>((resolve) => {
        release = resolve;
      });
      const read = vi.spyOn(h.identity, "getDeviceId").mockReturnValueOnce(hold);
      const restore = next.initialize();
      try {
        await vi.waitFor(() => expect(read).toHaveBeenCalled());
        expect(h.native.session.some((r) => r.id === 2001)).toBe(false);
      } finally {
        release("browser-device-1");
        await restore;
      }
      expect(next.getSnapshot().protected).toBe(false);
      expect(h.native.session.some((r) => r.id === 2001)).toBe(false);
    },
  );
});

describe("Disconnect after an exclusion change which could not finish", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stuck: { platform: Platform; obstacle: Obstacle }[] = [
    { platform: "firefox", obstacle: "private windows" },
    { platform: "firefox", obstacle: "site access" },
    { platform: "firefox", obstacle: "foreign proxy" },
    { platform: "chromium", obstacle: "foreign proxy" },
    { platform: "firefox", obstacle: "foreign WebRTC policy" },
    { platform: "chromium", obstacle: "foreign WebRTC policy" },
  ];

  /**
   * What an earlier version left, or a permission withdrawn mid-change: the journal is
   * pending, and the worker which starts arms the request guard and stops there.
   */
  async function startStuck(platform: Platform, obstacle: Obstacle) {
    const h = realHarness(platform, obstacle, interrupted());
    await h.controller.initialize();
    expect(h.native.dynamic.some(({ id }) => id === SAFETY_EXCLUSION_GUARD_ID)).toBe(true);
    expect(h.policies.record.pending).toBe(true);
    const state = h.controller.getSnapshot();
    expect(state.status).toBe("error");
    // What the popup offers its Disconnect for.
    expect(state.trafficBlocked || state.blockingScope === "unverified").toBe(true);
    return h;
  }

  for (const { platform, obstacle } of stuck) {
    it(`${platform}, ${obstacle}: releases the guard and restores the last policy`, async () => {
      const h = await startStuck(platform, obstacle);

      expect(await h.controller.disconnect()).toMatchObject({ ok: true });

      expect(h.policies.record).toEqual({
        version: 1,
        saved: { revision: 1, enabled: false, entries: [] },
        applied: { revision: 1, enabled: false, entries: [] },
        pending: false,
      });
      expectReleased(h);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "disconnected",
        protected: false,
        protectionRequested: false,
        trafficBlocked: false,
        error: null,
        siteExclusions: { pending: false, error: false },
      });
    });
  }

  it("Logout releases it as Disconnect does", async () => {
    const h = await startStuck("firefox", "private windows");

    expect(await h.controller.logout()).toMatchObject({ ok: true });

    expect(h.policies.record.pending).toBe(false);
    expectReleased(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "logged_out",
      trafficBlocked: false,
      siteExclusions: { pending: false, error: false },
    });
  });

  it("releases the guards of a change which the WebRTC policy interrupted", async () => {
    let record: SiteExclusionRecord = emptySiteExclusionRecord();
    const h = createHarness({
      persisted: authenticatedState(),
      siteExclusionStorage: {
        async read() {
          return structuredClone(record);
        },
        async write(next) {
          record = structuredClone(next);
        },
      },
    });
    await h.controller.initialize();
    const applyWebRtc = h.safety.setWebRtc.bind(h.safety);
    vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
      if (enabled) throw new SafetyError("webrtc_control_unavailable");
      await applyWebRtc(enabled);
    });
    // The proxy can be written here: the change begins, arms its guards and stops.
    await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
      code: "webrtc_control_unavailable",
    });
    expect(record.pending).toBe(true);
    expect(h.proxy.blockingRoute).toBe(true);
    expect(h.safety.status.trafficBlocked).toBe(true);

    expect(await h.controller.disconnect()).toMatchObject({ ok: true });

    expect(record).toMatchObject({ pending: false, saved: { revision: 1, entries: [] } });
    expect(h.proxy.blockingRoute).toBe(false);
    expect(h.safety.exclusionGuard).toBeNull();
    expect(h.safety.status).toMatchObject({ trafficBlocked: false, filterActive: false });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      trafficBlocked: false,
      siteExclusions: { pending: false, error: false },
    });
  });
});

describe("the release of an exclusion journal without a blocking route", () => {
  function pending() {
    const storage = new Policies();
    storage.record = interrupted();
    return storage;
  }

  it("needs no route when none of this extension is left", async () => {
    const storage = pending();
    const proxy = new FakeProxy();
    proxy.level = THEIRS;
    const safety = new FakeSafety();
    const controller = new SiteExclusionController(storage, proxy, safety);
    await controller.initialize();

    await controller.rollback();

    expect(storage.record).toMatchObject({ pending: false, saved: { revision: 1, entries: [] } });
    expect(controller.getState()).toMatchObject({ pending: false, error: false });
    expect(safety.exclusionGuard).toBeNull();
    expect(proxy.blockingRoute).toBe(false);
  });

  it("keeps the journal pending when the request guard itself cannot be armed", async () => {
    const storage = pending();
    const proxy = new FakeProxy();
    proxy.level = THEIRS;
    class RefusingSafety extends FakeSafety {
      override async setExclusionGuard(entries: SiteExclusion[] | null): Promise<void> {
        if (entries !== null) throw new SafetyError("traffic_guard_failed");
        await super.setExclusionGuard(entries);
      }
    }
    const controller = new SiteExclusionController(storage, proxy, new RefusingSafety());
    await controller.initialize();

    await expect(controller.rollback()).rejects.toMatchObject({ code: "traffic_guard_failed" });

    expect(storage.record.pending).toBe(true);
    expect(controller.getState()).toMatchObject({ pending: true, error: true });
  });

  it("keeps the guard while a route of this extension carries an unverified policy", async () => {
    const storage = pending();
    const proxy = new FakeProxy();
    // A route of ours which is not the verified blocking one, and cannot be made so.
    proxy.level = OURS;
    vi.spyOn(proxy, "ensureBlockingConfiguration").mockRejectedValue(
      new ProxyControlError("configuration_rejected"),
    );
    const safety = new FakeSafety();
    const controller = new SiteExclusionController(storage, proxy, safety);
    await controller.initialize();

    await expect(controller.rollback()).rejects.toMatchObject({ level: "configuration_rejected" });

    expect(storage.record.pending).toBe(true);
    expect(controller.getState()).toMatchObject({ pending: true, error: true });
    expect(safety.exclusionGuard).toEqual([]);
  });

  it("keeps the guard when the control of the proxy cannot be read", async () => {
    const storage = pending();
    const proxy = new FakeProxy();
    proxy.level = THEIRS;
    const controller = new SiteExclusionController(storage, proxy, new FakeSafety());
    await controller.initialize();
    vi.spyOn(proxy, "getControlLevel").mockRejectedValue(new Error("settings unavailable"));

    await expect(controller.rollback()).rejects.toThrow();

    expect(storage.record.pending).toBe(true);
    expect(controller.getState()).toMatchObject({ pending: true, error: true });
  });

  it("keeps the journal pending when the allowance cannot be withdrawn", async () => {
    const storage = pending();
    const proxy = new FakeProxy();
    proxy.level = THEIRS;
    class OpenSafety extends FakeSafety {
      override async suspend(): Promise<void> {
        throw new SafetyError("traffic_guard_failed");
      }
    }
    const controller = new SiteExclusionController(storage, proxy, new OpenSafety());
    await controller.initialize();

    await expect(controller.rollback()).rejects.toMatchObject({ code: "traffic_guard_failed" });

    expect(storage.record.pending).toBe(true);
    expect(controller.getState()).toMatchObject({ pending: true, error: true });
  });

  it("replaces an unreadable record under the request guard alone", async () => {
    let corrupt = true;
    let record = emptySiteExclusionRecord();
    const storage: SiteExclusionStorage = {
      async read() {
        if (corrupt) throw new InvalidSiteExclusionStorageError();
        return structuredClone(record);
      },
      async write(next) {
        record = structuredClone(next);
      },
      async recoverForDisconnect() {
        corrupt = false;
        record = { ...emptySiteExclusionRecord(), recoveryNotice: "preferences_reset" };
        return structuredClone(record);
      },
    };
    const proxy = new FakeProxy();
    proxy.level = THEIRS;
    const safety = new FakeSafety();
    const controller = new SiteExclusionController(storage, proxy, safety);
    await expect(controller.initialize()).rejects.toThrow("invalid_site_exclusion_storage");

    await controller.rollback();

    expect(controller.getState()).toMatchObject({
      pending: false,
      error: false,
      recoveryNotice: "preferences_reset",
    });
    expect(safety.exclusionGuard).toBeNull();
    expect(proxy.blockingRoute).toBe(false);
  });
});

describe("a change which leaves no exclusion in force, while nothing is requested", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** The policy which another account left in the profile. */
  function inherited(): SiteExclusionRecord {
    const policy = { revision: 3, enabled: true, entries: [ENTRY] };
    return { version: 1, saved: policy, applied: structuredClone(policy), pending: false };
  }

  // Whatever its transaction could not obtain: a route, or the WebRTC policy.
  const unrouted: { platform: Platform; obstacle: Obstacle }[] = [
    { platform: "firefox", obstacle: "private windows" },
    { platform: "firefox", obstacle: "site access" },
    { platform: "firefox", obstacle: "foreign proxy" },
    { platform: "chromium", obstacle: "foreign proxy" },
    { platform: "firefox", obstacle: "foreign WebRTC policy" },
    { platform: "chromium", obstacle: "foreign WebRTC policy" },
  ];

  for (const { platform, obstacle } of unrouted) {
    // The reset of an account switch asks exactly this: the account which signs in
    // must not keep the destinations which the previous one sent outside the VPN.
    it(`${platform}, ${obstacle}: is written as it is, and arms nothing`, async () => {
      const h = realHarness(platform, obstacle, inherited());
      await h.controller.initialize();

      await h.controller.updateSiteExclusions(3, false, []);

      const none = { revision: 4, enabled: false, entries: [] };
      expect(h.policies.record).toEqual({ version: 1, saved: none, applied: none, pending: false });
      expect(h.native.proxyWrites).toBe(0);
      expectReleased(h);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "disconnected",
        trafficBlocked: false,
        siteExclusions: { pending: false, error: false, saved: none, applied: none },
      });
    });
  }

  const ordinary: { platform: Platform; privateWindows: boolean }[] = [
    { platform: "chromium", privateWindows: false },
    { platform: "chromium", privateWindows: true },
    { platform: "firefox", privateWindows: true },
  ];

  for (const { platform, privateWindows } of ordinary) {
    const windows = privateWindows ? "allowed in private windows" : "regular windows only";
    it(`${platform}, ${windows}: needs no transaction where nothing stands in its way`, async () => {
      const h = realHarness(platform, "none", inherited());
      h.native.privateWindows = privateWindows;
      await h.controller.initialize();
      const published = h.snapshots.length;

      await h.controller.updateSiteExclusions(3, false, []);

      expect(h.policies.writes).toBe(1);
      expect(h.native.proxyWrites).toBe(0);
      expectReleased(h);
      // Browsing was not cut for the time of a transaction either.
      for (const snapshot of h.snapshots.slice(published)) {
        expect(snapshot.trafficBlocked).toBe(false);
        expect(snapshot.siteExclusions.pending).toBe(false);
      }
      expect(h.policies.record).toMatchObject({
        pending: false,
        saved: { revision: 4, enabled: false, entries: [] },
      });
    });
  }

  it("keeps a list which is only turned off", async () => {
    const h = realHarness("firefox", "private windows", inherited());
    await h.controller.initialize();

    await h.controller.updateSiteExclusions(3, false, [ENTRY]);

    expect(h.policies.record).toMatchObject({
      pending: false,
      saved: { revision: 4, enabled: false, entries: [ENTRY] },
      applied: { revision: 4, enabled: false, entries: [ENTRY] },
    });
    expectReleased(h);
  });

  it("still refuses a change of another revision, and one which keeps an exclusion", async () => {
    const h = realHarness("chromium", "foreign proxy", inherited());
    await h.controller.initialize();

    await expect(h.controller.updateSiteExclusions(2, false, [])).rejects.toThrow(
      "site_exclusion_revision_conflict",
    );
    const other: SiteExclusion = { domain: "example.org", includeSubdomains: false };
    await expect(h.controller.updateSiteExclusions(3, true, [other])).rejects.toMatchObject({
      level: THEIRS,
    });

    expect(h.policies.writes).toBe(0);
    expect(h.policies.record).toEqual(inherited());
    expectReleased(h);
  });

  it("is refused while protection is requested: a route may still carry the old list", async () => {
    const policies = new Policies();
    policies.record = inherited();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();
    // The kill switch holds its blocking route after a refused connection.
    h.api.createError = new ApiError("device_limit", 409);
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot().protectionRequested).toBe(true);
    const writes = policies.writes;
    h.proxy.level = THEIRS;

    await expect(h.controller.updateSiteExclusions(3, false, [])).rejects.toMatchObject({
      level: THEIRS,
    });

    expect(policies.writes).toBe(writes);
    expect(policies.record).toEqual(inherited());
  });

  it("needs no transaction where its route could be written either", async () => {
    const policies = new Policies();
    policies.record = inherited();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();
    const events = h.safety.events.length;

    await h.controller.updateSiteExclusions(3, false, []);

    // One write, no journal before it, and no guard armed to be released again.
    expect(policies.writes).toBe(1);
    expect(h.safety.events.slice(events)).not.toContain("block");
    expect(h.proxy.ensureBlockingCalls).toBe(0);
    expect(policies.record).toMatchObject({ pending: false, saved: { revision: 4, entries: [] } });
  });

  it("is written as it is when the last entry of the list is removed", async () => {
    const policies = new Policies();
    policies.record = inherited();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();

    await h.controller.updateSiteExclusions(3, true, []);

    expect(policies.writes).toBe(1);
    expect(h.proxy.ensureBlockingCalls).toBe(0);
    const none = { revision: 4, enabled: true, entries: [] };
    expect(policies.record).toEqual({ version: 1, saved: none, applied: none, pending: false });
  });

  it("is left to the transaction when a route of this extension cannot be cleared", async () => {
    const policies = new Policies();
    policies.record = inherited();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();
    const events = h.safety.events.length;
    vi.spyOn(h.proxy, "clear").mockRejectedValueOnce(
      new ProxyControlError("configuration_rejected"),
    );

    await h.controller.updateSiteExclusions(3, false, []);

    // Its route can be written here: the transaction ran, under its guard, and committed.
    expect(h.safety.events.slice(events)).toContain("block");
    expect(h.proxy.ensureBlockingCalls).toBeGreaterThan(0);
    expect(policies.record).toMatchObject({ pending: false, saved: { revision: 4, entries: [] } });
  });

  it("is left to the transaction while protection is requested", async () => {
    const policies = new Policies();
    policies.record = inherited();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();
    // The kill switch holds its blocking route, which carries the list, after a refusal.
    h.api.createError = new ApiError("device_limit", 409);
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(h.proxy.activeExclusions).toEqual([ENTRY]);
    const writes = policies.writes;
    const clears = h.proxy.clearCalls;

    await h.controller.updateSiteExclusions(3, false, []);

    // The journal, its confirmation, then its commit: the route was narrowed under the
    // guard, and kept.
    expect(policies.writes).toBe(writes + 3);
    expect(h.proxy.clearCalls).toBe(clears);
    expect(h.proxy.blockingRoute).toBe(true);
    expect(h.proxy.activeExclusions).toEqual([]);
    expect(policies.record).toMatchObject({ pending: false, saved: { revision: 4, entries: [] } });
    expect(h.controller.getSnapshot()).toMatchObject({ protectionRequested: true });
  });

  it("is left to the transaction when something of this extension cannot be released", async () => {
    const policies = new Policies();
    policies.record = inherited();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();
    h.proxy.level = THEIRS;
    vi.spyOn(h.safety, "release").mockRejectedValue(new SafetyError("traffic_guard_failed"));

    // Its transaction cannot write its route here: the change is refused with that cause.
    await expect(h.controller.updateSiteExclusions(3, false, [])).rejects.toMatchObject({
      level: THEIRS,
    });

    expect(policies.writes).toBe(0);
    expect(policies.record).toEqual(inherited());
  });

  it("releases nothing for a guard which a start-up could not close", async () => {
    const policies = new Policies();
    policies.record = inherited();
    class OpenSafety extends FakeSafety {
      override async suspend(): Promise<void> {
        throw new SafetyError("traffic_guard_failed");
      }
    }
    const safety = new OpenSafety();
    const h = createHarness({
      persisted: authenticatedState(),
      siteExclusionStorage: policies,
      safety,
    });
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "error",
      error: "traffic_guard_failed",
      protectionRequested: false,
    });
    const clears = h.proxy.clearCalls;

    await expect(h.controller.updateSiteExclusions(3, false, [])).rejects.toThrow();

    // Not written as it is: the change went to its transaction, which stopped.
    expect(safety.events).not.toContain("release");
    expect(h.proxy.clearCalls).toBe(clears);
    expect(policies.record).toMatchObject({ pending: true, applied: { revision: 3 } });
  });
});

describe("what a change may be committed without its transaction", () => {
  const settled = (): SiteExclusionRecord => ({
    version: 1,
    saved: { revision: 3, enabled: true, entries: [ENTRY] },
    applied: { revision: 3, enabled: true, entries: [ENTRY] },
    pending: false,
  });

  function controllerOn(record: SiteExclusionRecord, proxy = new FakeProxy()) {
    const storage = new Policies();
    storage.record = record;
    const controller = new SiteExclusionController(storage, proxy, new FakeSafety());
    return { storage, proxy, controller };
  }

  it("is a settled policy emptied or turned off, at its revision", async () => {
    const { controller, storage } = controllerOn(settled());
    await controller.initialize();

    expect(controller.canWithdraw(3, false, [])).toBe(true);
    expect(controller.canWithdraw(3, false, [ENTRY])).toBe(true);
    expect(controller.canWithdraw(3, true, [])).toBe(true);
    // One which keeps an exclusion in force is its transaction's.
    expect(controller.canWithdraw(3, true, [ENTRY])).toBe(false);
    expect(await controller.withdraw(3, true, [ENTRY])).toBe(false);
    expect(() => controller.canWithdraw(2, false, [])).toThrow("site_exclusion_revision_conflict");
    expect(() => controller.canWithdraw(3, false, [{ ...ENTRY, domain: "localhost" }])).toThrow(
      "invalid_site_exclusions",
    );
    expect(storage.writes).toBe(0);
  });

  it("is never a pending change", async () => {
    const { controller, storage } = controllerOn(interrupted());
    await controller.initialize();

    expect(controller.canWithdraw(1, false, [])).toBe(false);
    expect(await controller.withdraw(1, false, [])).toBe(false);
    expect(storage.writes).toBe(0);
    expect(storage.record.pending).toBe(true);
  });

  it("is never a policy whose last application failed", async () => {
    const proxy = new FakeProxy();
    const { controller, storage } = controllerOn(settled(), proxy);
    await controller.initialize();
    // Applied again where its route cannot be written: committed, and in error.
    proxy.level = THEIRS;
    await expect(controller.apply()).rejects.toThrow();
    expect(controller.getState()).toMatchObject({ pending: false, error: true });

    expect(controller.canWithdraw(3, false, [])).toBe(false);
    expect(await controller.withdraw(3, false, [])).toBe(false);
    expect(storage.writes).toBe(0);
  });

  it("leaves memory as it was when its write fails", async () => {
    const { controller, storage } = controllerOn(settled());
    await controller.initialize();
    vi.spyOn(storage, "write").mockRejectedValueOnce(new Error("write failed"));

    await expect(controller.withdraw(3, false, [])).rejects.toThrow("write failed");

    expect(controller.getState()).toMatchObject({
      pending: false,
      error: false,
      saved: { revision: 3, enabled: true, entries: [ENTRY] },
    });
    // The same change, sent again, is committed.
    expect(await controller.withdraw(3, false, [])).toBe(true);
    expect(controller.getState()).toMatchObject({ saved: { revision: 4, entries: [] } });
  });

  it("goes on with what storage holds when its write lands but cannot be verified", async () => {
    const { controller, storage } = controllerOn(settled());
    await controller.initialize();
    const write = storage.write.bind(storage);
    vi.spyOn(storage, "write").mockImplementationOnce(async (record) => {
      await write(record);
      throw new Error("site_exclusion_storage_unverified");
    });

    await expect(controller.withdraw(3, false, [])).rejects.toThrow(
      "site_exclusion_storage_unverified",
    );

    // The change is reported as failed, and is in force: memory says so as storage does.
    expect(storage.record.saved).toMatchObject({ revision: 4, entries: [] });
    expect(controller.getState()).toMatchObject({
      pending: false,
      error: false,
      saved: { revision: 4, enabled: false, entries: [] },
      applied: { revision: 4, enabled: false, entries: [] },
    });
  });

  it("is unreadable, as at any start, when storage cannot be read after a failed write", async () => {
    const { controller, storage } = controllerOn(settled());
    await controller.initialize();
    vi.spyOn(storage, "write").mockRejectedValueOnce(new Error("write failed"));
    vi.spyOn(storage, "read").mockRejectedValueOnce(new Error("read failed"));

    await expect(controller.withdraw(3, false, [])).rejects.toThrow("write failed");

    expect(controller.getState()).toMatchObject({ pending: true, error: true });
  });
});

describe("Retry on a settled exclusion policy", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("arms nothing where the route cannot be written", async () => {
    const policy = { revision: 1, enabled: true, entries: [ENTRY] };
    const settled: SiteExclusionRecord = {
      version: 1,
      saved: policy,
      applied: structuredClone(policy),
      pending: false,
    };
    const h = realHarness("firefox", "private windows", structuredClone(settled));
    await h.controller.initialize();

    await h.controller.retrySiteExclusions();

    expect(h.policies.writes).toBe(0);
    expect(h.policies.record).toEqual(settled);
    expectReleased(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      trafficBlocked: false,
      siteExclusions: { pending: false, error: false },
    });
  });

  it("still resumes an interrupted change", async () => {
    const policies = new Policies();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();
    const setWebRtc = vi
      .spyOn(h.safety, "setWebRtc")
      .mockRejectedValueOnce(new SafetyError("webrtc_control_unavailable"));
    await expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toMatchObject({
      code: "webrtc_control_unavailable",
    });
    expect(policies.record.pending).toBe(true);
    setWebRtc.mockRestore();

    await h.controller.retrySiteExclusions();

    expect(policies.record).toMatchObject({
      pending: false,
      applied: { revision: 1, enabled: true, entries: [ENTRY] },
    });
    expect(h.controller.getSnapshot().siteExclusions).toMatchObject({
      pending: false,
      error: false,
    });
  });
});

describe("exclusion preflight deadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["firefox", "privacy"],
    ["chromium", "privacy"],
    ["firefox", "prediction"],
    ["firefox", "proxy"],
    ["chromium", "proxy"],
    ["firefox", "rules"],
    ["chromium", "rules"],
  ] as const)("releases Disconnect after a silent %s %s check", async (platform, check) => {
    const h = realHarness(platform, "none");
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: true });
    vi.useFakeTimers();
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pause = () => {
      started();
      return held;
    };
    if (check === "proxy") vi.spyOn(h.proxy, "assertControllable").mockImplementationOnce(pause);
    if (check === "privacy" || check === "prediction") {
      const setting: { get(details: { incognito?: boolean }): Promise<unknown> } =
        check === "prediction"
          ? browser.privacy.network.networkPredictionEnabled
          : (platform === "chromium" ? chrome : browser).privacy.network.webRTCIPHandlingPolicy;
      vi.spyOn(setting, "get").mockImplementationOnce(async () => {
        const answer = structuredClone(h.native[check]);
        await pause();
        return answer;
      });
    }
    if (check === "rules") vi.spyOn(h.safety, "validateExclusions").mockImplementationOnce(pause);
    const refused = expect(h.controller.updateSiteExclusions(0, true, [ENTRY])).rejects.toThrow(
      "native_read_timeout",
    );
    await waiting;
    const stop = h.controller.disconnect();
    await vi.advanceTimersByTimeAsync(STARTUP_PREFLIGHT_TIMEOUT_MS);
    await refused;
    expect(await stop).toMatchObject({ ok: true });
    expect(h.policies.writes).toBe(0);
    expectReleased(h);

    // A late positive answer cannot open a transaction behind the completed stop.
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.policies.writes).toBe(0);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      siteExclusions: { pending: false, error: false, saved: { revision: 0 } },
    });
    expectReleased(h);
    await h.controller.updateSiteExclusions(0, true, [ENTRY]);
    expect(h.policies.record).toMatchObject({ pending: false, applied: { entries: [ENTRY] } });
  });

  it("does not commit a timed-out rule check when disabling exclusions", async () => {
    const h = realHarness("firefox", "none");
    await h.controller.initialize();
    vi.useFakeTimers();
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    vi.spyOn(h.safety, "validateExclusions").mockReturnValueOnce(held);
    const refused = expect(h.controller.updateSiteExclusions(0, false, [ENTRY])).rejects.toThrow(
      "native_read_timeout",
    );
    await vi.advanceTimersByTimeAsync(STARTUP_PREFLIGHT_TIMEOUT_MS);
    await refused;
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.policies.writes).toBe(0);
    expectReleased(h);
  });
});

describe("Désactivation après le rétablissement du stockage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it.each([
    ["firefox", "private windows"],
    ["chromium", "foreign proxy"],
  ] as const)(
    "OK EX2 - sur %s avec %s la désactivation reste accessible sans arrêt manuel",
    async (platform, obstacle) => {
      const base = { revision: 1, enabled: true, entries: [ENTRY] };
      const h = realHarness(platform, obstacle, {
        version: 1,
        saved: base,
        applied: structuredClone(base),
        pending: false,
      });
      await h.controller.initialize();
      expectReleased(h);
      const write = vi
        .spyOn(h.policies, "write")
        .mockRejectedValueOnce(new Error("storage unavailable"));
      const read = vi
        .spyOn(h.policies, "read")
        .mockRejectedValueOnce(new Error("storage unavailable"));
      const target = { enabled: false, entries: [ENTRY] };
      // Une reprise automatique peut déjà avoir résolu le refus initial.
      const disable = async (revision: number) => {
        await h.controller.updateSiteExclusions(revision, false, [ENTRY]).catch(() => undefined);
      };
      await disable(1);
      expect(write).toHaveBeenCalled();
      expect(read).toHaveBeenCalled();
      let intent: { base: typeof base; target: typeof target } | null = { base, target };
      // Même chemin que Réessayer. Un conflit abandonne le projet local avant la reprise.
      for (let click = 0; click < 3; click++) {
        const state = h.controller.getSnapshot().siteExclusions;
        if (!state.pending && !state.error) break;
        const retry = exclusionRetry(intent, state);
        if (retry.type === "complete") break;
        if (retry.type === "conflict") {
          intent = null;
          continue;
        }
        if (retry.type === "retry_site_exclusions") {
          await h.controller.retrySiteExclusions().catch(() => undefined);
        } else {
          await h.controller
            .updateSiteExclusions(retry.expectedRevision, retry.enabled, retry.entries)
            .catch(() => undefined);
        }
      }
      // Une liste restaurée requiert éventuellement que l’utilisateur renouvelle son choix.
      // Aucune commande disconnect, aucun changement de permission, aucun redémarrage ici.
      const current = h.controller.getSnapshot().siteExclusions;
      if (!current.pending && current.saved.enabled) await disable(current.saved.revision);
      const final = h.controller.getSnapshot();
      expect(final).toMatchObject({
        status: "disconnected",
        protectionRequested: false,
        protected: false,
        trafficBlocked: false,
        blockingScope: "none",
        siteExclusions: { pending: false, error: false, saved: target, applied: target },
      });
      expect(h.policies.record).toMatchObject({ pending: false, saved: target, applied: target });
      expect(h.policies.record.saved).toEqual(h.policies.record.applied);
      expect(final.siteExclusions.saved).toEqual(h.policies.record.saved);
      expect(h.api.proofs).toHaveLength(0);
      expectReleased(h);
    },
  );
});
