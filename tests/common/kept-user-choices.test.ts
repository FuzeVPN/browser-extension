// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError, type ApiService } from "../../src/core/api/client";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { ALARM_EXPIRY, ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { normalizeSiteExclusion } from "../../src/core/shared/site-exclusions";
import {
  emptySiteExclusionRecord,
  type SiteExclusionStorage,
} from "../../src/core/storage/site-exclusion-storage";
import { authenticatedState, createHarness, LOCATIONS, NOW, proxySession } from "./helpers";

const FIRST = LOCATIONS[0]!.id;
const SECOND = LOCATIONS[1]!.id;
const SUPERSEDED = { ok: false, superseded: true };

type Harness = ReturnType<typeof createHarness>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const settle = (delay = 20) => new Promise((done) => setTimeout(done, delay));

async function connected(
  siteExclusionStorage?: SiteExclusionStorage,
  locations = LOCATIONS,
): Promise<Harness> {
  const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage });
  h.api.locations = locations;
  await h.controller.initialize();
  expect(await h.controller.connect(FIRST)).toEqual({ ok: true });
  return h;
}

/** Runs the reconnections which are due, as their alarm would. */
async function followReconnections(h: Harness) {
  for (let step = 0; step < 3 && h.alarms.reconnectAt !== null; step += 1) {
    h.setNow(h.alarms.reconnectAt);
    await h.controller.handleAlarm("fuzevpn-proxy-reconnect");
  }
}

describe("a change of location when the session being left ends first", () => {
  async function changing(elapsed: number) {
    const h = await connected();
    h.setNow(NOW + elapsed);
    const issued = (id: string, after: number) =>
      proxySession(
        id,
        SECOND,
        new Date(NOW + elapsed + after).toISOString(),
        new Date(NOW + elapsed + after + 600_000).toISOString(),
      );
    h.api.sessions = [issued("requested", 0), issued("requested-again", 6_000)];
    const answer = deferred();
    h.api.createWait = answer.promise;
    const sent = h.api.proofs.length;
    const change = h.controller.changeLocation(SECOND);
    await vi.waitFor(() => expect(h.api.proofs).toHaveLength(sent + 1));
    const finish = () => {
      h.api.createWait = null;
      answer.resolve();
    };
    return { h, change, finish };
  }

  it("OK B1 the reconnection goes to the requested location after an expiry", async () => {
    const { h, change, finish } = await changing(590_000);
    h.setNow(NOW + 600_000);
    const expiry = h.controller.handleAlarm(ALARM_EXPIRY);
    await settle();
    finish();
    expect(await change).toEqual(SUPERSEDED);
    await expiry;
    await followReconnections(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      selectedLocationId: SECOND,
      activeLocationId: SECOND,
    });
    expect(h.securityStorage.state?.selectedLocationId).toBe(SECOND);
  });

  it("goes there too after a certificate refusal of the node being left", async () => {
    const { h, change, finish } = await changing(100_000);
    const { host, port } = h.proxy.active!;
    const failure = h.controller.handleProxyError("proxy_tls_error", true, { host, port });
    await settle();
    finish();
    await change;
    await failure;
    await followReconnections(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      selectedLocationId: SECOND,
      activeLocationId: SECOND,
    });
  });

  const LOST = [
    ["the host permission", "host_permissions_required"],
    ["the private browsing permission", "private_browsing_required"],
    ["the proxy", "proxy_controlled_by_extension"],
  ] as const;

  /** The browser takes the permission or the proxy away, until the returned function. */
  function lose(h: Harness, code: (typeof LOST)[number][1]) {
    if (code === "proxy_controlled_by_extension") {
      h.proxy.level = "controlled_by_other_extensions";
      h.proxy.active = null;
      return () => {
        h.proxy.level = "controllable_by_this_extension";
      };
    }
    const missing = new ProxyControlError(code);
    const spies = [
      vi.spyOn(h.proxy, "assertControllable").mockRejectedValue(missing),
      vi.spyOn(h.proxy, "isActiveConfiguration").mockResolvedValue(false),
    ];
    return () => spies.forEach((spy) => spy.mockRestore());
  }

  /** The event by which the browser tells it. */
  const tell = (h: Harness, code: (typeof LOST)[number][1]) =>
    code === "proxy_controlled_by_extension"
      ? h.controller.handleProxyControlLost(h.proxy.level)
      : h.controller.handleProxyPermissionsChanged();

  it.each(LOST)("resumes at the requested location after %s was lost", async (_what, code) => {
    for (const noticedBy of ["the event", "the change"] as const) {
      const { h, change, finish } = await changing(100_000);
      const giveBack = lose(h, code);
      const told = noticedBy === "the event" ? tell(h, code) : null;
      if (told) await settle();
      finish();
      const answer = await change;
      await (told ?? tell(h, code));
      expect.soft([noticedBy, answer.ok]).toEqual([noticedBy, false]);
      expect.soft(h.controller.getSnapshot()).toMatchObject({
        protected: false,
        protectionRequested: true,
        error: code,
        selectedLocationId: SECOND,
      });
      expect.soft(h.securityStorage.state?.selectedLocationId).toBe(SECOND);

      giveBack();
      await h.controller.handleProxyPermissionsChanged();
      if (!h.controller.getSnapshot().protected) await h.controller.retryConnection();
      expect.soft(h.controller.getSnapshot()).toMatchObject({
        protected: true,
        selectedLocationId: SECOND,
        activeLocationId: SECOND,
      });
      vi.restoreAllMocks();
    }
  });

  it("goes there when a permission event finds the session being left out of its route", async () => {
    const { h, change, finish } = await changing(100_000);
    h.proxy.active = null;
    const event = h.controller.handleProxyPermissionsChanged();
    await settle();
    finish();
    await change;
    await event;
    await followReconnections(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      selectedLocationId: SECOND,
      activeLocationId: SECOND,
    });
  });

  it("does not revive a location given up before the proxy was lost", async () => {
    const { h, change, finish } = await changing(100_000);
    // The session in place is found intact: the change ends there, and is announced.
    const event = h.controller.handleProxyPermissionsChanged();
    await settle();
    finish();
    expect(await change).toEqual(SUPERSEDED);
    await event;
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      selectedLocationId: FIRST,
      activeLocationId: FIRST,
    });
    lose(h, "proxy_controlled_by_extension");
    await tell(h, "proxy_controlled_by_extension");
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      selectedLocationId: FIRST,
    });
  });

  it("OK IP3 a change interrupted by a stop or an expiry leaves the requested location selected", async () => {
    // Interrupted by a stop, the requested one waits for the next connection.
    const { h: stopped, change: given, finish } = await changing(100_000);
    const stop = stopped.controller.disconnect();
    finish();
    expect(await given).toEqual(SUPERSEDED);
    expect(await stop).toEqual({ ok: true });
    expect(stopped.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
      error: null,
      selectedLocationId: SECOND,
    });
    expect(stopped.storage.persisted).toMatchObject({
      autoConnect: false,
      selectedLocationId: SECOND,
    });
    expect(stopped.securityStorage.state).toMatchObject({
      protectionRequested: false,
      selectedLocationId: SECOND,
    });
    expect(stopped.proxy.active).toBeNull();

    // Interrupted by the expiry of the session being left, the requested one takes over.
    const h = await connected();
    h.setNow(NOW + 590_000);
    // A request which its operation aborts answers at once, before anything is recorded.
    const reading = vi.spyOn(h.api as ApiService, "getSubscription").mockImplementationOnce(
      (_token: string, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("Operation superseded", "AbortError")),
          );
        }),
    );
    const change = h.controller.changeLocation(SECOND);
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    const write = h.securityStorage.write.bind(h.securityStorage);
    vi.spyOn(h.securityStorage, "write").mockImplementation(async (...args) => {
      await settle(10);
      await write(...args);
    });
    h.setNow(NOW + 600_000);
    const expiry = h.controller.handleAlarm(ALARM_EXPIRY);
    expect(await change).toEqual(SUPERSEDED);
    expect(h.controller.getSnapshot()).toMatchObject({ selectedLocationId: SECOND });
    await expiry;
  });

  it.each([
    ["a stop", (h: Harness) => h.controller.disconnect()],
    [
      "an expiry",
      (h: Harness) => {
        h.setNow(NOW + 600_000);
        return h.controller.handleAlarm(ALARM_EXPIRY);
      },
    ],
  ] as [string, (h: Harness) => Promise<unknown>][])(
    "OK IP3 a newer choice made in another window stands after %s",
    async (_name, end) => {
      const third = { ...LOCATIONS[1]!, id: "paris-01" };
      const h = await connected(undefined, [...LOCATIONS, third]);
      h.setNow(NOW + 590_000);
      const answer = deferred();
      h.api.createWait = answer.promise;
      const sent = h.api.proofs.length;
      const change = h.controller.changeLocation(SECOND);
      await vi.waitFor(() => expect(h.api.proofs).toHaveLength(sent + 1));
      expect(await h.controller.selectLocation(third.id)).toEqual({ ok: true });
      const ended = end(h);
      await settle();
      h.api.createWait = null;
      answer.resolve();
      await Promise.all([change, ended]);
      await settle();
      expect(h.controller.getSnapshot()).toMatchObject({ selectedLocationId: third.id });
      expect(h.storage.persisted.selectedLocationId).toBe(third.id);
      expect(h.securityStorage.state?.selectedLocationId).toBe(third.id);
    },
  );

  it("keeps the previous location when the change itself fails", async () => {
    const h = await connected();
    h.api.createError = new ApiError("capacity_unavailable", 503);
    expect(await h.controller.changeLocation(SECOND)).toMatchObject({ ok: false });
    expect(h.securityStorage.state?.selectedLocationId).toBe(FIRST);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, activeLocationId: FIRST });
  });
});

describe("a manual retry which a preference interrupts", () => {
  it("OK A2 the attempt is made again at once and not at the earlier deadline", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    h.api.createError = new ApiError("capacity_unavailable", 503);
    expect(await h.controller.connect(FIRST)).toMatchObject({ ok: false });
    expect(h.securityStorage.state?.nextRetryAt).toBe(NOW + 30_000);
    h.api.createError = null;
    // The account is read again before any session is requested.
    const answer = deferred();
    const reading = vi.spyOn(h.api, "getProfile").mockImplementationOnce(async () => {
      await answer.promise;
      return h.api.profile;
    });
    const retry = h.controller.retryConnection();
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    const preference = h.controller.updateSecurityPreferences(true, false);
    answer.resolve();
    expect(await retry).toEqual(SUPERSEDED);
    expect(await preference).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      securityPreferences: { webRtcProtectionEnabled: false },
    });
  });
});

describe("a retry which a newer command follows while the worker starts", () => {
  /** The next worker of a connected browser, whose proxy takes a moment to answer. */
  async function starting() {
    const previous = await connected();
    const h = createHarness({
      persisted: previous.storage.persisted,
      transient: previous.storage.transient,
      security: previous.securityStorage.state!,
      safety: previous.safety,
      activeProxy: previous.proxy.active!,
      accountCache: {
        read: async () => ({ locations: LOCATIONS, refreshedAt: NOW }),
        write: async () => undefined,
        clear: async () => undefined,
      },
    });
    h.identity.deviceIds = new Map(previous.identity.deviceIds);
    h.api.createProxySession = vi.fn(async (_token: string, locationId: string) =>
      proxySession(`to-${locationId}`, locationId),
    );
    const controllable = h.proxy.assertControllable.bind(h.proxy);
    vi.spyOn(h.proxy, "assertControllable").mockImplementation(async () => {
      await turn();
      await controllable();
    });
    return h;
  }
  const turn = () => new Promise((done) => setImmediate(done));

  it.each([
    ["connection", (h: Harness) => h.controller.connect(SECOND)],
    ["location", (h: Harness) => h.controller.selectLocation(SECOND)],
  ])("gives way to a %s, at any interval", async (_, second) => {
    for (let turns = 0; turns < 20; turns += 1) {
      const h = await starting();
      const retry = h.controller.retryConnection().catch(() => undefined);
      for (let passed = 0; passed < turns; passed += 1) await turn();
      const answer = await second(h);
      await retry;
      const { protected: shown, activeLocationId } = h.controller.getSnapshot();
      expect({ turns, answer, shown, activeLocationId }).toEqual({
        turns,
        answer: { ok: true },
        shown: true,
        activeLocationId: SECOND,
      });
      expect(h.proxy.active?.locationId).toBe(SECOND);
    }
  });
});

describe("a preference which waits behind another write", () => {
  /** An exclusion change holds the state lock until it is released. */
  async function behindExclusion(prepare: (h: Harness) => Promise<void>) {
    let record = emptySiteExclusionRecord();
    const held = deferred();
    let hold = false;
    const h = createHarness({
      persisted: authenticatedState(),
      security: { ...DEFAULT_SECURITY_STATE, killSwitchEnabled: false, protectionRequested: false },
      siteExclusionStorage: {
        read: async () => structuredClone(record),
        write: async (next) => {
          if (hold) await held.promise;
          record = structuredClone(next);
        },
      },
    });
    await h.controller.initialize();
    await prepare(h);
    hold = true;
    const exclusions = h.controller.getSnapshot().siteExclusions;
    const change = h.controller.updateSiteExclusions(exclusions.saved.revision, true, [
      normalizeSiteExclusion("example.com", true),
    ]);
    await settle();
    return { h, change, release: held.resolve };
  }

  it("OK IP2 it is stored and in force although another command took over", async () => {
    const { h, change, release } = await behindExclusion(async () => undefined);
    const preference = h.controller.updateSecurityPreferences(true, true);
    await settle();
    const connecting = h.controller.connect(FIRST);
    await settle();
    release();
    await change.catch(() => undefined);
    expect(await preference).toEqual(SUPERSEDED);
    expect(await connecting).toEqual({ ok: true });
    expect(h.securityStorage.state).toMatchObject({ killSwitchEnabled: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      securityPreferences: { killSwitchEnabled: true },
    });
  });

  it.each([true, false])(
    "leaves the connection which waits there too, and applies to it: %s",
    async (killSwitchEnabled) => {
      const { h, change, release } = await behindExclusion(async (harness) => {
        await harness.controller.updateSecurityPreferences(!killSwitchEnabled, true);
      });
      const connecting = h.controller.connect(FIRST);
      await settle();
      const preference = h.controller.updateSecurityPreferences(killSwitchEnabled, false);
      await settle();
      const block = vi.spyOn(h.safety, "block");
      release();
      await change;
      expect(await connecting).toEqual({ ok: true });
      expect(await preference).toEqual(SUPERSEDED);
      expect(block).toHaveBeenLastCalledWith(killSwitchEnabled);
      expect(h.securityStorage.state).toMatchObject({
        killSwitchEnabled,
        webRtcProtectionEnabled: false,
      });
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "connected",
        protected: true,
        webRtcProtected: false,
        securityPreferences: { killSwitchEnabled, webRtcProtectionEnabled: false },
      });
    },
  );

  it("leaves a connection asked for right after a disconnection, at any interval", async () => {
    for (let steps = 0; steps < 120; steps += 1) {
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      expect(await h.controller.connect(FIRST)).toEqual({ ok: true });
      const stopping = h.controller.disconnect();
      for (let step = 0; step < 16; step += 1) await Promise.resolve();
      h.api.sessions = [
        proxySession(
          "asked-for",
          FIRST,
          new Date(NOW).toISOString(),
          new Date(NOW + 600_000).toISOString(),
        ),
      ];
      const connecting = h.controller.connect(FIRST);
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      await Promise.all([
        stopping,
        connecting,
        h.controller.updateSecurityPreferences(false, false),
      ]);
      const {
        protected: shown,
        protectionRequested,
        securityPreferences,
      } = h.controller.getSnapshot();
      // One whose session was being created is made again a moment later.
      const connected = shown || h.alarms.reconnectAt === NOW + 1_000;
      expect({ steps, protectionRequested, connected, securityPreferences }).toEqual({
        steps,
        protectionRequested: true,
        connected: true,
        securityPreferences: { killSwitchEnabled: false, webRtcProtectionEnabled: false },
      });
    }
  });

  it("guards the session in place with it when a renewal took over", async () => {
    const { h, change, release } = await behindExclusion(async (harness) => {
      expect(await harness.controller.connect(FIRST)).toEqual({ ok: true });
    });
    const block = vi.spyOn(h.safety, "block");
    const preference = h.controller.updateSecurityPreferences(true, true);
    await settle();
    h.setNow(NOW + 510_000);
    h.api.sessions = [
      proxySession(
        "renewed",
        FIRST,
        new Date(NOW + 510_000).toISOString(),
        new Date(NOW + 1_110_000).toISOString(),
      ),
    ];
    const renewal = h.controller.handleAlarm(ALARM_REFRESH);
    await settle();
    release();
    await change;
    expect(await preference).toEqual(SUPERSEDED);
    await renewal;
    expect(block).toHaveBeenLastCalledWith(true);
    expect(h.securityStorage.state).toMatchObject({ killSwitchEnabled: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      securityPreferences: { killSwitchEnabled: true },
    });
  });

  it("gives way to later preferences only", async () => {
    const { h, change, release } = await behindExclusion(async () => undefined);
    const first = h.controller.updateSecurityPreferences(true, false);
    await settle();
    const second = h.controller.updateSecurityPreferences(false, true);
    await settle();
    release();
    await change;
    expect(await first).toEqual(SUPERSEDED);
    expect(await second).toEqual({ ok: true });
    expect(h.securityStorage.state).toMatchObject({
      killSwitchEnabled: false,
      webRtcProtectionEnabled: true,
    });
  });
});

describe("the kill switch changed while the requested protection is down", () => {
  /** A connection failed, and its retry is not due yet. */
  async function waiting(killSwitchEnabled: boolean) {
    const h = createHarness({
      persisted: authenticatedState(),
      security: { ...DEFAULT_SECURITY_STATE, killSwitchEnabled },
    });
    await h.controller.initialize();
    h.api.createError = new ApiError("capacity_unavailable", 503);
    expect(await h.controller.connect(FIRST)).toMatchObject({ ok: false });
    return h;
  }

  /** The worker which the browser starts next, over what this one left. */
  function nextWorker(previous: Harness) {
    const h = createHarness({
      persisted: previous.storage.persisted,
      security: previous.securityStorage.state!,
      safety: previous.safety,
    });
    h.proxy.level = previous.proxy.level;
    h.proxy.blockingRoute = previous.proxy.blockingRoute;
    void h.controller.initialize();
    return h;
  }

  it.each([
    [true, "a running worker"],
    [false, "a running worker"],
    [true, "a starting worker"],
    [false, "a starting worker"],
  ] as const)(
    "is in force once a permission event follows, at any interval: %s, %s",
    async (killSwitchEnabled, worker) => {
      for (let steps = 0; steps < 120; steps += 1) {
        const previous = await waiting(!killSwitchEnabled);
        const h = worker === "a running worker" ? previous : nextWorker(previous);
        const preference = h.controller.updateSecurityPreferences(killSwitchEnabled, true);
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
        await Promise.all([preference, h.controller.handleProxyPermissionsChanged()]);
        const { securityPreferences, trafficBlocked, protectionRequested, nextRetryAt } =
          h.controller.getSnapshot();
        expect({
          steps,
          shown: securityPreferences.killSwitchEnabled,
          trafficBlocked,
          blocked: h.safety.status.trafficBlocked,
          route: h.proxy.blockingRoute,
          protectionRequested,
          nextRetryAt,
        }).toEqual({
          steps,
          shown: killSwitchEnabled,
          trafficBlocked: killSwitchEnabled,
          blocked: killSwitchEnabled,
          route: killSwitchEnabled,
          protectionRequested: true,
          nextRetryAt: NOW + 30_000,
        });
      }
    },
  );
});

describe("a location chosen while the protection is not displayed", () => {
  /** As in the worker: the location and its mode are stored in a single write. */
  const preferences: NonNullable<Parameters<typeof createHarness>[0]>["preferences"] = {
    matches: async () => true,
    invalidate: () => undefined,
    ready: () => true,
    selectLocation: (_automatic, commit) =>
      commit(
        async () => undefined,
        async () => undefined,
      ),
    adopt: async () => undefined,
  };

  /** A worker whose restoration another extension refuses: its session is kept meanwhile. */
  async function refusedRestoration() {
    const kept = proxySession("kept", FIRST);
    const h = createHarness({
      persisted: authenticatedState({ autoConnect: true }),
      transient: { proxySession: kept, refreshAttempts: 0, retiredSessions: [] },
      activeProxy: kept,
      accountCache: {
        read: async () => ({ locations: LOCATIONS, refreshedAt: NOW }),
        write: async () => undefined,
        clear: async () => undefined,
      },
    });
    h.proxy.level = "controlled_by_other_extensions";
    const configured = vi.spyOn(h.proxy, "isActiveConfiguration").mockResolvedValue(false);
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "proxy_controlled_by_extension",
    });
    const giveBack = async () => {
      h.proxy.level = "controllable_by_this_extension";
      configured.mockRestore();
      await h.controller.handleProxyControlLost("controllable_by_this_extension");
      await h.controller.startupConnectionSettled();
    };
    return { h, giveBack };
  }

  it("OK G3 a choice made during a refused restoration replaces the session kept for it", async () => {
    const { h, giveBack } = await refusedRestoration();
    expect(await h.controller.selectLocation(SECOND)).toEqual({ ok: true });
    await giveBack();
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      activeLocationId: SECOND,
      selectedLocationId: SECOND,
    });
    expect(h.api.revoked).toContain("kept");
  });

  it.each([
    ["the kill switch", false, true],
    ["the WebRTC protection", true, false],
  ])("it replaces that session too when %s retries the restoration", async (_name, kill, rtc) => {
    const { h, giveBack } = await refusedRestoration();
    const write = h.storage.writePersisted.bind(h.storage);
    vi.spyOn(h.storage, "writePersisted").mockImplementationOnce(async (...args) => {
      await settle();
      await write(...args);
    });
    const setting = h.controller.updateSecurityPreferences(kill, rtc);
    expect(await h.controller.selectLocation(SECOND)).toEqual({ ok: true });
    await setting;
    await giveBack();
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      activeLocationId: SECOND,
      selectedLocationId: SECOND,
      securityPreferences: { killSwitchEnabled: kill, webRtcProtectionEnabled: rtc },
    });
    expect(h.securityStorage.state?.selectedLocationId).toBe(SECOND);
    expect(h.api.revoked).toContain("kept");
  });

  it.each([
    ["an event of the browser", (h: Harness) => h.controller.handleProxyPermissionsChanged()],
    ["a click", (h: Harness) => h.controller.retryConnection()],
  ] as [string, (h: Harness) => Promise<unknown>][])(
    "it replaces that session at any interval when %s retries the restoration",
    async (_name, repair) => {
      for (let steps = 0; steps < 120; steps += 1) {
        const { h, giveBack } = await refusedRestoration();
        const choice = h.controller.selectLocation(SECOND);
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
        const [answer] = await Promise.all([choice, repair(h)]);
        await giveBack();
        const { activeLocationId, selectedLocationId } = h.controller.getSnapshot();
        expect({ steps, answer, activeLocationId, selectedLocationId }).toEqual({
          steps,
          answer: { ok: true },
          activeLocationId: SECOND,
          selectedLocationId: SECOND,
        });
      }
    },
  );

  it("it outlives an alarm which corrects its deadline while the choice is stored", async () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(50_000);
    try {
      const h = createHarness({
        persisted: authenticatedState(),
        preferences,
      });
      await h.controller.initialize();
      await h.controller.refreshAccount();
      vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network"));
      expect(await h.controller.connect(FIRST)).toMatchObject({ commandError: "network_error" });
      h.setNow(NOW - 3_600_000);
      const writing = deferred();
      const stored = deferred();
      const write = h.storage.writePersisted.bind(h.storage);
      vi.spyOn(h.storage, "writePersisted").mockImplementationOnce(async (...args) => {
        writing.resolve();
        await stored.promise;
        await write(...args);
      });
      const choice = h.controller.selectLocation(SECOND, undefined, false);
      await writing.promise;
      const alarm = h.controller.handleAlarm(ALARM_RECONNECT);
      await settle();
      stored.resolve();
      expect(await choice).toEqual({ ok: true });
      await alarm;
      expect(h.securityStorage.state).toMatchObject({
        selectedLocationId: SECOND,
        nextRetryAt: NOW - 3_600_000 + 30_000,
      });
      time.mockReturnValue(80_000);
      h.setNow(NOW - 3_600_000 + 30_000);
      await h.controller.handleAlarm(ALARM_RECONNECT);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: true,
        activeLocationId: SECOND,
        selectedLocationId: SECOND,
      });
    } finally {
      time.mockRestore();
    }
  });

  it("it is not stored over by a restoration which a busy browser refuses meanwhile", async () => {
    const h = createHarness({ persisted: authenticatedState(), preferences });
    vi.spyOn(h.safety, "suspend").mockRejectedValue(new Error("busy"));
    await h.controller.initialize();
    await h.controller.refreshAccount();
    expect(h.controller.getSnapshot()).toMatchObject({ error: "unknown_error" });
    const written = deferred();
    const verified = deferred();
    const write = h.securityStorage.write.bind(h.securityStorage);
    vi.spyOn(h.securityStorage, "write").mockImplementationOnce(async (...args) => {
      await write(...args);
      written.resolve();
      await verified.promise;
    });
    const choice = h.controller.selectLocation(SECOND, undefined, false);
    await written.promise;
    const repair = h.controller.retryConnection();
    await settle();
    verified.resolve();
    expect(await choice).toEqual({ ok: true });
    await repair;
    // What the next worker reads.
    expect(h.securityStorage.state?.selectedLocationId).toBe(SECOND);
  });

  it("OK G8 a choice made while an exclusion is applied moves the standing session", async () => {
    let record = emptySiteExclusionRecord();
    const h = await connected({
      read: async () => structuredClone(record),
      write: async (next) => {
        record = structuredClone(next);
      },
    });
    const held = deferred();
    h.proxy.exclusionWait = held.promise;
    const { saved } = h.controller.getSnapshot().siteExclusions;
    const change = h.controller.updateSiteExclusions(saved.revision, true, [
      normalizeSiteExclusion("example.com", true),
    ]);
    await vi.waitFor(() => expect(h.controller.getSnapshot().protected).toBe(false));
    const choice = h.controller.selectLocation(SECOND);
    await settle();
    held.resolve();
    await change;
    expect(await choice).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      activeLocationId: SECOND,
      selectedLocationId: SECOND,
    });
    expect(h.proxy.active?.locationId).toBe(SECOND);
  });

  /** An exclusion which is being applied, and what lets it end. */
  async function applyingExclusion(locations = LOCATIONS) {
    let record = emptySiteExclusionRecord();
    const storage: SiteExclusionStorage = {
      read: async () => structuredClone(record),
      write: async (next) => {
        record = structuredClone(next);
      },
    };
    const h = await connected(storage, locations);
    const held = deferred();
    h.proxy.exclusionWait = held.promise;
    const { saved } = h.controller.getSnapshot().siteExclusions;
    const change = h.controller.updateSiteExclusions(saved.revision, true, [
      normalizeSiteExclusion("example.com", true),
    ]);
    await vi.waitFor(() => expect(h.controller.getSnapshot().protected).toBe(false));
    return { h, change, release: held.resolve };
  }

  it.each([
    ["a setting", (h: Harness) => h.controller.updateSecurityPreferences(false, true)],
    ["a permission event", (h: Harness) => h.controller.handleProxyPermissionsChanged()],
    ["a renewal", (h: Harness) => h.controller.handleAlarm(ALARM_REFRESH)],
  ] as [string, (h: Harness) => Promise<unknown>][])(
    "it is not reported as chosen with a tunnel left elsewhere when %s follows",
    async (_name, follow) => {
      for (let steps = 0; steps < 12; steps += 1) {
        const { h, change, release } = await applyingExclusion();
        const choice = h.controller.selectLocation(SECOND);
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
        const following = follow(h);
        release();
        const [answer] = await Promise.all([choice, following, change]);
        const { status, activeLocationId, selectedLocationId } = h.controller.getSnapshot();
        expect(status).toBe("connected");
        // Either the tunnel leads there, or the answer says that something else came first.
        expect({ steps, ok: answer.ok, activeLocationId, selectedLocationId }).toEqual({
          steps,
          ok: activeLocationId === SECOND,
          activeLocationId,
          selectedLocationId: activeLocationId,
        });
        expect(h.proxy.active?.locationId).toBe(activeLocationId);
      }
    },
  );

  it("it moves the session which a renewal is putting in place", async () => {
    const h = await connected();
    const held = deferred();
    const entered = deferred();
    const allow = h.safety.allow.bind(h.safety);
    vi.spyOn(h.safety, "allow").mockImplementationOnce(async () => {
      entered.resolve();
      await held.promise;
      await allow();
    });
    const renewal = h.controller.handleAlarm(ALARM_REFRESH);
    await entered.promise;
    const choice = h.controller.selectLocation(SECOND);
    await settle();
    held.resolve();
    expect(await choice).toEqual({ ok: true });
    await renewal;
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      activeLocationId: SECOND,
      selectedLocationId: SECOND,
    });
    expect(h.proxy.active?.locationId).toBe(SECOND);
  });

  it("it replaces a change which hides the protection as well", async () => {
    const third = { ...LOCATIONS[1]!, id: "paris-01" };
    const { h, change, release } = await applyingExclusion([...LOCATIONS, third]);
    const older = h.controller.changeLocation(SECOND);
    await settle();
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connecting", protected: false });
    const newer = h.controller.selectLocation(third.id);
    await settle();
    release();
    expect(await newer).toEqual({ ok: true });
    expect(await older).toEqual(SUPERSEDED);
    await change;
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      activeLocationId: third.id,
      selectedLocationId: third.id,
    });
  });

  it("it does not take the place of a location asked for after it", async () => {
    const { h, change, release } = await applyingExclusion();
    const older = h.controller.selectLocation(FIRST);
    await settle();
    const newer = h.controller.changeLocation(SECOND);
    await settle();
    release();
    expect(await older).toEqual(SUPERSEDED);
    expect(await newer).toEqual({ ok: true });
    await change;
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      activeLocationId: SECOND,
      selectedLocationId: SECOND,
    });
  });
});

describe("a stop requested while the connection of a start-up records its failure", () => {
  it.each(["disconnect", "logout"] as const)("%s is carried out", async (command) => {
    const h = createHarness({ persisted: authenticatedState({ autoConnect: true }) });
    await stopDuringFailure(h, command);
  });

  it("OK G5 the stop is not undone by that failure", async () => {
    const h = createHarness({ persisted: authenticatedState({ autoConnect: true }) });
    await stopDuringFailure(h, "disconnect");
    expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });
  });

  async function stopDuringFailure(h: Harness, command: "disconnect" | "logout") {
    h.api.createError = new ApiError("capacity_unavailable", 503);
    const recording = deferred();
    const entered = deferred();
    await h.controller.initialize();
    const clearAll = h.alarms.clearAll.bind(h.alarms);
    vi.spyOn(h.alarms, "clearAll").mockImplementationOnce(async () => {
      entered.resolve();
      await recording.promise;
      await clearAll();
    });
    await entered.promise;
    const stop = h.controller[command]();
    await settle(5);
    recording.resolve();
    expect(await stop).toEqual({ ok: true });
    await h.controller.startupConnectionSettled();
    await settle(5);
    expect(h.controller.getSnapshot()).toMatchObject({
      protectionRequested: false,
      trafficBlocked: false,
    });
    expect(h.securityStorage.state).toMatchObject({ protectionRequested: false });
  }
});

describe("the last location of an account which signs in again", () => {
  async function signedInAgain(h: Harness) {
    expect(await h.controller.logout()).toEqual({ ok: true });
    expect(await h.controller.login("user@example.invalid", "synthetic")).toEqual({ ok: true });
  }

  it("OK G2 the location which this account chose is proposed again", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    await h.controller.refreshAccount();
    expect(await h.controller.selectLocation(SECOND)).toEqual({ ok: true });
    await signedInAgain(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      selectedLocationId: SECOND,
      status: "disconnected",
    });
    expect(h.storage.persisted.selectedLocationId).toBe(SECOND);
  });

  it("falls back to the catalogue when that location is gone", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    await h.controller.refreshAccount();
    expect(await h.controller.selectLocation(SECOND)).toEqual({ ok: true });
    h.api.locations = [LOCATIONS[0]!];
    await signedInAgain(h);
    expect(h.controller.getSnapshot().selectedLocationId).toBe(FIRST);
  });

  it("is proposed again as well after an answer which listed no location", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    await h.controller.refreshAccount();
    expect(await h.controller.selectLocation(SECOND)).toEqual({ ok: true });
    const listed = h.api.locations;
    // In the worker which was given the choice, and in the next one.
    for (const worker of [
      h,
      createHarness({
        persisted: structuredClone(h.storage.persisted),
        security: structuredClone(h.securityStorage.state!),
      }),
    ]) {
      await worker.controller.initialize();
      worker.api.locations = [];
      await worker.controller.refreshAccount();
      worker.api.locations = listed;
      await worker.controller.refreshAccount();
      expect(worker.controller.getSnapshot()).toMatchObject({
        locations: listed,
        selectedLocationId: SECOND,
      });
    }
  });
});

describe("the removal of this browser from the account", () => {
  it("OK CONC4 a renewal which starts during its lookup does not cancel it", async () => {
    const h = await connected();
    h.identity.deviceId = "browser-device-1";
    const lookup = deferred();
    const entered = deferred();
    const getDeviceId = h.identity.getDeviceId.bind(h.identity);
    vi.spyOn(h.identity, "getDeviceId").mockImplementationOnce(async (userId) => {
      entered.resolve();
      await lookup.promise;
      return getDeviceId(userId);
    });
    const removal = h.controller.deleteDevice("browser-device-1");
    await entered.promise;
    h.setNow(NOW + 510_000);
    const answer = deferred();
    h.api.createWait = answer.promise;
    const renewal = h.controller.handleAlarm(ALARM_REFRESH);
    await vi.waitFor(() => expect(h.controller.getSnapshot().status).toBe("refreshing"));
    lookup.resolve();
    await settle();
    answer.resolve();
    expect(await removal).toEqual({ ok: true });
    await renewal;
    expect(h.api.deletedDevices).toEqual(["browser-device-1"]);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: false });
  });
});
