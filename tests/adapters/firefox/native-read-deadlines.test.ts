// SPDX-License-Identifier: MPL-2.0

import {
  operationsHurtByLostAnswer,
  operationsHurtBySlowness,
  operationsLostToSilence,
  readsHidingTakeover,
  readsRetainingStop,
  silencesRetainingStop,
} from "../../common/native-browser";

describe("Firefox settings and rules which are never answered", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("never keep an explicit stop waiting", async () => {
    expect(await readsRetainingStop("firefox")).toEqual([]);
  }, 30_000);

  it("still withdraw the protection when another extension takes the proxy", async () => {
    expect(await readsHidingTakeover("firefox")).toEqual([]);
  }, 30_000);
});

describe("Firefox settings and rules which are answered late, or no more", () => {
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
      expect(await operationsHurtBySlowness("firefox", delay)).toEqual([]);
    },
    30_000,
  );

  it("silent read: one lost answer changes the outcome of nothing", async () => {
    expect(await operationsHurtByLostAnswer("firefox")).toEqual([]);
  }, 30_000);

  it("silent read: a browser which answers again finds its operation resumed", async () => {
    expect(await operationsLostToSilence("firefox")).toEqual([]);
  }, 30_000);

  it("silent read: a stop ends all the same", async () => {
    expect(await silencesRetainingStop("firefox", 6_000)).toEqual([]);
  }, 30_000);
});
