// SPDX-License-Identifier: MPL-2.0

import {
  duringOperation,
  operationsHurtByLostAnswer,
  operationsHurtBySlowness,
  operationsLostToSilence,
  readsHidingTakeover,
  readsRetainingStop,
  silencesRetainingStop,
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
