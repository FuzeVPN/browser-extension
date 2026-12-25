// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import { localExpiry, type DeviceProof } from "../../src/core/api/types";
import { AccountSessions, RenewingApi } from "../../src/core/background/account-sessions";
import { computeRefreshAt } from "../../src/core/background/session-refresh";
import { AppController } from "../../src/core/background/state-machine";
import {
  ALARM_EXPIRY,
  ALARM_RECONNECT,
  ALARM_REFRESH,
  PROXY_EXPIRY_MARGIN_MS,
} from "../../src/core/shared/config";
import {
  AUTH,
  FakeAlarms,
  FakeApi,
  FakeIdentity,
  FakeProxy,
  FakeSafety,
  FakeSecurityStorage,
  FakeStorage,
  authenticatedState,
  createHarness,
  NOW,
  proxySession,
} from "./helpers";
import { accountRoutes, FakeRenewalServer, MemorySessionStorage } from "./session-renewal-fixture";

type Harness = ReturnType<typeof createHarness>;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const LIFETIME = 10 * MINUTE;
/** How far from its own time the server accepts the date of a proof. */
const ACCEPTED = 2 * MINUTE;

const PROTECTED = { status: "connected", protected: true, error: null };
const misdated = (time?: number) => new ApiError("device_proof_invalid", 403, undefined, time);

afterEach(() => vi.restoreAllMocks());

/**
 * A device whose clock is `ahead` of the one of the server, which can be changed while
 * time goes on. The server refuses a proof dated too far from its own time, and says when
 * it did unless `dated` is false. Alarms are delivered as Chrome does, on the local clock.
 */
function device(ahead: number, dated = true) {
  let elapsed = 0;
  let created = 0;
  const server = () => NOW + elapsed;
  const local = () => server() + ahead;
  const alarms = new Map<string, number>();
  /** How far from the time of the server each proof was dated, in the order received. */
  const proofs: number[] = [];
  /** What the server answers next, whatever the date; null leaves it to its rule. */
  const answers: (ApiError | "invalid" | null)[] = [];
  vi.spyOn(performance, "now").mockImplementation(() => 50_000 + elapsed);

  const wire = (h: Harness) => {
    h.identity.deviceId = "browser-device-1";
    h.setNow(local());
    const end = (name: string) => async () => void alarms.delete(name);
    Object.assign(h.alarms, {
      scheduleSession: async (
        session: ReturnType<typeof proxySession>,
        refreshAt: number | null = computeRefreshAt(session, local()),
      ) => {
        if (refreshAt === null) alarms.delete(ALARM_REFRESH);
        else alarms.set(ALARM_REFRESH, refreshAt);
        alarms.set(ALARM_EXPIRY, localExpiry(session) - PROXY_EXPIRY_MARGIN_MS);
      },
      scheduleRetry: async (when: number) => void alarms.set(ALARM_REFRESH, when),
      scheduleReconnect: async (when: number) => void alarms.set(ALARM_RECONNECT, when),
      clearRefresh: end(ALARM_REFRESH),
      clearReconnect: end(ALARM_RECONNECT),
      clearAll: async () => alarms.clear(),
    });
    vi.spyOn(h.api, "createProxySession").mockImplementation(
      async (_token: string, locationId: string, proof: DeviceProof) => {
        const offset = proof.deviceTimestamp * SECOND - server();
        proofs.push(offset);
        const answer = answers.shift();
        if (answer === "invalid" || (!answer && Math.abs(offset) > ACCEPTED))
          // The header counts in seconds.
          throw misdated(dated ? Math.floor(server() / SECOND) * SECOND : undefined);
        if (answer) throw answer;
        return proxySession(
          `session-${String(++created)}`,
          locationId,
          new Date(server()).toISOString(),
          new Date(server() + LIFETIME).toISOString(),
        );
      },
    );
    return h;
  };
  let h = wire(createHarness({ persisted: authenticatedState() }));
  const snapshot = () => h.controller.getSnapshot();
  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((done) => setImmediate(done));
  };

  return {
    harness: () => h,
    snapshot,
    alarms,
    proofs,
    answers,
    created: () => created,
    server,
    local,
    /** As this worker holds it, and as the next one reads it. */
    session: () => h.storage.transient.proxySession!,
    async connect() {
      await h.controller.initialize();
      return h.controller.connect("frankfurt-01");
    },
    setClock(next: number) {
      ahead = next;
      h.setNow(local());
    },
    /** The next worker, with what the previous one stored. */
    async restart() {
      h = wire(
        createHarness({
          persisted: h.storage.persisted,
          transient: structuredClone(h.storage.transient),
          security: h.securityStorage.state!,
          ...(h.proxy.active ? { activeProxy: h.proxy.active } : {}),
          safety: h.safety,
        }),
      );
      await h.controller.initialize();
      await h.controller.startupConnectionSettled();
    },
    /**
     * The time passes; an open popup or a page reads the state, when `read` is set. Counts
     * the seconds without protection, and those which claimed one the server had ended.
     */
    async pass(duration: number, read = false) {
      let unprotected = 0;
      let untrue = 0;
      for (let second = 0; second < duration / SECOND; second += 1) {
        elapsed += SECOND;
        h.setNow(local());
        for (const [name, when] of [...alarms])
          if (when <= local() && alarms.get(name) === when) {
            alarms.delete(name);
            await h.controller.handleAlarm(name);
          }
        if (read) {
          await h.controller.ready();
          await settle();
        }
        if (!snapshot().protected) unprotected += 1;
        else if (Date.parse(h.proxy.active!.expiresAt) <= server()) untrue += 1;
      }
      return { unprotected, untrue };
    },
  };
}

const NEVER = { unprotected: 0, untrue: 0 };

describe("a session renewed by a clock which is hours away from the server", () => {
  it("OK HEURE1 keeps the protection after a clock set back two hours and a restart", async () => {
    const d = device(0);
    expect(await d.connect()).toEqual({ ok: true });
    expect(await d.pass(4 * MINUTE)).toEqual(NEVER);
    d.setClock(-2 * HOUR);
    await d.restart();
    expect(d.snapshot()).toMatchObject(PROTECTED);
    // Only the renewal knows how long the session has served: its end is bounded until then.
    expect(localExpiry(d.session())).toBeLessThanOrEqual(d.local() + LIFETIME);
    expect(await d.harness().controller.getActiveSession()).toEqual(d.session());

    expect(await d.pass(2 * SECOND)).toEqual(NEVER);
    expect(d.created()).toBe(2);
    expect(d.proofs).toHaveLength(3);
    expect(await d.pass(25 * MINUTE)).toEqual(NEVER);
    // Every eight minutes and a half, and nothing is refused any more.
    expect(d.created()).toBe(4);
    expect(d.proofs).toHaveLength(5);
  });

  it("never claims a protection which ended, when the server does not say its time", async () => {
    const d = device(0, false);
    await d.connect();
    await d.pass(4 * MINUTE);
    d.setClock(-2 * HOUR);
    await d.restart();
    await d.pass(2 * SECOND);
    expect(d.snapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      trafficBlocked: true,
      error: "device_proof_invalid",
    });
    // It is tried again by itself, a few times only.
    expect(d.snapshot().nextRetryAt).toBeGreaterThan(d.local());
    expect((await d.pass(HOUR)).untrue).toBe(0);
    expect(d.proofs).toHaveLength(7);
    expect(d.snapshot()).toMatchObject({ error: "device_proof_invalid", nextRetryAt: null });
  });

  it.each([true, false])(
    "comes back by itself when the clock is put two hours forward (restarted: %s)",
    async (restarted) => {
      const d = device(0);
      await d.connect();
      await d.pass(4 * MINUTE);
      d.setClock(2 * HOUR);
      if (restarted) await d.restart();
      expect((await d.pass(5 * SECOND)).untrue).toBe(0);
      expect(d.snapshot()).toMatchObject(PROTECTED);
      expect(d.created()).toBe(2);
      expect(d.proofs).toHaveLength(3);
      // The renewals which follow find the clock as they left it.
      expect(await d.pass(25 * MINUTE)).toEqual(NEVER);
      expect(d.created()).toBe(4);
      expect(d.proofs).toHaveLength(5);
    },
  );

  it.each([-2 * HOUR, -5 * MINUTE, 5 * MINUTE, 2 * HOUR])(
    "is created at the first connection with a clock which was already wrong (%i ms)",
    async (ahead) => {
      const d = device(ahead);
      expect(await d.connect()).toEqual({ ok: true });
      expect(d.snapshot()).toMatchObject(PROTECTED);
      expect(d.proofs).toEqual([ahead, 0]);
      expect(localExpiry(d.session())).toBe(d.local() + LIFETIME);
      expect(await d.pass(25 * MINUTE)).toEqual(NEVER);
      expect(d.created()).toBe(3);
      expect(d.proofs).toHaveLength(4);
      // The next worker reads it, whichever way the clock is wrong.
      await d.restart();
      expect(d.snapshot()).toMatchObject(PROTECTED);
      expect(d.created()).toBe(3);
    },
  );

  it("forgets the difference once the clock is right again, with or without a restart", async () => {
    for (const wrong of [-2 * HOUR, 2 * HOUR])
      for (const restarted of [false, true]) {
        const label = `${String(wrong / HOUR)} h, restarted: ${String(restarted)}`;
        const d = device(wrong);
        await d.connect();
        await d.pass(4 * MINUTE);
        expect(d.session().clockLagMs, label).toBe(-wrong);
        d.setClock(0);
        if (restarted) await d.restart();
        expect((await d.pass(10 * MINUTE, true)).untrue, label).toBe(0);
        expect(d.snapshot(), label).toMatchObject(PROTECTED);
        expect(d.session(), label).not.toHaveProperty("clockLagMs");
        expect(await d.harness().controller.getActiveSession(), label).toEqual(d.session());
        const requests = d.proofs.length;
        expect(await d.pass(9 * MINUTE, true), label).toEqual(NEVER);
        expect(d.proofs.slice(requests), label).toEqual([0]);
        vi.restoreAllMocks();
      }
  });

  it("comes back without a click once a clock which nothing could correct is right", async () => {
    const d = device(-2 * HOUR, false);
    expect(await d.connect()).toEqual({ ok: false, commandError: "device_proof_invalid" });
    expect(d.proofs).toHaveLength(1);
    await d.pass(3 * MINUTE);
    expect(d.snapshot()).toMatchObject({ status: "blocked", error: "device_proof_invalid" });
    d.setClock(0);
    await d.pass(5 * MINUTE);
    expect(d.snapshot()).toMatchObject(PROTECTED);
    expect(d.session()).not.toHaveProperty("clockLagMs");
  });

  it("keeps its retries and its reason in the next worker", async () => {
    const d = device(-2 * HOUR, false);
    await d.connect();
    const { nextRetryAt } = d.snapshot();
    await d.pass(5 * SECOND);
    await d.restart();
    expect(d.snapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      error: "device_proof_invalid",
      nextRetryAt,
    });
    d.setClock(0);
    await d.restart();
    await d.pass(30 * SECOND);
    expect(d.snapshot()).toMatchObject(PROTECTED);
  });

  it("says that browsing is open only while the kill switch is off", async () => {
    const d = device(-2 * HOUR, false);
    const { controller } = d.harness();
    await controller.initialize();
    await controller.updateSecurityPreferences(false, true);
    await controller.connect("frankfurt-01");
    const refused = { protectionRequested: true, protected: false, error: "device_proof_invalid" };
    const open = { status: "error", trafficBlocked: false, blockingScope: "none" };
    expect(d.snapshot()).toMatchObject({ ...refused, ...open });
    await controller.updateSecurityPreferences(true, true);
    expect(d.snapshot()).toMatchObject({
      ...refused,
      status: "blocked",
      trafficBlocked: true,
      blockingScope: "all",
    });
    await controller.updateSecurityPreferences(false, true);
    expect(d.snapshot()).toMatchObject({ ...refused, ...open });
  });

  it.each([true, false])(
    "is replaced when the proxy refuses it once a clock minutes ahead is right (restarted: %s)",
    async (restarted) => {
      const d = device(7 * MINUTE);
      await d.connect();
      await d.pass(8 * MINUTE);
      d.setClock(0);
      // As long after its issue as that clock was ahead: this worker cannot tell the change.
      if (restarted) await d.restart();
      await d.pass(2 * MINUTE);
      const { controller, proxy } = d.harness();
      expect(Date.parse(proxy.active!.expiresAt)).toBe(d.server());
      await controller.handleProxyAuthenticationFailure((await controller.getActiveSession())!);
      expect(d.snapshot()).toMatchObject(PROTECTED);
      expect(d.created()).toBe(2);
      expect(d.session()).not.toHaveProperty("clockLagMs");

      // What is refused at once is not asked for again.
      await controller.handleProxyAuthenticationFailure(proxy.active!);
      expect(d.snapshot()).toMatchObject({ error: "proxy_authentication_failed" });
      expect(d.created()).toBe(2);
    },
  );

  it("is replaced for a page once it is over, although its record gives it a later end", async () => {
    const d = device(7 * MINUTE);
    await d.connect();
    await d.pass(2 * MINUTE);
    d.setClock(0);
    const { controller, api } = d.harness();
    vi.spyOn(api, "getLocations").mockRejectedValueOnce(new NetworkError("network"));
    expect(await controller.changeLocation("frankfurt-02")).toMatchObject({ ok: false });
    expect(d.snapshot()).toMatchObject({ status: "error", protected: true });
    d.alarms.clear();
    await d.pass(8 * MINUTE);
    expect(d.snapshot()).toMatchObject({ protected: false });
    expect(await controller.getActiveSession()).toBeNull();
    await vi.waitFor(() => expect(d.snapshot()).toMatchObject(PROTECTED));
    expect(d.created()).toBe(2);
  });

  it("is renewed for a reader when the browser keeps the alarms of a clock set back silent", async () => {
    const d = device(0);
    await d.connect();
    await d.pass(4 * MINUTE);
    d.setClock(-2 * HOUR);
    await d.restart();
    d.alarms.clear();
    expect(await d.pass(29 * SECOND, true)).toEqual(NEVER);
    expect(d.created()).toBe(1);
    d.alarms.clear();
    expect(await d.pass(8 * MINUTE, true)).toEqual(NEVER);
    expect(d.created()).toBe(2);
  });

  it("is renewed once when a reader and its late alarm come together", async () => {
    for (let turns = 0; turns < 12; turns += 1) {
      const d = device(0);
      await d.connect();
      await d.pass(4 * MINUTE);
      d.setClock(-2 * HOUR);
      await d.restart();
      d.alarms.clear();
      await d.pass(30 * SECOND);
      // The time goes on, if only a little, between two readings.
      const read = vi.mocked(performance.now).getMockImplementation()!;
      let readings = 0;
      vi.mocked(performance.now).mockImplementation(() => read() + (readings += 1) / SECOND);
      const { controller } = d.harness();
      await controller.ready();
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      await controller.handleAlarm(ALARM_REFRESH);
      expect(d.snapshot(), String(turns)).toMatchObject(PROTECTED);
      expect(d.created(), String(turns)).toBe(2);
      vi.restoreAllMocks();
    }
  });

  it("signs again when the proof has aged before it was sent", async () => {
    const d = device(0);
    const h = d.harness();
    await h.controller.initialize();
    // The computer sleeps while the marker of the request is being stored.
    const write = h.securityStorage.write.bind(h.securityStorage);
    vi.spyOn(h.securityStorage, "write").mockImplementation(async (state, commit) => {
      if (state.proxyCreationUncertain && d.proofs.length === 0) await d.pass(5 * MINUTE);
      await write(state, commit);
    });
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(d.proofs).toEqual([-5 * MINUTE, 0]);
    expect(d.session()).not.toHaveProperty("clockLagMs");
  });
});

describe("a proof which the server refuses for another reason than its date", () => {
  it("is not sent again at once, and leaves the session its own time", async () => {
    const d = device(0);
    await d.connect();
    await d.pass(8 * MINUTE + 29 * SECOND);
    d.answers.push("invalid", "invalid", "invalid");
    await d.pass(2 * SECOND);
    expect(d.proofs).toHaveLength(2);
    expect(d.snapshot()).toMatchObject({
      status: "refreshing",
      protected: true,
      error: "device_proof_invalid",
    });
    expect(await d.pass(29 * SECOND)).toEqual(NEVER);
    expect(d.proofs).toHaveLength(3);
    expect(await d.pass(30 * SECOND)).toEqual(NEVER);
    expect(d.proofs).toHaveLength(4);
    // The session ends on time: its reconnection is accepted.
    expect((await d.pass(2 * MINUTE)).untrue).toBe(0);
    expect(d.snapshot()).toMatchObject(PROTECTED);
    expect(d.created()).toBe(2);
  });

  it("waits for its retry when nothing was connected", async () => {
    const d = device(0);
    await d.harness().controller.initialize();
    d.answers.push("invalid");
    expect(await d.harness().controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(d.proofs).toHaveLength(1);
    expect(d.snapshot().nextRetryAt).toBe(NOW + 30 * SECOND);
    await d.pass(31 * SECOND);
    expect(d.snapshot()).toMatchObject(PROTECTED);
    expect(d.proofs).toHaveLength(2);
  });

  it("is refused once more at most, and the session kept ends when the server ends it", async () => {
    const d = device(0);
    await d.connect();
    await d.pass(4 * MINUTE);
    d.setClock(-2 * HOUR);
    await d.restart();
    d.answers.push(null, ...Array.from({ length: 20 }, () => "invalid" as const));
    await d.pass(2 * SECOND);
    expect(d.proofs).toHaveLength(3);
    // The time which the refusal gave tells that the session is still good, and until when.
    expect(d.snapshot()).toMatchObject({ protected: true, error: "device_proof_invalid" });
    expect(localExpiry(d.session())).toBe(NOW + LIFETIME - 2 * HOUR);
    expect(d.alarms.get(ALARM_EXPIRY)).toBe(NOW + LIFETIME - 2 * HOUR - PROXY_EXPIRY_MARGIN_MS);
    expect((await d.pass(LIFETIME)).untrue).toBe(0);
    expect(d.snapshot()).toMatchObject({ status: "blocked", protected: false });
  });
});

it("a date which comes too early never prolongs the session in use", async () => {
  const d = device(0);
  await d.connect();
  await d.pass(8 * MINUTE + 29 * SECOND);
  // What stands before the server writes a date of its own, for each of the three renewals.
  d.answers.push(...Array.from({ length: 6 }, () => misdated(NOW - 3 * HOUR)));
  expect((await d.pass(5 * MINUTE)).untrue).toBe(0);
  expect(d.snapshot()).toMatchObject(PROTECTED);
  expect(d.created()).toBe(2);
});

it("a corrected proof leaves the other repairs their turn", async () => {
  const d = device(-2 * HOUR);
  d.answers.push(
    null,
    new ApiError("device_proof_replayed", 409),
    new ApiError("device_identity_revoked", 403),
  );
  expect(await d.connect()).toEqual({ ok: true });
  // The replacement of the device is dated by the same time of the server.
  expect(d.proofs).toEqual([-2 * HOUR, 0, 0, 0]);
  expect(d.harness().api.enrollCalls).toBe(1);
  expect(d.snapshot()).toMatchObject(PROTECTED);
});

it("a clock ahead does not sign a renewable account out", async () => {
  let elapsed = 0;
  let ahead = 0;
  const serverNow = () => NOW + elapsed;
  const now = () => serverNow() + ahead;
  vi.spyOn(performance, "now").mockImplementation(() => 50_000 + elapsed);
  const server = new FakeRenewalServer(serverNow);
  server.signIn(AUTH.accessToken);
  const sessions = new AccountSessions({
    api: server,
    storage: new MemorySessionStorage(),
    now,
    monotonic: () => elapsed,
  });
  const api = new FakeApi();
  let created = 0;
  vi.spyOn(api, "createProxySession").mockImplementation(async (_token, locationId, proof) => {
    if (Math.abs(proof.deviceTimestamp * SECOND - serverNow()) > ACCEPTED)
      throw misdated(serverNow());
    return proxySession(
      `session-${String(++created)}`,
      locationId,
      new Date(serverNow()).toISOString(),
      new Date(serverNow() + LIFETIME).toISOString(),
    );
  });
  const storage = new FakeStorage();
  storage.persisted = authenticatedState();
  const controller = new AppController({
    api: new RenewingApi(accountRoutes(api, server), sessions),
    storage,
    identity: new FakeIdentity(),
    proxy: new FakeProxy(),
    alarms: new FakeAlarms(),
    safety: new FakeSafety(),
    securityStorage: new FakeSecurityStorage(),
    accountSessions: sessions,
    now,
    onStateChanged: () => undefined,
  });
  await controller.initialize();
  expect(await controller.connect("frankfurt-01")).toEqual({ ok: true });
  elapsed += 4 * MINUTE;
  // Past the hour which an access token lasts.
  ahead = 3 * HOUR;
  await controller.handleAlarm(ALARM_EXPIRY);
  for (let renewal = 0; renewal < 3; renewal += 1) {
    expect(controller.getSnapshot()).toMatchObject(PROTECTED);
    expect(controller.getSnapshot().profile).not.toBeNull();
    elapsed += 8.5 * MINUTE;
    await controller.handleAlarm(ALARM_REFRESH);
  }
  expect(created).toBe(5);
  expect(server.sessionCount).toBe(1);
  expect(await controller.refreshAccount()).toEqual({ ok: true });
});
