// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../src/core/api/client";
import { SafetyError } from "../../src/core/background/network-safety";
import { AppController } from "../../src/core/background/state-machine";
import { intersectExclusions, type SiteExclusion } from "../../src/core/shared/site-exclusions";
import {
  emptySiteExclusionRecord,
  type SiteExclusionRecord,
  type SiteExclusionStorage,
} from "../../src/core/storage/site-exclusion-storage";
import {
  PreferenceOwner,
  preferenceMark,
  preferenceOwnerDigest,
} from "../../src/core/background/preference-owner";
import { authenticatedState, createHarness, NOW, PROFILE, UNAUTHORIZED } from "./helpers";

const previous: SiteExclusion[] = [
  { domain: "example.com", includeSubdomains: true },
  { domain: "old.example.org", includeSubdomains: false },
];
const target: SiteExclusion[] = [
  { domain: "shop.example.com", includeSubdomains: false },
  { domain: "new.example.net", includeSubdomains: false },
];
const intersection = intersectExclusions(previous, target);
const committedCoverage = intersectExclusions(target, target);

class Policies implements SiteExclusionStorage {
  record: SiteExclusionRecord = {
    version: 1,
    saved: { revision: 1, enabled: true, entries: structuredClone(previous) },
    applied: { revision: 1, enabled: true, entries: structuredClone(previous) },
    pending: false,
  };
  rejectCommit = false;

  async read() {
    return structuredClone(this.record);
  }

  async write(record: SiteExclusionRecord) {
    if (this.rejectCommit && !record.pending) throw new Error("exclusion commit unavailable");
    this.record = structuredClone(record);
  }
}

async function connected() {
  const policies = new Policies();
  const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  expect(await h.controller.updateSecurityPreferences(false, true)).toEqual({ ok: true });
  return { ...h, policies };
}

type Harness = Awaited<ReturnType<typeof connected>>;
type Trigger = "preferences" | "certificate" | "expiry";

async function failProxy(h: Harness) {
  const session = h.proxy.active!;
  await h.controller.handleProxyError("ERR_PROXY_CERTIFICATE_INVALID", true, {
    host: session.host,
    port: session.port,
  });
}

async function trigger(h: Harness, name: Trigger) {
  if (name === "preferences")
    expect(await h.controller.updateSecurityPreferences(false, true)).toEqual({ ok: true });
  else if (name === "certificate") await failProxy(h);
  else {
    h.setNow(Date.parse("2026-09-26T12:00:00Z"));
    await h.controller.retryConnection();
  }
}

async function stagePending(h: Harness) {
  h.policies.rejectCommit = true;
  await expect(h.controller.updateSiteExclusions(1, true, target)).rejects.toThrow(
    "exclusion commit unavailable",
  );
  expect(h.policies.record.pending).toBe(true);
  expect(h.proxy.activeExclusions).toEqual(intersection);
  expect(h.safety.exclusionGuard).toEqual(intersection);
  expect(await h.proxy.isGuardedConfiguration()).toBe(true);
}

async function failAfterCommit(h: Harness) {
  const allowing = vi
    .spyOn(h.safety, "allow")
    .mockRejectedValueOnce(new SafetyError("traffic_guard_failed"));
  await expect(h.controller.updateSiteExclusions(1, true, target)).rejects.toThrow();
  allowing.mockRestore();
  expect(h.controller.getSnapshot().siteExclusions).toMatchObject({
    pending: false,
    error: true,
  });
}

function expectReleased(h: Harness) {
  expect(h.proxy.active).toBeNull();
  expect(h.proxy.blockingRoute).toBe(false);
  expect(h.safety.exclusionGuard).toBeNull();
  expect(h.safety.status).toMatchObject({
    webRtcProtected: false,
    filterActive: false,
    trafficBlocked: false,
  });
  expect(h.controller.getSnapshot()).toMatchObject({
    protected: false,
    protectionRequested: false,
    siteExclusions: { pending: false, error: false },
  });
}

describe("mandatory exclusion guard across connection lifecycle cleanup", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each<Trigger>(["preferences", "certificate", "expiry"])(
    "retains the pending intersection after %s with the kill switch disabled",
    async (name) => {
      const h = await connected();
      if (name === "preferences") await failProxy(h);
      await stagePending(h);

      await trigger(h, name);

      expect(await h.proxy.isGuardedConfiguration()).toBe(true);
      expect(h.proxy.activeExclusions).toEqual(intersection);
      expect(h.safety.exclusionGuard).toEqual(intersection);
      expect(h.safety.status).toMatchObject({ webRtcProtected: true, filterActive: true });
      expect(h.policies.record.pending).toBe(true);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: false,
        protectionRequested: true,
        siteExclusions: { pending: true, error: true },
      });
    },
  );

  it.each<Trigger>(["preferences", "certificate", "expiry"])(
    "retains the committed target while only exclusion error remains after %s",
    async (name) => {
      const h = await connected();
      if (name === "preferences") await failProxy(h);
      // Fail after the policy commit, when AppController tries to restore the
      // requested session or disconnected state. The saved target is now valid.
      if (name === "preferences") {
        // Delay failure until the post-commit controller call to blockSafety.
        let reject = true;
        const block = h.safety.block.bind(h.safety);
        vi.spyOn(h.safety, "block").mockImplementation(async (kill) => {
          if (reject && !h.policies.record.pending && h.policies.record.saved.revision === 2) {
            reject = false;
            throw new SafetyError("traffic_guard_failed");
          }
          await block(kill);
        });
      } else
        vi.spyOn(h.safety, "allow").mockRejectedValueOnce(new SafetyError("traffic_guard_failed"));
      await expect(h.controller.updateSiteExclusions(1, true, target)).rejects.toThrow();
      vi.restoreAllMocks();
      expect(h.policies.record).toMatchObject({
        pending: false,
        saved: { revision: 2, entries: target },
        applied: { revision: 2, entries: target },
      });
      expect(h.controller.getSnapshot().siteExclusions).toMatchObject({
        pending: false,
        error: true,
      });

      await trigger(h, name);

      expect(await h.proxy.isGuardedConfiguration()).toBe(true);
      expect(h.proxy.activeExclusions).toEqual(committedCoverage);
      expect(h.safety.exclusionGuard).toEqual(committedCoverage);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: false,
        protectionRequested: true,
        siteExclusions: { pending: false, error: true },
      });
    },
  );

  it.each(["disconnect", "logout"] as const)(
    "rolls back a pending edit and releases all guards on explicit %s",
    async (command) => {
      const h = await connected();
      await stagePending(h);
      h.policies.rejectCommit = false;

      expect(await h.controller[command]()).toEqual({ ok: true });

      expectReleased(h);
      expect(h.policies.record).toMatchObject({
        pending: false,
        saved: { revision: 2, entries: previous },
        applied: { revision: 2, entries: previous },
      });
    },
  );

  it.each(["disconnect", "logout"] as const)(
    "releases an error-only guard without undoing the committed target on explicit %s",
    async (command) => {
      const h = await connected();
      await failAfterCommit(h);

      expect(await h.controller[command]()).toEqual({ ok: true });

      expectReleased(h);
      expect(h.policies.record).toMatchObject({
        pending: false,
        saved: { revision: 2, entries: target },
        applied: { revision: 2, entries: target },
      });
    },
  );

  it("keeps a universal rollback guard only until storage recovers for explicit disconnect", async () => {
    const h = await connected();
    await stagePending(h);

    const guards: unknown[] = [];
    const write = h.policies.write.bind(h.policies);
    vi.spyOn(h.policies, "write").mockImplementation(async (record) => {
      guards.push(h.safety.exclusionGuard, await h.proxy.isGuardedConfiguration());
      await write(record);
    });
    // Rollback itself uses an empty guard, never the union of both lists or a new-only
    // destination. Storage which refuses to settle the list keeps nobody from stopping.
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    expect(guards).toEqual([[], true, [], true]);
    expectReleased(h);
    expect(h.controller.getSnapshot().siteExclusions.saved.entries).toEqual(previous);
    // The change stays there until storage accepts what replaces it, or the next change.
    expect(h.policies.record).toMatchObject({ pending: true, saved: { entries: target } });

    h.policies.rejectCommit = false;
    await h.controller.updateSiteExclusions(2, true, previous.slice(0, 1));
    expect(h.policies.record).toMatchObject({
      pending: false,
      applied: { revision: 3, entries: previous.slice(0, 1) },
    });
  });

  it("still holds a stop whose universal guard is refused, not its storage", async () => {
    const h = await connected();
    await stagePending(h);
    vi.spyOn(h.safety, "setExclusionGuard").mockRejectedValue(
      new SafetyError("traffic_guard_failed"),
    );
    expect(await h.controller.disconnect()).toMatchObject({ ok: false });
    expect(await h.proxy.isGuardedConfiguration()).toBe(true);
    expect(h.controller.getSnapshot().siteExclusions).toMatchObject({ pending: true, error: true });
  });

  it("lifts that guard before a connection which overtakes the stop, at any interval", async () => {
    for (let steps = 0; steps < 120; steps += 1) {
      const h = await connected();
      await stagePending(h);
      // As the browser does: nothing is allowed under the guard of an unfinished change.
      const allow = h.safety.allow.bind(h.safety);
      vi.spyOn(h.safety, "allow").mockImplementation(async () => {
        if (h.safety.exclusionGuard !== null) throw new SafetyError("traffic_guard_failed");
        await allow();
      });
      const stopping = h.controller.disconnect();
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      const connecting = h.controller.connect("frankfurt-01");
      await stopping;
      const { ok } = await connecting;
      const { siteExclusions } = h.controller.getSnapshot();
      // Either the change is still unfinished, and said to be, or its guard is gone with it.
      expect({ steps, ok, guarded: h.safety.exclusionGuard !== null }).toEqual({
        steps,
        ok: !siteExclusions.error,
        guarded: siteExclusions.error,
      });
      // Whichever command is recorded, the next worker is told what the stop withdrew.
      expect({ steps, withdrawn: h.securityStorage.state?.withdrawnExclusions }).toEqual({
        steps,
        withdrawn: siteExclusions.error ? undefined : 2,
      });
    }
  });

  /** The worker which the browser starts next, over what the previous one left. */
  function nextWorker(h: Harness): Harness {
    const next = createHarness({
      persisted: h.storage.persisted,
      transient: h.storage.transient,
      security: h.securityStorage.state!,
      safety: h.safety,
      siteExclusionStorage: h.policies,
    });
    next.securityStorage.temporaryGuard = h.securityStorage.temporaryGuard;
    next.proxy.level = h.proxy.level;
    next.proxy.active = h.proxy.active;
    next.proxy.blockingRoute = h.proxy.blockingRoute;
    next.proxy.activeExclusions = h.proxy.activeExclusions;
    next.identity.deviceIds = new Map(h.identity.deviceIds);
    return { ...next, policies: h.policies };
  }

  it.each(["disconnect", "logout"] as const)(
    "keeps the browser free after an explicit %s which follows a refused start-up",
    async (command) => {
      const left = await connected();
      await stagePending(left);
      const h = nextWorker(left);
      await h.controller.initialize();
      expect(h.controller.getSnapshot()).toMatchObject({ siteExclusions: { error: true } });

      const stopping = h.controller[command]();
      // What this stop releases is announced by the browser, and starts that worker again.
      const events = [
        h.controller.handleProxyControlLost("controllable_by_this_extension"),
        h.controller.handlePrivacyChange(),
      ];
      expect(await stopping).toEqual({ ok: true });
      await Promise.all(events);
      await h.controller.initialize();
      expectReleased(h);
      expect(h.controller.getSnapshot().siteExclusions.saved.entries).toEqual(previous);
    },
  );

  it("keeps the browser free when the account is refused right after that stop, at any interval", async () => {
    for (let steps = 0; steps < 120; steps += 1) {
      const left = await connected();
      await stagePending(left);
      const h = nextWorker(left);
      await h.controller.initialize();
      h.api.getProfile = async () => {
        throw UNAUTHORIZED;
      };
      const stopping = h.controller.disconnect();
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      const refreshing = h.controller.refreshAccount().catch(() => undefined);
      const event = h.controller.handleProxyControlLost("controllable_by_this_extension");
      expect({ steps, stopped: await stopping }).toEqual({ steps, stopped: { ok: true } });
      await Promise.all([refreshing, event]);
      await h.controller.initialize();
      expect({
        steps,
        requested: h.securityStorage.state?.protectionRequested,
        blocked: h.safety.status.trafficBlocked,
        route: h.proxy.blockingRoute,
      }).toEqual({ steps, requested: false, blocked: false, route: false });
    }
  });

  it("completes in no later worker the change which a stop withdrew", async () => {
    const h = await connected();
    await stagePending(h);
    expect(await h.controller.disconnect()).toEqual({ ok: true });

    // Storage still refuses: neither a guard nor the change comes back.
    const second = nextWorker(h);
    await second.controller.initialize();
    expectReleased(second);
    expect(second.policies.record.pending).toBe(true);
    expect(await second.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(second.proxy.activeExclusions).toEqual(previous);

    const third = nextWorker(second);
    await third.controller.initialize();
    expect(third.proxy.exclusions).toEqual(previous);
    expect(third.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      siteExclusions: { pending: false, error: false, saved: { entries: previous } },
    });

    // It accepts again: what replaces the change is written, and nothing is left to recall.
    h.policies.rejectCommit = false;
    const fourth = nextWorker(third);
    await fourth.controller.initialize();
    expect(fourth.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(fourth.policies.record).toMatchObject({
      pending: false,
      saved: { revision: 2, entries: previous },
    });
  });

  it.each(["at its journal", "at its end"])(
    "completes the next change although the withdrawn one was refused %s",
    async (refused) => {
      const h = await connected();
      const write = vi.spyOn(h.policies, "write");
      if (refused === "at its journal") {
        write.mockRejectedValue(new Error("refused"));
        await expect(h.controller.updateSiteExclusions(1, true, target)).rejects.toThrow();
      } else {
        await stagePending(h);
        expect(await h.controller.disconnect()).toEqual({ ok: true });
        write.mockRejectedValue(new Error("refused"));
        await expect(h.controller.updateSiteExclusions(2, true, target)).rejects.toThrow();
      }
      expect(await h.controller.disconnect()).toEqual({ ok: true });
      write.mockRestore();
      h.policies.rejectCommit = false;
      h.api.createError = new NetworkError("network");
      expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });

      // Its worker stops between the journal of this one and its end.
      const second = nextWorker(h);
      await second.controller.initialize();
      const { revision } = second.controller.getSnapshot().siteExclusions.saved;
      const kept = [previous[0]!];
      const commit = h.policies.write.bind(h.policies);
      const interrupted = vi
        .spyOn(h.policies, "write")
        .mockImplementation((record) => (record.pending ? commit(record) : new Promise(() => {})));
      void second.controller.updateSiteExclusions(revision, true, kept);
      await vi.waitFor(() =>
        expect(h.policies.record).toMatchObject({ pending: true, saved: { entries: kept } }),
      );
      interrupted.mockRestore();

      const third = nextWorker(second);
      await third.controller.initialize();
      expect(h.policies.record).toMatchObject({ pending: false, saved: { entries: kept } });
    },
  );

  it("keeps a connection whose start-up can write neither the list nor the state", async () => {
    const h = await connected();
    const write = vi.spyOn(h.policies, "write").mockRejectedValue(new Error("refused"));
    await expect(h.controller.updateSiteExclusions(1, true, target)).rejects.toThrow();
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });

    for (const listAccepted of [false, true]) {
      if (listAccepted) write.mockRestore();
      const next = nextWorker(h);
      vi.spyOn(next.securityStorage, "write").mockRejectedValue(new Error("refused"));
      await next.controller.initialize();
      expect(next.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
      expect(next.proxy.activeExclusions).toEqual(previous);
    }
  });

  it("applies the list it announces after a stop, whatever emptied it meanwhile", async () => {
    const h = await connected();
    await stagePending(h);
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const next = nextWorker(h);
    let owner: string | null = null;
    let refusals = 1;
    const controller = new AppController({
      ...next,
      siteExclusionStorage: h.policies,
      preferences: {
        matches: async (userId) => {
          if (refusals-- > 0) throw new Error("refused");
          return userId === PROFILE.userId;
        },
        invalidate: () => (owner = null),
        ready: (userId) => owner === userId,
        adopt: async (userId) => void (owner = userId),
      },
      now: () => NOW,
      random: () => 0.5,
      onStateChanged: () => undefined,
    });
    await controller.initialize();
    await vi.waitFor(() =>
      expect(controller.getSnapshot()).toMatchObject({
        status: "connected",
        protected: true,
        siteExclusions: { saved: { entries: previous } },
      }),
    );
    expect(next.proxy.exclusions).toEqual(previous);
    expect(next.proxy.activeExclusions).toEqual(previous);
  });

  it.each([false, true])(
    "completes in no later worker what was tried again before a second stop, reconnected=%s",
    async (reconnected) => {
      const h = await connected();
      await stagePending(h);
      expect(await h.controller.disconnect()).toEqual({ ok: true });
      if (reconnected) expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });

      // This time storage refuses the journal itself, and keeps the one of the first attempt.
      const write = vi.spyOn(h.policies, "write").mockRejectedValue(new Error("refused"));
      await expect(h.controller.updateSiteExclusions(2, true, target)).rejects.toThrow();
      expect(await h.controller.disconnect()).toEqual({ ok: true });
      expect(h.policies.record).toMatchObject({ pending: true, saved: { revision: 2 } });

      const second = nextWorker(h);
      await second.controller.initialize();
      expectReleased(second);

      write.mockRestore();
      h.policies.rejectCommit = false;
      const third = nextWorker(second);
      await third.controller.initialize();
      expect(await third.controller.connect("frankfurt-01")).toEqual({ ok: true });
      expect(third.proxy.activeExclusions).toEqual(previous);
      expect(third.policies.record).toMatchObject({ pending: false, saved: { entries: previous } });
    },
  );

  it("keeps the browser free when the list cannot be emptied after that stop", async () => {
    const h = await connected();
    await stagePending(h);
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    await expect(h.controller.updateSiteExclusions(2, true, [])).rejects.toThrow();
    expectReleased(h);
    expect(h.controller.getSnapshot().siteExclusions.saved.entries).toEqual(previous);

    h.policies.rejectCommit = false;
    await h.controller.updateSiteExclusions(2, true, []);
    expectReleased(h);
    expect(h.policies.record).toMatchObject({ pending: false, saved: { entries: [] } });
  });

  it("still completes a later change, which no stop withdrew", async () => {
    const h = await connected();
    await stagePending(h);
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    await expect(h.controller.updateSiteExclusions(2, true, target)).rejects.toThrow();
    expect(h.securityStorage.state?.withdrawnExclusions).toBe(2);
    expect(h.policies.record).toMatchObject({ pending: true, saved: { revision: 3 } });

    h.policies.rejectCommit = false;
    const next = nextWorker(h);
    await next.controller.initialize();
    expect(next.policies.record).toMatchObject({
      pending: false,
      saved: { revision: 3, entries: target },
    });
  });

  it("gives the change which a stop left to no other account", async () => {
    const policies = new Policies();
    policies.record = emptySiteExclusionRecord();
    let clock = 0;
    let recorded: unknown = { owner: await preferenceOwnerDigest(PROFILE.userId) };
    const owner = new PreferenceOwner({
      storage: {
        read: async () => recorded,
        write: async (record) => void (recorded = record),
      },
      digest: preferenceOwnerDigest,
      resetLocations: async () => undefined,
      now: () => (clock += 60_000),
    });
    const h = createHarness({
      persisted: authenticatedState(),
      siteExclusionStorage: policies,
      preferences: {
        matches: (userId) => owner.matches(userId),
        invalidate: () => owner.invalidate(),
        ready: (userId) => owner.isSettled(userId),
        adopt: (userId, state, reset, transferring) =>
          owner.adopt(userId, {
            exclusionsMark: () => preferenceMark(JSON.stringify(state.saved)),
            resetExclusions: async () => {
              if (state.saved.entries.length) await reset(state.saved.revision);
            },
            transferring,
          }),
      },
    });
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    policies.rejectCommit = true;
    await expect(h.controller.updateSiteExclusions(0, true, target)).rejects.toThrow();
    expect(await h.controller.logout()).toEqual({ ok: true });
    expect(policies.record).toMatchObject({ pending: true, saved: { entries: target } });

    // The account which owns the list has nothing to wait for.
    owner.invalidate();
    expect(await h.controller.login(PROFILE.email, "synthetic-password")).toEqual({ ok: true });
    expect(await h.controller.logout()).toEqual({ ok: true });

    h.api.profile = { ...PROFILE, userId: "another-account", email: "other@example.invalid" };
    const signIn = () => h.controller.login("other@example.invalid", "synthetic-password");
    expect(await signIn()).toMatchObject({ ok: false });
    expect(recorded).toEqual({ owner: await preferenceOwnerDigest(PROFILE.userId) });

    policies.rejectCommit = false;
    expect(await signIn()).toEqual({ ok: true });
    expect(recorded).toEqual({ owner: await preferenceOwnerDigest("another-account") });
    // What the next worker reads belongs to nobody else.
    expect(policies.record).toMatchObject({ pending: false, saved: { entries: [] } });
  });

  it("leaves in place a list which storage holds in order below a withdrawn revision", async () => {
    const h = await connected();
    const write = vi.spyOn(h.policies, "write").mockRejectedValue(new Error("refused"));
    await expect(h.controller.updateSiteExclusions(1, true, target)).rejects.toThrow();
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    write.mockClear();

    const next = nextWorker(h);
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      siteExclusions: { saved: { revision: 2, entries: previous }, pending: false, error: false },
    });
    expect(h.policies.record).toMatchObject({ pending: false, saved: { revision: 1 } });
    expect(write).not.toHaveBeenCalled();
  });

  it("reads storage again after an uncertain write, whatever a stop withdrew before", async () => {
    const h = await connected();
    const write = vi.spyOn(h.policies, "write").mockRejectedValue(new Error("refused"));
    await expect(h.controller.updateSiteExclusions(1, true, target)).rejects.toThrow();
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    write.mockRestore();

    const next = nextWorker(h);
    await next.controller.initialize();
    const commit = h.policies.write.bind(h.policies);
    vi.spyOn(h.policies, "write").mockImplementationOnce(async (record) => {
      await commit(record);
      throw new Error("unverified");
    });
    await expect(next.controller.updateSiteExclusions(2, true, [])).rejects.toThrow("unverified");
    // What the next worker will find applies already.
    expect(next.controller.getSnapshot().siteExclusions.saved).toMatchObject({
      revision: 3,
      entries: [],
    });
    expect(await next.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(next.proxy.activeExclusions).toEqual([]);
  });

  it("applies the list of an account which was adopted at the second attempt", async () => {
    let refusals = 1;
    let owner: string | null = null;
    const policies = new Policies();
    const h = createHarness({
      siteExclusionStorage: policies,
      preferences: {
        matches: async () => true,
        invalidate: () => (owner = null),
        ready: (userId) => owner === userId,
        adopt: async (userId) => {
          if (refusals-- > 0) throw new Error("refused");
          owner = userId;
        },
      },
    });
    await h.controller.initialize();
    const signIn = () => h.controller.login(PROFILE.email, "synthetic-password");
    expect(await signIn()).toMatchObject({ ok: false });
    expect(h.proxy.exclusions).toEqual([]);
    expect(await signIn()).toEqual({ ok: true });

    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(h.controller.getSnapshot().siteExclusions.saved.entries).toEqual(previous);
    expect(h.proxy.activeExclusions).toEqual(previous);
    expect(h.safety.exclusions).toEqual(previous);
  });

  it("repairs a pending edit, authorizes its target, then permits ordinary kill-switch-off cleanup", async () => {
    const h = await connected();
    await stagePending(h);
    h.policies.rejectCommit = false;

    await h.controller.retrySiteExclusions();

    expect(h.policies.record.pending).toBe(false);
    expect(h.policies.record.applied.entries).toEqual(target);
    expect(h.proxy.activeExclusions).toEqual(target);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      siteExclusions: { pending: false, error: false },
    });
    await failProxy(h);
    expect(h.proxy.active).toBeNull();
    expect(h.proxy.blockingRoute).toBe(false);
    expect(h.controller.getSnapshot().protectionRequested).toBe(true);
  });

  it("repairs an error-only guard and reauthorizes the already committed target", async () => {
    const h = await connected();
    await failAfterCommit(h);

    await h.controller.retrySiteExclusions();

    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      siteExclusions: { pending: false, error: false },
    });
    expect(h.policies.record.applied.entries).toEqual(target);
    expect(h.proxy.activeExclusions).toEqual(target);
    expect(h.safety.exclusionGuard).toBeNull();
  });
});
