// SPDX-License-Identifier: MPL-2.0

import { SafetyError } from "../../src/core/background/network-safety";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { emptySiteExclusionRecord } from "../../src/core/storage/site-exclusion-storage";
import {
  authenticatedState,
  createHarness,
  FakeSafety,
  NOW,
  proxySession,
  UNAUTHORIZED,
} from "./helpers";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A worker starting with a stored session while the browser refuses WebRTC control: the
 * startup guard is refused until the user stops asking for the kill switch and WebRTC
 * protection, and the session stays stored for that repair.
 */
async function refusedStartup() {
  const session = proxySession(
    "stored-before-refusal",
    "frankfurt-01",
    new Date(NOW - 60_000).toISOString(),
  );
  const transient = { proxySession: session, refreshAttempts: 0, retiredSessions: [] };
  const h = createHarness({
    persisted: authenticatedState({ autoConnect: true }),
    security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
    transient,
    activeProxy: session,
  });
  const setWebRtc = h.safety.setWebRtc.bind(h.safety);
  vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
    if (enabled) throw new SafetyError("webrtc_control_unavailable");
    await setWebRtc(enabled);
  });
  await h.controller.initialize();
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "error",
    protected: false,
    error: "webrtc_control_unavailable",
  });
  expect(h.storage.transient).toEqual(transient);
  expect(await h.controller.getActiveSession()).toBeNull();
  return { ...h, session, transient };
}

async function expectRestored(h: Awaited<ReturnType<typeof refusedStartup>>) {
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "connected",
    protected: true,
    error: null,
    securityPreferences: { killSwitchEnabled: false, webRtcProtectionEnabled: false },
  });
  expect(h.storage.transient).toEqual(h.transient);
  expect(h.proxy.active).toEqual(h.session);
  expect(await h.controller.getActiveSession()).toEqual(h.session);
  expect(h.alarms.session).toEqual(h.session);
  expect(h.api.proofs).toHaveLength(0);
}

afterEach(() => vi.restoreAllMocks());

describe("a preference change which repairs a refused startup guard", () => {
  it("restores the stored session when no other event arrives", async () => {
    const h = await refusedStartup();
    expect(await h.controller.updateSecurityPreferences(false, false)).toEqual({ ok: true });
    await settle();
    await expectRestored(h);
  });

  it("restores the stored session when a popup read arrives during its write", async () => {
    const h = await refusedStartup();
    const guardSuspension = deferred();
    const sessionRead = deferred();
    let popupRead: Promise<void> | undefined;
    const write = h.securityStorage.write.bind(h.securityStorage);
    const suspend = h.safety.suspend.bind(h.safety);
    const readTransient = h.storage.readTransient.bind(h.storage);
    vi.spyOn(h.securityStorage, "write").mockImplementation(async (state) => {
      await write(state);
      if (popupRead || state.webRtcProtectionEnabled) return;
      // The read starts a restoration of its own, whose first guard call is slow.
      vi.spyOn(h.safety, "suspend").mockImplementationOnce(async () => {
        await guardSuspension.promise;
        await suspend();
      });
      popupRead = h.controller.initialize();
      // The next read of the session store, by whichever restoration, is slow too.
      vi.spyOn(h.storage, "readTransient").mockImplementationOnce(async () => {
        await sessionRead.promise;
        return readTransient();
      });
    });

    const changing = h.controller.updateSecurityPreferences(false, false);
    await settle();
    expect(popupRead).toBeDefined();
    expect(h.securityStorage.state).toMatchObject({
      killSwitchEnabled: false,
      webRtcProtectionEnabled: false,
      protectionRequested: true,
    });

    guardSuspension.resolve();
    await settle();
    sessionRead.resolve();
    expect(await changing).toEqual({ ok: true });
    await popupRead;
    await settle();

    // However the two restorations interleave, the stored session ends up restored.
    await expectRestored(h);
  });
});

describe("an account refused while the guard of an interrupted exclusion change is refused", () => {
  it("asks for no connection when the events of its release arrive in the middle of it", async () => {
    // One more step of the release each time, for the start-up which its first event asks for.
    for (let steps = 0; steps < 60; steps += 1) {
      const saved = {
        revision: 1,
        enabled: true,
        entries: [{ domain: "example.com", includeSubdomains: true }],
      };
      let record = { ...emptySiteExclusionRecord(), saved, pending: true };
      const h = createHarness({
        persisted: authenticatedState(),
        security: { ...DEFAULT_SECURITY_STATE, protectionRequested: false },
        siteExclusionStorage: {
          read: async () => structuredClone(record),
          write: async (next) => void (record = structuredClone(next)),
        },
      });
      const setWebRtc = h.safety.setWebRtc.bind(h.safety);
      vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
        if (enabled) throw new SafetyError("webrtc_control_unavailable");
        await setWebRtc(enabled);
      });
      await h.controller.initialize();
      expect(h.controller.getSnapshot().error).toBe("webrtc_control_unavailable");
      const events: Promise<void>[] = [];
      const clear = h.proxy.clear.bind(h.proxy);
      vi.spyOn(h.proxy, "clear").mockImplementationOnce(async () => {
        await clear();
        events.push(h.controller.handleProxyControlLost("controllable_by_this_extension"));
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
      });
      vi.spyOn(h.api, "getProfile").mockRejectedValue(UNAUTHORIZED);
      vi.spyOn(h.api, "getSubscription").mockRejectedValue(UNAUTHORIZED);
      await h.controller.refreshAccount();
      await settle();
      await Promise.all(events);
      await settle();
      expect(events).toHaveLength(1);
      const { profile, protectionRequested, trafficBlocked } = h.controller.getSnapshot();
      expect({ steps, profile, protectionRequested, trafficBlocked }).toEqual({
        steps,
        profile: null,
        protectionRequested: false,
        trafficBlocked: false,
      });
      expect(h.securityStorage.state?.protectionRequested).toBe(false);
    }
  });
});

describe("an exclusion change made after a refused start-up, with no connection requested", () => {
  it.each(["update", "retry"] as const)(
    "asks for no connection when the events of its %s arrive in the middle of it",
    async (command) => {
      // One more step of the release each time, for the start-up which its event asks for.
      for (let steps = 0; steps < 60; steps += 1) {
        const entries = [{ domain: "example.com", includeSubdomains: true }];
        let record = emptySiteExclusionRecord();
        if (command === "retry")
          record = { ...record, saved: { revision: 1, enabled: true, entries }, pending: true };
        const h = createHarness({
          persisted: authenticatedState(),
          security: { ...DEFAULT_SECURITY_STATE, protectionRequested: false },
          siteExclusionStorage: {
            read: async () => structuredClone(record),
            write: async (next) => void (record = structuredClone(next)),
          },
        });
        const refusal = new SafetyError("traffic_guard_failed");
        const refused = vi.spyOn(h.safety, "suspend").mockRejectedValue(refusal);
        // The refusal ends with the start-up, which the command below has joined.
        const startup = h.controller.initialize().then(() => {
          expect(h.controller.getSnapshot().error).toBe("traffic_guard_failed");
          refused.mockRestore();
        });

        const events: Promise<void>[] = [];
        const release = h.safety.release.bind(h.safety);
        const inspect = h.safety.inspect.bind(h.safety);
        vi.spyOn(h.safety, "release").mockImplementationOnce(async () => {
          // The browser answers with the rules it had when it was asked.
          vi.spyOn(h.safety, "inspect").mockImplementation(async () => {
            const read = await inspect();
            await settle();
            return read;
          });
          events.push(h.controller.handlePrivacyChange());
          for (let step = 0; step < steps; step += 1) await Promise.resolve();
          await release();
        });
        if (command === "retry") await h.controller.retrySiteExclusions();
        else await h.controller.updateSiteExclusions(0, true, entries);
        await Promise.all([startup, ...events]);
        await settle();

        expect(events).toHaveLength(1);
        const { status, protectionRequested, trafficBlocked } = h.controller.getSnapshot();
        expect({ steps, status, protectionRequested, trafficBlocked }).toEqual({
          steps,
          status: "disconnected",
          protectionRequested: false,
          trafficBlocked: false,
        });
        expect(h.securityStorage.state?.protectionRequested).toBe(false);
        expect(h.proxy.blockingRoute).toBe(false);
        expect(record).toMatchObject({ pending: false, applied: { revision: 1, entries } });
      }
    },
  );
});

describe("an exclusion change which fails after a refused start-up, with the VPN requested", () => {
  /** As on both platforms: nothing is allowed under the guard of a change. */
  class GuardedSafety extends FakeSafety {
    hasExclusionGuard(): boolean {
      return this.exclusionGuard !== null;
    }
    override async allow(): Promise<void> {
      if (this.hasExclusionGuard()) throw new SafetyError("traffic_guard_failed");
      await super.allow();
    }
  }

  it.each(["once it was committed", "before its journal was kept"] as const)(
    "does not keep the browser blocked when it fails %s",
    async (moment) => {
      const session = proxySession("stored", "frankfurt-01", new Date(NOW - 60_000).toISOString());
      const entries = [{ domain: "example.com", includeSubdomains: true }];
      const committed = moment === "once it was committed";
      let record = emptySiteExclusionRecord();
      let refusedOnce = false;
      const refuseOnce = () => !refusedOnce && (refusedOnce = true);
      const h = createHarness({
        persisted: authenticatedState({ autoConnect: true }),
        security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
        transient: { proxySession: session, refreshAttempts: 0, retiredSessions: [] },
        activeProxy: session,
        safety: new GuardedSafety(),
        siteExclusionStorage: {
          read: async () => structuredClone(record),
          write: async (next) => {
            if (!committed && refuseOnce()) throw new Error("storage refused");
            record = structuredClone(next);
          },
        },
      });
      const refusal = new SafetyError("traffic_guard_failed");
      const refused = vi.spyOn(h.safety, "suspend").mockRejectedValue(refusal);
      // The refusal ends with the start-up, which the change below has joined.
      const startup = h.controller.initialize().then(() => {
        expect(h.controller.getSnapshot().error).toBe("traffic_guard_failed");
        refused.mockRestore();
      });
      if (committed) {
        const setGuard = h.safety.setExclusionGuard.bind(h.safety);
        vi.spyOn(h.safety, "setExclusionGuard").mockImplementation(async (guard) => {
          await setGuard(guard);
          if (guard === null && refuseOnce())
            vi.spyOn(h.safety, "block").mockRejectedValueOnce(refusal);
        });
      }
      await expect(h.controller.updateSiteExclusions(0, true, entries)).rejects.toThrow();
      await startup;
      expect(h.safety.exclusionGuard).not.toBeNull();
      expect(record.pending).toBe(false);

      await h.controller.handlePrivacyChange();
      await settle();

      expect(h.controller.getSnapshot()).toMatchObject({
        status: "connected",
        protected: true,
        error: null,
      });
      expect(h.safety.exclusionGuard).toBeNull();
      expect(await h.controller.getActiveSession()).toEqual(session);
      expect(h.safety.exclusions).toEqual(committed ? entries : []);
      expect(record.applied.entries).toEqual(committed ? entries : []);
    },
  );
});

describe("an account closed by its server while a start-up finishes an exclusion change", () => {
  it.each(["lifted", "lasting"] as const)(
    "asks for no connection, with a refusal which is %s",
    async (refusal) => {
      // One more step of the repair each time, before the answer of the server.
      for (let steps = 0; steps < 120; steps += 1) {
        const entries = [{ domain: "example.com", includeSubdomains: true }];
        let record = {
          ...emptySiteExclusionRecord(),
          saved: { revision: 1, enabled: true, entries },
          pending: true,
        };
        const h = createHarness({
          persisted: authenticatedState(),
          security: { ...DEFAULT_SECURITY_STATE, protectionRequested: false },
          siteExclusionStorage: {
            read: async () => structuredClone(record),
            write: async (next) => void (record = structuredClone(next)),
          },
        });
        h.securityStorage.temporaryGuard = true;
        await h.safety.block(true);
        const setWebRtc = h.safety.setWebRtc.bind(h.safety);
        const held = vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
          if (enabled) throw new SafetyError("webrtc_control_unavailable");
          await setWebRtc(enabled);
        });
        const answer = deferred();
        const refuse = () => answer.promise.then(() => Promise.reject(UNAUTHORIZED));
        vi.spyOn(h.api, "getProfile").mockImplementation(refuse);
        vi.spyOn(h.api, "getSubscription").mockImplementation(refuse);
        await h.controller.ready({ retryProfile: true });
        await settle();
        expect(h.controller.getSnapshot().error).toBe("webrtc_control_unavailable");

        if (refusal === "lifted") held.mockRestore();
        // The removal of the account may take over from that event, once it has started.
        const repair = h.controller.handlePrivacyChange().catch((error: unknown) => {
          if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
        });
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
        answer.resolve();
        await repair;
        await settle();
        held.mockRestore();
        await h.controller.handlePrivacyChange();
        await settle();

        const { profile, protectionRequested, trafficBlocked } = h.controller.getSnapshot();
        expect({ steps, profile, protectionRequested, trafficBlocked }).toEqual({
          steps,
          profile: null,
          protectionRequested: false,
          trafficBlocked: false,
        });
        expect(h.securityStorage.state?.protectionRequested).toBe(false);
        expect(h.storage.persisted.auth).toBeNull();
      }
    },
  );

  it("asks for none either when the repair could not read the session", async () => {
    // One more step of the release each time, for the start-up which its event asks for.
    for (let steps = 0; steps < 120; steps += 1) {
      const entries = [{ domain: "example.com", includeSubdomains: true }];
      let record = {
        ...emptySiteExclusionRecord(),
        saved: { revision: 1, enabled: true, entries },
        pending: true,
      };
      const h = createHarness({
        persisted: authenticatedState(),
        security: { ...DEFAULT_SECURITY_STATE, protectionRequested: false },
        siteExclusionStorage: {
          read: async () => structuredClone(record),
          write: async (next) => void (record = structuredClone(next)),
        },
      });
      h.securityStorage.temporaryGuard = true;
      await h.safety.block(true);
      const setWebRtc = h.safety.setWebRtc.bind(h.safety);
      const held = vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
        if (enabled) throw new SafetyError("webrtc_control_unavailable");
        await setWebRtc(enabled);
      });
      const answer = deferred();
      const refuse = () => answer.promise.then(() => Promise.reject(UNAUTHORIZED));
      vi.spyOn(h.api, "getProfile").mockImplementation(refuse);
      vi.spyOn(h.api, "getSubscription").mockImplementation(refuse);
      await h.controller.ready({ retryProfile: true });
      await settle();

      const superseded = (error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
      };
      const readable = vi
        .spyOn(h.storage, "readTransient")
        .mockRejectedValue(new Error("storage refused"));
      const events: Promise<void>[] = [];
      const release = h.safety.release.bind(h.safety);
      vi.spyOn(h.safety, "release").mockImplementation(async () => {
        events.push(h.controller.handlePrivacyChange().catch(superseded));
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
        await release();
      });
      const repair = h.controller.handlePrivacyChange().catch(superseded);
      answer.resolve();
      await repair;
      for (let turn = 0; turn < 4; turn += 1) await settle();
      await Promise.all(events);
      expect(events.length).toBeGreaterThan(0);
      readable.mockRestore();
      held.mockRestore();
      await h.controller.handlePrivacyChange().catch(superseded);
      await settle();

      const { profile, protectionRequested, trafficBlocked } = h.controller.getSnapshot();
      expect({ steps, profile, protectionRequested, trafficBlocked }).toEqual({
        steps,
        profile: null,
        protectionRequested: false,
        trafficBlocked: false,
      });
      expect(h.securityStorage.state?.protectionRequested).toBe(false);
    }
  });

  it("keeps saying why the browser stays blocked once the refusal is lifted", async () => {
    const h = await refusedStartup();
    vi.spyOn(h.api, "getProfile").mockRejectedValue(UNAUTHORIZED);
    vi.spyOn(h.api, "getSubscription").mockRejectedValue(UNAUTHORIZED);
    await h.controller.ready({ retryProfile: true });
    await settle();
    expect(h.storage.persisted.auth).toBeNull();

    vi.mocked(h.safety.setWebRtc).mockRestore();
    await h.controller.handlePrivacyChange();
    await settle();

    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      profile: null,
      protectionRequested: true,
      trafficBlocked: true,
      error: "unauthorized",
    });
  });
});
