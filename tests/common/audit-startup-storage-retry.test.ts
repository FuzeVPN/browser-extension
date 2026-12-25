// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../src/core/api/client";
import { ExtensionAlarmService } from "../../src/core/background/session-refresh";
import {
  ALARM_EXPIRY,
  ALARM_RECONNECT,
  ALARM_REFRESH,
  EXPIRY_RECONNECT_DELAY_MS,
  PROXY_EXPIRY_MARGIN_MS,
} from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { emptySiteExclusionRecord } from "../../src/core/storage/site-exclusion-storage";
import {
  AUTH,
  NOW,
  PROFILE,
  UNAUTHORIZED,
  FakeSafety,
  authenticatedState,
  createHarness,
  proxySession,
} from "./helpers";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function connectedHarness() {
  const session = proxySession(
    "restored-session",
    "frankfurt-01",
    new Date(NOW - 540_000).toISOString(),
  );
  const transient = {
    proxySession: session,
    refreshAttempts: 1,
    refreshRetryAt: NOW + 60_000,
    retiredSessions: [{ sessionId: "retired-before-restart", expiresAt: session.expiresAt }],
  };
  const h = createHarness({
    persisted: authenticatedState({ autoConnect: true }),
    security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
    transient,
    activeProxy: session,
  });
  return { ...h, session, transient };
}

describe("expiry while restoring a stored session", () => {
  function expiringSession(retryDelay = 0) {
    const session = proxySession("expires-at-startup");
    const due = Date.parse(session.expiresAt) - PROXY_EXPIRY_MARGIN_MS;
    const h = createHarness({
      persisted: authenticatedState({ autoConnect: true }),
      security: {
        ...DEFAULT_SECURITY_STATE,
        protectionRequested: true,
        retryNotBefore: retryDelay ? due + retryDelay : null,
      },
      transient: { proxySession: session, refreshAttempts: 0, retiredSessions: [] },
      activeProxy: session,
    });
    h.api.sessions = [
      proxySession(
        "replacement",
        "frankfurt-01",
        new Date(due).toISOString(),
        new Date(due + 600_000).toISOString(),
      ),
    ];
    h.setNow(due - 50);
    return { ...h, due };
  }

  function expireAtScheduling(h: ReturnType<typeof expiringSession>, delivered?: () => void) {
    const schedule = h.alarms.scheduleSession.bind(h.alarms);
    vi.spyOn(h.alarms, "scheduleSession").mockImplementationOnce(async (...args) => {
      await schedule(...args);
      h.setNow(h.due);
      delivered?.();
    });
  }

  it.each(["alarm", "late identity read"])(
    "replaces the session exactly once after expiry during the %s",
    async (boundary) => {
      const h = expiringSession();
      const reconnect = vi.spyOn(h.alarms, "scheduleReconnect");
      let alarm: Promise<void> | undefined;
      if (boundary === "alarm") {
        expireAtScheduling(h, () => {
          alarm = h.controller.handleAlarm(ALARM_EXPIRY);
        });
      } else {
        const read = h.identity.getDeviceId.bind(h.identity);
        vi.spyOn(h.identity, "getDeviceId").mockImplementation(async (userId) => {
          if (h.safety.events.includes("allow")) h.setNow(h.due);
          return read(userId);
        });
      }

      await h.controller.initialize();
      if (boundary === "alarm") expect(alarm).toBeDefined();
      await alarm;
      await h.controller.startupConnectionSettled();
      expect(reconnect).toHaveBeenCalledWith(h.due + EXPIRY_RECONNECT_DELAY_MS);
      expect(h.api.proofs).toHaveLength(1);
      expect(h.alarms.reconnectAt).toBeNull();
      expect(h.alarms.session?.id).toBe("replacement");
      expect(h.storage.transient.proxySession?.id).toBe("replacement");
      expect(h.securityStorage.state).toMatchObject({ retrySuspended: false, nextRetryAt: null });
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "connected",
        protected: true,
        error: null,
      });
    },
  );

  it("preserves a longer server delay when restoration crosses the expiry margin", async () => {
    const h = expiringSession(30_000);
    expireAtScheduling(h);
    await h.controller.initialize();
    await h.controller.startupConnectionSettled();
    expect(h.api.proofs).toHaveLength(0);
    expect(h.storage.transient.proxySession).toBeNull();
    expect(h.alarms.reconnectAt).toBe(h.due + 30_000);
    expect(h.securityStorage.state).toMatchObject({
      retrySuspended: false,
      nextRetryAt: h.due + 30_000,
      reconnectAttempts: 0,
    });
  });

  it("cancels the replacement if a stop arrives while recording the retry", async () => {
    const h = expiringSession();
    expireAtScheduling(h);
    const schedule = h.alarms.scheduleReconnect.bind(h.alarms);
    let stop: ReturnType<typeof h.controller.disconnect> | undefined;
    vi.spyOn(h.alarms, "scheduleReconnect").mockImplementationOnce(async (when) => {
      await schedule(when);
      stop = h.controller.disconnect();
    });
    await h.controller.initialize();
    expect(await stop).toEqual({ ok: true });
    await h.controller.startupConnectionSettled();
    expect(h.api.proofs).toHaveLength(0);
    expect(h.alarms.reconnectAt).toBeNull();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
    });
  });
});

describe("startup retry after an unavailable transient store", () => {
  it("preserves unknown credentials and resumes the same session after one failed read", async () => {
    const h = connectedHarness();
    const persistedRead = vi.spyOn(h.storage, "readPersisted");
    const transientRead = vi
      .spyOn(h.storage, "readTransient")
      .mockRejectedValueOnce(new Error("storage temporarily unavailable"));
    const clear = vi.spyOn(h.storage, "clearTransient");
    const write = vi.spyOn(h.storage, "writeTransient");
    const accountWrite = vi.spyOn(h.storage, "writePersisted");

    await h.controller.initialize();

    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "storage_unavailable",
    });
    expect(h.storage.persisted.auth).toEqual(AUTH);
    expect(h.storage.transient).toEqual(h.transient);
    expect(clear).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(accountWrite).not.toHaveBeenCalled();
    expect(h.safety.events).not.toContain("allow");
    expect(h.safety.events).not.toContain("release");

    await h.controller.initialize();

    expect(transientRead).toHaveBeenCalledTimes(2);
    expect(persistedRead).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
    expect(h.storage.transient).toEqual(h.transient);
    expect(await h.controller.getActiveSession()).toEqual(h.session);
    expect(h.controller.getSnapshot()).toMatchObject({
      profile: PROFILE,
      status: "refreshing",
      protected: true,
      trafficBlocked: false,
      error: null,
    });
    expect(h.alarms.session).toEqual(h.session);
    expect(h.alarms.retryAt).toBe(h.transient.refreshRetryAt);
    expect(h.api.proofs).toHaveLength(0);
  });

  it("leaves unknown transient data intact while repeated reads and an alarm remain unavailable", async () => {
    const h = connectedHarness();
    const transientRead = vi
      .spyOn(h.storage, "readTransient")
      .mockRejectedValue(new Error("storage unavailable"));
    const clear = vi.spyOn(h.storage, "clearTransient");
    const write = vi.spyOn(h.storage, "writeTransient");

    await h.controller.initialize();
    await h.controller.handleAlarm(ALARM_REFRESH);

    expect(transientRead).toHaveBeenCalledTimes(2);
    expect(clear).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(h.storage.transient).toEqual(h.transient);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "storage_unavailable",
    });
    expect(h.api.proofs).toHaveLength(0);
    expect(await h.controller.getActiveSession()).toBeNull();
  });

  it("does not turn its temporary guard into a request to reconnect after repeated failures", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    const transientRead = vi
      .spyOn(h.storage, "readTransient")
      .mockRejectedValueOnce(new Error("first temporary failure"))
      .mockRejectedValueOnce(new Error("second temporary failure"));

    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      protectionRequested: false,
    });
    await h.controller.initialize();
    await h.controller.initialize();

    expect(transientRead).toHaveBeenCalledTimes(3);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      profile: PROFILE,
      protectionRequested: false,
      protected: false,
      trafficBlocked: false,
    });
    expect(h.api.proofs).toHaveLength(0);
    expect(h.storage.persisted.autoConnect).toBe(false);
  });

  it("does not confirm remote cleanup when unread legacy credentials could not be migrated", async () => {
    const h = connectedHarness();
    vi.spyOn(h.storage, "readTransient").mockRejectedValue(new Error("storage unavailable"));
    await h.controller.initialize();

    expect(await h.controller.logout()).toEqual({ ok: true });

    expect(h.controller.getSnapshot()).toMatchObject({
      status: "logged_out",
      protected: false,
      trafficBlocked: false,
      logoutOutcome: { apiSession: "confirmed", proxySessions: "unconfirmed" },
    });
    expect(h.storage.persisted.auth).toBeNull();
    expect(h.storage.transient.proxySession).toBeNull();
    expect(h.api.revoked).toEqual([]);
    expect(h.securityStorage.state?.proxyCleanupUncertain).toBe(true);
    const restarted = createHarness({
      persisted: h.storage.persisted,
      security: h.securityStorage.state!,
    });
    await restarted.controller.initialize();
    expect(await restarted.controller.logout()).toEqual({ ok: true });
    expect(restarted.controller.getSnapshot().logoutOutcome?.proxySessions).toBe("unconfirmed");
  });

  it.each(["disconnect", "logout"] as const)(
    "keeps an explicit %s dominant when native events and reads arrive during recovery",
    async (action) => {
      const h = connectedHarness();
      const transientRead = vi
        .spyOn(h.storage, "readTransient")
        .mockRejectedValue(new Error("storage unavailable"));
      await h.controller.initialize();
      const writing = deferred();
      const releaseWrite = deferred();
      const events: Promise<unknown>[] = [];
      const clearProxy = h.proxy.clear.bind(h.proxy);
      vi.spyOn(h.proxy, "clear").mockImplementation(async () => {
        await clearProxy();
        events.push(h.controller.handleProxyControlLost("controllable_by_this_extension"));
      });
      const setWebRtc = h.safety.setWebRtc.bind(h.safety);
      vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
        await setWebRtc(enabled);
        if (!enabled) events.push(h.controller.handlePrivacyChange());
      });
      if (action === "disconnect") {
        const write = h.storage.writePersisted.bind(h.storage);
        vi.spyOn(h.storage, "writePersisted").mockImplementation(async (value) => {
          events.push(h.controller.initialize());
          writing.resolve();
          await releaseWrite.promise;
          await write(value);
        });
      } else {
        const clear = h.storage.clearPersisted.bind(h.storage);
        vi.spyOn(h.storage, "clearPersisted").mockImplementation(async () => {
          events.push(h.controller.initialize());
          writing.resolve();
          await releaseWrite.promise;
          await clear();
        });
      }

      const stopping = h.controller[action]();
      await writing.promise;
      transientRead.mockRestore();
      expect(h.api.proofs).toHaveLength(0);
      releaseWrite.resolve();
      expect(await stopping).toEqual({ ok: true });
      await Promise.all(events);
      await h.controller.initialize();

      expect(h.controller.getSnapshot()).toMatchObject({
        status: action === "disconnect" ? "disconnected" : "logged_out",
        profile: action === "disconnect" ? PROFILE : null,
        protectionRequested: false,
        protected: false,
        trafficBlocked: false,
      });
      expect(h.storage.transient.proxySession).toBeNull();
      expect(h.storage.persisted.auth).toEqual(action === "disconnect" ? AUTH : null);
      expect(await h.controller.getActiveSession()).toBeNull();
      expect(h.api.proofs).toHaveLength(0);
    },
  );
});

const settleDM = () => new Promise<void>((done) => setImmediate(done));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function failedFirstDM() {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  await settleDM();
  vi.spyOn(h.api, "getProfile").mockRejectedValueOnce(new NetworkError("network"));
  expect(await h.controller.connect("frankfurt-01")).toMatchObject({
    ok: false,
    commandError: "network_error",
  });
  expect(h.alarms.reconnectAt).toBe(NOW + 30_000);
  expect(h.securityStorage.state).toMatchObject({
    retrySuspended: false,
    nextRetryAt: NOW + 30_000,
  });
  return h;
}

type HarnessDM = ReturnType<typeof createHarness>;
function changeDM(h: HarnessDM, event: string) {
  return event === "permissions"
    ? h.controller.handleProxyPermissionsChanged()
    : h.controller.updateSecurityPreferences(true, false);
}

async function expectAutomaticRecoveryDM(h: HarnessDM, due: number) {
  await h.controller.startupConnectionSettled();
  await settleDM();
  const scheduled = h.alarms.reconnectAt;
  // Seule une nouvelle alarme effectivement programmée peut relancer une tentative.
  // L'ancienne échéance est déjà passée et l'utilisateur ne clique pas sur Réessayer.
  if (scheduled !== null && scheduled > due) {
    expect(h.securityStorage.state?.nextRetryAt).toBe(scheduled);
    h.setNow(scheduled);
    h.alarms.reconnectAt = null;
    await h.controller.handleAlarm(ALARM_RECONNECT);
    await settleDM();
  }
  h.setNow(Math.max(due + 60_000, scheduled ?? 0));
  await h.controller.ready();
  await settleDM();
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "connected",
    protected: true,
    protectionRequested: true,
    trafficBlocked: false,
    nextRetryAt: null,
  });
  expect(h.api.proofs).toHaveLength(1);
  expect(h.alarms.reconnectAt).toBeNull();
  expect(h.securityStorage.state).toMatchObject({ retrySuspended: false, nextRetryAt: null });
  expect(h.storage.transient.proxySession).not.toBeNull();
  expect(h.alarms.session?.id).toBe(h.storage.transient.proxySession?.id);
}

it.each(["permissions", "réglage"])(
  "OK DM1 la reconnexion déjà due au réveil aboutit malgré un changement de %s",
  async (event) => {
    const first = await failedFirstDM();
    const due = first.alarms.reconnectAt!;
    const h = createHarness({
      persisted: first.storage.persisted,
      security: first.securityStorage.state!,
      transient: first.storage.transient,
      safety: first.safety,
    });
    h.alarms.reconnectAt = due;
    h.setNow(due + 100);
    await changeDM(h, event);
    await expectAutomaticRecoveryDM(h, due);
  },
);

it.each(["permissions", "réglage"])(
  "OK DM1 la reconnexion lancée par alarme aboutit malgré un changement de %s",
  async (event) => {
    const h = await failedFirstDM();
    const due = h.alarms.reconnectAt!;
    h.setNow(due);
    h.alarms.reconnectAt = null;
    const reached = deferred(),
      gate = deferred();
    vi.spyOn(h.api, "getProfile").mockImplementationOnce(async () => {
      reached.resolve();
      await gate.promise;
      return PROFILE;
    });
    const launched = h.controller.handleAlarm(ALARM_RECONNECT);
    await reached.promise;
    expect(h.controller.getSnapshot().status).toBe("connecting");
    const change = changeDM(h, event);
    await settleDM();
    gate.resolve();
    await Promise.all([change, launched]);
    await expectAutomaticRecoveryDM(h, due);
  },
);

function pauseCleanupDM(h: HarnessDM) {
  const reached = deferred(),
    gate = deferred();
  const original = h.alarms.clearAll.bind(h.alarms);
  vi.spyOn(h.alarms, "clearAll").mockImplementationOnce(async () => {
    reached.resolve();
    await gate.promise;
    await original();
  });
  return { reached: reached.promise, release: gate.resolve };
}

async function expectReleasedDM(h: HarnessDM, initialRequests: number) {
  const finalView = {
    status: "logged_out",
    profile: null,
    protected: false,
    trafficBlocked: false,
    protectionRequested: false,
    nextRetryAt: null,
  };
  expect(h.controller.getSnapshot()).toMatchObject(finalView);
  expect(h.storage.persisted).toMatchObject({ profile: null, auth: null, autoConnect: false });
  expect(h.storage.transient.proxySession).toBeNull();
  expect(h.securityStorage.state).toMatchObject({
    protectionRequested: false,
    retrySuspended: false,
    nextRetryAt: null,
  });
  expect(h.alarms.reconnectAt).toBeNull();
  expect(h.proxy.active).toBeNull();
  expect(h.safety.status.trafficBlocked).toBe(false);
  expect(h.api.proofs).toHaveLength(initialRequests);
  await h.controller.ready({ retryProfile: true });
  expect(h.controller.getSnapshot()).toMatchObject(finalView);
  const next = createHarness({
    persisted: h.storage.persisted,
    security: h.securityStorage.state!,
    transient: h.storage.transient,
    safety: h.safety,
  });
  await next.controller.initialize();
  await next.controller.startupConnectionSettled();
  expect(next.controller.getSnapshot()).toMatchObject(finalView);
  expect(next.api.proofs).toHaveLength(0);
  expect(next.alarms.reconnectAt).toBeNull();
}

async function connectedForStop() {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  return h;
}

it("OK DM3 une déconnexion VPN concurrente laisse la fermeture du compte retirer le profil de la vue", async () => {
  const h = await connectedForStop();
  const pause = pauseCleanupDM(h);
  const logout = h.controller.logout();
  await pause.reached;
  const stop = h.controller.disconnect();
  await settleDM();
  pause.release();
  const [outcome, result] = await Promise.all([logout, stop]);
  expect(h.controller.getSnapshot().profile).toBeNull();
  await expectReleasedDM(h, 1);
  expect(result).toMatchObject({ ok: true });
  expect(outcome).toMatchObject({ ok: true });
  expect(h.api.logoutCalls).toBe(1);
});

it("DM3 une fermeture du compte demandée pendant l’arrêt VPN termine les deux opérations", async () => {
  const h = await connectedForStop();
  const pause = pauseCleanupDM(h);
  const stop = h.controller.disconnect();
  await pause.reached;
  const logout = h.controller.logout();
  await settleDM();
  expect.soft(h.api.logoutCalls).toBe(0);
  pause.release();
  const [result, outcome] = await Promise.all([stop, logout]);
  expect(result).toMatchObject({ ok: true });
  expect(outcome).toMatchObject({ ok: true });
  expect(h.api.logoutCalls).toBe(1);
  await expectReleasedDM(h, 1);
});

it("DM3 l’arrêt VPN aboutit pendant la révocation distante du compte", async () => {
  const h = await connectedForStop();
  vi.useFakeTimers();
  const reached = deferred();
  const gate = deferred();
  const revoke = h.api.logout.bind(h.api);
  vi.spyOn(h.api, "logout").mockImplementationOnce(async () => {
    reached.resolve();
    await gate.promise;
    await revoke();
  });
  const logout = h.controller.logout();
  await reached.promise;
  const stopped = vi.fn();
  const stop = h.controller.disconnect().then(stopped);
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(stopped).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
  expect.soft(h.controller.getSnapshot()).toMatchObject({
    status: "logged_out",
    profile: null,
    protected: false,
    trafficBlocked: false,
    logoutOutcome: { apiSession: "pending" },
  });
  gate.resolve();
  const [outcome] = await Promise.all([logout, stop]);
  expect(outcome).toMatchObject({ ok: true });
  expect(h.api.logoutCalls).toBe(1);
  expect(h.controller.getSnapshot().logoutOutcome).toMatchObject({ apiSession: "confirmed" });
  await expectReleasedDM(h, 1);
});

it.each(["refreshAdBlocking", "refreshAccount", "refreshDevices", "refreshLocations"] as const)(
  "OK DM4 %s pendant la fermeture du compte laisse le navigateur débloqué après redémarrage",
  async (action) => {
    const h = await connectedForStop();
    const pause = pauseCleanupDM(h);
    const logout = h.controller.logout();
    await pause.reached;
    const refresh = h.controller[action]();
    await settleDM();
    pause.release();
    const [outcome, result] = await Promise.all([logout, refresh]);
    await expectReleasedDM(h, 1);
    expect(outcome).toMatchObject({ ok: true });
    expect(result).toMatchObject({ ok: false });
    expect(h.api.logoutCalls).toBe(1);
  },
);

it("OK DM4 un refus tardif du profil pendant l’arrêt retire le compte sans réarmer le blocage", async () => {
  const h = connectedHarness();
  const gotProfile = deferred(),
    refused = deferred();
  vi.spyOn(h.api, "getProfile").mockImplementationOnce(async () => {
    gotProfile.resolve();
    await refused.promise;
    throw UNAUTHORIZED;
  });
  await h.controller.initialize();
  await gotProfile.promise;
  expect(h.controller.getSnapshot().protected).toBe(true);
  const pause = pauseCleanupDM(h);
  const stop = h.controller.disconnect();
  await pause.reached;
  refused.resolve();
  await settleDM();
  pause.release();
  const result = await stop;
  await settleDM();
  await expectReleasedDM(h, 0);
  expect(result).toMatchObject({ ok: true });
});

it("OK DM2 une expiration consommée pendant la vérification de son alarme donne lieu à une seule relève", async () => {
  const session = proxySession("restored");
  const due = Date.parse(session.expiresAt) - PROXY_EXPIRY_MARGIN_MS;
  const h = createHarness({
    persisted: authenticatedState({ autoConnect: true }),
    security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
    activeProxy: session,
    transient: { proxySession: session, refreshAttempts: 0, retiredSessions: [] },
  });
  let now = due - 5;
  h.setNow(now);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const scheduled = new Map<string, { name: string; scheduledTime: number }>();
  let delivery: Promise<void> | undefined;
  vi.stubGlobal("browser", {
    alarms: {
      create: async (name: string, { when }: { when: number }) => {
        scheduled.set(name, { name, scheduledTime: when });
      },
      clear: async (name: string) => scheduled.delete(name),
      get: async (name: string) => {
        if (name === ALARM_EXPIRY && !delivery && scheduled.get(name)?.scheduledTime === due) {
          now = due;
          h.setNow(now);
          scheduled.delete(name);
          delivery = h.controller.handleAlarm(ALARM_EXPIRY);
        }
        return scheduled.get(name);
      },
    },
  });
  const real = new ExtensionAlarmService();
  h.alarms.scheduleSession = real.scheduleSession.bind(real);
  h.alarms.clearAll = real.clearAll.bind(real);
  h.alarms.clearReconnect = real.clearReconnect.bind(real);
  h.alarms.scheduleReconnect = real.scheduleReconnect.bind(real);
  h.api.sessions = [
    proxySession(
      "replacement",
      "frankfurt-01",
      new Date(due).toISOString(),
      new Date(due + 600_000).toISOString(),
    ),
  ];
  await h.controller.initialize();
  await delivery;
  await h.controller.startupConnectionSettled();
  const retry = scheduled.get(ALARM_RECONNECT);
  if (retry && !h.controller.getSnapshot().protected) {
    now = Math.max(now, retry.scheduledTime);
    h.setNow(now);
    scheduled.delete(ALARM_RECONNECT);
    await h.controller.handleAlarm(ALARM_RECONNECT);
  }
  await settleDM();
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "connected",
    protected: true,
    protectionRequested: true,
    trafficBlocked: false,
    error: null,
    nextRetryAt: null,
  });
  expect(h.securityStorage.state).toMatchObject({ retrySuspended: false, nextRetryAt: null });
  expect(h.api.proofs).toHaveLength(1);
  expect(h.storage.transient.proxySession?.id).toBe("replacement");
  expect(scheduled.has(ALARM_RECONNECT)).toBe(false);
  expect(scheduled.get(ALARM_EXPIRY)?.scheduledTime).toBeGreaterThan(now);
  const next = createHarness({
    persisted: h.storage.persisted,
    security: h.securityStorage.state!,
    transient: h.storage.transient,
    activeProxy: h.storage.transient.proxySession!,
    safety: h.safety,
  });
  next.setNow(now + 30_000);
  await next.controller.initialize();
  await next.controller.startupConnectionSettled();
  expect(next.controller.getSnapshot()).toMatchObject({ protected: true, trafficBlocked: false });
  expect(next.storage.transient.proxySession?.id).toBe("replacement");
  expect(next.api.proofs).toHaveLength(0);
});

it.each([
  "readPersisted",
  "security",
  "cleanup",
  "exclusions",
  "readTransient",
  "verifyReleased",
  "getControlLevel",
] as const)(
  "OK DM5 la lecture silencieuse %s libère les commandes et son retour tardif respecte l’arrêt",
  async (name) => {
    const cleanupStorage = { read: async () => [], write: async () => {} };
    const siteExclusionStorage = {
      read: async () => emptySiteExclusionRecord(),
      write: async () => {},
    };
    const safety = Object.assign(new FakeSafety(), {
      verifyReleased: async () => true,
      verifyAllowance: async () => false,
    });
    const active = !["verifyReleased", "getControlLevel"].includes(name);
    const saved = proxySession("restored");
    const h = createHarness({
      persisted: authenticatedState({ autoConnect: active }),
      security: { ...DEFAULT_SECURITY_STATE, protectionRequested: active },
      ...(active
        ? {
            activeProxy: saved,
            transient: { proxySession: saved, refreshAttempts: 0, retiredSessions: [] },
          }
        : {}),
      cleanupStorage,
      siteExclusionStorage,
      safety,
    });
    vi.useFakeTimers();
    const reached = deferred(),
      gate = deferred();
    function delayRead<Args extends unknown[], T>(read: (...args: Args) => Promise<T>, skip = 0) {
      return async (...args: Args) => {
        const hold = skip-- === 0;
        const old = await read(...args);
        if (hold) {
          reached.resolve();
          await gate.promise;
        }
        return old;
      };
    }

    // Pour les trois premières sources, laisser la prélecture se terminer.
    switch (name) {
      case "readPersisted":
        h.storage.readPersisted = delayRead(h.storage.readPersisted.bind(h.storage), 1);
        break;
      case "security":
        h.securityStorage.read = delayRead(h.securityStorage.read.bind(h.securityStorage), 1);
        break;
      case "readTransient":
        h.storage.readTransient = delayRead(h.storage.readTransient.bind(h.storage), 1);
        break;
      case "cleanup":
        cleanupStorage.read = delayRead(cleanupStorage.read);
        break;
      case "exclusions":
        siteExclusionStorage.read = delayRead(siteExclusionStorage.read);
        break;
      case "verifyReleased":
        safety.verifyReleased = delayRead(safety.verifyReleased);
        break;
      case "getControlLevel":
        h.proxy.getControlLevel = delayRead(h.proxy.getControlLevel.bind(h.proxy));
        break;
    }
    const done = { startup: false, stop: false, ready: false };
    const startup = h.controller.initialize().then(() => {
      done.startup = true;
    });
    await reached.promise;
    const stop = h.controller.disconnect().then((result) => {
      done.stop = true;
      return result;
    });
    const ready = h.controller.ready({ retryProfile: true }).then(() => {
      done.ready = true;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const beforeReply = { ...done };
    gate.resolve();
    const [, result] = await Promise.all([startup, stop, ready]);
    await vi.advanceTimersByTimeAsync(0);
    expect(beforeReply).toEqual({ startup: true, stop: true, ready: true });
    // Une lecture indispensable peut produire une erreur explicite et récupérable.
    // La reprise volontaire doit alors réussir sans rétablir l’ancienne configuration.
    if (!result.ok) {
      expect(result.commandError).toBeTruthy();
      expect(await h.controller.disconnect()).toMatchObject({ ok: true });
    }
    await h.controller.ready();
    expect(h.storage.persisted.profile).toEqual(PROFILE);
    expect(h.storage.persisted.auth).not.toBeNull();
    expect(h.storage.persisted.autoConnect).toBe(false);
    expect(h.proxy.active).toBeNull();
    expect(h.storage.transient.proxySession).toBeNull();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
      protected: false,
      trafficBlocked: false,
    });
    expect(h.api.proofs).toHaveLength(0);
    expect(h.alarms.reconnectAt).toBeNull();
  },
);

it("OK DM5 sign-out completes when the session data unreadable at startup stops answering", async () => {
  const { controller, storage } = connectedHarness();
  const read = vi.spyOn(storage, "readTransient").mockRejectedValue(new Error("unreadable"));
  vi.useFakeTimers();
  try {
    await Promise.all([controller.initialize(), vi.advanceTimersByTimeAsync(5_000)]);
    const before = read.mock.calls.length;
    read.mockReturnValue(new Promise<never>(() => {}));
    const done = vi.fn();
    void controller.logout().then(done, done);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read.mock.calls.length).toBeGreaterThan(before);
    expect(done).toHaveBeenCalledOnce();
    expect(storage.persisted.auth).toBeNull();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it.each(["alarms", "transient", "proxy"])(
  "OK DM6 une panne temporaire de %s laisse le nettoyage sans compte reprendre au démarrage suivant",
  async (step) => {
    const h = createHarness({ security: { ...DEFAULT_SECURITY_STATE } });
    vi.spyOn(h.storage, "readTransient").mockRejectedValueOnce(
      new Error("storage temporarily unavailable"),
    );
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      profile: null,
      trafficBlocked: true,
      protectionRequested: false,
    });
    expect(h.securityStorage.temporaryGuard).toBe(true);
    const fail = new Error("temporarily unavailable");
    if (step === "alarms") vi.spyOn(h.alarms, "clearAll").mockRejectedValueOnce(fail);
    if (step === "transient") vi.spyOn(h.storage, "clearTransient").mockRejectedValueOnce(fail);
    if (step === "proxy") vi.spyOn(h.proxy, "clear").mockRejectedValueOnce(fail);
    await h.controller.initialize();
    await h.controller.initialize();
    await h.controller.ready({ retryProfile: true });
    await h.controller.initialize();
    await h.controller.startupConnectionSettled();
    expect(h.controller.getSnapshot()).toMatchObject({
      profile: null,
      status: "logged_out",
      protectionRequested: false,
      trafficBlocked: false,
      protected: false,
    });
    expect(h.safety.status).toMatchObject({ trafficBlocked: false, filterActive: false });
    expect(h.securityStorage.temporaryGuard).toBe(false);
    expect(h.proxy.blockingRoute).toBe(false);
    expect(h.api.proofs).toHaveLength(0);
    expect(h.alarms.reconnectAt).toBeNull();
  },
);
