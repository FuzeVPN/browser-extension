// SPDX-License-Identifier: MPL-2.0

import { vi } from "vitest";
import { ExtensionAlarmService } from "../../src/core/background/session-refresh";
import { PlatformNetworkSafetyService } from "../../src/core/background/network-safety";
import { PlatformProxyService } from "../../src/core/background/proxy-controller";
import { AppController } from "../../src/core/background/state-machine";
import { ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import { ExtensionSecurityStorage } from "../../src/core/storage/security-storage";
import { ExtensionSiteExclusionStorage } from "../../src/core/storage/site-exclusion-storage";
import { ExtensionStorageService } from "../../src/core/storage/storage";
import { authenticatedState, FakeApi, FakeIdentity, NOW, proxySession } from "./helpers";

interface Setting {
  value: unknown;
  levelOfControl: string;
}
interface Rule {
  id: number;
}
interface RuleChange {
  removeRuleIds?: number[];
  addRules?: Rule[];
}

/** The native calls which only read. The others change the browser and are never abandoned. */
export const NATIVE_READS = new Set([
  "extension.isAllowedIncognitoAccess",
  "permissions.contains",
  "proxy.settings.get",
  "privacy.webRtc.get",
  "privacy.prediction.get",
  "dnr.getDynamicRules",
  "dnr.getSessionRules",
  "alarms.get",
]);

/**
 * The real controller, storage, proxy and safety adapters of the platform which the test
 * project aliases, over a browser held in memory. While `watched` is set, native calls are
 * listed, and the one of rank `faulty` never answers. Neither do the reads named by `silent`,
 * unless `delay` says after how long they do.
 */
export function nativeBrowser(platform: "chromium" | "firefox") {
  const probe = {
    watched: false,
    calls: [] as string[],
    faulty: -1,
    silent: (_call: string): boolean => false,
    delay: null as number | null,
    /** Set once the traffic of a protected session was let through without its route. */
    exposed: false,
  };
  const clock = { elapsed: 0 };
  const access = { allSites: true };
  const local: Record<string, unknown> = { fuzevpnState: authenticatedState() };
  const session: Record<string, unknown> = {};
  const alarms = new Map<string, { name: string; scheduledTime: number }>();
  const rules: { dynamic: Rule[]; session: Rule[] } = { dynamic: [], session: [] };
  const setting = (value: unknown): Setting => ({
    value,
    levelOfControl: "controllable_by_this_extension",
  });
  const settings = {
    proxy: setting(platform === "chromium" ? { mode: "system" } : { proxyType: "system" }),
    webRtc: setting("default"),
    prediction: setting(true),
  };

  const native =
    <Args extends unknown[], T>(key: string, answer: (...args: Args) => T) =>
    (...args: Args): Promise<T> => {
      const answered = async () => {
        const result = answer(...args);
        if (rules.session.length > 0 && !owned()) probe.exposed = true;
        return result;
      };
      if (!probe.watched) return Promise.resolve().then(answered);
      const faulty = probe.calls.push(key) - 1 === probe.faulty;
      if (!faulty && !(NATIVE_READS.has(key) && probe.silent(key)))
        return Promise.resolve().then(answered);
      if (probe.delay === null) return new Promise<T>(() => undefined);
      return new Promise((resolve) => setTimeout(resolve, probe.delay!)).then(answered);
    };
  const owned = () => settings.proxy.levelOfControl === "controlled_by_this_extension";
  const settingApi = (key: string, name: keyof typeof settings) => {
    const original = settings[name];
    return {
      get: native(`${key}.get`, () => structuredClone(settings[name])),
      set: native(`${key}.set`, (details: { value: unknown }) => {
        settings[name] = {
          value: structuredClone(details.value),
          levelOfControl: "controlled_by_this_extension",
        };
      }),
      clear: native(`${key}.clear`, () => {
        settings[name] = original;
      }),
    };
  };
  const area = (name: string, values: Record<string, unknown>) => ({
    get: native(`${name}.get`, (keys: string | string[]) =>
      Object.fromEntries(
        [keys]
          .flat()
          .filter((key) => key in values)
          .map((key) => [key, structuredClone(values[key])]),
      ),
    ),
    set: native(`${name}.set`, (items: Record<string, unknown>) => {
      Object.assign(values, structuredClone(items));
    }),
    remove: native(`${name}.remove`, (key: string) => {
      Reflect.deleteProperty(values, key);
    }),
    setAccessLevel: async () => undefined,
  });
  const update = (store: keyof typeof rules) => (change: RuleChange) => {
    rules[store] = [
      ...rules[store].filter((rule) => !change.removeRuleIds?.includes(rule.id)),
      ...structuredClone(change.addRules ?? []),
    ];
  };
  vi.stubGlobal(platform === "chromium" ? "chrome" : "browser", {
    runtime: {
      id: "abcdefghijklmnopabcdefghijklmnop",
      getURL: () => "moz-extension://bca3eea0-32d4-497c-bd3b-4ae589202204/",
    },
    extension: {
      isAllowedIncognitoAccess: native(
        "extension.isAllowedIncognitoAccess",
        () => platform === "firefox",
      ),
    },
    permissions: { contains: native("permissions.contains", () => access.allSites) },
    proxy: { settings: settingApi("proxy.settings", "proxy") },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: settingApi("privacy.webRtc", "webRtc"),
        networkPredictionEnabled: settingApi("privacy.prediction", "prediction"),
      },
    },
    declarativeNetRequest: {
      getDynamicRules: native("dnr.getDynamicRules", () => structuredClone(rules.dynamic)),
      getSessionRules: native("dnr.getSessionRules", () => structuredClone(rules.session)),
      updateDynamicRules: native("dnr.updateDynamicRules", update("dynamic")),
      updateSessionRules: native("dnr.updateSessionRules", update("session")),
      isRegexSupported: async () => ({ isSupported: true }),
    },
    alarms: {
      create: native("alarms.create", (name: string, info: { when: number }) => {
        alarms.set(name, { name, scheduledTime: info.when });
      }),
      get: native("alarms.get", (name: string) => alarms.get(name)),
      clear: native("alarms.clear", (name: string) => alarms.delete(name)),
    },
    storage: { local: area("storage.local", local), session: area("storage.session", session) },
  });

  const api = new FakeApi();
  api.sessions = [proxySession("session-1"), proxySession("session-2"), proxySession("session-3")];
  const identity = new FakeIdentity();
  identity.deviceId = "browser-device-1";
  const proxy = new PlatformProxyService();
  const worker = (service = new PlatformProxyService()) =>
    new AppController({
      api,
      identity,
      proxy: service,
      storage: new ExtensionStorageService(),
      alarms: new ExtensionAlarmService(),
      safety: new PlatformNetworkSafetyService(),
      securityStorage: new ExtensionSecurityStorage(),
      siteExclusionStorage: new ExtensionSiteExclusionStorage(),
      now: () => NOW + clock.elapsed,
      monotonicNow: () => performance.now(),
      random: () => 0.5,
      onStateChanged: () => undefined,
    });
  const browser = {
    access,
    alarms,
    api,
    clock,
    controller: worker(proxy),
    probe,
    proxy,
    settings,
    /** The next worker, over what this one left in the browser and its storage. */
    restart: () => (browser.controller = worker()),
    owned,
    /** Whether the rule which lets a protected session's traffic through is in place. */
    allowed: () => rules.session.length > 0,
    ruleCount: () => rules.dynamic.length + rules.session.length,
    takeProxy: () => {
      settings.proxy = { ...settings.proxy, levelOfControl: "controlled_by_other_extensions" };
    },
  };
  return browser;
}

export type NativeBrowser = ReturnType<typeof nativeBrowser>;

/** What a promise gave within this simulated time, or "pending". */
export async function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
  let outcome: T | "pending" = "pending";
  promise.then(
    (value) => (outcome = value),
    () => undefined,
  );
  await vi.advanceTimersByTimeAsync(ms);
  return outcome;
}

/** What makes the controller read the browser again while its user does nothing, or acts. */
export const NATIVE_CHECKS: Record<string, (browser: NativeBrowser) => Promise<unknown>> = {
  "a privacy event": (b) => b.controller.handlePrivacyChange(),
  "a permission event": (b) => b.controller.handleProxyPermissionsChanged(),
  "a proxy failure": (b) =>
    b.controller.handleProxyError("net::ERR_PROXY_CERTIFICATE_INVALID", true),
  "a takeover": (b) => {
    b.takeProxy();
    return b.controller.handleProxyControlLost("controlled_by_other_extensions");
  },
  "a renewal": (b) => b.controller.handleAlarm(ALARM_REFRESH),
  "a change of location": (b) => b.controller.changeLocation("frankfurt-02"),
  "a change of settings": (b) => b.controller.updateSecurityPreferences(false, true),
};

/** Connected, then this long into one check whose native call of this rank is faulty. */
export async function duringCheck(
  platform: "chromium" | "firefox",
  check: string,
  faulty = -1,
  ms = 20_000,
): Promise<NativeBrowser> {
  const browser = nativeBrowser(platform);
  await browser.controller.connect("frankfurt-01");
  if (!browser.controller.getSnapshot().protected) throw new Error("not_connected");
  Object.assign(browser.probe, { watched: true, faulty });
  await within(NATIVE_CHECKS[check]!(browser), ms);
  return browser;
}

/** Each native read of a check, by its rank among the calls which the check makes. */
export async function readsOf(
  platform: "chromium" | "firefox",
  check: string,
): Promise<{ rank: number; call: string }[]> {
  const { calls } = (await duringCheck(platform, check)).probe;
  return calls.map((call, rank) => ({ rank, call })).filter(({ call }) => NATIVE_READS.has(call));
}

/** The reads after which an explicit stop, asked while they are pending, does not finish. */
export async function readsRetainingStop(platform: "chromium" | "firefox"): Promise<string[]> {
  const retaining: string[] = [];
  for (const check of Object.keys(NATIVE_CHECKS)) {
    const reads = await readsOf(platform, check);
    if (reads.length < 4) throw new Error(`too_few_reads: ${check}`);
    for (const { rank, call } of reads) {
      const browser = await duringCheck(platform, check, rank, 100);
      const stopped = await within(browser.controller.disconnect(), 10_000);
      if (stopped === "pending" || !stopped.ok || browser.owned() || browser.ruleCount() > 0)
        retaining.push(`${check}, ${call}: ${JSON.stringify(stopped)}`);
    }
  }
  return retaining;
}

/** The reads whose silence leaves a takeover of the proxy displayed or let through. */
export async function readsHidingTakeover(platform: "chromium" | "firefox"): Promise<string[]> {
  const hiding: string[] = [];
  for (const { rank, call } of await readsOf(platform, "a takeover")) {
    const browser = await duringCheck(platform, "a takeover", rank);
    const { protected: shown, error } = browser.controller.getSnapshot();
    if (shown || browser.allowed() || error === null) hiding.push(`${call}: ${String(error)}`);
  }
  return hiding;
}

const EXCLUSION = { domain: "example.com", includeSubdomains: true };
const change = (check: string) => ({
  connected: true,
  ends: "connected",
  run: NATIVE_CHECKS[check]!,
});

/** Each operation which reads the browser, whether it starts connected, and the state it ends in. */
export const OPERATIONS: Record<
  string,
  { connected: boolean; ends: string; run(browser: NativeBrowser): Promise<unknown> }
> = {
  "a start-up": { ...change("a renewal"), run: (b) => b.restart().initialize() },
  "a connection": {
    connected: false,
    ends: "connected",
    run: (b) => b.controller.connect("frankfurt-01"),
  },
  "a change of location": change("a change of location"),
  "a renewal": change("a renewal"),
  "a privacy event": change("a privacy event"),
  "a permission event": change("a permission event"),
  "a change of settings": change("a change of settings"),
  "a change of exclusions": {
    connected: true,
    ends: "connected",
    run: (b) => b.controller.updateSiteExclusions(0, true, [EXCLUSION]),
  },
  "a change of exclusions while disconnected": {
    connected: false,
    ends: "disconnected",
    run: (b) => b.controller.updateSiteExclusions(0, true, [EXCLUSION]),
  },
  "a disconnection": {
    connected: true,
    ends: "disconnected",
    run: (b) => b.controller.disconnect(),
  },
  "a logout": { connected: true, ends: "logged_out", run: (b) => b.controller.logout() },
};

/** This long into an operation, of which the reads named by `silent` do not answer, or late. */
export async function duringOperation(
  platform: "chromium" | "firefox",
  operation: string,
  fault: { silent?: (call: string) => boolean; delay?: number; faulty?: number } = {},
  ms = 0,
): Promise<NativeBrowser> {
  const { connected, run } = OPERATIONS[operation]!;
  const browser = nativeBrowser(platform);
  await browser.controller.initialize();
  if (connected) await browser.controller.connect("frankfurt-01");
  if (browser.controller.getSnapshot().protected !== connected) throw new Error("not_connected");
  Object.assign(browser.probe, { watched: true, ...fault });
  await within(run(browser), ms);
  return browser;
}

/** What is missing from the state which the operation should end in, or null. */
export function unsettled(browser: NativeBrowser, operation: string): string | null {
  const { ends } = OPERATIONS[operation]!;
  const { status, error, protected: shown, siteExclusions } = browser.controller.getSnapshot();
  const settled =
    status === ends &&
    !siteExclusions.pending &&
    !siteExclusions.error &&
    (ends === "connected"
      ? shown && browser.allowed() && !browser.probe.exposed
      : !shown && !browser.owned() && browser.ruleCount() === 0);
  return settled ? null : JSON.stringify({ status, error, shown, exposed: browser.probe.exposed });
}

/** The calls whose silence an operation meets: alarms are bounded and tested by themselves. */
async function readsOfOperation(
  platform: "chromium" | "firefox",
  operation: string,
): Promise<{ rank: number; call: string }[]> {
  const { probe } = await duringOperation(platform, operation);
  return probe.calls
    .map((call, rank) => ({ rank, call }))
    .filter(({ call }) => NATIVE_READS.has(call) && call !== "alarms.get");
}

/** The operations which reads this slow, all of them or each kind by itself, make worse. */
export async function operationsHurtBySlowness(
  platform: "chromium" | "firefox",
  delay: number,
): Promise<string[]> {
  const hurt: string[] = [];
  for (const operation of Object.keys(OPERATIONS)) {
    const calls = new Set((await readsOfOperation(platform, operation)).map(({ call }) => call));
    if (calls.size < 3) throw new Error(`too_few_reads: ${operation}`);
    for (const slow of [...calls, null]) {
      const silent = (call: string) => (slow ? call === slow : calls.has(call));
      const browser = await duringOperation(platform, operation, { silent, delay }, 200_000);
      const missing = unsettled(browser, operation);
      if (missing) hurt.push(`${operation}, ${slow ?? "every read"}: ${missing}`);
    }
  }
  return hurt;
}

/** The operations which do not get over one answer which never comes. */
export async function operationsHurtByLostAnswer(
  platform: "chromium" | "firefox",
): Promise<string[]> {
  const hurt: string[] = [];
  for (const operation of Object.keys(OPERATIONS)) {
    const reads = await readsOfOperation(platform, operation);
    // The first and the last read of each kind: those between them repeat the same code.
    const ranks = new Set(
      reads
        .filter(
          ({ call }, index) =>
            !reads.slice(0, index).some((read) => read.call === call) ||
            !reads.slice(index + 1).some((read) => read.call === call),
        )
        .map(({ rank }) => rank),
    );
    for (const faulty of ranks) {
      const browser = await duringOperation(platform, operation, { faulty }, 5_000);
      const missing = unsettled(browser, operation);
      if (missing) hurt.push(`${operation}, ${String(browser.probe.calls[faulty])}: ${missing}`);
    }
  }
  return hurt;
}

/**
 * The operations which a kind of read silent for minutes leaves without an outcome of their
 * own: neither done, nor resumed by an alarm once the browser answers again, or explained by
 * a refusal which nothing made.
 */
export async function operationsLostToSilence(platform: "chromium" | "firefox"): Promise<string[]> {
  const lost: string[] = [];
  for (const operation of Object.keys(OPERATIONS)) {
    const calls = new Set((await readsOfOperation(platform, operation)).map(({ call }) => call));
    for (const silenced of calls) {
      const silent = (call: string) => call === silenced;
      const browser = await duringOperation(platform, operation, { silent }, 200_000);
      const { error } = browser.controller.getSnapshot();
      browser.probe.silent = () => false;
      if (unsettled(browser, operation) && browser.alarms.has(ALARM_RECONNECT)) {
        browser.clock.elapsed = browser.alarms.get(ALARM_RECONNECT)!.scheduledTime - NOW;
        browser.alarms.delete(ALARM_RECONNECT);
        await within(browser.controller.handleAlarm(ALARM_RECONNECT), 1_000);
      }
      const missing = unsettled(browser, operation);
      if (missing || !["unknown_error", null].includes(error))
        lost.push(`${operation}, ${silenced}: ${String(error)}, then ${String(missing)}`);
    }
  }
  return lost;
}

/** The operations of which a kind of read, silent for good, delays or defeats a stop. */
export async function silencesRetainingStop(
  platform: "chromium" | "firefox",
  ms: number,
): Promise<string[]> {
  const retaining: string[] = [];
  for (const operation of Object.keys(OPERATIONS)) {
    const calls = new Set((await readsOfOperation(platform, operation)).map(({ call }) => call));
    for (const silenced of calls) {
      const silent = (call: string) => call === silenced;
      const browser = await duringOperation(platform, operation, { silent }, 100);
      const stopped = await within(browser.controller.disconnect(), ms);
      if (stopped === "pending" || !stopped.ok || browser.owned() || browser.ruleCount() > 0)
        retaining.push(`${operation}, ${silenced}: ${JSON.stringify(stopped)}`);
    }
  }
  return retaining;
}

/** The settings of the proxy as the extension reaches them, so that a test can replace one call. */
function proxySettings(platform: "chromium" | "firefox"): {
  clear: (details: { scope: string }) => Promise<void>;
} {
  const api = platform === "chromium" ? globalThis.chrome : globalThis.browser;
  return api.proxy.settings as unknown as ReturnType<typeof proxySettings>;
}

/** The start of the worker which finds a stop left to finish, over a protection in place. */
export async function resumingStop(
  platform: "chromium" | "firefox",
  order: "disconnect" | "logout",
  fault: { silent?: (call: string) => boolean; delay?: number } = {},
) {
  const browser = await duringOperation(platform, "a privacy event", {}, 1_000);
  const api = platform === "chromium" ? globalThis.chrome : globalThis.browser;
  await within(api.storage.local.set({ fuzevpnStopOrder: order }), 0);
  Object.assign(browser.probe, fault);
  const controller = browser.restart();
  return { ...browser, controller, started: controller.initialize().then(() => "done") };
}

/** The reads, silent one kind after the other then all at once, which keep such a stop longer. */
export async function silencesRetainingUnfinishedStop(
  platform: "chromium" | "firefox",
  ms: number,
): Promise<string[]> {
  const retaining: string[] = [];
  for (const [order, ends] of [
    ["disconnect", "disconnected"],
    ["logout", "logged_out"],
  ] as const)
    for (const silenced of [...NATIVE_READS, null]) {
      const silent = (call: string) => silenced === null || call === silenced;
      const browser = await resumingStop(platform, order, { silent });
      const ended = await within(browser.started, ms);
      const { status, error } = browser.controller.getSnapshot();
      if (ended !== "done" || status !== ends || error || browser.owned() || browser.ruleCount())
        retaining.push(
          `${order}, ${silenced ?? "every read"}: ${ended} ${status} ${String(error)}`,
        );
    }
  return retaining;
}

/**
 * The reads which, 3 seconds late, defeat the connection asked for while such a stop is being
 * finished: that stop is withdrawn, and the browser is only slow.
 */
export async function slownessDefeatingConnection(
  platform: "chromium" | "firefox",
): Promise<string[]> {
  const defeating: string[] = [];
  const kinds = [...NATIVE_READS].filter((call) => call !== "alarms.get");
  for (const slow of kinds)
    // As the worker starts, then once it knows of that stop, whose first reads are under way.
    for (const elapsed of [0, 100]) {
      const silent = (call: string) => call === slow;
      const browser = await resumingStop(platform, "disconnect", { silent, delay: 3_000 });
      if (elapsed > 0) await vi.advanceTimersByTimeAsync(elapsed);
      const answer = await within(browser.controller.connect("frankfurt-01"), 200_000);
      const { status, protected: shown } = browser.controller.getSnapshot();
      if (answer === "pending" || !answer.ok || status !== "connected" || !shown)
        defeating.push(`${slow}, ${String(elapsed)} ms: ${JSON.stringify(answer)} ${status}`);
    }
  return defeating;
}

/** The states shown while the browser does not answer to the removal of the proxy, then after it. */
export async function statesWithoutRemoval(
  platform: "chromium" | "firefox",
  ms: number,
): Promise<{ meanwhile: string[]; after: string }> {
  const browser = await duringOperation(platform, "a privacy event", {}, 1_000);
  const settings = proxySettings(platform);
  const clear = settings.clear;
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  settings.clear = async (details) => {
    await answered;
    await clear(details);
  };
  const shown = () => {
    const { status, protected: protection } = browser.controller.getSnapshot();
    return `${status}${protection ? ", protected" : ""}`;
  };
  const stop = browser.controller.disconnect();
  const meanwhile = new Set<string>();
  for (let waited = 0; waited < ms; waited += 1_000) {
    await vi.advanceTimersByTimeAsync(1_000);
    meanwhile.add(shown());
  }
  // The deadlines of a stop are those of the whole worker: none is left behind here.
  answer();
  await within(stop, 10_000);
  return { meanwhile: [...meanwhile], after: shown() };
}

/**
 * A stop whose browser accepts the removals of the proxy without making the first `kept` ones,
 * and is 3 seconds late to say what became of it. `route.removals` counts the ones asked for.
 */
export async function stopKeepingRoute(platform: "chromium" | "firefox", kept: number) {
  const browser = await duringOperation(platform, "a privacy event", {}, 1_000);
  const settings = proxySettings(platform);
  const clear = settings.clear;
  const route = { removals: 0 };
  settings.clear = async (details) => {
    route.removals += 1;
    if (route.removals > kept) await clear(details);
  };
  const silent = (call: string) => call === "proxy.settings.get";
  Object.assign(browser.probe, { silent, delay: 3_000 });
  const stopped = await within(browser.controller.disconnect(), 1_500);
  return { ...browser, route, stopped };
}
