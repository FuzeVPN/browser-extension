// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import { AccountSessions, RenewingApi } from "../../src/core/background/account-sessions";
import { AppController } from "../../src/core/background/state-machine";
import {
  ALARM_RECONNECT,
  ALARM_REFRESH,
  API_TIMEOUT_MS,
  STARTUP_PREFLIGHT_TIMEOUT_MS,
} from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import type { AppSnapshot } from "../../src/core/shared/state";
import type { StorageService } from "../../src/core/storage/storage";
import {
  AUTH,
  FakeAlarms,
  FakeApi,
  FakeIdentity,
  FakeProxy,
  FakeSafety,
  FakeSecurityStorage,
  FakeStorage,
  NOW,
  PROFILE,
  authenticatedState,
  proxySession,
} from "./helpers";
import {
  accountRoutes,
  DAY,
  FakeRenewalServer,
  HOUR,
  MemorySessionStorage,
  MINUTE,
} from "./session-renewal-fixture";

/** A signed-in account whose classic session the server can convert. */
function setup() {
  const clock = { now: NOW };
  const server = new FakeRenewalServer(() => clock.now);
  server.signIn(AUTH.accessToken, Date.parse(AUTH.expiresAt) - NOW);
  const sessionStorage = new MemorySessionStorage();
  const account = new FakeStorage();
  account.persisted = structuredClone(authenticatedState());
  const fake = new FakeApi();
  const presented: string[] = [];
  const proxy = new FakeProxy();
  const securityStorage = new FakeSecurityStorage();
  const identity = new FakeIdentity();
  const alarms = new FakeAlarms();
  const safety = new FakeSafety();
  const snapshots: AppSnapshot[] = [];
  /** A service worker: its own memory, the storage of the browser profile. */
  const worker = (renewable = true, cached = false) => {
    const sessions = new AccountSessions({
      api: server,
      storage: sessionStorage,
      now: () => clock.now,
      monotonic: () => clock.now,
    });
    const storage: StorageService = {
      configureTrustedContexts: () => account.configureTrustedContexts(),
      // As the worker wires it: the sessions are read first, then told of the account.
      readPersisted: async () => {
        await sessions.initialize();
        const state = await account.readPersisted();
        sessions.follow(state.auth?.accessToken ?? null);
        return state;
      },
      writePersisted: async (state) => {
        await account.writePersisted(state);
        sessions.follow(state.auth?.accessToken ?? null);
      },
      clearPersisted: async () => {
        await account.clearPersisted();
        sessions.follow(null);
      },
      readTransient: () => account.readTransient(),
      writeTransient: (state) => account.writeTransient(state),
      clearTransient: () => account.clearTransient(),
    };
    const authorize = vi.fn(async () => {
      throw new Error("test window closed");
    });
    const controller = new AppController({
      webAuth: { authorize },
      api: new RenewingApi(accountRoutes(fake, server, presented), sessions),
      storage,
      identity,
      proxy,
      alarms,
      safety,
      securityStorage,
      now: () => clock.now,
      remoteCleanupTimeoutMs: 250,
      onStateChanged: (snapshot) => snapshots.push(snapshot),
      accountCache: cached
        ? {
            read: async () => ({ locations: fake.locations, refreshedAt: NOW }),
            write: async () => undefined,
            clear: async () => undefined,
          }
        : undefined,
      ...(renewable ? { accountSessions: sessions } : {}),
    });
    return { controller, sessions, authorize };
  };
  /** The proxy session the API issues next, valid at the current time. */
  const issue = (id: string) => {
    fake.sessions = [
      proxySession(
        id,
        "frankfurt-01",
        new Date(clock.now).toISOString(),
        new Date(clock.now + 10 * 60_000).toISOString(),
      ),
    ];
  };
  return {
    clock,
    snapshots,
    alarms,
    server,
    sessionStorage,
    account,
    fake,
    presented,
    proxy,
    safety,
    securityStorage,
    worker,
    issue,
  };
}

describe("an unreadable session store", () => {
  it("releases startup, reads and explicit stops at the deadline and ignores the late records", async () => {
    const f = setup();
    const old = f.worker();
    old.sessions.follow(AUTH.accessToken);
    f.server.revokeAll();
    await expect(old.sessions.credential(AUTH.accessToken)).rejects.toMatchObject({ status: 401 });
    const refused = structuredClone(f.sessionStorage.value);
    f.sessionStorage.value = undefined;
    f.server.signIn(AUTH.accessToken);
    let release!: (value: unknown) => void;
    const delayed = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const read = vi.spyOn(f.sessionStorage, "read").mockReturnValueOnce(delayed);
    const next = f.worker(true, true);
    vi.useFakeTimers();
    try {
      const start = next.controller.initialize();
      const ready = next.controller.ready();
      const stop = next.controller.disconnect();
      const leave = next.controller.logout();
      await vi.advanceTimersByTimeAsync(STARTUP_PREFLIGHT_TIMEOUT_MS + 1);
      await Promise.all([start, ready]);
      for (const result of await Promise.all([stop, leave]))
        expect(result).toMatchObject({ ok: false, commandError: "storage_unavailable" });
      expect(read).toHaveBeenCalledOnce();
      expect(next.controller.getSnapshot()).toMatchObject({ error: "storage_unavailable" });
      expect(f.account.persisted.auth).toEqual(AUTH);
      expect(f.sessionStorage.value).toBeUndefined();
      await next.controller.ready();
      expect(read).toHaveBeenCalledTimes(2);
      expect(next.controller.getSnapshot().profile).toEqual(PROFILE);
      release(refused);
      await vi.advanceTimersByTimeAsync(1);
      expect(next.sessions.status(AUTH).kind).toBe("classic");
      expect(next.controller.getSnapshot().profile).toEqual(PROFILE);
      expect(await next.controller.disconnect()).toEqual({ ok: true });
    } finally {
      release(refused);
      vi.useRealTimers();
    }
  });
});

describe("a definitive refusal outside an account command", () => {
  it("finishes a refused account's removal even when disconnect interrupts restoration", async () => {
    const f = setup();
    const old = f.worker();
    old.sessions.follow(AUTH.accessToken);
    f.server.revokeAll();
    await expect(old.sessions.credential(AUTH.accessToken)).rejects.toMatchObject({ status: 401 });
    expect(f.sessionStorage.value).toMatchObject({ sessions: [{ refused: true }] });
    const next = f.worker();
    const start = next.controller.initialize();
    const stop = next.controller.disconnect();
    await start;
    expect(await stop).toEqual({ ok: true });
    expect(next.controller.getSnapshot()).toMatchObject({
      status: "logged_out",
      profile: null,
      protected: false,
      protectionRequested: false,
    });
    expect(f.account.persisted).toMatchObject({ auth: null, profile: null, autoConnect: false });
    expect(f.snapshots.some((s) => s.protected || s.profile)).toBe(false);
    expect(f.fake.proofs).toHaveLength(0);
    await next.controller.webLogin(false);
    expect(next.authorize).toHaveBeenCalledOnce();
    const restarted = f.worker();
    await restarted.controller.initialize();
    expect(restarted.controller.getSnapshot()).toMatchObject({
      status: "logged_out",
      profile: null,
    });
  });

  it("withdraws the active account and does not restore it with a fresh catalogue", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.initialize();
    await first.sessions.credential(AUTH.accessToken);
    f.clock.now = NOW + 53 * 60_000;
    f.issue("recent");
    expect(await first.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const account = structuredClone(f.account.persisted);
    const transient = structuredClone(f.account.transient);
    const security = structuredClone(f.securityStorage.state);
    f.clock.now = NOW + 55 * 60_000 + 1_000;
    f.server.revokeAll();
    first.sessions.touch(AUTH.accessToken);
    await vi.waitFor(() => expect(f.account.persisted.auth).toBeNull());
    expect(first.controller.getSnapshot()).toMatchObject({ protected: false, profile: null });
    expect(await first.controller.getActiveSession()).toBeNull();

    // A worker which quit after recording the refusal but before clearing the account.
    const refused = f.sessionStorage.written.find((write) =>
      JSON.stringify(write).includes('"refused":true'),
    );
    expect(refused).toBeDefined();
    f.account.persisted = account;
    f.account.transient = transient;
    f.securityStorage.state = security;
    f.sessionStorage.value = structuredClone(refused);
    f.snapshots.length = 0;
    const next = f.worker(true, true);
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({
      protected: false,
      profile: null,
      error: "unauthorized",
    });
    expect(f.snapshots.some((s) => s.protected || s.profile)).toBe(false);
    expect(f.account.persisted.auth).toBeNull();
  });
});

describe("a lost conversion at the original session deadline", () => {
  async function lostConversion() {
    const f = setup();
    f.clock.now = Date.parse(AUTH.expiresAt) - 1_000;
    const first = f.worker();
    first.sessions.follow(AUTH.accessToken);
    f.server.faults.push("lost");
    await first.sessions.credential(AUTH.accessToken);
    expect(first.sessions.status(AUTH).kind).toBe("pending");
    f.clock.now += 5_000;
    return f;
  }

  function delayConversion(server: FakeRenewalServer) {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = server.upgradeSession.bind(server);
    const retry = vi.spyOn(server, "upgradeSession").mockImplementation(async (...args) => {
      await hold;
      return original(...args);
    });
    return { retry, release };
  }

  it.each([400, 404])(
    "checks the refused account only after two %i responses a day apart",
    async (status) => {
      const f = await lostConversion();
      const unsupported = new ApiError("not_found", status);
      f.server.faults.push(unsupported, unsupported);
      const first = f.worker();
      await first.controller.initialize();
      expect(first.sessions.status(AUTH).kind).toBe("pending");
      expect(f.account.persisted.auth).toEqual(AUTH);
      expect(f.presented).toEqual([]);
      f.clock.now += DAY;
      const next = f.worker();
      await next.controller.initialize();
      expect(f.server.rotations).toHaveLength(3);
      expect(f.presented).toEqual([AUTH.accessToken]);
      expect(f.account.persisted.auth).toBeNull();
      expect(f.server.sessionCount).toBe(0);
      expect(f.server.calls.filter((call) => call.route === "logout")).toHaveLength(1);
      expect(next.controller.getSnapshot()).toMatchObject({
        status: "logged_out",
        profile: null,
        error: "unauthorized",
        protected: false,
      });
      expect(f.alarms.reconnectAt).toBeNull();
    },
  );

  it("retains the unresolved conversion when the final account check is inconclusive", async () => {
    const f = await lostConversion();
    f.server.supported = false;
    await f.worker().controller.initialize();
    f.clock.now += DAY;
    vi.spyOn(f.server, "accepts").mockReturnValueOnce(true);
    vi.spyOn(f.fake, "getProfile").mockRejectedValueOnce(new NetworkError("timeout"));
    const next = f.worker();
    await next.controller.initialize();
    expect(f.presented).toEqual([AUTH.accessToken]);
    expect(next.sessions.status(AUTH).kind).toBe("pending");
    expect(f.account.persisted.auth).toEqual(AUTH);
    expect(f.alarms.reconnectAt).toBeGreaterThan(f.clock.now);
    expect(f.server.sessionCount).toBe(1);
    expect(f.server.calls.some((call) => call.route === "logout")).toBe(false);
    await next.controller.initialize();
    expect(f.presented).toEqual([AUTH.accessToken]);
    expect(f.server.rotations).toHaveLength(3);
    f.clock.now = f.alarms.reconnectAt!;
    f.server.supported = true;
    await next.controller.initialize();
    expect(next.sessions.status(AUTH).kind).toBe("renewable");
    expect(f.account.persisted.auth).toEqual(AUTH);
  });

  it("ignores a refusal delivered after the account check expired", async () => {
    const f = await lostConversion();
    f.server.supported = false;
    await f.worker().controller.initialize();
    f.clock.now += DAY;
    vi.spyOn(f.server, "accepts").mockReturnValueOnce(true);
    let reject!: (error: Error) => void;
    const delayed = new Promise<never>((_, fail) => {
      reject = fail;
    });
    vi.spyOn(f.fake, "getProfile").mockReturnValueOnce(delayed);
    const next = f.worker();
    vi.useFakeTimers();
    try {
      const restore = next.controller.initialize();
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1);
      await restore;
      expect(f.presented).toEqual([AUTH.accessToken]);
      reject(new ApiError("unauthorized", 401));
      await vi.advanceTimersByTimeAsync(1);
      expect(next.sessions.status(AUTH).kind).toBe("pending");
      expect(f.account.persisted.auth).toEqual(AUTH);
      expect(f.server.calls.some((call) => call.route === "logout")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("also confirms a refusal when the deadline passes while the worker is awake", async () => {
    const f = setup();
    const current = f.worker(true, true);
    await current.controller.initialize();
    f.clock.now = Date.parse(AUTH.expiresAt) - 1_000;
    f.server.faults.push("lost");
    await current.sessions.credential(AUTH.accessToken);
    f.server.supported = false;
    f.clock.now += 5_000;
    await current.controller.refreshDevices();
    await vi.waitFor(() => expect(f.server.rotations).toHaveLength(2));
    expect(f.presented).toEqual([]);
    f.clock.now += DAY;
    await current.controller.refreshDevices();
    await vi.waitFor(() => expect(f.account.persisted.auth).toBeNull());
    expect(f.presented).toEqual([AUTH.accessToken]);
    expect(f.server.sessionCount).toBe(0);
    expect(current.controller.getSnapshot().profile).toBeNull();
  });

  it("recovers the stored request before deciding whether to remove the account", async () => {
    const f = await lostConversion();
    const pending = delayConversion(f.server);
    const next = f.worker();
    const restore = next.controller.initialize();
    await vi.waitFor(() => expect(pending.retry).toHaveBeenCalledOnce());
    expect(f.account.persisted.auth).toEqual(AUTH);
    expect(next.controller.getSnapshot().protected).toBe(false);
    pending.release();
    await restore;
    expect(f.server.rotations[1]).toEqual(f.server.rotations[0]);
    expect(next.sessions.status(AUTH).kind).toBe("renewable");
    expect(next.controller.getSnapshot().profile).toEqual(PROFILE);
    expect(f.account.persisted.auth).toEqual(AUTH);
  });

  it("preserves the request through another outage and resumes after backoff", async () => {
    const f = await lostConversion();
    f.server.faults.push(new NetworkError("network"));
    const next = f.worker();
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({
      error: "network_error",
      protected: false,
    });
    expect(f.account.persisted.auth).toEqual(AUTH);
    expect(f.sessionStorage.value).toMatchObject({
      sessions: [{ pending: f.server.rotations[0] }],
    });
    expect(f.alarms.reconnectAt).toBeGreaterThan(f.clock.now);
    f.clock.now = f.alarms.reconnectAt!;
    await next.controller.initialize();
    expect(next.sessions.status(AUTH).kind).toBe("renewable");
    expect(f.server.rotations[2]).toEqual(f.server.rotations[0]);
  });

  it("announces when requested protection is restored after that outage", async () => {
    const f = await lostConversion();
    f.securityStorage.state = { ...DEFAULT_SECURITY_STATE, protectionRequested: true };
    f.server.faults.push(new NetworkError("network"));
    const next = f.worker();
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({
      trafficBlocked: true,
      error: "network_error",
      nextRetryAt: f.alarms.reconnectAt,
    });
    expect(f.alarms.reconnectAt).toBeGreaterThan(f.clock.now);
    // A worker which starts sooner tries at once: the date is not stored for it.
    expect(f.securityStorage.state).toMatchObject({ nextRetryAt: null });

    f.clock.now = f.alarms.reconnectAt!;
    f.issue("restored");
    await next.controller.initialize();
    await next.controller.startupConnectionSettled();
    expect(next.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      nextRetryAt: null,
    });
  });

  it.each([
    [false, null],
    [true, "previous-session"],
  ])("keeps the previous route through that outage only to block: %s", async (kill, kept) => {
    const f = await lostConversion();
    f.server.faults.push(new NetworkError("network"));
    f.securityStorage.state = {
      ...DEFAULT_SECURITY_STATE,
      protectionRequested: true,
      killSwitchEnabled: kill,
      selectedLocationId: "frankfurt-01",
    };
    const route = () => f.proxy.active?.id ?? null;
    f.proxy.active = proxySession("previous-session");
    f.proxy.level = "controlled_by_this_extension";
    const next = f.worker();
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({
      error: "network_error",
      protected: false,
      trafficBlocked: kill,
    });
    expect(route()).toBe(kept);
    expect(f.safety.status.trafficBlocked).toBe(kill);

    f.clock.now = f.alarms.reconnectAt!;
    f.issue("after-the-outage");
    await next.controller.initialize();
    await next.controller.startupConnectionSettled();
    expect(next.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(route()).toBe("after-the-outage");
  });

  it("reconciles a lost refresh after its previous right to renew has expired", async () => {
    const f = setup();
    const first = f.worker();
    first.sessions.follow(AUTH.accessToken);
    await first.sessions.credential(AUTH.accessToken);
    f.clock.now = NOW + 365 * DAY - 1_000;
    f.server.faults.push("lost");
    await expect(first.sessions.credential(AUTH.accessToken)).rejects.toThrow(
      "session_renewal_unavailable",
    );
    f.clock.now += 5_000;
    const next = f.worker();
    await next.controller.initialize();
    expect(next.sessions.status(AUTH).kind).toBe("renewable");
    expect(f.server.rotations[2]).toEqual(f.server.rotations[1]);
    expect(f.account.persisted.auth).toEqual(AUTH);
  });

  it("bounds recovery and keeps a late result for the next restoration", async () => {
    const f = await lostConversion();
    const pending = delayConversion(f.server);
    const next = f.worker();
    vi.useFakeTimers();
    try {
      const restore = next.controller.initialize();
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1);
      await restore;
      expect(pending.retry).toHaveBeenCalledOnce();
      expect(next.sessions.status(AUTH).kind).toBe("pending");
      expect(f.account.persisted.auth).toEqual(AUTH);
      expect(next.controller.getSnapshot().protected).toBe(false);
    } finally {
      pending.release();
      vi.useRealTimers();
    }
    await next.controller.initialize();
    expect(next.sessions.status(AUTH).kind).toBe("renewable");
  });

  it("allows explicit logout during a delayed response without restoring the account", async () => {
    const f = await lostConversion();
    const pending = delayConversion(f.server);
    const next = f.worker();
    const restore = next.controller.initialize();
    await vi.waitFor(() => expect(pending.retry).toHaveBeenCalledOnce());
    const logout = next.controller.logout();
    await vi.waitFor(() => expect(f.account.persisted.auth).toBeNull());
    pending.release();
    await restore;
    expect(await logout).toEqual({ ok: true });
    expect(f.server.sessionCount).toBe(0);
    expect(f.sessionStorage.value).toMatchObject({ sessions: [] });
    expect(next.controller.getSnapshot()).toMatchObject({ profile: null, protected: false });
  });
});

describe("an account whose session is renewable", () => {
  it("is converted by its first account request and keeps its sign-in token as identity", async () => {
    const f = setup();
    const w = f.worker();
    await expect(w.controller.connect("frankfurt-01")).resolves.toEqual({ ok: true });
    expect(w.controller.getSnapshot().status).toBe("connected");

    expect(f.server.rotations).toMatchObject([{ route: "upgrade", token: AUTH.accessToken }]);
    expect(f.presented.length).toBeGreaterThan(0);
    expect(f.presented).not.toContain(AUTH.accessToken);
    expect(new Set(f.presented).size).toBe(1);
    expect(f.account.persisted.auth).toEqual(AUTH);
  });

  it("stays signed in after its sign-in expiry, in a later worker", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();

    f.clock.now = Date.parse(AUTH.expiresAt) + 10 * DAY;
    const next = f.worker();
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      profile: { userId: PROFILE.userId },
    });
    f.issue("proxy-after-expiry");
    await expect(next.controller.connect("frankfurt-01")).resolves.toEqual({ ok: true });
    expect(f.server.accepts(f.presented.at(-1) ?? "")).toBe(true);
  });

  it("sends again, as a worker starts, a request left unanswered while its session is still valid", async () => {
    const f = setup();
    const first = f.worker(true, true);
    await first.controller.initialize();
    f.server.faults.push("lost");
    await first.sessions.credential(AUTH.accessToken);
    expect(first.sessions.status(AUTH).kind).toBe("pending");

    f.clock.now += MINUTE;
    // The account is read from the cache: no request of its own renews the session.
    const next = f.worker(true, true);
    await next.controller.initialize();
    await vi.waitFor(() => expect(next.sessions.status(AUTH).kind).toBe("renewable"));
    expect(f.presented).toEqual([]);
    expect(f.server.rotations).toHaveLength(2);
    expect(f.server.rotations[1]).toEqual(f.server.rotations[0]);
  });

  it("would be signed out at its sign-in expiry without the renewable expiry", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();

    f.clock.now = Date.parse(AUTH.expiresAt) + 10 * DAY;
    const next = f.worker(false);
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({ status: "logged_out", profile: null });
  });

  it("is signed out at the end of its right to renew", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();

    // A year without any use: nothing renewed the session meanwhile.
    f.clock.now += 365 * DAY + 1;
    const next = f.worker();
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({ status: "logged_out", profile: null });
    expect(f.account.persisted.auth).toBeNull();
    // The server would have refused the renewal as well.
    expect(f.server.sessionCount).toBe(1);
    await expect(
      f.server.refreshSession("fr1.00000000-0000-4000-8000-000000000001.1", "A".repeat(43)),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("is signed out once the server refuses its session", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();

    f.server.revokeAll();
    f.clock.now += 2 * HOUR;
    const next = f.worker();
    f.issue("proxy-after-refusal");
    // The refusal ends the account, which supersedes the connection it interrupted.
    await expect(next.controller.connect("frankfurt-01")).resolves.toMatchObject({ ok: false });
    expect(next.controller.getSnapshot().profile).toBeNull();
    await vi.waitFor(() => expect(f.account.persisted.auth).toBeNull());
    await vi.waitFor(() =>
      expect(next.controller.getSnapshot()).toMatchObject({
        profile: null,
        status: "blocked",
        error: "unauthorized",
      }),
    );
  });

  it("waits for the durable purge when renewal supersedes an interactive connection", async () => {
    const f = setup();
    const next = f.worker();
    await next.controller.connect("frankfurt-01");
    await next.controller.disconnect();
    f.server.revokeAll();
    f.clock.now += 2 * HOUR;
    f.issue("proxy-after-refusal");
    // Hide the account immediately, but do not finish the command before
    // the durable purge has completed.
    const clear = f.account.clearPersisted.bind(f.account);
    let release!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const purge = vi.spyOn(f.account, "clearPersisted").mockImplementationOnce(async () => {
      await held;
      await clear();
    });
    const finished = vi.fn();
    const connecting = next.controller.connect("frankfurt-01").finally(finished);
    await vi.waitFor(() => expect(purge).toHaveBeenCalledOnce());
    expect(next.controller.getSnapshot().profile).toBeNull();
    expect(finished).not.toHaveBeenCalled();
    release();
    await expect(connecting).resolves.toMatchObject({ ok: false });
    expect(f.account.persisted.auth).toBeNull();
    // The protection which was asked for stays guarded, as for any account which ends.
    await vi.waitFor(() =>
      expect(next.controller.getSnapshot()).toMatchObject({
        profile: null,
        status: "blocked",
        error: "unauthorized",
      }),
    );
  });

  it("stays signed in while its session cannot be renewed, with no creation in doubt", async () => {
    const f = setup();
    const w = f.worker();
    await w.controller.connect("frankfurt-01");
    await w.controller.disconnect();
    const proofs = f.fake.proofs.length;

    f.clock.now += 2 * HOUR;
    f.server.faults.push(new NetworkError("network"));
    f.issue("proxy-after-failure");
    await expect(w.controller.connect("frankfurt-01")).resolves.toMatchObject({
      ok: false,
      commandError: "network_error",
    });
    expect(w.controller.getSnapshot().profile).toMatchObject({ userId: PROFILE.userId });
    expect(f.account.persisted.auth).toEqual(AUTH);
    expect(f.fake.proofs).toHaveLength(proofs);
    expect(f.securityStorage.state).toMatchObject({ proxyCreationUncertain: false });

    f.clock.now += 2_000;
    f.issue("proxy-after-recovery");
    await expect(w.controller.connect("frankfurt-01")).resolves.toEqual({ ok: true });
  });

  it("is the same account for diagnostics before and after a renewal", async () => {
    const f = setup();
    const w = f.worker();
    await w.controller.initialize();
    // Neither the conversion nor a renewal may look like a change of account.
    const before = w.controller.getDiagnosticAccount();
    expect(before).toMatchObject({ token: AUTH.accessToken });
    expect(before?.expiresAt).toBeGreaterThan(NOW + 365 * DAY);
    await w.controller.connect("frankfurt-01");
    await w.controller.disconnect();
    expect(f.server.rotations).toHaveLength(1);
    expect(w.controller.getDiagnosticAccount()).toEqual(before);

    // A renewal moves the right to renew, which must not look like another account.
    f.clock.now += HOUR;
    f.issue("proxy-after-renewal");
    await w.controller.connect("frankfurt-01");
    expect(f.server.rotations).toHaveLength(2);
    expect(w.controller.getDiagnosticAccount()).toEqual(before);
  });

  it("is logged out with its refresh token, and nothing of it stays stored", async () => {
    const f = setup();
    const w = f.worker();
    await w.controller.connect("frankfurt-01");
    await expect(w.controller.logout()).resolves.toEqual({ ok: true });

    const logout = f.server.calls.find((call) => call.route === "logout");
    expect(logout?.token).toMatch(/^fr1\./);
    expect(f.server.sessionCount).toBe(0);
    expect(f.sessionStorage.value).toMatchObject({ sessions: [] });
    expect(f.account.persisted.auth).toBeNull();
    expect(w.controller.getSnapshot()).toMatchObject({
      status: "logged_out",
      logoutOutcome: { apiSession: "confirmed" },
    });
  });
});

describe("the tokens of an account which leaves", () => {
  it("leave storage with the account, before the server confirms the logout", async () => {
    const f = setup();
    const w = f.worker();
    await w.controller.connect("frankfurt-01");
    await w.controller.disconnect();
    // The server holds its answer back for longer than the logout waits.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const logout = f.server.logout.bind(f.server);
    f.server.logout = async (token) => {
      await held;
      return logout(token);
    };
    await expect(w.controller.logout()).resolves.toEqual({ ok: true });
    expect(w.controller.getSnapshot()).toMatchObject({
      profile: null,
      logoutOutcome: { apiSession: "unconfirmed" },
    });
    expect(f.account.persisted.auth).toBeNull();
    await vi.waitFor(() => expect(f.sessionStorage.value).toMatchObject({ sessions: [] }));
    expect(f.server.sessionCount).toBe(1);

    // The same worker still ends the session once the server answers.
    release();
    await vi.waitFor(() => expect(f.server.sessionCount).toBe(0));
    expect(f.sessionStorage.value).toMatchObject({ sessions: [] });
  });

  it("leave storage when the server ends the account", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();
    f.server.revokeAll();
    f.clock.now += 2 * HOUR;
    const next = f.worker();
    f.issue("proxy-after-refusal");
    await next.controller.connect("frankfurt-01");
    await vi.waitFor(() => expect(next.controller.getSnapshot().profile).toBeNull());
    await vi.waitFor(() => expect(f.sessionStorage.value).toMatchObject({ sessions: [] }));
  });

  it("are ended and removed by the next worker when the browser quit in between", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();
    const left = structuredClone(f.sessionStorage.value);
    // The account is gone from storage, but the record of its session was not removed.
    f.account.persisted = { ...f.account.persisted, auth: null, profile: null };
    f.sessionStorage.value = left;

    const next = f.worker();
    await next.controller.initialize();
    expect(next.controller.getSnapshot().status).toBe("logged_out");
    await vi.waitFor(() => expect(f.server.sessionCount).toBe(0));
    await vi.waitFor(() => expect(f.sessionStorage.value).toMatchObject({ sessions: [] }));
    expect(f.server.calls.at(-1)?.token).toMatch(/^fr1\./);
  });

  it("stay stored for the account which a worker restores", async () => {
    const f = setup();
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();
    const next = f.worker();
    await next.controller.initialize();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.sessionStorage.value).toMatchObject({ sessions: [{ handle: AUTH.accessToken }] });
    expect(f.server.calls.filter((call) => call.route === "logout")).toEqual([]);
  });
});

describe("an account on a server without renewable sessions", () => {
  it("works with its classic session, exactly as before", async () => {
    const f = setup();
    f.server.supported = false;
    const w = f.worker();
    await expect(w.controller.connect("frankfurt-01")).resolves.toEqual({ ok: true });
    expect(new Set(f.presented)).toEqual(new Set([AUTH.accessToken]));
    expect(f.server.rotations).toHaveLength(1);

    await expect(w.controller.logout()).resolves.toEqual({ ok: true });
    expect(f.server.calls.at(-1)).toEqual({ route: "logout", token: AUTH.accessToken });
    expect(f.server.sessionCount).toBe(0);
  });

  it("still expires at its sign-in expiry", async () => {
    const f = setup();
    f.server.supported = false;
    const first = f.worker();
    await first.controller.connect("frankfurt-01");
    await first.controller.disconnect();
    f.clock.now = Date.parse(AUTH.expiresAt) + 1;
    const next = f.worker();
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({ status: "logged_out", profile: null });
  });
});

async function pendingConversionAtReconnect() {
  const f = setup();
  const w = f.worker(true, true);
  await w.controller.initialize();
  f.clock.now = Date.parse(AUTH.expiresAt) - 1_000;
  f.server.faults.push("lost");
  f.issue("before");
  const attempt = await w.controller.connect("frankfurt-01");
  expect(attempt.ok).toBe(false);
  expect(w.sessions.status(AUTH).kind).toBe("pending");
  const retryAt = f.alarms.reconnectAt!;
  expect(retryAt).toBeGreaterThan(Date.parse(AUTH.expiresAt));
  const deliver = async () => {
    const when = f.alarms.reconnectAt!;
    expect(when).toBeGreaterThan(f.clock.now);
    f.clock.now = when;
    await f.alarms.clearReconnect();
    f.issue("resumed");
    await w.controller.handleAlarm(ALARM_RECONNECT);
  };
  return { f, w, deliver };
}

it("OK DE3 une conversion récupérée à l’alarme donne lieu à une seule reconnexion automatique", async () => {
  const { f, w, deliver } = await pendingConversionAtReconnect();
  await deliver();
  await vi.waitFor(() => expect(w.sessions.status(AUTH).kind).toBe("renewable"));
  f.clock.now += 60_000;
  await w.controller.ready({ retryProfile: true });
  await w.controller.startupConnectionSettled();
  // Une nouvelle alarme effectivement armée est également une reprise automatique.
  const rearmed = f.alarms.reconnectAt;
  if (rearmed !== null) {
    f.clock.now = Math.max(f.clock.now, rearmed);
    f.issue("resumed-on-alarm");
    await f.alarms.clearReconnect();
    await w.controller.handleAlarm(ALARM_RECONNECT);
    await w.controller.startupConnectionSettled();
  }
  expect(f.fake.proofs).toHaveLength(1);
  expect(w.controller.getSnapshot()).toMatchObject({
    protectionRequested: true,
    protected: true,
    nextRetryAt: null,
  });
  expect(f.alarms.reconnectAt).toBeNull();
});

it.each(["alarme transitoire", "alarme durable", "stockage transitoire", "stockage durable"])(
  "DE3 reprise après l’échec du réarmement pendant la conversion (%s)",
  async (mode) => {
    const { f, w, deliver } = await pendingConversionAtReconnect();
    f.server.faults.push(new NetworkError("network"));
    const durable = mode.endsWith("durable");
    const failure = mode.startsWith("alarme")
      ? vi.spyOn(f.alarms, "scheduleReconnect")
      : vi.spyOn(f.securityStorage, "write");
    if (durable) failure.mockRejectedValue(new Error("unavailable"));
    else failure.mockRejectedValueOnce(new Error("unavailable"));
    await deliver();
    expect(failure).toHaveBeenCalled();
    expect(f.fake.proofs).toHaveLength(0);
    failure.mockRestore();
    if (durable) {
      expect(f.alarms.reconnectAt).toBeNull();
      f.clock.now += 120_000;
      await w.controller.ready({ retryProfile: true });
      await w.controller.updateSecurityPreferences(true, false);
      expect(w.controller.getSnapshot()).toMatchObject({
        protectionRequested: true,
        nextRetryAt: null,
        error: mode.startsWith("alarme") ? "traffic_guard_failed" : "storage_unavailable",
      });
      f.issue("manual");
      expect(await w.controller.retryConnection()).toMatchObject({ ok: true });
    } else {
      expect(w.controller.getSnapshot().nextRetryAt).toBe(f.alarms.reconnectAt);
      await deliver();
    }
    await w.controller.startupConnectionSettled();
    expect(f.fake.proofs).toHaveLength(1);
    expect(w.controller.getSnapshot()).toMatchObject({
      protected: true,
      protectionRequested: true,
      nextRetryAt: null,
    });
    expect(f.alarms.reconnectAt).toBeNull();
  },
);

describe("a renewal which no server answers", () => {
  const SECOND = 1_000;

  /** Protected, then two hours of sleep: every token has expired, and no server answers. */
  async function outage() {
    const f = setup();
    const { controller } = f.worker();
    f.issue("before");
    expect(await controller.connect("frankfurt-01")).toEqual({ ok: true });
    f.clock.now += 2 * HOUR;
    const locations = vi
      .spyOn(f.fake, "getLocations")
      .mockRejectedValue(new NetworkError("network"));
    const sent = f.server.rotations.length;
    return {
      ...f,
      controller,
      /** The renewals sent since the network was lost. */
      renewals: () => f.server.rotations.length - sent,
      /** An attempt of the user while the server gives that answer. */
      async click(answer: Error) {
        f.server.faults.splice(0, Infinity, answer);
        expect(await controller.retryConnection()).toMatchObject({ ok: false });
        f.server.faults.length = 0;
      },
      online() {
        locations.mockRestore();
        f.issue("after");
      },
    };
  }

  it("is sent again by the user's next attempt, once the network is back", async () => {
    const f = await outage();
    for (let click = 1; click <= 6; click++) {
      await f.click(new NetworkError("network"));
      expect(f.renewals()).toBe(click);
      f.clock.now += 15 * SECOND;
    }

    f.online();
    expect(await f.controller.retryConnection()).toEqual({ ok: true });
    expect(f.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });

  it("is not sent more often than its shortest delay allows, however often the user asks", async () => {
    const f = await outage();
    for (let click = 0; click < 40; click++) {
      await f.click(new NetworkError("timeout"));
      f.clock.now += 100;
    }
    expect(f.renewals()).toBe(2);
  });

  it.each([
    ["a delay", new ApiError("rate_limited", 429, 240)],
    ["a refusal without a delay", new ApiError("session_renewal_unavailable", 503)],
    ["an answer which cannot be read", new NetworkError("invalid_response")],
  ])("waits for its whole delay once the server gave %s", async (_, answer) => {
    const f = await outage();
    for (let click = 0; click < 4; click++) {
      await f.click(new NetworkError("network"));
      f.clock.now += 15 * SECOND;
    }
    await f.click(answer);
    const answered = f.renewals();
    f.online();
    for (let elapsed = 0; elapsed < 60; elapsed += 10) {
      f.clock.now += 10 * SECOND - 1;
      expect(await f.controller.retryConnection()).toMatchObject({ ok: false });
      expect(f.controller.getSnapshot().protected).toBe(false);
    }
    expect(f.renewals()).toBe(answered);
  });

  it("leaves the reconnection which was due before those attempts where it was", async () => {
    const f = await outage();
    await f.click(new NetworkError("network"));
    const due = f.alarms.reconnectAt!;
    for (let click = 0; click < 4; click++) {
      f.clock.now += 5 * SECOND;
      await f.click(new NetworkError("network"));
      expect(f.alarms.reconnectAt).toBe(due);
    }

    f.online();
    f.clock.now = due;
    await f.controller.handleAlarm(ALARM_RECONNECT);
    expect(f.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });

  describe("while its connection is still in place", () => {
    /** Protected; the access token expired during an outage which lasted four attempts. */
    async function back() {
      const f = setup();
      const { controller, sessions } = f.worker();
      f.issue("first");
      expect(await controller.connect("frankfurt-01")).toEqual({ ok: true });
      f.clock.now += HOUR - 6 * MINUTE;
      f.issue("second");
      expect(await controller.connect("frankfurt-01")).toEqual({ ok: true });
      f.clock.now += 6 * MINUTE;
      for (let attempt = 0; attempt < 4; attempt++) {
        f.clock.now += 16 * SECOND;
        f.server.faults.push(new NetworkError("network"));
        await expect(sessions.credential(AUTH.accessToken)).rejects.toThrow();
      }
      f.clock.now += 2 * SECOND;
      expect(controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
      return { ...f, controller };
    }

    it("is sent again by a change of location", async () => {
      const f = await back();
      f.fake.sessions = [
        proxySession(
          "moved",
          "frankfurt-02",
          new Date(f.clock.now).toISOString(),
          new Date(f.clock.now + 10 * MINUTE).toISOString(),
        ),
      ];
      expect(await f.controller.changeLocation("frankfurt-02")).toEqual({ ok: true });
      expect(f.controller.getSnapshot()).toMatchObject({
        protected: true,
        activeLocationId: "frankfurt-02",
      });
    });

    it("is sent again by the renewal of that connection", async () => {
      const f = await back();
      f.issue("renewed");
      await f.controller.handleAlarm(ALARM_REFRESH);
      expect(f.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });
      expect(f.proxy.active?.id).toBe("renewed");
    });
  });
});
