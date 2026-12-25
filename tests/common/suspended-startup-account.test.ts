// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../src/core/api/client";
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
