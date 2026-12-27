// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import type { ListedProxySession, ProxySession } from "../../src/core/api/types";
import {
  ALARM_EXPIRY,
  ALARM_RECONNECT,
  ALARM_REFRESH,
  API_TIMEOUT_MS,
  CREATION_CHECK_MS,
  PROOF_VALIDITY_MS,
  PROXY_CREATION_UNCERTAINTY_MS,
  REFRESH_RETRY_MS,
} from "../../src/core/shared/config";
import type { SecurityState } from "../../src/core/shared/security";
import { ExtensionSecurityStorage } from "../../src/core/storage/security-storage";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;
const DEADLINE = NOW + PROXY_CREATION_UNCERTAINTY_MS;
const DEVICE = "browser-device-1";

/**
 * What the service keeps: the sessions which it created, and those whose request it has not
 * received yet. It lists them by its own clock.
 */
class Service {
  rows: ListedProxySession[] = [];
  created = 0;
  /** What becomes of the next requests; they are answered once it is empty. */
  fate: ("answer lost" | "never received")[] = [];
  listError: unknown = null;
  /** How far its clock is ahead of the one of this device. Null when it does not say. */
  ahead: number | null = 0;
  lists = 0;

  constructor(private readonly clock: () => number) {}

  attach(h: Harness): Harness {
    h.api.createProxySession = async (_token, locationId, proof) => {
      h.api.proofs.push(proof);
      const fate = this.fate.shift();
      if (fate === "never received") throw new NetworkError("timeout");
      const session = this.create(locationId);
      if (fate === "answer lost") throw new NetworkError("timeout");
      return session;
    };
    h.api.revokeProxySession = async (_token, id) => {
      h.api.revoked.push(id);
      const row = this.rows.find((session) => session.id === id);
      if (row) row.active = false;
    };
    Object.assign(h.api, {
      getProxySessions: async () => {
        this.lists += 1;
        if (this.listError) throw this.listError;
        return {
          sessions: structuredClone(this.rows),
          serverTime: this.ahead === null ? null : this.clock() + this.ahead,
        };
      },
    });
    // Firefox rings an alarm set in the past before it is asked whether that alarm exists.
    const schedule = h.alarms.scheduleReconnect.bind(h.alarms);
    h.alarms.scheduleReconnect = async (when) => {
      if (when <= this.clock()) throw new Error("alarm_not_scheduled");
      await schedule(when);
    };
    return h;
  }

  create(locationId: string): ProxySession {
    const now = this.clock();
    const id = `session-${String(++this.created)}`;
    const issuedAt = new Date(now + (this.ahead ?? 0)).toISOString();
    this.rows.unshift({ id, deviceId: DEVICE, active: true, issuedAt });
    return proxySession(id, locationId, issuedAt, new Date(now + 600_000).toISOString());
  }

  get active() {
    return this.rows.filter(({ active }) => active).map(({ id }) => id);
  }
}

/** The session of an earlier use of this device: the list does show those of this device. */
const EARLIER: ListedProxySession = {
  id: "session-of-yesterday",
  deviceId: DEVICE,
  active: false,
  issuedAt: new Date(NOW - 86_400_000).toISOString(),
};

async function start(rows: ListedProxySession[] = [EARLIER]) {
  let now = NOW;
  const service = new Service(() => now);
  service.rows = structuredClone(rows);
  const device = { h: service.attach(createHarness({ persisted: authenticatedState() })) };
  device.h.identity.deviceId = DEVICE;
  await device.h.controller.initialize();
  await device.h.controller.startupConnectionSettled();
  const at = (time: number) => {
    now = time;
    device.h.setNow(time);
  };
  return {
    service,
    get h() {
      return device.h;
    },
    get now() {
      return now;
    },
    at,
    /** The alarm which is set, delivered on time. */
    async nextAlarm() {
      const due = device.h.alarms.reconnectAt;
      if (due === null) return;
      at(Math.max(now, due));
      await device.h.controller.handleAlarm(ALARM_RECONNECT);
      await device.h.controller.startupConnectionSettled();
    },
    /** Alarms one after the other until the connection is back. Returns when, or null. */
    async untilConnected(limit = 100): Promise<number | null> {
      for (let turn = 0; turn < limit; turn += 1) {
        if (device.h.controller.getSnapshot().protected) return now - NOW;
        if (device.h.alarms.reconnectAt === null) return null;
        await this.nextAlarm();
      }
      return null;
    },
    /** The browser stopped the worker; an alarm starts another one. */
    async restart(
      delay: number,
      security: Partial<SecurityState> = {},
      prepare: (h: Harness) => void = () => undefined,
    ) {
      const previous = device.h;
      now += delay;
      device.h = service.attach(
        createHarness({
          persisted: previous.storage.persisted,
          transient: previous.storage.transient,
          security: { ...(await stored(previous)), ...security },
          ...(previous.proxy.active ? { activeProxy: previous.proxy.active } : {}),
          safety: previous.safety,
        }),
      );
      device.h.identity.deviceId = DEVICE;
      device.h.setNow(now);
      prepare(device.h);
      await device.h.controller.initialize();
      await device.h.controller.startupConnectionSettled();
    },
  };
}

/** What the next worker reads: the state goes through the real storage. */
async function stored(h: Harness) {
  const values: Record<string, unknown> = {};
  vi.stubGlobal("browser", {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: structuredClone(values[key]) }),
        set: async (items: Record<string, unknown>) => {
          Object.assign(values, structuredClone(items));
        },
      },
    },
  });
  const storage = new ExtensionSecurityStorage();
  await storage.write(h.securityStorage.state!);
  return storage.read(false, null);
}

async function unanswered(fate: "answer lost" | "never received", rows?: ListedProxySession[]) {
  const scene = await start(rows);
  scene.service.fate = [fate];
  expect(await scene.h.controller.connect("frankfurt-01")).toEqual({
    ok: false,
    commandError: "proxy_creation_uncertain",
  });
  return scene;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a session request which gets no answer", () => {
  it("announces its next step at once", async () => {
    const { h } = await unanswered("never received");
    expect(h.securityStorage.state).toMatchObject({
      proxyCreationUncertain: true,
      proxyCreationUncertainUntil: DEADLINE,
      proxyCreationSignedAt: NOW,
      nextRetryAt: NOW + CREATION_CHECK_MS,
    });
    expect(h.alarms.reconnectAt).toBe(NOW + CREATION_CHECK_MS);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      error: "proxy_creation_uncertain",
    });
  });

  it("OK ATT2 the connection resumes within seconds once the session left behind is ended", async () => {
    const scene = await unanswered("answer lost");
    expect(scene.service.active).toEqual(["session-1"]);
    expect(await scene.untilConnected()).toBe(CREATION_CHECK_MS);
    expect(scene.h.api.revoked).toEqual(["session-1"]);
    expect(scene.service.active).toEqual(["session-2"]);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });
    expect(scene.h.securityStorage.state).toMatchObject({
      proxyCreationUncertain: false,
      retrySuspended: false,
      nextRetryAt: null,
    });
    expect(scene.h.securityStorage.state).not.toHaveProperty("proxyCreationSignedAt");
  });

  it("OK ATT2 the connection resumes once a lost request can no longer be accepted", async () => {
    const scene = await unanswered("never received");
    const after = await scene.untilConnected();
    expect(after).toBeGreaterThan(PROOF_VALIDITY_MS + API_TIMEOUT_MS);
    expect(after).toBeLessThanOrEqual(PROOF_VALIDITY_MS + API_TIMEOUT_MS + 2 * CREATION_CHECK_MS);
    expect(scene.h.api.proofs).toHaveLength(2);
    expect(scene.service.active).toEqual(["session-1"]);
  });

  it("OK ATT2 no second session is asked for while the first request may still arrive", async () => {
    const scene = await unanswered("never received");
    for (let turn = 0; turn < 5; turn += 1) await scene.nextAlarm();
    expect(scene.h.api.proofs).toHaveLength(1);
    // The request had been held on the way, and creates its session late.
    scene.service.create("frankfurt-01");
    await scene.nextAlarm();
    expect(scene.h.api.revoked).toEqual(["session-1"]);
    expect(scene.service.active).toEqual(["session-2"]);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: true });
  });

  it("goes by the clock of the service, whatever the one of this device says", async () => {
    // Fifty seconds behind: the proof stays good for as much longer.
    const behind = await unanswered("never received");
    behind.service.ahead = -50_000;
    expect(await behind.untilConnected()).toBeGreaterThan(
      PROOF_VALIDITY_MS + API_TIMEOUT_MS + 50_000,
    );
    // A clock put forward here meanwhile brings nothing closer.
    const jumped = await unanswered("never received");
    jumped.service.ahead = -300_000;
    jumped.at(NOW + 300_000);
    await jumped.nextAlarm();
    expect(jumped.h.api.proofs).toHaveLength(1);
    expect(jumped.h.controller.getSnapshot().protected).toBe(false);
  });

  it.each([
    ["ahead", -3 * 3_600_000],
    ["behind", 3 * 3_600_000],
  ])("resumes at once when a clock hours %s had its proof refused", async (_name, ahead) => {
    const scene = await unanswered("never received");
    scene.service.ahead = ahead;
    await scene.nextAlarm();
    expect(scene.now).toBe(NOW + CREATION_CHECK_MS);
    expect(scene.h.api.proofs).toHaveLength(2);
  });

  it("waits when a clock slightly ahead had its proof refused: it may be accepted soon", async () => {
    const scene = await unanswered("never received");
    scene.service.ahead = -(PROOF_VALIDITY_MS + 60_000);
    await scene.nextAlarm();
    expect(scene.h.api.proofs).toHaveLength(1);
    expect(scene.h.alarms.reconnectAt).toBe(scene.now + CREATION_CHECK_MS);
    // As soon as the clock of the service has gone past that proof, and before the deadline.
    expect(await scene.untilConnected()).toBeLessThan(PROXY_CREATION_UNCERTAINTY_MS);
  });

  it("waits until the session has ended when it cannot be ended here", async () => {
    const scene = await unanswered("answer lost");
    scene.h.api.revokeProxySession = async () => {
      throw new NetworkError("network");
    };
    await scene.nextAlarm();
    expect(scene.h.api.proofs).toHaveLength(1);
    expect(scene.h.alarms.reconnectAt).toBe(NOW + 2 * CREATION_CHECK_MS);
    expect(await scene.untilConnected()).toBe(PROXY_CREATION_UNCERTAINTY_MS);
  });

  it.each([
    ["does not know the route", new ApiError("not_found", 404), null],
    ["answers something else", new NetworkError("invalid_response"), null],
    ["does not say its time", null, "no time"],
    ["never listed a session of this device", null, "no session"],
  ] as const)("keeps its whole deadline when the service %s", async (_name, error, missing) => {
    const scene = await unanswered("never received", missing === "no session" ? [] : undefined);
    scene.service.listError = error;
    if (missing === "no time") scene.service.ahead = null;
    await scene.nextAlarm();
    expect(scene.now).toBe(NOW + CREATION_CHECK_MS);
    expect(scene.h.alarms.reconnectAt).toBe(DEADLINE);
    expect(scene.h.securityStorage.state).toMatchObject({ nextRetryAt: DEADLINE });
    expect(scene.service.lists).toBe(1);
    scene.service.ahead = 0;
    expect(await scene.untilConnected()).toBe(PROXY_CREATION_UNCERTAINTY_MS);
  });

  it("asks again when the service cannot be reached, less often when it fails", async () => {
    const scene = await unanswered("answer lost");
    scene.service.listError = new NetworkError("network");
    await scene.nextAlarm();
    expect(scene.h.alarms.reconnectAt).toBe(scene.now + CREATION_CHECK_MS);
    scene.service.listError = new ApiError("internal", 500);
    await scene.nextAlarm();
    expect(scene.h.alarms.reconnectAt).toBe(scene.now + REFRESH_RETRY_MS);
    scene.service.listError = new ApiError("rate_limited", 429, 90);
    await scene.nextAlarm();
    expect(scene.h.alarms.reconnectAt).toBe(scene.now + 90_000);
    scene.service.listError = null;
    expect(await scene.untilConnected()).toBe(2 * CREATION_CHECK_MS + REFRESH_RETRY_MS + 90_000);
  });

  it("leaves the sessions of the other devices alone", async () => {
    const other = { ...EARLIER, id: "phone", deviceId: "phone", active: true };
    const undated = { ...other, id: "older application", deviceId: null };
    const scene = await unanswered("answer lost", [other, undated, EARLIER]);
    await scene.untilConnected();
    expect(scene.h.api.revoked).toEqual(["session-1"]);
    expect(scene.service.active).toEqual(["session-2", "phone", "older application"]);
  });

  it("is followed by the next worker, on time", async () => {
    const scene = await unanswered("answer lost");
    // Chrome delivers no alarm sooner than thirty seconds: the worker has ended by then.
    await scene.restart(30_000);
    expect(scene.h.securityStorage.state?.nextRetryAt).toBe(NOW + CREATION_CHECK_MS);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ error: "proxy_creation_uncertain" });
    // The alarm which started this worker is delivered to it.
    await scene.h.controller.handleAlarm(ALARM_RECONNECT);
    await scene.h.controller.startupConnectionSettled();
    expect(scene.now).toBe(NOW + 30_000);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: true });
    expect(scene.service.active).toEqual(["session-2"]);
  });

  it("is looked at at once by a worker which starts after that check was due", async () => {
    const scene = await unanswered("answer lost");
    await scene.restart(CREATION_CHECK_MS + 45_000);
    expect(scene.h.controller.getSnapshot().error).toBe("proxy_creation_uncertain");
    expect(scene.h.securityStorage.state?.nextRetryAt).toBe(NOW + CREATION_CHECK_MS);
    expect(await scene.untilConnected()).toBe(CREATION_CHECK_MS + 46_000);
  });

  it("never waits for longer than its deadline after another failure", async () => {
    const scene = await unanswered("never received");
    // The browser refuses the alarm of a worker which starts, four failures later.
    await scene.restart(PROXY_CREATION_UNCERTAINTY_MS - 60_000, { backoffLevel: 4 }, (h) => {
      vi.spyOn(h.alarms, "scheduleReconnect").mockRejectedValueOnce(new Error("refused"));
    });
    expect(scene.h.controller.getSnapshot().error).toBe("unknown_error");
    expect(scene.h.securityStorage.state?.nextRetryAt).toBe(DEADLINE);
    expect(scene.h.alarms.reconnectAt).toBe(DEADLINE);
    expect(await scene.untilConnected()).toBe(PROXY_CREATION_UNCERTAINTY_MS);
  });

  it("never waits for longer than its deadline once it is settled", async () => {
    const scene = await unanswered("answer lost");
    await scene.restart(PROXY_CREATION_UNCERTAINTY_MS - 60_000, { backoffLevel: 4 });
    expect(await scene.untilConnected()).toBe(PROXY_CREATION_UNCERTAINTY_MS);
    expect(scene.service.lists).toBe(1);
  });

  it("ends with the protection which the user stops", async () => {
    const scene = await unanswered("answer lost");
    await scene.h.controller.disconnect();
    scene.at(NOW + CREATION_CHECK_MS);
    await scene.h.controller.handleAlarm(ALARM_RECONNECT);
    await scene.h.controller.startupConnectionSettled();
    expect(scene.h.api.proofs).toHaveLength(1);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: false });
  });

  it("is not sent again once the user stops the protection", async () => {
    const scene = await start();
    let wanted: AbortSignal | undefined;
    const create = scene.h.api.createProxySession.bind(scene.h.api);
    // As the client does: it stops repeating the request once its session is not wanted.
    scene.h.api.createProxySession = async (token, location, proof, signal, stillWanted) => {
      expect(signal).toBeUndefined();
      wanted = stillWanted;
      await new Promise<void>((resolve) => stillWanted?.addEventListener("abort", () => resolve()));
      return create(token, location, proof);
    };
    scene.service.fate = ["never received"];
    const connection = scene.h.controller.connect("frankfurt-01");
    await vi.waitFor(() => expect(wanted).toBeDefined());
    expect(wanted?.aborted).toBe(false);
    await scene.h.controller.disconnect();
    await connection;
    expect(wanted?.aborted).toBe(true);
    expect(scene.h.api.proofs).toHaveLength(1);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: false });
  });

  it("does not take the session of a retry which the user makes for the lost one", async () => {
    const scene = await unanswered("never received");
    // The list is asked for; the user tries again before it arrives.
    let answer!: () => void;
    const asked = new Promise<void>((resolve) => (answer = resolve));
    const list = scene.h.api as unknown as { getProxySessions: () => Promise<unknown> };
    const read = list.getProxySessions;
    list.getProxySessions = async () => {
      await asked;
      return read();
    };
    let answered!: () => void;
    const created = new Promise<void>((resolve) => (answered = resolve));
    const create = scene.h.api.createProxySession.bind(scene.h.api);
    scene.h.api.createProxySession = async (...args) => {
      const session = await create(...args);
      await created;
      return session;
    };
    scene.at(NOW + CREATION_CHECK_MS);
    const alarm = scene.h.controller.handleAlarm(ALARM_RECONNECT);
    const retry = scene.h.controller.retryConnection();
    await vi.waitFor(() => expect(scene.service.active).toEqual(["session-1"]));
    answer();
    await alarm;
    answered();
    expect(await retry).toEqual({ ok: true });
    expect(scene.h.api.revoked).toEqual([]);
    expect(scene.service.active).toEqual(["session-1"]);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: true });
  });

  it("OK ATT2 an older session left behind does not settle the request", async () => {
    const orphan = {
      ...EARLIER,
      id: "orphan",
      active: true,
      issuedAt: new Date(NOW - 300_000).toISOString(),
    };
    const scene = await unanswered("never received", [orphan, EARLIER]);
    await scene.nextAlarm();
    expect(scene.h.api.revoked).toEqual(["orphan"]);
    expect(scene.h.api.proofs).toHaveLength(1);
  });

  it("is still looked into after a retry which the service refused", async () => {
    const scene = await unanswered("never received");
    scene.at(NOW + 5_000);
    vi.spyOn(scene.h.api, "createProxySession").mockRejectedValueOnce(
      new ApiError("capacity_unavailable", 503),
    );
    await scene.h.controller.retryConnection();
    expect(scene.h.securityStorage.state).toMatchObject({ proxyCreationSignedAt: NOW });
    expect(await scene.untilConnected()).toBeLessThan(200_000);
  });

  it("OK ATT2 what the service says of a request does not settle the next one", async () => {
    const scene = await unanswered("never received");
    let answer!: () => void;
    const asked = new Promise<void>((resolve) => (answer = resolve));
    const list = scene.h.api as unknown as { getProxySessions: () => Promise<unknown> };
    const read = list.getProxySessions;
    list.getProxySessions = async () => {
      const answered = await read();
      await asked;
      return answered;
    };
    const later = NOW + PROOF_VALIDITY_MS + API_TIMEOUT_MS + 2_000;
    scene.at(later);
    const check = scene.h.controller.handleAlarm(ALARM_RECONNECT);
    await vi.waitFor(() => expect(scene.service.lists).toBe(1));
    scene.service.fate = ["never received"];
    await scene.h.controller.retryConnection();
    answer();
    await check;
    await scene.h.controller.startupConnectionSettled();
    expect(scene.h.api.proofs).toHaveLength(2);
    expect(scene.h.securityStorage.state).toMatchObject({
      proxyCreationUncertain: true,
      proxyCreationSignedAt: later,
    });
  });

  it("OK ATT4 a worker stopped while it waits for the answer leaves an alarm", async () => {
    const scene = await start();
    let asked = false;
    scene.h.api.createProxySession = async () => {
      asked = true;
      return new Promise<ProxySession>(() => undefined);
    };
    void scene.h.controller.connect("frankfurt-01");
    await vi.waitFor(() => expect(asked).toBe(true));
    expect(scene.h.alarms.reconnectAt).toBe(NOW + CREATION_CHECK_MS);
  });

  it("leaves no alarm behind once the session is there", async () => {
    const scene = await start();
    expect(await scene.h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(scene.h.alarms.reconnectAt).toBeNull();
  });

  it("OK ATT4 a retry is shown as a connection in progress, without the last error", async () => {
    const scene = await unanswered("never received");
    let give!: (error: unknown) => void;
    const create = scene.h.api.createProxySession.bind(scene.h.api);
    let asked = false;
    scene.h.api.createProxySession = async () => {
      asked = true;
      return new Promise<ProxySession>((_resolve, reject) => (give = reject));
    };
    scene.at(NOW + 5_000);
    const before = scene.h.snapshots.length;
    const retry = scene.h.controller.retryConnection();
    await vi.waitFor(() => expect(asked).toBe(true));
    const shown = scene.h.snapshots.slice(before).filter(({ status }) => status === "connecting");
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every(({ error }) => error === null)).toBe(true);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ status: "connecting", error: null });
    give(new NetworkError("timeout"));
    await retry;
    scene.h.api.createProxySession = create;
    const after = scene.h.controller.getSnapshot();
    expect(after.error).toBe("proxy_creation_uncertain");
    expect(after.nextRetryAt).not.toBeNull();
  });

  it("OK ATT4 the next worker tells why the connection waits after two of them", async () => {
    const scene = await unanswered("answer lost");
    scene.service.fate = ["answer lost"];
    await scene.nextAlarm();
    await scene.nextAlarm();
    // Settled, and due after a delay which grew.
    expect(scene.h.securityStorage.state).toMatchObject({
      proxyCreationUncertain: false,
      retryCause: "request_timeout",
    });
    await scene.restart(1_000);
    expect(scene.h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "request_timeout",
    });
    expect(await scene.untilConnected()).not.toBeNull();
  });

  it("is asked for less and less often when no answer ever comes", async () => {
    const scene = await start();
    scene.service.fate = Array.from({ length: 200 }, () => "answer lost" as const);
    await scene.h.controller.connect("frankfurt-01");
    while (scene.now < NOW + 3_600_000 && scene.h.alarms.reconnectAt !== null)
      await scene.nextAlarm();
    // The service allows a hundred requests an hour; each may be sent four times.
    expect(scene.h.api.proofs.length).toBeGreaterThan(5);
    expect(scene.h.api.proofs.length).toBeLessThanOrEqual(25);
    expect(scene.service.active.length).toBeLessThanOrEqual(1);
  });
});

describe("a renewal which gets no answer", () => {
  async function unansweredRenewal(fate: "answer lost" | "never received") {
    const scene = await start();
    expect(await scene.h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const renewal = NOW + 510_000;
    scene.at(renewal);
    scene.service.fate = [fate];
    await scene.h.controller.handleAlarm(ALARM_REFRESH);
    await scene.h.controller.startupConnectionSettled();
    expect(scene.h.controller.getSnapshot()).toMatchObject({ status: "connected" });
    return { scene, renewal };
  }

  it("OK ATT2 a renewal left without an answer is made again without a cut", async () => {
    const { scene, renewal } = await unansweredRenewal("answer lost");
    expect(scene.service.active).toEqual(["session-2", "session-1"]);
    expect(scene.h.alarms.reconnectAt).toBe(renewal + CREATION_CHECK_MS);
    const before = scene.h.snapshots.length;
    await scene.nextAlarm();
    expect(scene.h.proxy.active?.id).toBe("session-3");
    expect(scene.h.api.revoked).toContain("session-2");
    expect(scene.h.snapshots.slice(before).every((snapshot) => snapshot.protected)).toBe(true);
    expect(scene.h.securityStorage.state?.proxyCreationUncertain).toBe(false);
  });

  it("is made again by the worker which starts meanwhile", async () => {
    const { scene } = await unansweredRenewal("answer lost");
    await scene.restart(30_000);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: true });
    await scene.nextAlarm();
    expect(scene.h.proxy.active?.id).toBe("session-3");
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: true });
  });

  it("never touches the session in use", async () => {
    const { scene } = await unansweredRenewal("never received");
    await scene.nextAlarm();
    expect(scene.h.api.revoked).toEqual([]);
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: true });
    expect(scene.h.proxy.active?.id).toBe("session-1");
  });

  it("is not made before its time when a change of location is what got no answer", async () => {
    const scene = await start();
    expect(await scene.h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    scene.at(NOW + 60_000);
    scene.service.fate = ["answer lost"];
    expect(await scene.h.controller.connect("frankfurt-02")).toMatchObject({
      ok: false,
      commandError: "proxy_creation_uncertain",
    });
    expect(scene.h.proxy.active?.id).toBe("session-1");
    expect(scene.h.alarms.retryAt).toBeNull();
    await scene.nextAlarm();
    expect(scene.h.api.revoked).toEqual(["session-2"]);
    expect(scene.h.proxy.active?.id).toBe("session-1");
    expect(scene.h.controller.getSnapshot()).toMatchObject({ protected: true });
    // Its renewal, which nothing would have made any more, is back at its own time.
    expect(scene.h.alarms.retryAt).toBe(NOW + 510_000);
    expect(scene.h.api.proofs).toHaveLength(2);
  });

  it("comes back soon after the end of its session when nothing was received", async () => {
    const { scene, renewal } = await unansweredRenewal("never received");
    const expiry = NOW + 600_000;
    while (scene.h.alarms.reconnectAt !== null && scene.h.alarms.reconnectAt < expiry)
      await scene.nextAlarm();
    scene.at(expiry);
    await scene.h.controller.handleAlarm(ALARM_EXPIRY);
    await scene.h.controller.startupConnectionSettled();
    expect(scene.h.controller.getSnapshot().protected).toBe(false);
    const back = NOW + (await scene.untilConnected())!;
    expect(back).toBeLessThanOrEqual(
      renewal + PROOF_VALIDITY_MS + API_TIMEOUT_MS + 2 * CREATION_CHECK_MS,
    );
  });
});
