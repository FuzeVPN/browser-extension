// SPDX-License-Identifier: MPL-2.0

import { localExpiry } from "../../src/core/api/types";
import { computeRefreshAt } from "../../src/core/background/session-refresh";
import { ALARM_EXPIRY, ALARM_REFRESH, PROXY_EXPIRY_MARGIN_MS } from "../../src/core/shared/config";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const LIFETIME = 10 * MINUTE;

afterEach(() => vi.restoreAllMocks());

/**
 * A connected device whose clock can be corrected while time goes on. The server dates its
 * sessions by a clock which nobody corrects. The alarms are delivered as Chrome does: at
 * the time they were set for, on the clock of the device.
 */
async function connected() {
  let elapsed = 0;
  let correction = 0;
  let created = 0;
  const server = () => NOW + elapsed;
  const local = () => server() + correction;
  const alarms = new Map<string, number>();
  vi.spyOn(performance, "now").mockImplementation(() => 50_000 + elapsed);
  const wire = (h: Harness) => {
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
    return h;
  };
  let h = wire(createHarness({ persisted: authenticatedState() }));
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });

  const over = () => {
    const session = h.proxy.active;
    return !!session && Date.parse(session.expiresAt) <= server();
  };
  return {
    harness: () => h,
    created: () => created,
    over,
    setBack(ms: number) {
      correction -= ms;
      h.setNow(local());
    },
    /** The time passes; an open popup or a page reads the state, when `read` is set. */
    async pass(duration: number, read: boolean) {
      let usedAfterItsEnd = 0;
      for (let second = 0; second < duration / SECOND; second += 1) {
        elapsed += SECOND;
        h.setNow(local());
        for (const [name, when] of [...alarms])
          if (when <= local() && alarms.get(name) === when) {
            alarms.delete(name);
            await h.controller.handleAlarm(name);
          }
        if (read) {
          await h.controller.ready();
          await new Promise<void>((done) => setImmediate(done));
        }
        if (over()) usedAfterItsEnd += 1;
      }
      return usedAfterItsEnd;
    },
    async restart() {
      h = wire(
        createHarness({
          persisted: h.storage.persisted,
          transient: structuredClone(h.storage.transient),
          security: h.securityStorage.state!,
          activeProxy: h.proxy.active!,
          safety: h.safety,
        }),
      );
      await h.controller.initialize();
      await h.controller.startupConnectionSettled();
    },
  };
}

const PROTECTED = { status: "connected", protected: true, error: null };

describe("a session in use while the system clock is set back", () => {
  it.each([90 * SECOND, 3 * MINUTE, 2 * HOUR])(
    "is renewed on time by a worker which is read meanwhile (%i ms)",
    async (back) => {
      const d = await connected();
      await d.pass(4 * MINUTE, true);
      d.setBack(back);
      expect(await d.pass(25 * MINUTE, true)).toBe(0);
      expect(d.harness().controller.getSnapshot()).toMatchObject(PROTECTED);
      // A renewal every eight minutes and a half, as with a clock left alone.
      expect(d.created()).toBe(4);
    },
  );

  it("tells the next worker when it really ends", async () => {
    const d = await connected();
    await d.pass(4 * MINUTE, true);
    d.setBack(3 * MINUTE);
    await d.pass(SECOND, true);
    await d.restart();
    expect(await d.pass(LIFETIME, false)).toBe(0);
    expect(d.harness().controller.getSnapshot()).toMatchObject(PROTECTED);
  });

  it("is renewed at once by a worker which finds it issued later than now", async () => {
    const d = await connected();
    await d.pass(4 * MINUTE, false);
    d.setBack(2 * HOUR);
    await d.pass(MINUTE, false);
    expect(d.created()).toBe(1);
    await d.restart();
    await d.pass(2 * SECOND, false);
    expect(d.created()).toBe(2);
    expect(await d.pass(2 * LIFETIME, false)).toBe(0);
    expect(d.harness().controller.getSnapshot()).toMatchObject(PROTECTED);
  });
});

describe("credentials which the proxy refuses", () => {
  it("are replaced once when the clock went back since the connection", async () => {
    const d = await connected();
    await d.pass(4 * MINUTE, false);
    d.setBack(2 * HOUR);
    await d.pass(LIFETIME, false);
    expect(d.over()).toBe(true);
    const h = d.harness();
    await h.controller.handleProxyAuthenticationFailure(h.proxy.active!);
    expect(h.controller.getSnapshot()).toMatchObject(PROTECTED);
    expect(d.created()).toBe(2);
    expect(d.over()).toBe(false);

    // The next ones are refused at once: nothing is tried again without a request.
    await h.controller.handleProxyAuthenticationFailure(h.proxy.active!);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "proxy_authentication_failed",
      nextRetryAt: null,
    });
    expect(h.securityStorage.state).toMatchObject({
      retrySuspended: true,
      suspensionCause: "proxy_authentication_failed",
    });
    expect(d.created()).toBe(2);
  });

  it("are replaced once when they had served for minutes, whatever ended them", async () => {
    const d = await connected();
    await d.pass(6 * MINUTE, false);
    const h = d.harness();
    await h.controller.handleProxyAuthenticationFailure(h.proxy.active!);
    expect(h.controller.getSnapshot()).toMatchObject(PROTECTED);
    await h.controller.handleProxyAuthenticationFailure(h.proxy.active!);
    expect(h.controller.getSnapshot()).toMatchObject({ error: "proxy_authentication_failed" });
    expect(d.created()).toBe(2);
  });

  it("are not replaced when they never served", async () => {
    const d = await connected();
    await d.pass(MINUTE, false);
    const h = d.harness();
    await h.controller.handleProxyAuthenticationFailure(h.proxy.active!);
    expect(h.controller.getSnapshot()).toMatchObject({ error: "proxy_authentication_failed" });
    expect(d.created()).toBe(1);
  });
});
