// SPDX-License-Identifier: MPL-2.0

import { ApiError, ProxyCreationUncertainError } from "../../src/core/api/client";
import { SafetyError } from "../../src/core/background/network-safety";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { ALARM_RECONNECT, STABLE_CONNECTION_MS } from "../../src/core/shared/config";
import type { SecurityState } from "../../src/core/shared/security";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;
type Setting = "proxy" | "WebRTC";

const OTHER = "controlled_by_other_extensions";
const FREE = "controllable_by_this_extension";
const HELD = {
  proxy: "proxy_controlled_by_extension",
  WebRTC: "webrtc_control_unavailable",
} as const;

let now = NOW;
let created = 0;
let harnesses: Harness[] = [];

/** Time passes for the timers of the worker, and the browser delivers the alarm which is due. */
async function advance(milliseconds: number) {
  now += milliseconds;
  for (const h of harnesses) h.setNow(now);
  await vi.advanceTimersByTimeAsync(milliseconds);
  for (const h of harnesses)
    if (h.alarms.reconnectAt !== null && h.alarms.reconnectAt <= now) {
      h.alarms.reconnectAt = null;
      await h.controller.handleAlarm(ALARM_RECONNECT);
    }
  await vi.advanceTimersByTimeAsync(0);
}

function harness(options: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness({ persisted: authenticatedState(), ...options });
  h.identity.deviceId = "browser-device-1";
  h.setNow(now);
  // Each session is issued when it is asked for, and lasts for hours.
  h.api.sessions = {
    shift: () => {
      const at = (offset: number) => new Date(now + offset).toISOString();
      return proxySession(`session-${String(++created)}`, "", at(0), at(8 * 3_600_000));
    },
  } as unknown as typeof h.api.sessions;
  harnesses.push(h);
  return h;
}

async function connected(killSwitch = true, options: Parameters<typeof createHarness>[0] = {}) {
  const h = harness(options);
  await h.controller.initialize();
  expect(await h.controller.updateSecurityPreferences(killSwitch, true)).toEqual({ ok: true });
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  h.api.proofs = [];
  return h;
}

function takeProxy(h: Harness) {
  Object.assign(h.proxy, { level: OTHER, active: null, blockingRoute: false });
  return h.controller.handleProxyControlLost(OTHER);
}

function giveProxyBack(h: Harness) {
  h.proxy.level = FREE;
  return h.controller.handleProxyControlLost(FREE);
}

function takeWebRtc(h: Harness) {
  h.safety.status.webRtcProtected = false;
  vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
    // Giving up our own request needs nothing of the extension which holds the setting.
    if (enabled) throw new SafetyError("webrtc_control_unavailable");
  });
  return h.controller.handlePrivacyChange();
}

function giveWebRtcBack(h: Harness) {
  vi.mocked(h.safety.setWebRtc).mockRestore();
  return h.controller.handlePrivacyChange();
}

const take = (h: Harness, setting: Setting) => (setting === "proxy" ? takeProxy(h) : takeWebRtc(h));
const giveBack = (h: Harness, setting: Setting) =>
  setting === "proxy" ? giveProxyBack(h) : giveWebRtcBack(h);

/** The browser stops this worker: the next one starts on what it stored and left in place. */
function nextWorker(h: Harness, patch: (state: SecurityState) => SecurityState = (state) => state) {
  harnesses = harnesses.filter((other) => other !== h);
  const next = harness({
    persisted: h.storage.persisted,
    transient: h.storage.transient,
    security: patch(structuredClone(h.securityStorage.state!)),
    safety: h.safety,
  });
  Object.assign(next.proxy, {
    level: h.proxy.level,
    active: h.proxy.active,
    blockingRoute: h.proxy.blockingRoute,
    foreignProxy: h.proxy.foreignProxy,
  });
  return next;
}

function expectWaiting(h: Harness, killSwitch: boolean, delay: number) {
  expect(h.controller.getSnapshot()).toMatchObject({
    status: killSwitch ? "blocked" : "disconnected",
    protected: false,
    protectionRequested: true,
    trafficBlocked: killSwitch,
    error: null,
    nextRetryAt: now + delay,
  });
  expect(h.api.proofs).toEqual([]);
}

/** Nothing comes back by itself, however long one waits. */
async function expectNoConnection(h: Harness) {
  await advance(3_600_000);
  await advance(3_600_000);
  expect(h.api.proofs).toEqual([]);
  expect(h.controller.getSnapshot().protected).toBe(false);
}

async function expectOneConnection(h: Harness, after = 1_000) {
  await advance(after - 1);
  expect(h.api.proofs).toEqual([]);
  await advance(1);
  expect(h.api.proofs).toHaveLength(1);
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "connected",
    protected: true,
    error: null,
  });
  // Neither the alarm of a worker which would have ended nor a later event makes another.
  await h.controller.handleProxyControlLost("controlled_by_this_extension");
  await h.controller.handlePrivacyChange();
  await advance(60_000);
  expect(h.api.proofs).toHaveLength(1);
}

beforeEach(() => {
  now = NOW;
  created = 0;
  harnesses = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("protection stopped only by a setting which another extension holds", () => {
  it("OK REP3 connects once by itself after the last held setting is given back", async () => {
    for (const killSwitch of [true, false])
      for (const [first, second] of [
        ["proxy", "WebRTC"],
        ["WebRTC", "proxy"],
      ] as const) {
        const h = await connected(killSwitch);
        await take(h, first);
        await take(h, second);
        await advance(60_000);
        expect(h.api.proofs).toEqual([]);

        const from = h.snapshots.length;
        await giveBack(h, first);
        expect(h.controller.getSnapshot()).toMatchObject({
          error: HELD[second],
          protected: false,
          nextRetryAt: null,
        });
        await advance(60_000);
        expect(h.api.proofs).toEqual([]);

        await giveBack(h, second);
        expectWaiting(h, killSwitch, 1_000);
        await expectOneConnection(h);
        // Said to be protected once connected only, the pages being held back until then.
        const shown = h.snapshots.slice(from);
        const confirmed = shown.findIndex((snapshot) => snapshot.protected);
        expect(shown[confirmed]!.status).toBe("connected");
        if (killSwitch)
          expect(shown.slice(0, confirmed).map(({ blockingScope }) => blockingScope)).not.toContain(
            "none",
          );
        vi.restoreAllMocks();
      }
  });

  it("OK REP3 never connects after a disconnection asked for during the hold or the wait", async () => {
    for (const killSwitch of [true, false])
      for (const setting of ["proxy", "WebRTC"] as const) {
        const during = await connected(killSwitch);
        await take(during, setting);
        expect(await during.controller.disconnect()).toEqual({ ok: true });
        await giveBack(during, setting);
        await expectNoConnection(during);

        const waiting = await connected(killSwitch);
        await take(waiting, setting);
        await giveBack(waiting, setting);
        await advance(500);
        expect(await waiting.controller.disconnect()).toEqual({ ok: true });
        await expectNoConnection(waiting);
        for (const h of [during, waiting]) {
          expect(h.controller.getSnapshot()).toMatchObject({
            status: "disconnected",
            protectionRequested: false,
            trafficBlocked: false,
            error: null,
          });
          expect(h.securityStorage.state).not.toHaveProperty("heldSince");
        }
        vi.restoreAllMocks();
      }
  });

  it("OK REP3 a VPN which serves the pages is never replaced without being asked", async () => {
    for (const setting of ["proxy", "WebRTC"] as const) {
      const h = await connected(false);
      await take(h, setting);
      // The extension of a lower priority is in service under the one which lets go.
      h.proxy.foreignProxy = true;
      await giveBack(h, setting);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: false,
        protectionRequested: true,
        error: null,
        nextRetryAt: null,
      });
      await expectNoConnection(h);

      // An update of this extension gives it the priority, not the place of that VPN.
      const updated = nextWorker(h);
      await updated.controller.initialize();
      await updated.controller.startupConnectionSettled();
      expect(updated.controller.getSnapshot()).toMatchObject({ protected: false, error: null });
      await expectNoConnection(updated);

      // That VPN stopped too: nothing else keeps protection down.
      updated.proxy.foreignProxy = false;
      await updated.controller.handleProxyControlLost(FREE);
      await expectOneConnection(updated);
      vi.restoreAllMocks();
    }
  });

  it("OK REP3 extensions which contend for the setting get longer delays, then a click", async () => {
    for (const setting of ["proxy", "WebRTC"] as const) {
      const h = await connected();
      for (const delay of [1_000, 30_000, 60_000, 120_000, 300_000]) {
        await take(h, setting);
        await advance(1_000);
        await giveBack(h, setting);
        expectWaiting(h, true, delay);
        await advance(delay);
        expect(h.api.proofs).toHaveLength(1);
        expect(h.controller.getSnapshot().protected).toBe(true);
        h.api.proofs = [];
      }
      await take(h, setting);
      await giveBack(h, setting);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "blocked",
        error: null,
        nextRetryAt: null,
      });
      await expectNoConnection(h);
      // Nor when it is taken for longer from then on: the user decides.
      await take(h, setting);
      await advance(STABLE_CONNECTION_MS);
      expect(h.controller.getSnapshot().error).toBe(HELD[setting]);
      await giveBack(h, setting);
      await expectNoConnection(h);

      expect(await h.controller.retryConnection()).toEqual({ ok: true });
      h.api.proofs = [];
      await take(h, setting);
      await giveBack(h, setting);
      expectWaiting(h, true, 1_000);
      vi.restoreAllMocks();
    }
  });

  it("explains no longer by WebRTC a wait for a click once both settings returned", async () => {
    const h = await connected();
    for (const delay of [1_000, 30_000, 60_000, 120_000, 300_000]) {
      await take(h, "proxy");
      await giveBack(h, "proxy");
      await advance(delay);
      expect(h.controller.getSnapshot().protected).toBe(true);
    }
    await take(h, "WebRTC");
    expect(h.controller.getSnapshot().error).toBe(HELD.WebRTC);
    await take(h, "proxy");
    await giveBack(h, "WebRTC");
    expect(h.controller.getSnapshot().error).toBe(HELD.proxy);
    await giveBack(h, "proxy");
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      error: null,
      nextRetryAt: null,
    });
  });
});

describe.each([true, false])("a setting given back (kill switch: %s)", (killSwitch) => {
  it.each(["proxy", "WebRTC"] as const)(
    "resumes each time one which was held for long (%s)",
    async (setting) => {
      const h = await connected(killSwitch);
      for (let hold = 0; hold < 8; hold += 1) {
        await take(h, setting);
        await advance(STABLE_CONNECTION_MS);
        await giveBack(h, setting);
        await advance(1_000);
        expect.soft([hold, h.controller.getSnapshot().protected]).toEqual([hold, true]);
      }
      expect(h.api.proofs).toHaveLength(8);
    },
  );

  it("starts the delays over once the connection has lasted", async () => {
    const h = await connected(killSwitch);
    for (let takeover = 0; takeover < 7; takeover += 1) {
      await advance(STABLE_CONNECTION_MS);
      await takeProxy(h);
      h.api.proofs = [];
      await giveProxyBack(h);
      expectWaiting(h, killSwitch, 1_000);
      await advance(1_000);
      expect(h.controller.getSnapshot().protected).toBe(true);
    }
  });

  it.each([
    ["proxy", "email_verification_required"],
    ["WebRTC", "email_verification_required"],
    ["proxy", "device_limit"],
    ["WebRTC", "device_limit"],
    ["proxy", "server_full"],
    ["WebRTC", "server_full"],
  ] as const)("does not resume what the service refused first (%s, %s)", async (setting, code) => {
    const h = harness();
    await h.controller.initialize();
    await h.controller.updateSecurityPreferences(killSwitch, true);
    h.api.createError = new ApiError(code, 409);
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot().error).toBe(code);
    h.api.proofs = [];
    h.api.createError = null;

    await take(h, setting);
    expect(h.securityStorage.state).not.toHaveProperty("heldSince");
    await giveBack(h, setting);
    expect(h.controller.getSnapshot()).toMatchObject({ error: code, nextRetryAt: null });
    await expectNoConnection(h);
    expect(h.controller.getSnapshot().error).toBe(code);
  });

  it("names a permission which is still missing, and resumes once it is given too", async () => {
    const h = await connected(killSwitch);
    await takeWebRtc(h);
    const control = vi
      .spyOn(h.proxy, "assertControllable")
      .mockRejectedValue(new ProxyControlError("host_permissions_required"));
    await giveWebRtcBack(h);
    expect(h.controller.getSnapshot().error).toBe("host_permissions_required");
    // The settings which change meanwhile do not hide what is missing.
    await h.controller.handlePrivacyChange();
    await expectNoConnection(h);
    expect(h.controller.getSnapshot().error).toBe("host_permissions_required");

    control.mockRestore();
    await h.controller.handleProxyPermissionsChanged();
    expect(h.api.proofs).toHaveLength(1);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
  });

  it("resumes a protection which a missing permission had stopped before", async () => {
    const h = await connected(killSwitch);
    const control = vi
      .spyOn(h.proxy, "assertControllable")
      .mockRejectedValue(new ProxyControlError("host_permissions_required"));
    await h.controller.handleProxyPermissionsChanged();
    expect(h.controller.getSnapshot().error).toBe("host_permissions_required");
    // Another extension holds the proxy by the time the permission is granted.
    control.mockRestore();
    Object.assign(h.proxy, { level: OTHER, active: null, blockingRoute: false });
    await h.controller.handleProxyPermissionsChanged();
    expect(h.controller.getSnapshot().error).toBe("proxy_controlled_by_extension");

    await giveProxyBack(h);
    expectWaiting(h, killSwitch, 1_000);
    await expectOneConnection(h);
  });

  it.each(["proxy", "WebRTC"] as const)(
    "resumes after a hold which began while a session was being created (%s)",
    async (setting) => {
      const h = harness();
      await h.controller.initialize();
      await h.controller.updateSecurityPreferences(killSwitch, true);
      let answer!: () => void;
      h.api.createWait = new Promise((resolve) => (answer = resolve));
      const connecting = h.controller.connect("frankfurt-01");
      await vi.waitFor(() => expect(h.api.proofs).toHaveLength(1));
      await take(h, setting);
      answer();
      h.api.createWait = null;
      expect(await connecting).toMatchObject({ ok: false });
      await advance(0);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: false,
        error: HELD[setting],
      });
      // The session which could not be used is given back.
      expect(h.api.revoked).toEqual(["session-1"]);
      h.api.proofs = [];

      await giveBack(h, setting);
      expectWaiting(h, killSwitch, 1_000);
      await expectOneConnection(h);
    },
  );

  it("waits for the end of a creation which the service never answered", async () => {
    const h = harness();
    await h.controller.initialize();
    await h.controller.updateSecurityPreferences(killSwitch, true);
    let refuse!: (error: unknown) => void;
    vi.spyOn(h.api, "createProxySession").mockImplementationOnce(
      () => new Promise((_, reject) => (refuse = reject)),
    );
    const connecting = h.controller.connect("frankfurt-01");
    await vi.waitFor(() => expect(h.api.createProxySession).toHaveBeenCalledOnce());
    const until = h.securityStorage.state!.proxyCreationUncertainUntil!;
    await takeProxy(h);
    refuse(new ProxyCreationUncertainError());
    expect(await connecting).toMatchObject({ ok: false });
    await giveProxyBack(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "proxy_creation_uncertain",
      nextRetryAt: until,
    });
    await expectOneConnection(h, until - now);
  });

  it("keeps the deadline of a creation never answered when WebRTC is held after it", async () => {
    const h = harness();
    await h.controller.initialize();
    await h.controller.updateSecurityPreferences(killSwitch, true);
    h.api.createError = new ProxyCreationUncertainError();
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    h.api.createError = null;
    h.api.proofs = [];
    const until = h.securityStorage.state!.proxyCreationUncertainUntil!;
    await advance(30_000);
    await takeWebRtc(h);
    expect(h.controller.getSnapshot().error).toBe(HELD.WebRTC);
    await advance(30_000);
    await giveWebRtcBack(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "proxy_creation_uncertain",
      nextRetryAt: until,
    });
    await expectOneConnection(h, until - now);
  });

  it.each(["proxy", "WebRTC"] as const)(
    "resumes after a hold which began while the session was being renewed (%s)",
    async (setting) => {
      const h = await connected(killSwitch);
      let answer!: () => void;
      h.api.createWait = new Promise((resolve) => (answer = resolve));
      const renewing = h.controller.retryConnection();
      await vi.waitFor(() => expect(h.api.proofs).toHaveLength(1));
      await take(h, setting);
      expect(h.controller.getSnapshot()).toMatchObject({ protected: false, error: HELD[setting] });
      h.api.proofs = [];

      // Given back before the service has answered: its answer comes first.
      await giveBack(h, setting);
      await advance(10_000);
      expect(h.api.proofs).toEqual([]);
      answer();
      h.api.createWait = null;
      expect(await renewing).toMatchObject({ ok: false });
      await advance(1_000);
      expect(h.api.proofs).toHaveLength(1);
      expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
      await advance(60_000);
      expect(h.api.proofs).toHaveLength(1);
    },
  );

  it.each(["proxy", "WebRTC"] as const)(
    "creates nothing while the setting is taken again before the connection (%s)",
    async (setting) => {
      const h = await connected(killSwitch);
      await take(h, setting);
      await giveBack(h, setting);
      await advance(500);
      await take(h, setting);
      expect(h.controller.getSnapshot()).toMatchObject({
        error: HELD[setting],
        nextRetryAt: null,
      });
      // The popup reads the account meanwhile: the message stays.
      expect(await h.controller.refreshDevices()).toEqual({ ok: true });
      await advance(60_000);
      expect(h.api.proofs).toEqual([]);
      expect(h.controller.getSnapshot().error).toBe(HELD[setting]);

      await giveBack(h, setting);
      expectWaiting(h, killSwitch, 30_000);
      await expectOneConnection(h, 30_000);
    },
  );

  it.each(["proxy", "WebRTC"] as const)(
    "resumes in the worker which follows, during the hold or the wait (%s)",
    async (setting) => {
      const h = await connected(killSwitch);
      await take(h, setting);
      const held = nextWorker(h);
      await held.controller.initialize();
      expect(held.controller.getSnapshot()).toMatchObject({
        protected: false,
        error: HELD[setting],
      });
      await giveBack(held, setting);
      expectWaiting(held, killSwitch, 1_000);

      const waiting = nextWorker(held);
      await waiting.controller.initialize();
      expectWaiting(waiting, killSwitch, 1_000);
      const errors = waiting.snapshots.map(({ error }) => error);
      expect(errors.filter((error) => error !== null)).toEqual([]);
      await expectOneConnection(waiting);
    },
  );

  it("resumes at the start-up which finds the setting given back", async () => {
    const h = await connected(killSwitch);
    await takeProxy(h);
    h.proxy.level = FREE;
    const next = nextWorker(h);
    await next.controller.initialize();
    expectWaiting(next, killSwitch, 1_000);
    await expectOneConnection(next);
  });

  it.each(["proxy", "WebRTC"] as const)(
    "resumes when it is given back during the start-up which it refuses (%s)",
    async (setting) => {
      const h = await connected(killSwitch);
      await take(h, setting);
      const next = nextWorker(h);
      // The event finds a start-up which has already read who holds the setting.
      let announced: Promise<void> | undefined;
      const refusal = (error: Error) => async () => {
        announced ??= giveBack(next, setting);
        throw error;
      };
      if (setting === "proxy")
        vi.spyOn(next.proxy, "assertControllable").mockImplementationOnce(
          refusal(new ProxyControlError(OTHER)),
        );
      else
        vi.mocked(next.safety.setWebRtc).mockImplementationOnce(
          refusal(new SafetyError(HELD.WebRTC)),
        );
      await next.controller.initialize();
      await announced;
      expectWaiting(next, killSwitch, 1_000);
      await expectOneConnection(next);
    },
  );

  it("resumes when the proxy is given back while its takeover is still being handled", async () => {
    const h = await connected(killSwitch);
    let announced: Promise<void> | undefined;
    vi.spyOn(h.proxy, "getControlLevel").mockImplementationOnce(async () => {
      announced = giveProxyBack(h);
      return OTHER;
    });
    await takeProxy(h);
    await announced;
    expectWaiting(h, killSwitch, 1_000);
    await expectOneConnection(h);
  });

  it("waits for a click after a hold which an earlier version recorded", async () => {
    const h = await connected(killSwitch);
    await takeProxy(h);
    const next = nextWorker(h, (state) => {
      delete state.heldSince;
      return state;
    });
    await next.controller.initialize();
    await giveProxyBack(next);
    expect(next.controller.getSnapshot()).toMatchObject({ error: null, nextRetryAt: null });
    await expectNoConnection(next);
    expect(await next.controller.retryConnection()).toEqual({ ok: true });
  });

  it("a click during the wait makes the only connection", async () => {
    const h = await connected(killSwitch);
    await takeProxy(h);
    await giveProxyBack(h);
    await advance(500);
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
    await advance(60_000);
    expect(h.api.proofs).toHaveLength(1);
    expect(h.controller.getSnapshot().protected).toBe(true);
  });

  it("waits for a click when storage refuses to record that it resumes", async () => {
    const h = await connected(killSwitch);
    await takeProxy(h);
    const write = vi.spyOn(h.securityStorage, "write").mockRejectedValue(new Error("storage"));
    await giveProxyBack(h);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: false, nextRetryAt: null });
    write.mockRestore();
    await expectNoConnection(h);
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
  });

  it("does nothing for an account whose session is over", async () => {
    const h = await connected(killSwitch);
    await takeProxy(h);
    now = Date.parse(h.storage.persisted.auth!.expiresAt) + 1;
    h.setNow(now);
    await giveProxyBack(h);
    await expectNoConnection(h);
  });
});

describe("another VPN without the kill switch", () => {
  it("is not replaced at the end of the wait which it began during", async () => {
    const h = await connected(false);
    for (const delay of [1_000, 0]) {
      await takeProxy(h);
      await giveProxyBack(h);
      if (delay) await advance(delay);
    }
    h.api.proofs = [];
    expectWaiting(h, false, 30_000);
    h.proxy.foreignProxy = true;
    await expectNoConnection(h);
    expect(h.controller.getSnapshot()).toMatchObject({ error: null, nextRetryAt: null });
    // The user may still ask for it.
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
  });

  it("is not replaced by the start-up of an update when no worker saw it take the setting", async () => {
    const h = await connected(false);
    // The browser stopped that worker: the change of the setting reached none.
    Object.assign(h.proxy, { level: FREE, active: null, foreignProxy: true });
    h.storage.transient = { ...h.storage.transient, proxySession: null };
    const updated = nextWorker(h);
    await updated.controller.initialize();
    await updated.controller.startupConnectionSettled();
    expect(updated.controller.getSnapshot()).toMatchObject({
      protected: false,
      protectionRequested: true,
      error: null,
    });
    await expectNoConnection(updated);

    updated.proxy.foreignProxy = false;
    await updated.controller.handleProxyControlLost(FREE);
    await expectOneConnection(updated);
  });

  it("does not keep a start-up from connecting again after an ordinary failure", async () => {
    const h = await connected(false);
    await h.controller.handleProxyError("net::ERR_PROXY_CONNECTION_FAILED", true);
    const next = nextWorker(h);
    next.proxy.foreignProxy = true;
    next.securityStorage.state = {
      ...next.securityStorage.state!,
      nextRetryAt: now - 1,
      retryCause: "network_error",
    };
    delete next.securityStorage.state.connectedSince;
    next.storage.transient = { ...next.storage.transient, proxySession: null };
    await next.controller.initialize();
    await next.controller.startupConnectionSettled();
    expect(next.api.proofs).toHaveLength(1);
    expect(next.controller.getSnapshot().protected).toBe(true);
  });
});

describe("the WebRTC protection turned off during the hold", () => {
  it("resumes without the kill switch, which would need that setting", async () => {
    const h = await connected(false);
    await takeWebRtc(h);
    expect(await h.controller.updateSecurityPreferences(false, false)).toEqual({ ok: true });
    expectWaiting(h, false, 1_000);
    await advance(1_000);
    expect(h.api.proofs).toHaveLength(1);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
  });

  it("changes nothing while pages must be blocked", async () => {
    const h = await connected(true);
    await takeWebRtc(h);
    expect(await h.controller.updateSecurityPreferences(true, false)).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot().error).toBe("webrtc_control_unavailable");
    await expectNoConnection(h);
    await giveWebRtcBack(h);
    await expectOneConnection(h);
  });
});
