// SPDX-License-Identifier: MPL-2.0

import { OWN, RIVAL, rivalBrowser, WEBRTC_POLICY } from "./rival-extension";

/** What another extension which holds the WebRTC policy changes for the connection, or not. */
export function describeWebRtcRival(platform: "chromium" | "firefox"): void {
  const policy = WEBRTC_POLICY[platform];

  describe(`another extension which holds the WebRTC policy (${platform})`, () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each([
      ["before", true, [RIVAL, OWN]],
      ["after", true, [OWN, RIVAL]],
      ["after", false, [OWN, RIVAL]],
    ] as const)(
      "lets the connection start with the same policy, installed %s, protection asked for: %s",
      async (_, webRtcProtectionEnabled, installed) => {
        const h = rivalBrowser(platform, installed);
        await h.controller.initialize();
        await h.controller.updateSecurityPreferences(true, webRtcProtectionEnabled);
        h.webRtc.set(RIVAL, policy);

        expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
        expect(h.allowed()).toBe(true);
        expect(await h.eventsWithoutEnd()).toBe(0);
        expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });

        expect(await h.controller.disconnect()).toMatchObject({ ok: true });
        expect(h.ruleCount()).toBe(0);
        // The policy of the other extension stays, and ours no longer waits behind it.
        expect(h.webRtc.holds(OWN)).toBe(false);
        expect(h.webRtc.value).toBe(policy);
      },
    );

    it("keeps the connection when it takes the same policy, then leaves", async () => {
      const h = rivalBrowser(platform);
      await h.controller.connect("frankfurt-01");
      h.webRtc.set(RIVAL, policy);
      await h.controller.handlePrivacyChange();
      const kept = { status: "connected", protected: true, webRtcProtected: true };
      expect(h.controller.getSnapshot()).toMatchObject(kept);

      h.webRtc.clear(RIVAL);
      expect(h.webRtc.value).toBe(policy);
      expect(await h.eventsWithoutEnd()).toBe(0);
      expect(h.controller.getSnapshot()).toMatchObject(kept);
      expect(h.api.revoked).toEqual([]);
    });

    it("shows the policy which applies while disconnected, until it leaves", async () => {
      const h = rivalBrowser(platform);
      await h.controller.initialize();
      for (const [change, webRtcProtected] of [
        [() => h.webRtc.set(RIVAL, policy), true],
        [() => h.webRtc.set(RIVAL, "default_public_interface_only"), false],
        [() => h.webRtc.set(RIVAL, policy), true],
        [() => h.webRtc.clear(RIVAL), false],
      ] as const) {
        change();
        await h.controller.handlePrivacyChange();
        expect(h.controller.getSnapshot()).toMatchObject({
          status: "disconnected",
          webRtcProtected,
          error: null,
        });
      }
    });

    it("lets the excluded sites change with the same policy, and not with a weaker one", async () => {
      const h = rivalBrowser(platform);
      await h.controller.initialize();
      const change = (revision: number) =>
        h.controller.updateSiteExclusions(revision, true, [
          { domain: "example.com", includeSubdomains: true },
        ]);
      h.webRtc.set(RIVAL, "default_public_interface_only");
      await expect(change(0)).rejects.toThrow("webrtc_control_unavailable");
      h.webRtc.set(RIVAL, policy);
      await change(0);
      expect(h.controller.getSnapshot().siteExclusions).toMatchObject({
        pending: false,
        error: false,
        saved: { enabled: true },
      });
    });

    it("does not write the guard again for a policy which only the other one asks for", async () => {
      const h = rivalBrowser(platform);
      await h.controller.initialize();
      await h.controller.updateSecurityPreferences(true, false);
      h.webRtc.set(RIVAL, policy);
      await h.controller.connect("frankfurt-01");
      expect(h.controller.getSnapshot()).toMatchObject({ protected: true, webRtcProtected: true });

      Object.assign(h.probe, { watched: true, calls: [] });
      expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
      expect(h.probe.calls).toContain("dnr.getDynamicRules");
      expect(h.probe.calls).not.toContain("dnr.updateDynamicRules");
    });

    it.each(["default", "default_public_interface_only"])(
      "still blocks with the weaker policy %s, before and during a connection",
      async (weaker) => {
        const h = rivalBrowser(platform);
        await h.controller.initialize();
        const refused = async () => {
          expect(await h.eventsWithoutEnd()).toBe(0);
          expect(h.controller.getSnapshot()).toMatchObject({
            protected: false,
            webRtcProtected: false,
            error: "webrtc_control_unavailable",
          });
          expect(await h.blocks()).toBe(true);
          expect(h.allowed()).toBe(false);
        };
        h.webRtc.set(RIVAL, weaker);
        expect(await h.controller.connect("frankfurt-01")).toEqual({
          ok: false,
          commandError: "webrtc_control_unavailable",
        });
        await refused();

        h.webRtc.set(RIVAL, policy);
        expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
        h.webRtc.set(RIVAL, weaker);
        await refused();
        expect(await h.controller.disconnect()).toMatchObject({ ok: true });
        expect(h.webRtc.holds(OWN)).toBe(false);
      },
    );
  });
}
