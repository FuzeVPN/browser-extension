// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import { ALARM_EXPIRY, ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";
import { pfSetupPopup } from "./popup-communication-fixture";

type Harness = ReturnType<typeof createHarness>;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** What the server asked for, and the part of it which passed before the sleep. */
const DELAY = 2 * MINUTE;
const AWAKE = 5 * SECOND;

const at = (time: number, id: string) =>
  proxySession(
    id,
    "frankfurt-01",
    new Date(time).toISOString(),
    new Date(time + 10 * MINUTE).toISOString(),
  );
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((done) => setImmediate(done));
};

/** macOS and Linux stop the counter of the browser during a sleep, never the time of day. */
function sleeper(h: Harness) {
  let elapsed = 50_000;
  let time = NOW;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  return {
    pass(ms: number) {
      elapsed += ms;
      h.setNow((time += ms));
    },
    sleep(ms: number) {
      h.setNow((time += ms));
    },
    now: () => time,
  };
}

interface Setup {
  h: Harness;
  clock: ReturnType<typeof sleeper>;
  alarms: string[];
}

const refusal = () => new ApiError("rate_limited", 429, DELAY / SECOND);

/** What the server refused with a delay, and the alarms which the browser then holds. */
const REFUSALS: Record<string, (killSwitch: boolean) => Promise<Setup>> = {
  "a connection": async (killSwitch) => {
    const h = harness(killSwitch);
    const clock = sleeper(h);
    await h.controller.initialize();
    vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(refusal());
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(h.alarms.reconnectAt).toBe(NOW + DELAY);
    return { h, clock, alarms: [ALARM_RECONNECT] };
  },
  "a renewal": async (killSwitch) => {
    const h = harness(killSwitch);
    const clock = sleeper(h);
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    clock.pass(8.5 * MINUTE);
    vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(refusal());
    await h.controller.handleAlarm(ALARM_REFRESH);
    // The session in use is still valid: only its end, during the sleep, ends the protection.
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: "rate_limited" });
    return { h, clock, alarms: [ALARM_REFRESH, ALARM_EXPIRY] };
  },
};

function harness(killSwitch: boolean) {
  const h = createHarness({
    persisted: authenticatedState(),
    security: { ...DEFAULT_SECURITY_STATE, killSwitchEnabled: killSwitch },
  });
  h.identity.deviceId = "browser-device-1";
  return h;
}

/** The state of the worker, and what a popup opened on it says. */
function shown(h: Harness) {
  const snapshot = h.controller.getSnapshot();
  const popup = pfSetupPopup();
  expect(popup.subject.render(snapshot, true)).toBe(true);
  return {
    protected: snapshot.protected,
    label: popup.elements.statusLabel!.textContent,
    orb: popup.elements.statusOrb!.className,
  };
}
function expectUnprotected(h: Harness) {
  const view = shown(h);
  expect(view.protected).toBe(false);
  expect(view.label).toMatch(/^status/);
  expect(view.label).not.toMatch(/^statusProtected/);
  expect(view.orb).not.toMatch(/\bconnected\b/);
}

afterEach(() => vi.restoreAllMocks());

describe("a delay of the server, then a sleep which the counter of the browser ignores", () => {
  const cases = Object.keys(REFUSALS).flatMap((name) =>
    [true, false].map((killSwitch) => ({ name, killSwitch })),
  );

  it("OK VEILLE1 the wait after the wake never exceeds that delay, and nothing claims protection", async () => {
    for (const { name, killSwitch } of cases)
      for (const first of ["alarm", "reader"]) {
        const label = `${name}, kill switch ${String(killSwitch)}, ${first} first`;
        const { h, clock, alarms } = await REFUSALS[name]!(killSwitch);
        clock.pass(AWAKE);
        clock.sleep(8 * HOUR);
        const woken = clock.now();
        const requests = h.api.proofs.length;
        h.api.sessions = [at(woken, "resumed")];

        // Before any event reaches the worker.
        expectUnprotected(h);
        if (first === "reader") {
          await h.controller.ready({ retryProfile: true });
          await settle();
          if (requests === h.api.proofs.length) expectUnprotected(h);
        }
        // Every alarm was set for a time which has passed: the browser delivers them now.
        for (const alarm of alarms) await h.controller.handleAlarm(alarm);
        await settle();

        // A retry made at once would be as good: the server has waited all night.
        if (h.proxy.active?.id !== "resumed") {
          expectUnprotected(h);
          const { nextRetryAt, trafficBlocked, protectionRequested } = h.controller.getSnapshot();
          expect(protectionRequested, label).toBe(true);
          expect(trafficBlocked, label).toBe(killSwitch);
          expect(nextRetryAt, label).toBe(h.alarms.reconnectAt);
          expect(nextRetryAt! - woken, label).toBeGreaterThan(0);
          expect(nextRetryAt! - woken, label).toBeLessThanOrEqual(DELAY - AWAKE);
          clock.pass(nextRetryAt! - woken);
          await h.controller.handleAlarm(ALARM_RECONNECT);
          await settle();
        }
        expect(h.controller.getSnapshot(), label).toMatchObject({
          status: "connected",
          protected: true,
          error: null,
        });
        expect(h.proxy.active?.id, label).toBe("resumed");
        expect(h.api.proofs, label).toHaveLength(requests + 1);
        expect(shown(h).label, label).toBe("statusProtected");
        vi.restoreAllMocks();
      }
  });

  it("does not start the wait over at each short sleep", async () => {
    const { h, clock } = await REFUSALS["a connection"]!(true);
    let awake = 0;
    h.api.sessions = [];
    while (h.api.proofs.length === 0 && awake < 2 * DELAY) {
      clock.sleep(10 * MINUTE);
      clock.pass(10 * SECOND);
      awake += 10 * SECOND;
      h.api.sessions = [at(clock.now(), "resumed")];
      await h.controller.handleAlarm(ALARM_RECONNECT);
      await settle();
      if (h.proxy.active === null) expectUnprotected(h);
    }
    expect(awake).toBeLessThanOrEqual(DELAY);
    expect(h.proxy.active?.id).toBe("resumed");
  });

  it("leaves nothing to wait for to a worker started at the wake", async () => {
    for (const { name, killSwitch } of cases) {
      const { h, clock, alarms } = await REFUSALS[name]!(killSwitch);
      clock.pass(AWAKE);
      clock.sleep(8 * HOUR);
      const next = createHarness({
        persisted: h.storage.persisted,
        security: h.securityStorage.state!,
        transient: h.storage.transient,
        safety: h.safety,
        ...(h.proxy.active ? { activeProxy: h.proxy.active } : {}),
      });
      next.identity.deviceId = "browser-device-1";
      next.setNow(clock.now());
      next.api.sessions = [at(clock.now(), "resumed")];
      expect(next.controller.getSnapshot().protected, name).toBe(false);
      for (const alarm of alarms) await next.controller.handleAlarm(alarm);
      await next.controller.startupConnectionSettled();
      await settle();
      expect(next.proxy.active?.id, name).toBe("resumed");
      expect(next.api.proofs, name).toHaveLength(1);
      vi.restoreAllMocks();
    }
  });
});
