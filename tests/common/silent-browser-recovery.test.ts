// SPDX-License-Identifier: MPL-2.0

import {
  ALARM_RECONNECT,
  ALARM_REFRESH,
  NATIVE_READ_PATIENCE_MS,
  SILENT_READ_TIMEOUT_MS,
  STARTUP_PREFLIGHT_TIMEOUT_MS,
} from "../../src/core/shared/config";
import {
  hurryNativeReads,
  nativeRead,
  NativeTimeoutError,
  unlessSilent,
} from "../../src/core/shared/read-deadline";
import {
  duringOperation,
  nativeBrowser,
  OPERATIONS,
  unsettled,
  within,
  type NativeBrowser,
} from "./native-browser";
import { NOW, proxySession } from "./helpers";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const EXCLUSIONS = "a change of exclusions";
const never = () => new Promise<never>(() => undefined);
const outcome = (read: Promise<unknown>) => read.then(String, String);

describe("one read of the browser", () => {
  it("waits for a slow answer, and gives up a silence", async () => {
    const slow = nativeRead(() => new Promise((resolve) => setTimeout(resolve, 6_000, "late")));
    expect(await within(outcome(slow), 6_000)).toBe("late");
    const patience = NATIVE_READ_PATIENCE_MS + STARTUP_PREFLIGHT_TIMEOUT_MS;
    const silent = outcome(nativeRead(never));
    expect(await within(silent, patience - 1)).toBe("pending");
    expect(await within(silent, 1)).toBe("Error: native_read_timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks again once for an answer which was lost, and never after a refusal", async () => {
    const read = vi.fn<() => Promise<string>>().mockImplementationOnce(never);
    read.mockResolvedValue("answer");
    expect(await within(nativeRead(read), 500)).toBe("answer");
    expect(read).toHaveBeenCalledTimes(2);
    const refused = vi.fn(async () => Promise.reject(new Error("refused")));
    expect(await within(outcome(nativeRead(refused)), 5_000)).toBe("Error: refused");
    expect(refused).toHaveBeenCalledOnce();
  });

  it("is given up for a stop, which waits in full only once", async () => {
    const begun = outcome(nativeRead(never));
    await vi.advanceTimersByTimeAsync(400);
    const settled = hurryNativeReads();
    expect(await within(begun, STARTUP_PREFLIGHT_TIMEOUT_MS)).toBe("Error: native_read_timeout");
    const next = outcome(nativeRead(never));
    expect(await within(next, SILENT_READ_TIMEOUT_MS)).toBe("Error: native_read_timeout");
    settled();
    const later = outcome(nativeRead(never));
    expect(await within(later, NATIVE_READ_PATIENCE_MS)).toBe("pending");
    expect(await within(later, STARTUP_PREFLIGHT_TIMEOUT_MS)).toBe("Error: native_read_timeout");
  });

  it("does not deny a removal by its silence, but does by its answer", async () => {
    expect(await unlessSilent(Promise.reject(new NativeTimeoutError()))).toBeNull();
    await expect(unlessSilent(Promise.reject(new Error("refused")))).rejects.toThrow("refused");
    expect(await unlessSilent(Promise.resolve("answer"))).toBe("answer");
  });
});

/** The alarm which resumes what the silence stopped, delivered to a worker at its time. */
async function deliverRetry(browser: NativeBrowser, restarted: boolean): Promise<boolean> {
  const alarm = browser.alarms.get(ALARM_RECONNECT);
  if (!alarm) return false;
  browser.clock.elapsed = alarm.scheduledTime - NOW;
  browser.alarms.delete(ALARM_RECONNECT);
  if (restarted) browser.restart();
  await within(browser.controller.handleAlarm(ALARM_RECONNECT), 400_000);
  return true;
}

describe("a browser which stays silent", () => {
  it.each([
    ["a start-up", "dnr.getDynamicRules"],
    ["a renewal", "privacy.webRtc.get"],
    ["a permission event", "proxy.settings.get"],
    ["a change of exclusions while disconnected", "dnr.getDynamicRules"],
  ])("is asked again five times at most after %s", async (operation, call) => {
    for (const restarted of [false, true]) {
      const silent = (key: string) => key === call;
      const browser = await duringOperation("firefox", operation, { silent }, 400_000);
      let retries = 0;
      while (retries < 20 && (await deliverRetry(browser, restarted))) retries += 1;
      expect(retries, `restarted: ${String(restarted)}`).toBe(5);
      expect(browser.controller.getSnapshot()).toMatchObject({ protected: false });
      expect(browser.allowed()).toBe(false);
      expect(browser.probe.exposed).toBe(false);
    }
  });

  it("is asked again at each start-up, however many were slow before", async () => {
    const browser = nativeBrowser("firefox");
    const at = (ms: number) => new Date(NOW + browser.clock.elapsed + ms).toISOString();
    const created = vi.spyOn(browser.api, "createProxySession");
    created.mockImplementation(async (_token, location) =>
      proxySession(`session-${at(0)}`, location, at(0), at(600_000)),
    );
    await browser.controller.connect("frankfurt-01");
    browser.probe.watched = true;
    for (let boot = 1; boot <= 7; boot++) {
      browser.probe.silent = (key) => key === "dnr.getDynamicRules";
      browser.alarms.clear();
      await within(browser.restart().initialize(), 400_000);
      browser.probe.silent = () => false;
      expect(await deliverRetry(browser, false), `start-up ${String(boot)}`).toBe(true);
      expect(unsettled(browser, "a start-up")).toBeNull();
      browser.clock.elapsed = browser.alarms.get(ALARM_REFRESH)!.scheduledTime - NOW;
      await within(browser.controller.handleAlarm(ALARM_REFRESH), 400_000);
      expect(unsettled(browser, "a renewal")).toBeNull();
      expect(created).toHaveBeenCalledTimes(boot + 1);
    }
  });

  it("does not spend its retries on a popup which only reads the state", async () => {
    const silent = (key: string) => key === "dnr.getDynamicRules";
    const browser = await duringOperation("firefox", "a start-up", { silent }, 400_000);
    const due = browser.alarms.get(ALARM_RECONNECT)?.scheduledTime;
    expect(due).toBeGreaterThan(NOW);
    for (let poll = 0; poll < 8; poll++) {
      await within(browser.controller.ready({ retryProfile: true }), 400_000);
      expect(browser.alarms.get(ALARM_RECONNECT)?.scheduledTime).toBe(due);
    }
    browser.probe.silent = () => false;
    await deliverRetry(browser, false);
    expect(unsettled(browser, "a start-up")).toBeNull();
  });
});

describe("a stop of which one stored record is not read back in time", () => {
  it.each(["a disconnection", "a logout"])("still completes %s", async (operation) => {
    const { probe } = await duringOperation("firefox", operation, {}, 1_000);
    const ranks = probe.calls.flatMap((call, rank) => (call === "storage.local.get" ? rank : []));
    expect(ranks.length).toBeGreaterThan(0);
    for (const faulty of ranks) {
      const browser = await duringOperation("firefox", operation, { faulty }, 3_000);
      expect(unsettled(browser, operation), `call ${String(faulty)}`).toBeNull();
      expect(browser.controller.getSnapshot().error).toBeNull();
    }
  });
});

describe("a stop which its worker did not finish", () => {
  it.each(["disconnect", "logout"])(
    "%s is not delayed by a silent browser either",
    async (order) => {
      for (const call of ["proxy.settings.get", "privacy.webRtc.get", "dnr.getSessionRules"]) {
        const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
        await within(globalThis.browser.storage.local.set({ fuzevpnStopOrder: order }), 0);
        browser.probe.silent = (key) => key === call;
        // The order is read while the guard is being closed, and hurries that closure too.
        const started = browser.restart().initialize();
        expect(
          await within(
            started.then(() => "done"),
            5_000,
          ),
          call,
        ).toBe("done");
        expect(browser.owned(), call).toBe(false);
        expect(browser.ruleCount(), call).toBe(0);
      }
    },
  );
});

describe("a stop of which the browser is late to confirm the end", () => {
  const rules = (call: string) => call.startsWith("dnr.get");

  it("says that nothing is blocked any more once the browser answers", async () => {
    for (const operation of ["a disconnection", "a logout"]) {
      const browser = await duringOperation(
        "firefox",
        operation,
        { silent: rules, delay: 1_500 },
        20_000,
      );
      expect(unsettled(browser, operation)).toBeNull();
      expect(browser.controller.getSnapshot(), operation).toMatchObject({
        error: null,
        blockingScope: "none",
      });
    }
  });

  it("goes on saying that nothing is verified until the browser answers", async () => {
    const browser = await duringOperation("firefox", "a disconnection", { silent: rules }, 60_000);
    const { controller, probe } = browser;
    const unverified = { status: "disconnected", error: null, blockingScope: "unverified" };
    expect(controller.getSnapshot()).toMatchObject(unverified);
    expect(await within(controller.retryConnection(), 60_000)).toEqual({ ok: true });
    expect(controller.getSnapshot()).toMatchObject(unverified);
    probe.silent = () => false;
    expect(await within(controller.retryConnection(), 1_000)).toEqual({ ok: true });
    expect(controller.getSnapshot()).toMatchObject({ ...unverified, blockingScope: "none" });
  });

  it("does not hold up the connection asked for next", async () => {
    const browser = await duringOperation(
      "firefox",
      "a disconnection",
      { silent: rules, delay: 1_500 },
      2_000,
    );
    browser.probe.exposed = false;
    void browser.controller.connect("frankfurt-01");
    for (let waited = 0; waited < 120_000; waited += 100) {
      await vi.advanceTimersByTimeAsync(100);
      const { status, blockingScope } = browser.controller.getSnapshot();
      // The answer to that stop, when it comes, says nothing of what this one blocks.
      if (status === "connecting") expect(blockingScope).not.toBe("none");
    }
    expect(unsettled(browser, "a connection")).toBeNull();
  });
});

describe("what a silence is reported as", () => {
  it("resumes a restoration which stops once its guard is repaired", async () => {
    const silent = (key: string) => key === "dnr.getDynamicRules";
    const browser = await duringOperation("firefox", "a start-up", { silent }, 400_000);
    // The guard answers again. The rules do not, once the session is being restored.
    browser.probe.calls = [];
    browser.probe.silent = (key) => silent(key) && browser.probe.calls.includes("alarms.create");
    await deliverRetry(browser, false);
    expect(browser.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "unknown_error",
    });
    browser.probe.silent = () => false;
    expect(await deliverRetry(browser, false)).toBe(true);
    expect(unsettled(browser, "a start-up")).toBeNull();
  });

  it("keeps a session whose policy was not read in time, once it can be verified", async () => {
    const silent = (key: string) => key === "privacy.webRtc.get";
    const browser = await duringOperation("firefox", "a privacy event", { silent }, 7_900);
    browser.probe.silent = () => false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(unsettled(browser, "a privacy event")).toBeNull();
    expect(browser.controller.getSnapshot().error).toBeNull();
  });

  it("resumes one which could not be verified either, and accuses nobody", async () => {
    const silent = (key: string) => key === "privacy.webRtc.get";
    const browser = await duringOperation("firefox", "a privacy event", { silent }, 23_900);
    // The answers come back while the browser is being blocked.
    browser.probe.silent = () => false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(browser.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "unknown_error",
    });
    expect(await deliverRetry(browser, false)).toBe(true);
    expect(unsettled(browser, "a privacy event")).toBeNull();
  });

  it("names the refusal which comes with a silence, and does not try again", async () => {
    const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
    Object.assign(browser.settings.webRtc, {
      value: "default",
      levelOfControl: "controlled_by_other_extensions",
    });
    browser.probe.silent = (key) => key === "dnr.getSessionRules";
    await within(browser.controller.handlePrivacyChange(), 400_000);
    expect(browser.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "webrtc_control_unavailable",
      nextRetryAt: null,
    });
  });

  it("does not blame WebRTC when a takeover ends while its policy is not answered", async () => {
    const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
    const given = browser.settings.proxy;
    browser.takeProxy();
    await within(
      browser.controller.handleProxyControlLost("controlled_by_other_extensions"),
      1_000,
    );
    expect(browser.controller.getSnapshot().error).toBe("proxy_controlled_by_extension");
    browser.settings.proxy = given;
    browser.probe.silent = (key) => key === "privacy.webRtc.get";
    await within(
      browser.controller.handleProxyControlLost("controlled_by_this_extension"),
      400_000,
    );
    expect(browser.controller.getSnapshot().error).not.toBe("webrtc_control_unavailable");
  });
});

describe("a takeover of the proxy which a busy browser is slow to confirm", () => {
  const reads = (call: string) => call.endsWith(".get") || call.startsWith("dnr.get");
  const LOST = "controlled_by_other_extensions" as const;

  it("closes the guard at once, then says who holds the proxy", async () => {
    const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
    Object.assign(browser.probe, { silent: reads, delay: 3_000 });
    browser.takeProxy();
    void browser.controller.handleProxyControlLost(LOST);
    await vi.advanceTimersByTimeAsync(1);
    expect(browser.allowed()).toBe(false);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(browser.allowed()).toBe(false);
    expect(browser.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "proxy_controlled_by_extension",
    });
  });

  it("opens it again when that event was out of date, whatever began meanwhile", async () => {
    for (const command of [null, "retry", "change", "stop"]) {
      const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
      Object.assign(browser.probe, { silent: reads, delay: command === "stop" ? 800 : 1_500 });
      const { controller } = browser;
      void controller.handleProxyControlLost(LOST);
      await vi.advanceTimersByTimeAsync(1);
      expect(browser.allowed()).toBe(false);
      if (command === "retry") void controller.changeLocation("frankfurt-01");
      if (command === "change") void controller.changeLocation("frankfurt-02");
      if (command === "stop") void controller.disconnect();
      let reopened = false;
      for (let waited = 0; waited < 10_000; waited += 50) {
        await vi.advanceTimersByTimeAsync(50);
        reopened ||= browser.allowed();
      }
      expect(reopened, String(command)).toBe(command !== "stop");
      await vi.advanceTimersByTimeAsync(120_000);
      const ends = command === "stop" ? "a disconnection" : "a privacy event";
      expect(unsettled(browser, ends), String(command)).toBeNull();
    }
  });

  it("leaves it closed when the proxy is said to be taken again after that answer", async () => {
    // The route answers at once. The removal of the allowance is confirmed later.
    const silent = (call: string) => call.startsWith("dnr.get");
    for (let interval = 100; interval < 1_500; interval += 100) {
      const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
      Object.assign(browser.probe, { silent, delay: 1_500 });
      void browser.controller.handleProxyControlLost(LOST);
      await vi.advanceTimersByTimeAsync(interval);
      browser.takeProxy();
      void browser.controller.handleProxyControlLost(LOST);
      for (let waited = 0; waited < 60_000; waited += 100) {
        await vi.advanceTimersByTimeAsync(100);
        expect(browser.allowed(), `${String(interval)}, ${String(waited)}`).toBe(false);
      }
      expect(browser.controller.getSnapshot()).toMatchObject({
        protected: false,
        error: "proxy_controlled_by_extension",
      });
    }
  });

  it("opens it again, touching nothing else, when the proxy is given back before that answer", async () => {
    const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
    const { controller, probe } = browser;
    const from = probe.calls.length;
    Object.assign(probe, { silent: reads, delay: 1_500 });
    void controller.handleProxyControlLost(LOST);
    await vi.advanceTimersByTimeAsync(900);
    expect(browser.allowed()).toBe(false);
    void controller.handleProxyControlLost("controlled_by_this_extension");
    for (let waited = 0; waited < 20_000; waited += 100) {
      await vi.advanceTimersByTimeAsync(100);
      expect(controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    }
    expect(browser.allowed()).toBe(true);
    expect(probe.calls.slice(from)).not.toContain("proxy.settings.set");
  });

  it("closes nothing once the proxy was given back", async () => {
    const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
    Object.assign(browser.probe, { silent: reads, delay: 1_500 });
    void browser.controller.handleProxyControlLost(LOST);
    void browser.controller.handleProxyControlLost("controlled_by_this_extension");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(browser.probe.calls).not.toContain("dnr.updateSessionRules");
    expect(unsettled(browser, "a privacy event")).toBeNull();
  });

  it("leaves it closed when the permissions changed as well", async () => {
    const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
    Object.assign(browser.probe, { silent: reads, delay: 1_500 });
    void browser.controller.handleProxyControlLost(LOST);
    await vi.advanceTimersByTimeAsync(1);
    browser.access.allSites = false;
    void browser.controller.handleProxyPermissionsChanged();
    for (let waited = 0; waited < 60_000; waited += 100) {
      await vi.advanceTimersByTimeAsync(100);
      expect(browser.allowed(), String(waited)).toBe(false);
    }
  });

  it.each([
    [
      "an event which was out of date",
      (b: NativeBrowser) => b.controller.handleProxyControlLost(LOST),
    ],
    ["a renewal", (b: NativeBrowser) => b.controller.handleAlarm(ALARM_REFRESH)],
    ["a location", (b: NativeBrowser) => b.controller.changeLocation("frankfurt-02")],
    ["a change of the excluded sites", (b: NativeBrowser) => OPERATIONS[EXCLUSIONS]!.run(b)],
  ])(
    "leaves the connection to a permission event during %s, at any interval",
    async (what, run) => {
      // That change makes five times as many reads as the others.
      const delay = what === "a change of the excluded sites" ? 20 : 100;
      for (let interval = 0; interval < 1_600; interval += 25) {
        const browser = await duringOperation("firefox", "a privacy event", {}, 1_000);
        Object.assign(browser.probe, { silent: reads, delay });
        void run(browser).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(interval);
        void browser.controller.handleProxyPermissionsChanged();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(unsettled(browser, "a privacy event"), String(interval)).toBeNull();
      }
    },
  );

  it("reads before it closes anything without the kill switch", async () => {
    const browser = await duringOperation("firefox", "a change of settings", {}, 1_000);
    Object.assign(browser.probe, { silent: reads, delay: 1_500 });
    void browser.controller.handleProxyControlLost(LOST);
    await vi.advanceTimersByTimeAsync(1);
    expect(browser.allowed()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(unsettled(browser, "a change of settings")).toBeNull();
  });
});
