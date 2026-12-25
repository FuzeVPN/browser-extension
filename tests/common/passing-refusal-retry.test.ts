// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import { SafetyError } from "../../src/core/background/network-safety";
import { ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import {
  DEFAULT_SECURITY_STATE,
  MAX_LIMITED_RETRIES,
  type SecurityState,
} from "../../src/core/shared/security";
import {
  ExtensionSecurityStorage,
  SECURITY_STORAGE_KEY,
} from "../../src/core/storage/security-storage";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;
const MINUTE = 60_000;
const RENEWAL = NOW + 510_000;
const refused = () => new Error("refused");
const at = (time: number, id: string) =>
  proxySession(
    id,
    "frankfurt-01",
    new Date(time).toISOString(),
    new Date(time + 10 * MINUTE).toISOString(),
  );
const requested: SecurityState = {
  ...DEFAULT_SECURITY_STATE,
  protectionRequested: true,
  selectedLocationId: "frankfurt-01",
};

/** Connected, and due for a renewal of a session which is valid for 90 seconds more. */
async function dueForRenewal() {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  h.api.sessions = [at(NOW, "current")];
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  h.setNow(RENEWAL);
  h.api.sessions = [at(RENEWAL, "renewed"), at(RENEWAL, "renewed-later")];
  return h;
}

/** Without a session: a first attempt failed for want of a network, its retry is due. */
async function dueForReconnection() {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network"));
  await h.controller.connect("frankfurt-01");
  expect(h.alarms.reconnectAt).toBe(NOW + 30_000);
  return h;
}

/** Every session is issued when it is asked for. Returns the time which the harness is at. */
function issueSessions(h: Harness) {
  let now = NOW;
  let count = 0;
  const setNow = h.setNow.bind(h);
  h.setNow = (value) => {
    now = value;
    setNow(value);
  };
  return vi
    .spyOn(h.api, "createProxySession")
    .mockImplementation(async () => at(now, `issued-${String((count += 1))}`));
}

/** Delivers the alarms which the controller sets, until `end` or until none is left. */
async function deliverAlarms(h: Harness, end: number) {
  for (;;) {
    const { reconnectAt, retryAt } = h.alarms;
    const next = Math.min(reconnectAt ?? Infinity, retryAt ?? Infinity);
    if (next > end) return;
    h.setNow(next);
    if (next === reconnectAt) {
      h.alarms.reconnectAt = null;
      await h.controller.handleAlarm(ALARM_RECONNECT);
    } else {
      h.alarms.retryAt = null;
      await h.controller.handleAlarm(ALARM_REFRESH);
    }
  }
}

const LOCAL_REFUSALS: Record<string, (h: Harness) => unknown> = {
  "session read": (h) => vi.spyOn(h.storage, "readTransient").mockRejectedValueOnce(refused()),
  "session write": (h) => vi.spyOn(h.storage, "writeTransient").mockRejectedValueOnce(refused()),
  "security state": (h) => vi.spyOn(h.securityStorage, "write").mockRejectedValueOnce(refused()),
  "device signature": (h) => vi.spyOn(h.identity, "createProof").mockRejectedValueOnce(refused()),
  "device identity": (h) =>
    vi.spyOn(h.identity, "completeRecovery").mockRejectedValueOnce(refused()),
  "session alarms": (h) => vi.spyOn(h.alarms, "scheduleSession").mockRejectedValueOnce(refused()),
  "proxy route": (h) => vi.spyOn(h.proxy, "apply").mockRejectedValueOnce(refused()),
};

const connected = { status: "connected", protected: true, trafficBlocked: false, error: null };

beforeEach(() => vi.spyOn(performance, "now").mockReturnValue(0));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a local store or a browser call which refuses once", () => {
  it("OK ECR2 neither ends a valid session nor the automatic retries", async () => {
    for (const [name, refuse] of Object.entries(LOCAL_REFUSALS)) {
      const h = await dueForRenewal();
      refuse(h);
      await h.controller.handleAlarm(ALARM_REFRESH);
      expect(h.controller.getSnapshot(), `renewal, ${name}`).toMatchObject({
        protected: true,
        trafficBlocked: false,
      });
      await deliverAlarms(h, RENEWAL + MINUTE);
      expect(h.controller.getSnapshot(), `renewal, ${name}`).toMatchObject(connected);
      expect(h.proxy.active?.id, name).toMatch(/^renewed/);

      const waiting = await dueForReconnection();
      if (name !== "session read") refuse(waiting);
      await deliverAlarms(waiting, NOW + 3 * MINUTE);
      expect(waiting.controller.getSnapshot(), `reconnection, ${name}`).toMatchObject(connected);
    }
  });

  it("does not end a valid session either by answering after its deadline", async () => {
    const h = await dueForRenewal();
    vi.spyOn(h.storage, "readTransient").mockReturnValueOnce(new Promise<never>(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewing = h.controller.handleAlarm(ALARM_REFRESH);
    await vi.advanceTimersByTimeAsync(5_000);
    await renewing;
    vi.useRealTimers();
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, trafficBlocked: false });
    await deliverAlarms(h, RENEWAL + MINUTE);
    expect(h.controller.getSnapshot()).toMatchObject(connected);
  });

  it("keeps a valid session while the device identity or the state cannot be stored", async () => {
    for (const refuse of [
      (h: Harness) => vi.spyOn(h.identity, "getDeviceId").mockRejectedValue(refused()),
      (h: Harness) => vi.spyOn(h.securityStorage, "write").mockRejectedValue(refused()),
    ]) {
      const h = await dueForRenewal();
      const refusal = refuse(h);
      await h.controller.handleAlarm(ALARM_REFRESH);
      expect(h.proxy.active?.id).toBe("current");
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: true,
        trafficBlocked: false,
        error: "storage_unavailable",
      });
      expect(h.api.proofs).toHaveLength(1);
      refusal.mockRestore();
      await deliverAlarms(h, RENEWAL + MINUTE);
      expect(h.controller.getSnapshot()).toMatchObject(connected);
      expect(h.securityStorage.state).toMatchObject({
        retrySuspended: false,
        proxyCreationUncertain: false,
      });
    }
  });

  it("records the retry of a failure although its state or its alarm is refused once", async () => {
    for (const refuse of [
      (h: Harness) =>
        vi.spyOn(h.api, "getSubscription").mockImplementationOnce(async () => {
          vi.spyOn(h.securityStorage, "write").mockRejectedValueOnce(refused());
          throw new NetworkError("network");
        }),
      (h: Harness) => {
        vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network"));
        vi.spyOn(h.alarms, "scheduleReconnect").mockRejectedValueOnce(refused());
      },
      (h: Harness) => {
        vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network"));
        vi.spyOn(h.alarms, "clearAll").mockRejectedValueOnce(refused());
      },
    ]) {
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      refuse(h);
      await h.controller.connect("frankfurt-01");
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "blocked",
        trafficBlocked: true,
        nextRetryAt: NOW + 30_000,
      });
      expect(h.alarms.reconnectAt).toBe(NOW + 30_000);
      expect(h.securityStorage.state).toMatchObject({
        retrySuspended: false,
        nextRetryAt: NOW + 30_000,
      });
      await deliverAlarms(h, NOW + MINUTE);
      expect(h.controller.getSnapshot()).toMatchObject(connected);
    }
  });

  it("reconnects after a restoration which one refusal stopped", async () => {
    const session = at(NOW, "current");
    const h = createHarness({
      persisted: authenticatedState({ autoConnect: true }),
      transient: { proxySession: session, refreshAttempts: 0, retiredSessions: [] },
      activeProxy: session,
      security: requested,
    });
    h.identity.deviceId = "browser-device-1";
    h.api.sessions = [at(NOW, "next")];
    vi.spyOn(h.alarms, "scheduleSession").mockRejectedValueOnce(refused());
    await h.controller.initialize();
    // Fail-closed until then.
    expect(h.controller.getSnapshot()).toMatchObject({ protected: false, trafficBlocked: true });
    await deliverAlarms(h, NOW + MINUTE);
    expect(h.controller.getSnapshot()).toMatchObject(connected);
    expect(h.proxy.active?.id).toBe("next");
  });

  it("ends its retries once the refusal has lasted, and the user starts them again", async () => {
    const h = await dueForReconnection();
    const create = issueSessions(h);
    const write = vi.spyOn(h.storage, "writeTransient").mockRejectedValue(refused());
    await deliverAlarms(h, NOW + 24 * 60 * MINUTE);
    expect(create).toHaveBeenCalledTimes(1 + MAX_LIMITED_RETRIES);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      trafficBlocked: true,
      error: "storage_unavailable",
      nextRetryAt: null,
    });
    // Each session whose record was refused is given back to the server.
    expect(h.api.revoked).toHaveLength(1 + MAX_LIMITED_RETRIES);

    expect(await h.controller.retryConnection()).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot().nextRetryAt).not.toBeNull();
    write.mockRestore();
    h.setNow(h.alarms.reconnectAt!);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    expect(h.controller.getSnapshot().protected).toBe(true);
  });

  it("makes neither a definitive refusal nor a failed guard retryable", async () => {
    const definitive = createHarness({ persisted: authenticatedState() });
    await definitive.controller.initialize();
    definitive.api.createError = new ApiError("subscription_required", 403);
    vi.spyOn(definitive.storage, "clearTransient").mockRejectedValue(refused());
    await definitive.controller.connect("frankfurt-01");
    expect(definitive.alarms.reconnectAt).toBeNull();
    expect(definitive.securityStorage.state).toMatchObject({
      retrySuspended: true,
      suspensionCause: "subscription_required",
    });

    const unguarded = createHarness({ persisted: authenticatedState() });
    await unguarded.controller.initialize();
    unguarded.api.createError = new NetworkError("network");
    vi.spyOn(unguarded.safety, "block")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new SafetyError("traffic_guard_failed"));
    await unguarded.controller.connect("frankfurt-01");
    expect(unguarded.alarms.reconnectAt).toBeNull();
    expect(unguarded.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "traffic_guard_failed",
      nextRetryAt: null,
    });
  });
});

const UNEXPECTED: [string, unknown][] = [
  ["a page which is no JSON", new NetworkError("invalid_response")],
  ["a refusal without a known cause", new ApiError("server_error", 403)],
  ["a missing route", new ApiError("not_found", 404)],
  ["a request timeout of an intermediary", new ApiError("server_error", 408)],
];

describe("an answer of the server which makes no sense", () => {
  it("OK REP2 is tried again, during a reconnection and during a renewal", async () => {
    for (const [name, error] of UNEXPECTED) {
      const waiting = await dueForReconnection();
      vi.spyOn(waiting.api, "getSubscription").mockRejectedValueOnce(error);
      await deliverAlarms(waiting, NOW + 3 * MINUTE);
      expect(waiting.controller.getSnapshot(), `reconnection, ${name}`).toMatchObject(connected);

      const h = await dueForRenewal();
      if (!(error instanceof ApiError)) continue;
      vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(error);
      // A device which the server still lists is not the cause of a 404.
      h.api.devices.devices = [
        {
          deviceId: "browser-device-1",
          name: "Chrome",
          kind: "browser_extension",
          createdAt: new Date(NOW).toISOString(),
          profiles: [],
        },
      ];
      await h.controller.handleAlarm(ALARM_REFRESH);
      expect(h.proxy.active?.id, name).toBe("current");
      expect(h.controller.getSnapshot(), `renewal, ${name}`).toMatchObject({
        protected: true,
        trafficBlocked: false,
      });
      await deliverAlarms(h, RENEWAL + MINUTE);
      expect(h.controller.getSnapshot(), `renewal, ${name}`).toMatchObject(connected);
      expect(h.proxy.active?.id, name).toBe("renewed");
    }
  });

  it("stops asking a server which goes on refusing, across workers", async () => {
    let h = await dueForReconnection();
    let creations = 0;
    // Every attempt is made by a worker of its own.
    for (let worker = 0; worker < 40 && h.alarms.reconnectAt !== null; worker += 1) {
      const due = h.alarms.reconnectAt;
      const next = createHarness({
        persisted: h.storage.persisted,
        transient: h.storage.transient,
        security: h.securityStorage.state!,
        safety: h.safety,
      });
      next.identity.deviceIds = new Map(h.identity.deviceIds);
      next.proxy.level = h.proxy.level;
      next.proxy.blockingRoute = h.proxy.blockingRoute;
      next.api.createError = new ApiError("account_blocked", 403);
      next.setNow(due);
      await next.controller.initialize();
      await next.controller.startupConnectionSettled();
      creations += next.api.proofs.length;
      h = next;
    }
    expect(creations).toBe(1 + MAX_LIMITED_RETRIES);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      trafficBlocked: true,
      error: "unknown_error",
      nextRetryAt: null,
    });
    expect(h.securityStorage.state).toMatchObject({ retrySuspended: true });
  });

  it("does not use up the retries of an ordinary failure", async () => {
    const h = await dueForReconnection();
    const read = vi.spyOn(h.api, "getSubscription").mockRejectedValue(new NetworkError("network"));
    await deliverAlarms(h, NOW + 60 * MINUTE);
    expect(h.alarms.reconnectAt).not.toBeNull();
    read.mockRestore();
    h.api.createError = new ApiError("account_blocked", 403);
    h.setNow(h.alarms.reconnectAt!);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    expect(h.securityStorage.state).toMatchObject({
      retrySuspended: false,
      limitedRetries: 1,
      retryCause: "unknown_error",
    });
    expect(h.controller.getSnapshot().nextRetryAt).not.toBeNull();
  });

  it("still ends the retries at once when the refusal is definitive", async () => {
    const h = await dueForReconnection();
    h.api.createError = new ApiError("subscription_required", 403);
    await deliverAlarms(h, NOW + 60 * MINUTE);
    expect(h.api.proofs).toHaveLength(1);
    expect(h.controller.getSnapshot()).toMatchObject({
      error: "subscription_required",
      nextRetryAt: null,
    });
  });
});

describe("the count of these retries in storage", () => {
  const local: Record<string, unknown> = {};
  beforeEach(() => {
    vi.stubGlobal("browser", {
      storage: { local: { get: async (key: string) => ({ [key]: local[key] }) } },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is read back when it is one", async () => {
    const read = async (limitedRetries: unknown) => {
      local[SECURITY_STORAGE_KEY] = { ...requested, limitedRetries };
      return (await new ExtensionSecurityStorage().read(false, null)).limitedRetries;
    };
    expect(await read(3)).toBe(3);
    expect(await read(5_000)).toBe(MAX_LIMITED_RETRIES);
    for (const value of [0, -1, 1.5, "many"]) expect(await read(value)).toBeUndefined();
  });
});
