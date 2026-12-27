// SPDX-License-Identifier: MPL-2.0

import {
  duringOperation,
  operationsHurtByLostAnswer,
  operationsHurtBySlowness,
  operationsLostToSilence,
  readsHidingTakeover,
  readsRetainingStop,
  silencesRetainingStop,
  silencesRetainingUnfinishedStop,
  slownessDefeatingConnection,
  statesWithoutRemoval,
  stopKeepingRoute,
  unsettled,
  within,
} from "../../common/native-browser";

describe("Chromium settings and rules which are never answered", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("OK ECH1 never keep an explicit stop waiting", async () => {
    expect(await readsRetainingStop("chromium")).toEqual([]);
  }, 30_000);

  it("still withdraw the protection when another extension takes the proxy", async () => {
    expect(await readsHidingTakeover("chromium")).toEqual([]);
  }, 30_000);
});

describe("Chromium settings and rules which are answered late, or no more", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([1_200, 3_000])(
    "slow read: %i ms change the outcome of nothing",
    async (delay) => {
      expect(await operationsHurtBySlowness("chromium", delay)).toEqual([]);
    },
    30_000,
  );

  it("slow read: each of two successive calls has its own wait", async () => {
    const slow = ["extension.isAllowedIncognitoAccess", "proxy.settings.get", "privacy.webRtc.get"];
    const fault = { silent: (call: string) => slow.includes(call), delay: 5_000 };
    const browser = await duringOperation("chromium", "a privacy event", fault, 60_000);
    expect(unsettled(browser, "a privacy event")).toBeNull();
    expect(browser.probe.calls).not.toContain("dnr.updateSessionRules");
    expect(browser.controller.getSnapshot().error).toBeNull();
    const level = within(browser.proxy.getControlLevel(), 12_000);
    expect(await level).toBe("controlled_by_this_extension");
  });

  it("silent read: one lost answer changes the outcome of nothing", async () => {
    expect(await operationsHurtByLostAnswer("chromium")).toEqual([]);
  }, 30_000);

  it("silent read: a browser which answers again finds its operation resumed", async () => {
    expect(await operationsLostToSilence("chromium")).toEqual([]);
  }, 30_000);

  it("silent read: a stop ends all the same", async () => {
    expect(await silencesRetainingStop("chromium", 6_000)).toEqual([]);
  }, 30_000);
});

describe("Chromium on a stop which it is slow to carry out", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("OK ECH1 Chromium ends within five seconds a stop which its last worker left", async () => {
    expect(await silencesRetainingUnfinishedStop("chromium", 5_000)).toEqual([]);
  }, 30_000);

  it("OK ECH1 Chromium gives its usual time to the connection asked for in place of that stop", async () => {
    expect(await slownessDefeatingConnection("chromium")).toEqual([]);
  }, 30_000);

  it("a stop with a silent proxy waits for one answer, not for each", async () => {
    const { route, stopped } = await stopKeepingRoute("chromium", 0);
    expect([route.removals, stopped]).toEqual([1, { ok: true }]);
  });

  it("OK ECH1 Chromium is not said to be disconnected while its proxy is not removed", async () => {
    expect(await statesWithoutRemoval("chromium", 600_000)).toEqual({
      meanwhile: ["disconnecting"],
      after: "disconnected",
    });
  }, 30_000);

  it("OK ECH1 Chromium is stopped again, once, when its proxy is found in place later", async () => {
    const { controller, owned, route, stopped } = await stopKeepingRoute("chromium", 1);
    expect(stopped).toEqual({ ok: true });
    expect([route.removals, owned()]).toEqual([1, true]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([route.removals, owned()]).toEqual([2, false]);
    expect(controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });

    // Kept again without a word, it is not asked for for ever.
    const kept = await stopKeepingRoute("chromium", Infinity);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(kept.route.removals).toBe(2);

    // Kept again by a browser which says so: the user is told, without being blocked.
    const refused = await stopKeepingRoute("chromium", Infinity);
    refused.probe.silent = () => false;
    await vi.advanceTimersByTimeAsync(10_000);
    const { removals } = refused.route;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refused.route.removals).toBe(removals);
    expect(refused.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: false,
      error: "proxy_unavailable",
    });
  });

  it("a connection asked for meanwhile is not stopped with it", async () => {
    const { controller, owned, route } = await stopKeepingRoute("chromium", 1);
    expect(await within(controller.connect("frankfurt-01"), 60_000)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect([route.removals, owned()]).toEqual([1, true]);
  });
});
