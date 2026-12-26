// SPDX-License-Identifier: MPL-2.0

import { localExpiry } from "../../src/core/api/types";
import { computeRefreshAt } from "../../src/core/background/session-refresh";
import { SilentAlarmWatch } from "../../src/core/background/silent-alarms";
import {
  ALARM_EXPIRY,
  ALARM_REFRESH,
  PROXY_EXPIRY_MARGIN_MS,
  SILENT_ALARM_CHECK_MS,
} from "../../src/core/shared/config";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const LIFETIME = 10 * MINUTE;
const PROTECTED = { status: "connected", protected: true, error: null };

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) await new Promise<void>((done) => setImmediate(done));
};

/**
 * A connected browser which delivers its alarms as Chrome does since its version 153: by the
 * clock of the device, and none before the time at which the last one was delivered. It stops
 * a worker which nothing has used for thirty seconds; an alarm or a page starts the next one.
 */
async function browser({ watched = true } = {}) {
  let elapsed = 0;
  let correction = 0;
  let created = 0;
  const server = () => NOW + elapsed;
  const local = () => server() + correction;
  const alarms = new Map<string, number>();
  let lastDelivery = -Infinity;
  let noted: unknown;
  let usedAt = 0;
  let awake = true;
  let h!: Harness;
  let watch: SilentAlarmWatch;
  vi.spyOn(performance, "now").mockImplementation(() => 50_000 + elapsed);

  function wire(next: Harness) {
    h = next;
    h.identity.deviceId = "browser-device-1";
    h.setNow(local());
    h.alarms.scheduleSession = async (session, refreshAt = computeRefreshAt(session, local())) => {
      if (refreshAt === null) alarms.delete(ALARM_REFRESH);
      else alarms.set(ALARM_REFRESH, refreshAt);
      alarms.set(ALARM_EXPIRY, localExpiry(session) - PROXY_EXPIRY_MARGIN_MS);
    };
    h.alarms.scheduleRetry = async (when) => void alarms.set(ALARM_REFRESH, when);
    h.alarms.clearRefresh = async () => void alarms.delete(ALARM_REFRESH);
    vi.spyOn(h.api, "createProxySession").mockImplementation(async () =>
      proxySession(
        `session-${String(++created)}`,
        "frankfurt-01",
        new Date(server()).toISOString(),
        new Date(server() + LIFETIME).toISOString(),
      ),
    );
    const { controller } = h;
    watch = new SilentAlarmWatch({
      storage: { read: async () => noted, write: async (at) => void (noted = at) },
      inUse: () => controller.isSessionInUse(),
      relieve: () => controller.relieveSilentAlarms(),
      now: local,
    });
  }
  async function begin() {
    awake = true;
    usedAt = elapsed;
    wire(
      createHarness({
        persisted: h.storage.persisted,
        transient: structuredClone(h.storage.transient),
        security: h.securityStorage.state!,
        ...(h.proxy.active ? { activeProxy: h.proxy.active } : {}),
        safety: h.safety,
      }),
    );
    await h.controller.initialize();
    await h.controller.startupConnectionSettled();
    if (watched) await watch.restore();
  }

  wire(createHarness({ persisted: authenticatedState() }));
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  const over = () => !!h.proxy.active && Date.parse(h.proxy.active.expiresAt) <= server();

  const scene = {
    controller: () => h.controller,
    created: () => created,
    awake: () => awake,
    set(ms: number) {
      correction += ms;
      h.setNow(local());
    },
    /** A page asks for something. Returns whether the credentials it uses are over. */
    async page() {
      const failed = over();
      if (!awake) await begin();
      usedAt = elapsed;
      h.controller.noteRequest();
      if (watched) watch.check();
      await settle();
      return failed;
    },
    /** The time passes, without any page. Returns for how many seconds the session was over. */
    async pass(duration: number) {
      let seconds = 0;
      for (let second = 0; second < duration / SECOND; second += 1) {
        elapsed += SECOND;
        h.setNow(local());
        // What runs in a worker ends with it.
        if (awake) {
          vi.advanceTimersByTime(SECOND);
          await settle();
        }
        if (awake && elapsed - usedAt >= 30 * SECOND) {
          awake = false;
          vi.clearAllTimers();
        }
        const due = [...alarms].filter(([, when]) => when <= local());
        if (due.length > 0 && lastDelivery <= local()) {
          lastDelivery = local();
          for (const [name] of due) alarms.delete(name);
          if (!awake) await begin();
          usedAt = elapsed;
          if (watched) watch.delivered();
          for (const [name] of due) await h.controller.handleAlarm(name);
          await settle();
        }
        if (over()) seconds += 1;
      }
      return seconds;
    },
    /** A page asks for something every twenty seconds. Returns how many of them failed. */
    async browse(duration: number) {
      let failed = 0;
      for (let time = 0; time < duration; time += 20 * SECOND) {
        await scene.pass(20 * SECOND);
        if (await scene.page()) failed += 1;
      }
      return failed;
    },
  };
  return scene;
}

describe("a session in use while the browser keeps its alarms silent", () => {
  it("OK ATT1 a session is renewed on time while a clock set back keeps its alarms silent", async () => {
    const b = await browser();
    // The first renewal is the last alarm which the browser delivers.
    expect(await b.pass(9 * MINUTE)).toBe(0);
    expect(b.created()).toBe(2);

    await b.pass(MINUTE);
    b.set(-2 * HOUR);
    expect(await b.page()).toBe(false);
    expect(await b.browse(50 * MINUTE)).toBe(0);
    expect(b.controller().getSnapshot()).toMatchObject(PROTECTED);
    // One renewal every eight minutes and a half, as with a clock left alone.
    expect(b.created()).toBeGreaterThanOrEqual(7);
    expect(b.created()).toBeLessThanOrEqual(8);
  });

  it("is over again and again without this watch", async () => {
    const b = await browser({ watched: false });
    await b.pass(10 * MINUTE);
    b.set(-2 * HOUR);
    await b.page();
    expect(await b.browse(50 * MINUTE)).toBeGreaterThanOrEqual(4);
  });

  it("does not keep the worker alive, and begins again with the first page after a rest", async () => {
    const b = await browser();
    await b.pass(9 * MINUTE);
    b.set(-2 * HOUR);
    await b.page();
    await b.pass(MINUTE);
    expect(b.awake()).toBe(false);
    const created = b.created();
    // The renewal is due by now, and no alarm tells it.
    await b.pass(7.5 * MINUTE);
    expect(b.created()).toBe(created);
    expect(await b.page()).toBe(false);
    expect(b.created()).toBe(created + 1);
    expect(b.controller().getSnapshot()).toMatchObject(PROTECTED);
  });

  it("no longer needs it once the clock has caught up", async () => {
    const b = await browser();
    await b.pass(9 * MINUTE);
    b.set(-15 * MINUTE);
    await b.page();
    expect(await b.browse(20 * MINUTE)).toBe(0);
    const created = b.created();

    // The alarms are back: the worker sleeps between two renewals.
    expect(await b.pass(20 * MINUTE)).toBe(0);
    expect(b.awake()).toBe(false);
    expect(b.created()).toBeGreaterThan(created);
  });

  it("OK ATT1 nothing changes when the clock goes forward by mistake", async () => {
    const created: number[] = [];
    for (const watched of [true, false]) {
      const b = await browser({ watched });
      await b.pass(9 * MINUTE);
      b.set(3 * HOUR);
      for (let page = 0; page < 10; page += 1) {
        expect(await b.page()).toBe(false);
        await b.pass(SECOND);
      }
      created.push(b.created());
      vi.restoreAllMocks();
    }
    expect(created[0]).toBe(created[1]);
  });
});

describe("the watch of silent alarms", () => {
  function watching(noted?: unknown) {
    const state = { now: NOW, inUse: true };
    const relieve = vi.fn(async () => undefined);
    const write = vi.fn(async () => undefined);
    const watch = new SilentAlarmWatch({
      storage: { read: async () => noted, write },
      inUse: () => state.inUse,
      relieve,
      now: () => state.now,
    });
    return { state, relieve, write, watch };
  }

  it("runs once at a time, however often it is asked for", async () => {
    const w = watching(NOW + HOUR);
    await w.watch.restore();
    for (let call = 0; call < 50; call += 1) w.watch.check();
    expect(w.relieve).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * SILENT_ALARM_CHECK_MS);
    expect(w.relieve).toHaveBeenCalledTimes(4);
  });

  it("ends with the session, with the silence and with an alarm", async () => {
    for (const end of ["session", "silence", "alarm"]) {
      const w = watching(NOW + HOUR);
      await w.watch.restore();
      if (end === "session") w.state.inUse = false;
      else if (end === "silence") w.state.now = NOW + HOUR;
      else w.watch.delivered();
      await vi.advanceTimersByTimeAsync(10 * SILENT_ALARM_CHECK_MS);
      expect(w.relieve, end).toHaveBeenCalledTimes(1);
    }
  });

  it("ignores what storage cannot tell, and prefers an alarm received meanwhile", async () => {
    for (const noted of [undefined, null, "soon", Number.NaN]) {
      const w = watching(noted);
      await w.watch.restore();
      expect(w.relieve).not.toHaveBeenCalled();
    }
    const w = watching(NOW + HOUR);
    const restored = w.watch.restore();
    w.watch.delivered();
    await restored;
    expect(w.write).toHaveBeenCalledWith(NOW);
    expect(w.relieve).not.toHaveBeenCalled();
  });

  it("goes on when what it does fails", async () => {
    const w = watching(NOW + HOUR);
    w.relieve.mockRejectedValue(new Error("refused"));
    await w.watch.restore();
    await vi.advanceTimersByTimeAsync(SILENT_ALARM_CHECK_MS);
    expect(w.relieve).toHaveBeenCalledTimes(2);
  });
});
