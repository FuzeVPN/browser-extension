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

      // A failure of the network leaves the next worker nothing to wait for: see below.
      if (name === "the network is down") continue;
      // It cannot tell how much of any other delay has passed: it waits one at most.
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

  it("is made at once by the next worker when only the network had failed", async () => {
    const { h, clock } = await failed("the network is down");
    clock.pass(5 * SECOND);
    clock.set(-2 * HOUR);
    const next = restarted(h, clock.now());
    await next.controller.initialize();
    await next.controller.startupConnectionSettled();
    await settle();
    expect(connected(next)).toEqual(RESUMED);
    expect(next.api.proofs).toHaveLength(1);
  });

  it("is made at once only once for each change of the clock", async () => {
    const { h, clock } = await failed("the network is down");
    clock.set(-2 * HOUR);
    const down = (next: Harness) =>
      vi.spyOn(next.api, "getSubscription").mockRejectedValue(new NetworkError("network"));
    const next = restarted(h, clock.now());
    down(next);
    await next.controller.initialize();
    await next.controller.startupConnectionSettled();
    await settle();
    // That attempt failed too: its own delay is dated by the clock as it is now.
    const due = next.alarms.reconnectAt!;
    expect(due).toBeGreaterThan(clock.now());
    clock.pass(SECOND);
    const last = restarted(next, clock.now());
    const reads = down(last);
    await last.controller.initialize();
    await last.controller.startupConnectionSettled();
    await settle();
    expect(last.alarms.reconnectAt).toBe(due);
    expect(last.api.proofs).toHaveLength(0);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(1);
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

/** An alarm which Chrome keeps silent, and the pages which a browser without a window asks for. */
describe("a retry which only the requests of pages can make", () => {
  /** One page each second: how many of them began something. */
  async function pages(h: Harness, clock: ReturnType<typeof clocks>, seconds: number) {
    let began = 0;
    for (let second = 0; second < seconds; second += 1) {
      clock.pass(SECOND);
      if (h.controller.noteRequest()) began += 1;
      await settle();
    }
    return began;
  }

  it("OK TEMPS1 is made by the page which follows its delay when the alarm stays silent", async () => {
    const { h, clock } = await failed("the network is down");
    clock.pass(5 * SECOND);
    clock.set(-2 * HOUR);
    const attempts = vi.spyOn(h.api, "getSubscription").mockClear();
    const due = clock.now() + 25 * SECOND;

    // The first page has the alarm set again; none tries before the delay has passed.
    expect(await pages(h, clock, 24)).toBe(1);
    expect(h.alarms.reconnectAt).toBe(due);
    expect(attempts).not.toHaveBeenCalled();
    expect(h.api.proofs).toHaveLength(0);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: false, trafficBlocked: true });

    h.api.sessions = [at(clock.now() + SECOND, "resumed")];
    expect(await pages(h, clock, 1)).toBe(1);
    expect(connected(h)).toEqual(RESUMED);
    expect(await pages(h, clock, 60)).toBe(0);
    expect(h.api.proofs).toHaveLength(1);
  });

  it("never touches a connection in use, whatever the clock says of its end", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    const clock = clocks(h);
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const session = structuredClone(h.proxy.active);
    const { applyCalls, clearCalls } = h.proxy;
    const { security, transient } = structuredClone({
      security: h.securityStorage.state,
      transient: h.storage.transient,
    });
    const requests = h.api.proofs.length;

    clock.set(3 * HOUR);
    expect(await pages(h, clock, 120)).toBe(0);
    expect(h.proxy.active).toEqual(session);
    expect(h.proxy).toMatchObject({ applyCalls, clearCalls });
    expect(h.api.proofs).toHaveLength(requests);
    expect(h.api.revoked).toHaveLength(0);
    expect(h.securityStorage.state).toEqual(security);
    expect(h.storage.transient).toEqual(transient);
  });

  it("waits for the delay of the server, and sets its alarm again twice a minute at most", async () => {
    const { h, clock, wait } = await failed("the server asks for a delay");
    const requests = h.api.proofs.length;
    const set = vi.spyOn(h.alarms, "scheduleReconnect");
    clock.set(-2 * HOUR);
    const due = clock.now() + wait;
    const began = await pages(h, clock, wait / SECOND - 1);
    expect(began).toBeGreaterThan(0);
    expect(began).toBeLessThanOrEqual(3);
    expect(set.mock.calls.length).toBeLessThanOrEqual(3);
    expect(h.alarms.reconnectAt).toBe(due);
    expect(h.api.proofs).toHaveLength(requests);

    h.api.sessions = [at(due, "resumed")];
    await pages(h, clock, 1);
    expect(connected(h)).toEqual(RESUMED);
    expect(h.api.proofs).toHaveLength(requests + 1);
  });

  it("begins no start-up while the storage of the device cannot be read", async () => {
    const { h, clock } = await failed("the network is down");
    clock.pass(HOUR);
    const next = restarted(h, clock.now());
    const reads = vi
      .spyOn(next.storage, "readPersisted")
      .mockRejectedValue(new Error("storage_unavailable"));
    // A page may come before the start-up as well as after its failure.
    expect(next.controller.noteRequest()).toBe(false);
    await settle();
    expect(reads).not.toHaveBeenCalled();
    await next.controller.initialize().catch(() => undefined);
    await settle();
    const { length } = reads.mock.calls;
    expect(await pages(next, clock, 60)).toBe(0);
    expect(reads).toHaveBeenCalledTimes(length);
    // An alarm begins one, and no more than one.
    await next.controller.handleAlarm(ALARM_RECONNECT).catch(() => undefined);
    expect(reads).toHaveBeenCalledTimes(2 * length);
    expect(next.api.proofs).toHaveLength(0);
  });

  it("is looked at twice a minute at most when an attempt leaves its deadline as it was", async () => {
    const { h, clock } = await failed("the network is down");
    clock.pass(HOUR);
    const attempts = vi
      .spyOn(h.controller, "retryConnection")
      .mockResolvedValue({ ok: false, commandError: "network_error" });
    expect(await pages(h, clock, 90)).toBeLessThanOrEqual(3);
    expect(attempts.mock.calls.length).toBeLessThanOrEqual(3);
    expect(attempts).toHaveBeenCalled();
  });

  it.each(["the page", "the alarm"])(
    "is made once when a page and the alarm come together, %s first",
    async (first) => {
      // Neither attempt is declared at once: the second may come at any of these moments.
      for (let turns = 0; turns < 12; turns += 1) {
        const { h, clock } = await failed("the network is down");
        clock.pass(31 * SECOND);
        h.api.sessions = [at(clock.now(), "resumed"), at(clock.now(), "superfluous")];
        const attempts = vi.spyOn(h.controller, "retryConnection");
        const both = [
          () => void h.controller.noteRequest(),
          () => h.controller.handleAlarm(ALARM_RECONNECT),
        ];
        if (first === "the alarm") both.reverse();
        const begun = both[0]!();
        for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
        await Promise.all([begun, both[1]!()]);
        await settle();
        expect(connected(h), String(turns)).toEqual(RESUMED);
        expect(attempts, String(turns)).toHaveBeenCalledTimes(1);
        expect(h.api.proofs, String(turns)).toHaveLength(1);
        expect(h.api.revoked, String(turns)).toHaveLength(0);
        vi.restoreAllMocks();
      }
    },
  );

  it("leaves alone what the user stopped, a full location and suspended retries", async () => {
    const stopped = await failed("the network is down");
    await stopped.h.controller.disconnect();
    stopped.clock.pass(HOUR);
    expect(await pages(stopped.h, stopped.clock, 40)).toBe(0);
    expect(stopped.h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      trafficBlocked: false,
    });
    expect(stopped.h.api.proofs).toHaveLength(0);
    vi.restoreAllMocks();

    for (const error of [
      new ApiError("server_full", 409),
      new ApiError("subscription_required", 403),
    ]) {
      const h = createHarness({ persisted: authenticatedState() });
      h.identity.deviceId = "browser-device-1";
      const clock = clocks(h);
      await h.controller.initialize();
      h.api.createError = error;
      expect(await h.controller.connect("frankfurt-01"), error.code).toMatchObject({ ok: false });
      const requests = h.api.proofs.length;
      clock.pass(HOUR);
      expect(await pages(h, clock, 40), error.code).toBe(0);
      expect(h.api.proofs, error.code).toHaveLength(requests);
      vi.restoreAllMocks();
    }
  });

  it("is not made while the user is stopping the protection", async () => {
    const { h, clock } = await failed("the network is down");
    clock.pass(HOUR);
    const stop = h.controller.disconnect();
    expect(h.controller.noteRequest()).toBe(false);
    expect(await stop).toEqual({ ok: true });
    await settle();
    expect(h.api.proofs).toHaveLength(0);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnected" });
  });
});
