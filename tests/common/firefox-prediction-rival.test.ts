// SPDX-License-Identifier: MPL-2.0

import { OWN, RIVAL, rivalBrowser } from "./rival-extension";

const harness = (installed?: readonly string[]) => rivalBrowser("firefox", installed);

describe("another Firefox extension which holds the prediction setting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["before", [RIVAL, OWN]],
    ["after", [OWN, RIVAL]],
  ])("lets the connection start when it keeps prediction off, installed %s", async (_, order) => {
    const h = harness(order);
    await h.controller.initialize();
    h.prediction.set(RIVAL, false);

    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(await h.controller.disconnect()).toMatchObject({ ok: true });
    expect(h.prediction.holds(OWN)).toBe(false);
  });

  it("keeps the connection when it turns prediction off, then leaves", async () => {
    const h = harness();
    await h.controller.connect("frankfurt-01");
    h.prediction.set(RIVAL, false);
    await h.controller.handlePrivacyChange();
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });

    h.prediction.clear(RIVAL);
    expect(h.prediction.value).toBe(false);
    await h.controller.handlePrivacyChange();
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(h.api.revoked).toEqual([]);
  });

  it("lets the excluded sites change when it keeps prediction off", async () => {
    const h = harness();
    await h.controller.initialize();
    h.prediction.set(RIVAL, false);

    await h.controller.updateSiteExclusions(0, true, [
      { domain: "example.com", includeSubdomains: true },
    ]);
    expect(h.controller.getSnapshot().siteExclusions).toMatchObject({
      pending: false,
      error: false,
    });
  });

  it("still blocks when it turns prediction on, before and during a connection", async () => {
    const h = harness();
    await h.controller.initialize();
    h.prediction.set(RIVAL, true);
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(await h.blocks()).toBe(true);
    expect(h.allowed()).toBe(false);

    h.prediction.set(RIVAL, false);
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    h.prediction.set(RIVAL, true);
    await h.controller.handlePrivacyChange();
    expect(h.controller.getSnapshot().protected).toBe(false);
    expect(await h.blocks()).toBe(true);
    expect(h.allowed()).toBe(false);
  });

  it.each([
    ["prediction", true, "traffic_guard_failed"],
    ["webRtc", "disable_non_proxied_udp", "webrtc_control_unavailable"],
  ] as const)(
    "is recorded once although each write is reported (%s kept %s)",
    async (name, value, error) => {
      const h = harness();
      await h.controller.initialize();
      const take = () => (h[name].set as (id: string, value: unknown) => void)(RIVAL, value);
      const refused = async () => {
        expect(await h.eventsWithoutEnd()).toBe(0);
        expect(h.controller.getSnapshot()).toMatchObject({
          status: "error",
          protected: false,
          protectionRequested: true,
          error,
        });
        expect(await h.blocks()).toBe(true);
        expect(h.allowed()).toBe(false);
      };
      take();
      expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
      await refused();

      expect(await h.controller.disconnect()).toMatchObject({ ok: true });
      h[name].clear(RIVAL);
      expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
      take();
      await refused();
      expect(await h.controller.disconnect()).toMatchObject({ ok: true });
      expect(await h.eventsWithoutEnd()).toBe(0);
      expect([h.prediction.holds(OWN), h.webRtc.holds(OWN)]).toEqual([false, false]);
    },
  );

  it("leaves prediction off at once when it stops keeping it on after a refusal", async () => {
    const h = harness();
    await h.controller.initialize();
    h.prediction.set(RIVAL, true);
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(await h.eventsWithoutEnd()).toBe(0);

    h.prediction.clear(RIVAL);
    expect(h.prediction.value).toBe(false);
    expect(await h.eventsWithoutEnd()).toBe(0);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      blockingScope: "all",
    });

    // Taken again, it is a new failure: the guard is closed and verified again.
    Object.assign(h.probe, { watched: true, calls: [] });
    h.prediction.set(RIVAL, true);
    expect(await h.eventsWithoutEnd()).toBe(0);
    expect(h.probe.calls).toContain("dnr.updateDynamicRules");
    expect(await h.controller.disconnect()).toMatchObject({ ok: true });
    expect(h.prediction.holds(OWN)).toBe(false);
  });

  it("is told again when it comes back, and when only one of two settings is given back", async () => {
    const h = harness();
    await h.controller.connect("frankfurt-01");
    const shown = async () => {
      expect(await h.eventsWithoutEnd()).toBe(0);
      // A read which succeeds must not take away a reason which still holds.
      expect(await h.controller.refreshAccount()).toEqual({ ok: true });
      return h.controller.getSnapshot().error;
    };
    h.webRtc.set(RIVAL, "default");
    expect(await shown()).toBe("webrtc_control_unavailable");
    h.webRtc.clear(RIVAL);
    expect(await shown()).toBeNull();
    h.webRtc.set(RIVAL, "default");
    expect(await shown()).toBe("webrtc_control_unavailable");

    h.prediction.set(RIVAL, true);
    expect(await shown()).not.toBeNull();
    h.webRtc.clear(RIVAL);
    expect(await shown()).toBe("traffic_guard_failed");
  });
});
