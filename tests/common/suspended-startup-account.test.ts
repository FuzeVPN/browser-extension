// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import { SafetyError } from "../../src/core/background/network-safety";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { AppController } from "../../src/core/background/state-machine";
import { DEFAULT_SECURITY_STATE, type SecurityState } from "../../src/core/shared/security";
import {
  emptySiteExclusionRecord,
  type SiteExclusionRecord,
} from "../../src/core/storage/site-exclusion-storage";
import {
  AUTH,
  authenticatedState,
  createHarness,
  INACTIVE_SUBSCRIPTION,
  LOCATIONS,
  NOW,
  PROFILE,
} from "./helpers";

const waiting: SecurityState = {
  ...DEFAULT_SECURITY_STATE,
  protectionRequested: true,
  selectedLocationId: "frankfurt-01",
};

afterEach(() => vi.restoreAllMocks());

describe("the account of a worker which starts while protection waits", () => {
  it("OK N7 reads the account and the locations, whatever protection waits for", async () => {
    const states: Partial<SecurityState>[] = [
      { retrySuspended: true, suspensionCause: "subscription_required" },
      { nextRetryAt: NOW + 600_000, retryCause: "network_error" },
      { proxyCreationUncertain: true, proxyCreationUncertainUntil: NOW + 600_000 },
    ];
    for (const state of states) {
      const h = createHarness({
        persisted: authenticatedState({ subscription: INACTIVE_SUBSCRIPTION }),
        security: { ...waiting, ...state },
      });
      await h.controller.initialize();
      const before = h.controller.getSnapshot();
      expect(before).toMatchObject({ status: "blocked", trafficBlocked: true, protected: false });
      await vi.waitFor(() => {
        expect(h.controller.getSnapshot()).toMatchObject({
          locationsStatus: "ready",
          subscription: { hasAccess: true },
        });
      });
      expect(h.controller.getSnapshot().locations).toHaveLength(2);
      // The reading neither connects nor changes what protection waits for.
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "blocked",
        trafficBlocked: true,
        error: before.error,
        nextRetryAt: before.nextRetryAt,
      });
      expect(h.api.proofs).toHaveLength(0);
    }
  });

  it("leaves the account to the popup when the browser keeps nothing of it", async () => {
    const states: Partial<SecurityState>[] = [
      { retrySuspended: true, suspensionCause: "subscription_required" },
      { nextRetryAt: NOW + 600_000, retryCause: "network_error" },
    ];
    for (const state of states) {
      const h = createHarness({
        persisted: authenticatedState({ subscription: INACTIVE_SUBSCRIPTION }),
        security: { ...waiting, ...state },
      });
      const profile = vi.spyOn(h.api, "getProfile");
      const worker = () =>
        new AppController({
          api: h.api,
          storage: h.storage,
          identity: h.identity,
          proxy: h.proxy,
          alarms: h.alarms,
          safety: h.safety,
          securityStorage: h.securityStorage,
          accountCache: {
            read: async () => null,
            write: async () => Promise.reject(new Error("quota")),
            clear: async () => undefined,
          },
          now: () => NOW,
          onStateChanged: () => undefined,
        });
      for (let started = 0; started < 3; started++) {
        await worker().ready();
        await new Promise((resolve) => setTimeout(resolve));
      }
      expect(profile).not.toHaveBeenCalled();

      const controller = worker();
      await controller.ready({ retryProfile: true });
      await vi.waitFor(() => {
        expect(controller.getSnapshot()).toMatchObject({ locationsStatus: "ready" });
      });
      await controller.ready({ retryProfile: true });
      expect(profile).toHaveBeenCalledOnce();
    }
  });
});

type Harness = ReturnType<typeof createHarness>;

/** Whatever refuses a start-up, and how it is given back. */
const REFUSALS = {
  proxy_controlled_by_extension: holdProxy("controlled_by_other_extensions"),
  proxy_controlled_by_policy: holdProxy("not_controllable"),
  host_permissions_required: withhold("host_permissions_required"),
  private_browsing_required: withhold("private_browsing_required"),
  webrtc_control_unavailable: (h: Harness) => {
    const set = h.safety.setWebRtc.bind(h.safety);
    const held = vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
      if (enabled) throw new SafetyError("webrtc_control_unavailable");
      await set(enabled);
    });
    return () => held.mockRestore();
  },
};

function holdProxy(level: "controlled_by_other_extensions" | "not_controllable") {
  return (h: Harness) => {
    h.proxy.level = level;
    return () => {
      h.proxy.level = "controllable_by_this_extension";
    };
  };
}

function withhold(permission: "host_permissions_required" | "private_browsing_required") {
  return (h: Harness) => {
    const denied = vi
      .spyOn(h.proxy, "assertControllable")
      .mockRejectedValue(new ProxyControlError(permission));
    return () => denied.mockRestore();
  };
}

/** The first worker of a browser session, refused before it could read the account. */
async function refusedStartup(
  code: keyof typeof REFUSALS = "proxy_controlled_by_extension",
  options: Parameters<typeof createHarness>[0] = {},
) {
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const h = createHarness({
    persisted: authenticatedState({ subscription: INACTIVE_SUBSCRIPTION }),
    security: waiting,
    ...options,
  });
  const giveBack = REFUSALS[code](h);
  const reads = {
    profile: vi.spyOn(h.api, "getProfile"),
    locations: vi.spyOn(h.api, "getLocations"),
  };
  await h.controller.initialize();
  await settled();
  const refused = h.controller.getSnapshot();
  expect(refused).toMatchObject({
    status: "error",
    error: code,
    protected: false,
    protectionRequested: true,
    locations: [],
    locationsStatus: "idle",
  });
  expect(reads.profile).not.toHaveBeenCalled();
  h.snapshots.splice(0);
  return {
    ...h,
    refused,
    giveBack,
    reads,
    /** A new attempt of the start-up is only made for a reader after half a minute. */
    later() {
      elapsed += 31_000;
    },
    openPopup: () => h.controller.ready({ retryProfile: true }),
    async listRead() {
      await vi.waitFor(() =>
        expect(h.controller.getSnapshot()).toMatchObject({ locationsStatus: "ready" }),
      );
      await settled();
    },
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

describe("the account of a worker whose start-up is refused", () => {
  it("OK N7 gives the popup the account and the locations while something refuses the start-up", async () => {
    for (const code of Object.keys(REFUSALS) as (keyof typeof REFUSALS)[]) {
      const h = await refusedStartup(code);
      const allowed = () => h.safety.events.filter((e) => e === "allow" || e === "release").length;
      const before = allowed();
      await h.openPopup();
      await h.listRead();
      expect(h.controller.getSnapshot()).toMatchObject({
        locations: LOCATIONS,
        subscription: { hasAccess: true },
        status: "error",
        error: code,
        protected: false,
        protectionRequested: true,
        trafficBlocked: h.refused.trafficBlocked,
        blockingScope: h.refused.blockingScope,
      });
      for (const snapshot of h.snapshots)
        expect(snapshot).toMatchObject({ protected: false, status: "error", error: code });
      expect(h.api.proofs).toHaveLength(0);
      expect(allowed()).toBe(before);
      expect(h.proxy.clearCalls).toBe(0);
      vi.restoreAllMocks();
    }
  });

  it("OK N7 asks the service for nothing until the popup is opened", async () => {
    const h = await refusedStartup();
    for (let read = 0; read < 3; read++) {
      h.later();
      await h.controller.ready();
      await h.controller.handleProxyControlLost("controlled_by_other_extensions");
      await h.controller.handlePrivacyChange();
      await settled();
    }
    expect(h.reads.profile).not.toHaveBeenCalled();
    expect(h.reads.locations).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot()).toMatchObject({ error: h.refused.error });

    // One reading at a time, however many times it is asked for.
    const answer = pending<typeof PROFILE>();
    h.reads.profile.mockReturnValueOnce(answer.promise);
    await Promise.all([h.openPopup(), h.openPopup(), h.controller.retryConnection()]);
    expect(h.reads.profile).toHaveBeenCalledOnce();
    answer.resolve(PROFILE);
    await h.listRead();
    expect(h.controller.getSnapshot()).toMatchObject({ subscription: { hasAccess: true } });
    expect(h.reads.profile).toHaveBeenCalledOnce();
  });

  it("OK N7 chooses a location while the start-up is refused, and keeps the list", async () => {
    // Only the list was read: nothing can be kept of an account which is not known in full.
    const h = await refusedStartup();
    h.reads.profile.mockRejectedValue(new NetworkError("network"));
    await h.openPopup();
    await h.listRead();

    for (const locationId of ["frankfurt-02", "frankfurt-01"]) {
      expect(await h.controller.selectLocation(locationId)).toEqual({ ok: true });
      expect(h.controller.getSnapshot()).toMatchObject({
        selectedLocationId: locationId,
        locations: LOCATIONS,
        protected: false,
      });
      expect(h.securityStorage.state).toMatchObject({
        selectedLocationId: locationId,
        protectionRequested: true,
      });
      h.later();
      await h.controller.ready();
      expect(h.controller.getSnapshot()).toMatchObject({
        error: "proxy_controlled_by_extension",
        locations: LOCATIONS,
        locationsStatus: "ready",
      });
    }
    // What a favourite and « Connect » await before they look for their location.
    await h.controller.initialize();
    expect(h.controller.getSnapshot().locations).toEqual(LOCATIONS);
    expect(await h.controller.connect("frankfurt-02")).toEqual({
      ok: false,
      commandError: "proxy_controlled_by_extension",
    });
    expect(h.controller.getSnapshot().locations).toEqual(LOCATIONS);
    expect(h.api.proofs).toHaveLength(0);
  });

  it("OK N7 says that the list could not be read, then reads it when asked again", async () => {
    for (const again of ["popup", "retry"] as const) {
      const h = await refusedStartup();
      h.reads.profile.mockRejectedValue(new NetworkError("network"));
      h.reads.locations.mockRejectedValue(new NetworkError("network"));
      await h.openPopup();
      await vi.waitFor(() =>
        expect(h.controller.getSnapshot()).toMatchObject({
          locationsStatus: "error",
          locationsError: "network_error",
          error: h.refused.error,
        }),
      );
      h.later();
      await h.controller.ready();
      expect(h.controller.getSnapshot()).toMatchObject({ locationsStatus: "error" });
      await settled();

      h.reads.profile.mockResolvedValue(PROFILE);
      h.reads.locations.mockResolvedValue(LOCATIONS);
      if (again === "popup") await h.openPopup();
      else
        expect(await h.controller.retryConnection()).toEqual({
          ok: false,
          commandError: h.refused.error,
        });
      await h.listRead();
      expect(h.controller.getSnapshot()).toMatchObject({
        locations: LOCATIONS,
        error: h.refused.error,
      });
      vi.restoreAllMocks();
    }
  });

  it("OK N7 leaves an ended account session to the restoration which follows", async () => {
    const ended = { ...AUTH, expiresAt: new Date(NOW - 1_000).toISOString() };
    const h = await refusedStartup("proxy_controlled_by_extension", {
      persisted: authenticatedState({ auth: ended }),
    });
    for (const ask of [h.openPopup, () => h.controller.retryConnection()]) {
      await ask();
      await settled();
      expect(h.controller.getSnapshot()).toMatchObject({
        profile: PROFILE,
        error: "proxy_controlled_by_extension",
        locationsStatus: "error",
        locationsError: "network_error",
      });
    }
    expect(h.reads.profile).not.toHaveBeenCalled();
    expect(h.reads.locations).not.toHaveBeenCalled();
    expect(h.storage.persisted.auth).toEqual(ended);
  });

  it("OK N7 removes a refused account without giving the pages back", async () => {
    for (const during of ["the refusal", "a new attempt"] as const) {
      const h = await refusedStartup("webrtc_control_unavailable");
      // Another extension holds WebRTC: the pages are blocked, without it being certain.
      expect(h.safety.status.trafficBlocked).toBe(true);
      const answer = pending<typeof PROFILE>();
      h.reads.profile.mockReturnValue(answer.promise);
      await h.openPopup();
      h.safety.events = [];
      if (during === "a new attempt") {
        h.later();
        const attempt = h.controller.initialize();
        answer.reject(new ApiError("unauthorized", 401));
        await attempt;
      } else answer.reject(new ApiError("unauthorized", 401));
      await vi.waitFor(() => expect(h.storage.persisted.auth).toBeNull());
      await settled();
      expect(h.controller.getSnapshot()).toMatchObject({
        profile: null,
        protected: false,
        protectionRequested: true,
      });
      expect(h.safety.status.trafficBlocked).toBe(true);
      expect(h.securityStorage.state).toMatchObject({ protectionRequested: true });
      expect(h.safety.events).not.toContain("allow");
      expect(h.safety.events).not.toContain("release");
      expect(h.proxy.clearCalls).toBe(0);
      expect(h.snapshots.some((snapshot) => snapshot.protected)).toBe(false);

      // Nor does the setting given back connect an account which is gone.
      h.giveBack();
      await h.controller.handlePrivacyChange();
      await settled();
      expect(h.controller.getSnapshot()).toMatchObject({
        profile: null,
        protected: false,
        trafficBlocked: true,
        protectionRequested: true,
      });
      expect(h.api.proofs).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });

  it("restores once when the setting comes back during the reading", async () => {
    const h = await refusedStartup();
    const answer = pending<typeof PROFILE>();
    h.reads.profile.mockReturnValueOnce(answer.promise);
    await h.openPopup();
    h.giveBack();
    await h.controller.handleProxyControlLost("controllable_by_this_extension");
    await vi.waitFor(() => expect(h.controller.getSnapshot().status).toBe("connected"));
    answer.resolve(PROFILE);
    await h.listRead();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      error: null,
      locations: LOCATIONS,
    });
    expect(h.api.proofs).toHaveLength(1);
    expect(h.api.revoked).toEqual([]);
  });

  it.each(["disconnect", "logout"] as const)(
    "takes no late answer into account after a %s",
    async (command) => {
      const h = await refusedStartup("webrtc_control_unavailable");
      const profile = pending<typeof PROFILE>();
      h.reads.profile.mockReturnValueOnce(profile.promise);
      await h.openPopup();
      expect(await h.controller[command]()).toMatchObject({ ok: true });
      const after = h.controller.getSnapshot();
      expect(after).toMatchObject({ protectionRequested: false, trafficBlocked: false });
      profile.resolve({ ...PROFILE, firstName: "Late" });
      await settled();
      expect(h.controller.getSnapshot()).toMatchObject({
        status: after.status,
        protectionRequested: false,
        trafficBlocked: false,
        protected: false,
      });
      if (command === "logout") {
        expect(h.controller.getSnapshot()).toMatchObject({ profile: null, locations: [] });
        expect(h.storage.persisted).toMatchObject({ auth: null, profile: null });
      }
      expect(h.api.proofs).toHaveLength(0);
    },
  );

  it("OK N7 never publishes a new attempt without the cause which it still meets", async () => {
    for (const code of Object.keys(REFUSALS) as (keyof typeof REFUSALS)[]) {
      const h = await refusedStartup(code);
      await h.openPopup();
      await h.listRead();
      for (let attempt = 0; attempt < 2; attempt++) {
        h.snapshots.splice(0);
        h.later();
        await h.controller.ready();
        expect(h.snapshots.length).toBeGreaterThan(0);
        for (const snapshot of h.snapshots)
          expect(snapshot).toMatchObject({ status: "error", error: code, locations: LOCATIONS });
      }
      vi.restoreAllMocks();
    }
  });
});

/** A profile where the site exclusion of the previous account was being changed, or is in force. */
function interruptedExclusion(pending = true) {
  const saved = {
    revision: 1,
    enabled: true,
    entries: [{ domain: "example.com", includeSubdomains: false }],
  };
  let record: SiteExclusionRecord = {
    ...emptySiteExclusionRecord(),
    saved,
    ...(pending ? {} : { applied: saved }),
    pending,
  };
  const h = createHarness();
  let refused = false;
  let owner: string | null = null;
  let now = NOW;
  vi.spyOn(performance, "now").mockImplementation(() => now - NOW);
  const controller = new AppController({
    api: h.api,
    storage: h.storage,
    identity: h.identity,
    proxy: h.proxy,
    alarms: h.alarms,
    safety: h.safety,
    securityStorage: h.securityStorage,
    siteExclusionStorage: {
      read: async () => structuredClone(record),
      write: async (next) => {
        if (refused) throw new Error("QUOTA_BYTES");
        record = structuredClone(next);
      },
    },
    preferences: {
      matches: async (userId) => owner === userId,
      invalidate: () => {
        owner = null;
      },
      ready: (userId) => owner === userId,
      adopt: async (userId, state, reset) => {
        await reset(state.saved.revision);
        owner = userId;
      },
    },
    now: () => now,
    random: () => 0.5,
    onStateChanged: () => undefined,
  });
  return {
    ...h,
    controller,
    exclusions: () => record,
    refuseWrites() {
      refused = true;
    },
    setNow(value: number) {
      now = value;
    },
  };
}

describe("a sign-in after an exclusion change which was interrupted", () => {
  it("OK N10 names what holds the proxy, then opens the account by itself", async () => {
    for (const [code, take] of [
      [
        "proxy_controlled_by_extension",
        (h: ReturnType<typeof interruptedExclusion>) => {
          h.proxy.level = "controlled_by_other_extensions";
          return () => {
            h.proxy.level = "controllable_by_this_extension";
          };
        },
      ],
      [
        "host_permissions_required",
        (h: ReturnType<typeof interruptedExclusion>) => {
          const denied = vi
            .spyOn(h.proxy, "assertControllable")
            .mockRejectedValue(new ProxyControlError("host_permissions_required"));
          return () => denied.mockRestore();
        },
      ],
    ] as const) {
      const h = interruptedExclusion();
      const giveBack = take(h);
      await h.controller.initialize();
      expect(await h.controller.login("client@example.com", "test-password")).toMatchObject({
        ok: false,
        commandError: code,
      });
      expect(h.controller.getSnapshot()).toMatchObject({ profile: null, error: code });
      expect(h.storage.persisted.auth).toEqual(AUTH);
      const retry = h.controller.getSnapshot().profileRetry;
      expect(retry).toMatchObject({ reason: code });

      // The popup asks for the state again once the announced delay has passed.
      giveBack();
      h.setNow(NOW + (retry?.remainingMs ?? 0) + 1_000);
      await h.controller.ready({ retryProfile: true });
      await vi.waitFor(() => {
        expect(h.controller.getSnapshot()).toMatchObject({ profile: PROFILE, error: null });
      });
      expect(h.exclusions()).toMatchObject({ pending: false, saved: { entries: [] } });
    }
  });

  it.each([
    [
      "proxy_controlled_by_extension",
      (h: ReturnType<typeof interruptedExclusion>) => {
        h.proxy.level = "controlled_by_other_extensions";
        return () => {
          h.proxy.level = "controllable_by_this_extension";
        };
      },
    ],
    [
      "webrtc_control_unavailable",
      (h: ReturnType<typeof interruptedExclusion>) => {
        const held = new SafetyError("webrtc_control_unavailable");
        const asked = vi.fn(async () => Promise.reject(held));
        Object.assign(h.safety, { assertExclusionControl: asked });
        const set = vi.spyOn(h.safety, "setWebRtc").mockRejectedValue(held);
        return () => {
          asked.mockImplementation(async () => undefined as never);
          set.mockRestore();
        };
      },
    ],
    [
      // Network prediction, in Firefox.
      "traffic_guard_failed",
      (h: ReturnType<typeof interruptedExclusion>) => {
        const held = new SafetyError("traffic_guard_failed");
        const asked = vi.fn(async () => Promise.reject(held));
        Object.assign(h.safety, { assertExclusionControl: asked });
        const block = vi.spyOn(h.safety, "block").mockRejectedValue(held);
        return () => {
          asked.mockImplementation(async () => undefined as never);
          block.mockRestore();
        };
      },
    ],
  ] as const)(
    "says so (%s) for a list in order while protection is requested",
    async (code, take) => {
      const h = interruptedExclusion(false);
      h.securityStorage.state = { ...waiting };
      await h.controller.initialize();
      const giveBack = take(h);
      expect(await h.controller.login("client@example.com", "test-password")).toMatchObject({
        ok: false,
        commandError: code,
      });
      expect(h.controller.getSnapshot()).toMatchObject({
        profile: null,
        error: code,
        protectionRequested: true,
        profileRetry: { reason: code },
      });

      giveBack();
      h.setNow(NOW + (h.controller.getSnapshot().profileRetry?.remainingMs ?? 0) + 1_000);
      await h.controller.ready({ retryProfile: true });
      await vi.waitFor(() => {
        expect(h.controller.getSnapshot()).toMatchObject({ profile: PROFILE });
      });
      expect(h.exclusions()).toMatchObject({ pending: false, saved: { entries: [] } });
    },
  );

  it("still names storage when nothing is requested, whoever holds the proxy", async () => {
    const h = interruptedExclusion(false);
    await h.controller.initialize();
    h.proxy.level = "controlled_by_other_extensions";
    h.refuseWrites();
    expect(await h.controller.login("client@example.com", "test-password")).toMatchObject({
      ok: false,
      commandError: "storage_unavailable",
    });
  });

  it("still names the network when the account could not be read", async () => {
    const h = interruptedExclusion();
    vi.spyOn(h.api, "getProfile").mockRejectedValue(new NetworkError("network"));
    await h.controller.initialize();
    await h.controller.login("client@example.com", "test-password");
    expect(h.controller.getSnapshot()).toMatchObject({ profile: null, error: "network_error" });
  });
});
