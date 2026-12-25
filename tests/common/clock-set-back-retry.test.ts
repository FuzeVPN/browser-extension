// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import { ALARM_RECONNECT, PROXY_CREATION_UNCERTAINTY_MS } from "../../src/core/shared/config";
import { ExtensionSecurityStorage } from "../../src/core/storage/security-storage";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const FIVE_MINUTES = 300 * SECOND;

const at = (time: number, id: string) =>
  proxySession(
    id,
    "frankfurt-01",
    new Date(time).toISOString(),
    new Date(time + 600_000).toISOString(),
  );
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((done) => setImmediate(done));
};

/** The time of the system, which may be corrected, and the time which really passes. */
function clocks(h: Harness) {
  let elapsed = 50_000;
  let time = NOW;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  return {
    pass(ms: number) {
      elapsed += ms;
      h.setNow((time += ms));
    },
    set(ms: number) {
      h.setNow((time += ms));
    },
    now: () => time,
  };
}

/** What makes the first attempt fail, and how long the retry is then to wait. */
const FAILURES: Record<string, { fail(h: Harness): void; wait: number }> = {
  "the network is down": {
    fail: (h) =>
      void vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network")),
    wait: 30 * SECOND,
  },
  "the server refuses without a delay": {
    fail: (h) =>
      void vi
        .spyOn(h.api, "createProxySession")
        .mockRejectedValueOnce(new ApiError("rate_limited", 429)),
    wait: 30 * SECOND,
  },
  "the server asks for a delay": {
    fail: (h) =>
      void vi
        .spyOn(h.api, "createProxySession")
        .mockRejectedValueOnce(new ApiError("rate_limited", 429, 90)),
    wait: 90 * SECOND,
  },
  "a session request got no answer": {
    fail: (h) =>
      void vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(new NetworkError("timeout")),
    wait: PROXY_CREATION_UNCERTAINTY_MS,
  },
};

async function failed(name: string) {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  const clock = clocks(h);
  await h.controller.initialize();
  FAILURES[name]!.fail(h);
  expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
  const { wait } = FAILURES[name]!;
  expect(h.alarms.reconnectAt, name).toBe(NOW + wait);
  expect(h.controller.getSnapshot(), name).toMatchObject({
    protected: false,
    trafficBlocked: true,
  });
  return { h, clock, wait };
}

/** The worker which the browser starts next, with what the previous one stored. */
function restarted(h: Harness, now: number) {
  const next = createHarness({
    persisted: h.storage.persisted,
    security: h.securityStorage.state!,
    transient: h.storage.transient,
  });
  next.identity.deviceId = "browser-device-1";
  next.setNow(now);
  next.api.sessions = [at(now, "resumed")];
  return next;
}

const connected = (h: Harness) => ({
  status: h.controller.getSnapshot().status,
  session: h.proxy.active?.id ?? null,
});
const RESUMED = { status: "connected", session: "resumed" };

afterEach(() => vi.restoreAllMocks());

describe("a retry which waits while the system clock is set back", () => {
  it("OK TEMPS1 is made once its delay has passed, by this worker or by the next", async () => {
    for (const name of Object.keys(FAILURES)) {
      const { h, clock, wait } = await failed(name);
      clock.pass(5 * SECOND);
      clock.set(-2 * HOUR);
      clock.pass(wait - 5 * SECOND);
      h.api.sessions = [at(clock.now(), "resumed")];
      await h.controller.handleAlarm(ALARM_RECONNECT);
      expect(connected(h), name).toEqual(RESUMED);
      vi.restoreAllMocks();

      // The next worker cannot tell how much of the delay has passed: it waits one at most.
      const earlier = await failed(name);
      earlier.clock.pass(5 * SECOND);
      earlier.clock.set(-2 * HOUR);
      const next = restarted(earlier.h, earlier.clock.now());
      await next.controller.initialize();
      await settle();
      const due = next.alarms.reconnectAt!;
      expect(due - earlier.clock.now(), name).toBe(wait);
      expect(next.api.proofs, name).toHaveLength(0);

      // And it is stored: the worker which that alarm starts does not wait another one.
      const last = restarted(next, due);
      await last.controller.handleAlarm(ALARM_RECONNECT);
      await last.controller.startupConnectionSettled();
      await settle();
      expect(connected(last), name).toEqual(RESUMED);
      vi.restoreAllMocks();
    }
  });

  it.each(Object.keys(FAILURES))(
    "is made for a reader when the browser keeps its alarm until the previous time (%s)",
    async (name) => {
      const { h, clock, wait } = await failed(name);
      clock.pass(5 * SECOND);
      clock.set(-2 * HOUR);
      // The popup which polls has the alarm set again for the time which is right now.
      await h.controller.ready({ retryProfile: true });
      await settle();
      const due = clock.now() + wait - 5 * SECOND;
      expect(h.alarms.reconnectAt).toBe(due);
      expect(h.controller.getSnapshot().nextRetryAt).toBe(due);
      expect(h.api.proofs.length).toBeLessThanOrEqual(1);
      const requests = h.api.proofs.length;

      clock.pass(wait - 5 * SECOND);
      h.api.sessions = [at(clock.now(), "resumed")];
      for (let read = 0; read < 3; read += 1) {
        await h.controller.ready({ retryProfile: true });
        await settle();
      }
      expect(connected(h)).toEqual(RESUMED);
      expect(h.api.proofs).toHaveLength(requests + 1);
    },
  );

  it.each(Object.keys(FAILURES))("never ends its delay early (%s)", async (name) => {
    const { h, clock, wait } = await failed(name);
    const requests = h.api.proofs.length;
    clock.pass(5 * SECOND);
    clock.set(-2 * HOUR);
    clock.pass(wait - 6 * SECOND);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    await h.controller.ready({ retryProfile: true });
    await settle();
    expect(h.api.proofs).toHaveLength(requests);
    expect(h.alarms.reconnectAt).toBe(clock.now() + SECOND);
  });

  it("keeps the delay which the server imposed on the next worker as well", async () => {
    const { h, clock } = await failed("the server asks for a delay");
    clock.set(-2 * HOUR);
    const next = restarted(h, clock.now());
    await next.controller.initialize();
    expect(await next.controller.retryConnection()).toEqual({
      ok: false,
      commandError: "rate_limited",
    });
    expect(next.api.proofs).toHaveLength(0);
    expect(next.alarms.reconnectAt).toBe(clock.now() + 90 * SECOND);
  });

  it("is made as soon as possible after a sleep which this worker did not count", async () => {
    const { h, clock } = await failed("the network is down");
    clock.set(8 * HOUR);
    h.api.sessions = [at(clock.now(), "resumed")];
    await h.controller.ready();
    await settle();
    expect(connected(h)).toEqual(RESUMED);
  });

  it("is not made for a reader once the user has stopped it", async () => {
    const { h, clock } = await failed("the network is down");
    await h.controller.disconnect();
    clock.set(HOUR);
    await h.controller.ready({ retryProfile: true });
    await settle();
    expect(h.api.proofs).toHaveLength(0);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      trafficBlocked: false,
    });
  });

  it("leaves a date without its delay as an earlier version stored it", async () => {
    const { h, clock } = await failed("the network is down");
    delete h.securityStorage.state!.nextRetryAfterMs;
    clock.set(-HOUR);
    const next = restarted(h, clock.now());
    await next.controller.initialize();
    await settle();
    expect(next.alarms.reconnectAt).toBe(NOW + 30 * SECOND);
    // It counts from now on: this worker does not wait for the time of the day either.
    expect(next.securityStorage.state!.nextRetryAt).toBe(NOW + 30 * SECOND);
  });

  it("stores no delay without its date, nor one which is none", async () => {
    let stored: Record<string, unknown> = {};
    vi.stubGlobal("browser", {
      storage: { local: { get: () => Promise.resolve(stored) } },
    });
    try {
      const read = (security: object) => {
        stored = { fuzevpnSecurityState: { protectionRequested: true, ...security } };
        return new ExtensionSecurityStorage().read(false, null);
      };
      const delay = async (security: object) => (await read(security)).nextRetryAfterMs;
      expect(await delay({ nextRetryAt: NOW, nextRetryAfterMs: 30_000 })).toBe(30_000);
      expect(await delay({ nextRetryAt: null, nextRetryAfterMs: 30_000 })).toBeUndefined();
      for (const invalid of [0, -1, 1.5, "30000", null])
        expect(await delay({ nextRetryAt: NOW, nextRetryAfterMs: invalid })).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not grow beyond the longest delay which it chooses", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    const clock = clocks(h);
    await h.controller.initialize();
    h.api.createError = new ApiError("rate_limited", 429);
    await h.controller.connect("frankfurt-01");
    for (let attempt = 0; attempt < 8; attempt += 1) {
      clock.set(-HOUR);
      const next = restarted(h, clock.now());
      await next.controller.initialize();
      expect(next.alarms.reconnectAt! - clock.now()).toBeLessThanOrEqual(FIVE_MINUTES);
      clock.pass(FIVE_MINUTES);
      await h.controller.handleAlarm(ALARM_RECONNECT);
    }
    expect(h.api.proofs.length).toBeGreaterThan(5);
  });
});
