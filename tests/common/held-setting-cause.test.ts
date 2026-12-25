// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { SafetyError } from "../../src/core/background/network-safety";
import { ALARM_RECONNECT } from "../../src/core/shared/config";
import { authenticatedState, createHarness, NOW } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const OTHER = "controlled_by_other_extensions";
const FREE = "controllable_by_this_extension";

async function connected() {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  return h;
}

/** Another extension takes the proxy settings, until the returned function gives them back. */
async function takeProxy(h: Harness) {
  h.proxy.level = OTHER;
  h.proxy.active = null;
  h.proxy.blockingRoute = false;
  await h.controller.handleProxyControlLost(OTHER);
  return async () => {
    h.proxy.level = FREE;
    await h.controller.handleProxyControlLost(FREE);
  };
}

/** Another extension holds the WebRTC setting, until the returned function gives it back. */
async function takeWebRtc(h: Harness) {
  h.safety.status.webRtcProtected = false;
  const setting = vi
    .spyOn(h.safety, "setWebRtc")
    .mockRejectedValue(new SafetyError("webrtc_control_unavailable"));
  await h.controller.handlePrivacyChange();
  return async () => {
    setting.mockRestore();
    await h.controller.handlePrivacyChange();
  };
}

/** What the popup reads and what the user may change while protection waits. */
async function readsAndSettings({ controller }: Harness) {
  expect(await controller.refreshAccount()).toEqual({ ok: true });
  expect(await controller.refreshDevices()).toEqual({ ok: true });
  expect(await controller.selectLocation("frankfurt-02")).toEqual({ ok: true });
}

afterEach(() => vi.restoreAllMocks());

describe("protection suspended by a setting which another extension holds", () => {
  it.each([
    ["proxy_controlled_by_extension", takeProxy],
    ["webrtc_control_unavailable", takeWebRtc],
  ] as const)("keeps saying so while it is held, without storing it (%s)", async (code, take) => {
    const h = await connected();
    const giveBack = await take(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      protectionRequested: true,
      error: code,
    });
    await readsAndSettings(h);
    expect(h.controller.getSnapshot().error).toBe(code);
    expect(h.securityStorage.state).not.toHaveProperty("suspensionCause");

    await giveBack();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protectionRequested: true,
      error: null,
    });
    // It is not shown again by a read which succeeds later.
    await readsAndSettings(h);
    expect(h.controller.getSnapshot().error).toBeNull();
  });

  it("ends with the hold when nothing must be blocked meanwhile", async () => {
    const h = await connected();
    expect(await h.controller.updateSecurityPreferences(false, false)).toEqual({ ok: true });
    const giveBack = await takeProxy(h);
    await readsAndSettings(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: false,
      error: "proxy_controlled_by_extension",
    });
    await giveBack();
    expect(h.controller.getSnapshot().error).toBeNull();
    await readsAndSettings(h);
    expect(h.controller.getSnapshot().error).toBeNull();
  });

  it.each([true, false])(
    "tells each time that the proxy is taken again (kill switch: %s)",
    async (killSwitch) => {
      const h = await connected();
      expect(await h.controller.updateSecurityPreferences(killSwitch, true)).toEqual({ ok: true });
      for (let takeover = 1; takeover <= 3; takeover += 1) {
        const giveBack = await takeProxy(h);
        expect
          .soft([takeover, h.controller.getSnapshot().error])
          .toEqual([takeover, "proxy_controlled_by_extension"]);
        await readsAndSettings(h);
        expect.soft(h.controller.getSnapshot().error).toBe("proxy_controlled_by_extension");
        // A policy may take the place of the other extension.
        h.proxy.level = "not_controllable";
        await h.controller.handleProxyControlLost("not_controllable");
        expect.soft(h.controller.getSnapshot().error).toBe("proxy_controlled_by_policy");
        await giveBack();
        expect(h.controller.getSnapshot()).toMatchObject({
          protected: false,
          protectionRequested: true,
          error: null,
        });
      }
      expect(await h.controller.disconnect()).toEqual({ ok: true });
      await takeProxy(h);
      expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });
    },
  );

  it("OK REP3 withdraws the message once the WebRTC setting returns, then connects again", async () => {
    const h = await connected();
    const proofs = h.api.proofs.length;
    const giveBack = await takeWebRtc(h);
    // The pages are blocked, but the block is not announced while WebRTC escapes it.
    expect(await h.proxy.isGuardedConfiguration()).toBe(true);
    expect(h.safety.status.trafficBlocked).toBe(true);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "error",
      protected: false,
      trafficBlocked: false,
      error: "webrtc_control_unavailable",
    });
    await giveBack();
    await h.controller.startupConnectionSettled();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      protectionRequested: true,
      trafficBlocked: true,
      webRtcProtected: true,
      error: null,
      nextRetryAt: NOW + 1_000,
    });
    // The pages stay blocked until then: nothing is connected yet.
    expect(h.api.proofs).toHaveLength(proofs);
    expect(h.alarms.reconnectAt).toBe(NOW + 1_000);

    h.setNow(NOW + 1_000);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(h.api.proofs).toHaveLength(proofs + 1);
  });

  it.each([true, false])(
    "names the setting which is still held once the other one returns (kill switch: %s)",
    async (killSwitch) => {
      for (const last of ["proxy", "WebRTC"] as const) {
        const h = await connected();
        expect(await h.controller.updateSecurityPreferences(killSwitch, true)).toEqual({
          ok: true,
        });
        const giveProxyBack = await takeProxy(h);
        const giveWebRtcBack = await takeWebRtc(h);
        const [first, second, held] =
          last === "proxy"
            ? ([giveWebRtcBack, giveProxyBack, "proxy_controlled_by_extension"] as const)
            : ([giveProxyBack, giveWebRtcBack, "webrtc_control_unavailable"] as const);
        await first();
        expect.soft([last, h.controller.getSnapshot().error]).toEqual([last, held]);
        await readsAndSettings(h);
        expect.soft([last, h.controller.getSnapshot().error]).toEqual([last, held]);
        await second();
        expect(h.controller.getSnapshot()).toMatchObject({
          protected: false,
          protectionRequested: true,
          error: null,
        });
        vi.restoreAllMocks();
      }
    },
  );

  // A VPN extension takes both, in an order of its own. Only the message about the proxy says
  // that another extension holds it, and what to do.
  it("OK REP3 names the proxy while another extension holds it along with WebRTC", async () => {
    const orders = [
      ["proxy", "WebRTC"],
      ["WebRTC", "proxy"],
    ] as const;
    for (const killSwitch of [true, false])
      for (const taken of orders)
        for (const [first, last] of orders) {
          const h = await connected();
          expect(await h.controller.updateSecurityPreferences(killSwitch, true)).toEqual({
            ok: true,
          });
          const shows = async (error: string) => {
            for (const read of [
              () => Promise.resolve(),
              () => readsAndSettings(h),
              () => h.controller.handlePrivacyChange(),
            ]) {
              await read();
              expect
                .soft([killSwitch, ...taken, first, h.controller.getSnapshot().error])
                .toEqual([killSwitch, ...taken, first, error]);
            }
          };
          const giveBack = { proxy: async () => {}, WebRTC: async () => {} };
          for (const setting of taken)
            giveBack[setting] = await { proxy: takeProxy, WebRTC: takeWebRtc }[setting](h);
          await shows("proxy_controlled_by_extension");
          await giveBack[first]();
          await shows(
            first === "proxy" ? "webrtc_control_unavailable" : "proxy_controlled_by_extension",
          );
          await giveBack[last]();
          expect(h.controller.getSnapshot()).toMatchObject({
            protected: false,
            protectionRequested: true,
            error: null,
            nextRetryAt: NOW + 1_000,
          });
          vi.restoreAllMocks();
        }
  });

  it("tells the loss of WebRTC within a second when the proxy setting does not answer", async () => {
    const h = await connected();
    let answer: () => void = () => undefined;
    const silent = new Promise<void>((resolve) => (answer = resolve));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.spyOn(h.proxy, "assertControllable").mockReturnValue(silent);
      h.safety.events.length = 0;
      const taken = takeWebRtc(h);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: false,
        error: "webrtc_control_unavailable",
      });
      // The allowance is withdrawn at once as well: no page goes on with the setting open.
      expect(h.safety.events).toContain("suspend");
      answer();
      await vi.advanceTimersByTimeAsync(1_000);
      await taken;
      expect(h.safety.status.trafficBlocked).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records the loss of WebRTC when the proxy setting never answers and browsing is not cut", async () => {
    const h = await connected();
    expect(await h.controller.updateSecurityPreferences(false, true)).toEqual({ ok: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.spyOn(h.proxy, "assertControllable").mockReturnValue(new Promise(() => undefined));
      void takeWebRtc(h);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "error",
        protected: false,
        error: "webrtc_control_unavailable",
      });
      expect(h.securityStorage.state).toMatchObject({ retrySuspended: true, heldSince: NOW });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "names the proxy once a slow browser tells that it is held too (kill switch: %s)",
    async (killSwitch) => {
      const h = await connected();
      expect(await h.controller.updateSecurityPreferences(killSwitch, true)).toEqual({ ok: true });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const read = vi.spyOn(h.proxy, "assertControllable").mockImplementation(
          () =>
            new Promise((_, reject) => {
              setTimeout(() => reject(new ProxyControlError(OTHER)), 1_500);
            }),
        );
        h.proxy.level = OTHER;
        const taken = takeWebRtc(h);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.controller.getSnapshot()).toMatchObject({
          protected: false,
          error: "webrtc_control_unavailable",
        });
        await vi.advanceTimersByTimeAsync(10_000);
        await taken;
        const told = { status: "error", error: "proxy_controlled_by_extension" };
        expect(h.controller.getSnapshot()).toMatchObject(told);

        // Its silence at the next event takes nothing back.
        read.mockReturnValue(new Promise(() => undefined));
        void h.controller.handlePrivacyChange();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.controller.getSnapshot()).toMatchObject(told);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    "names the proxy when the worker starts while both are held (kill switch: %s)",
    async (killSwitch) => {
      const h = await connected();
      expect(await h.controller.updateSecurityPreferences(killSwitch, true)).toEqual({ ok: true });
      await takeProxy(h);
      await takeWebRtc(h);
      const next = createHarness({
        persisted: h.storage.persisted,
        security: structuredClone(h.securityStorage.state!),
        safety: h.safety,
      });
      Object.assign(next.proxy, { level: OTHER, active: null, blockingRoute: false });
      await next.controller.initialize();
      expect(next.controller.getSnapshot()).toMatchObject({
        protected: false,
        protectionRequested: true,
        error: "proxy_controlled_by_extension",
      });
    },
  );

  it.each([
    ["proxy_controlled_by_extension", takeProxy, true],
    ["webrtc_control_unavailable", takeWebRtc, true],
    // Without the kill switch, no route is due which another extension could take.
    ["webrtc_control_unavailable", takeWebRtc, false],
  ] as const)(
    "tells again what the service refused once it is given back (%s, case %#)",
    async (code, take, killSwitch) => {
      const refused = "email_verification_required";
      const h = createHarness({ persisted: authenticatedState() });
      h.identity.deviceId = "browser-device-1";
      await h.controller.initialize();
      expect(await h.controller.updateSecurityPreferences(killSwitch, true)).toEqual({ ok: true });
      h.api.createError = new ApiError(refused, 403);
      expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
      expect(h.controller.getSnapshot().error).toBe(refused);

      const giveBack = await take(h);
      await readsAndSettings(h);
      expect(h.controller.getSnapshot().error).toBe(code);
      expect(h.securityStorage.state).toMatchObject({ suspensionCause: refused });

      // A worker which starts meanwhile finds the setting held, and the reason stored.
      const next = createHarness({
        persisted: h.storage.persisted,
        security: structuredClone(h.securityStorage.state!),
        safety: h.safety,
      });
      Object.assign(next.proxy, {
        level: h.proxy.level,
        active: null,
        blockingRoute: h.proxy.blockingRoute,
      });
      next.identity.deviceId = "browser-device-1";
      await next.controller.initialize();
      expect(next.controller.getSnapshot().error).toBe(code);
      expect(next.securityStorage.state).toMatchObject({ suspensionCause: refused });

      await giveBack();
      next.proxy.level = h.proxy.level;
      if (code === "webrtc_control_unavailable") await next.controller.handlePrivacyChange();
      else await next.controller.handleProxyControlLost(FREE);
      for (const { controller } of [h, next]) {
        expect(controller.getSnapshot()).toMatchObject({ error: refused, nextRetryAt: null });
        expect(await controller.refreshDevices()).toEqual({ ok: true });
        expect(controller.getSnapshot().error).toBe(refused);
      }
    },
  );

  it("names a permission which is still missing, and connects again once it is granted", async () => {
    const h = await connected();
    const giveBack = await takeWebRtc(h);
    const control = vi
      .spyOn(h.proxy, "assertControllable")
      .mockRejectedValue(new ProxyControlError("host_permissions_required"));
    await giveBack();
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "host_permissions_required",
    });
    await readsAndSettings(h);
    expect(h.controller.getSnapshot().error).toBe("host_permissions_required");

    control.mockRestore();
    h.setNow(NOW + 60_000);
    await h.controller.handleProxyPermissionsChanged();
    await h.controller.startupConnectionSettled();
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
  });

  it("names that permission rather than an earlier failure of this browser", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    await h.controller.initialize();
    const allow = vi
      .spyOn(h.safety, "allow")
      .mockRejectedValue(new SafetyError("traffic_guard_failed"));
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(h.securityStorage.state).toMatchObject({ suspensionCause: "traffic_guard_failed" });
    allow.mockRestore();
    const giveBack = await takeWebRtc(h);
    const control = vi
      .spyOn(h.proxy, "assertControllable")
      .mockRejectedValue(new ProxyControlError("host_permissions_required"));
    await giveBack();
    expect(h.controller.getSnapshot().error).toBe("host_permissions_required");

    control.mockRestore();
    h.setNow(NOW + 60_000);
    await h.controller.handleProxyPermissionsChanged();
    await h.controller.startupConnectionSettled();
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
  });

  it("does not ask for a permission which was granted while the proxy was held", async () => {
    const h = await connected();
    const control = vi
      .spyOn(h.proxy, "assertControllable")
      .mockRejectedValue(new ProxyControlError("host_permissions_required"));
    await h.controller.handleProxyPermissionsChanged();
    expect(h.controller.getSnapshot().error).toBe("host_permissions_required");
    control.mockRestore();
    h.proxy.level = OTHER;
    Object.assign(h.proxy, { active: null, blockingRoute: false });
    await h.controller.handleProxyPermissionsChanged();
    await h.controller.handleProxyControlLost(OTHER);
    expect(h.controller.getSnapshot().error).toBe("proxy_controlled_by_extension");
    h.proxy.level = FREE;
    await h.controller.handleProxyControlLost(FREE);
    expect(h.controller.getSnapshot().error).not.toBe("host_permissions_required");
  });

  it("keeps the message of another failure when the WebRTC setting changes", async () => {
    const h = await connected();
    await takeProxy(h);
    await h.controller.handlePrivacyChange();
    expect(h.controller.getSnapshot().error).toBe("proxy_controlled_by_extension");
  });
});
