// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError, ProxyCreationUncertainError } from "../../src/core/api/client";
import { SafetyError } from "../../src/core/background/network-safety";
import { ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE, type SecurityState } from "../../src/core/shared/security";
import {
  ExtensionSecurityStorage,
  SECURITY_STORAGE_KEY,
} from "../../src/core/storage/security-storage";
import { authenticatedState, createHarness, NOW, proxySession, UNAUTHORIZED } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

/** A connection which the server refuses, leaving requested protection suspended. */
async function refusedConnection(code: string, status: number) {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  h.api.createError = new ApiError(code, status);
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: false, commandError: code });

  // Protection stays requested and guarded, with its automatic retries suspended.
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "blocked",
    protected: false,
    trafficBlocked: true,
    error: code,
    nextRetryAt: null,
  });
  expect(h.securityStorage.state).toMatchObject({
    protectionRequested: true,
    retrySuspended: true,
    proxyCreationUncertain: false,
  });
  return h;
}

const refuseCreation = (h: Harness, error: ApiError) =>
  vi.spyOn(h.api, "createProxySession").mockRejectedValue(error);

const sessionAt = (now: number) =>
  proxySession(
    `session-${String(now)}`,
    "frankfurt-01",
    new Date(now).toISOString(),
    new Date(now + 600_000).toISOString(),
  );

/** The worker is killed: a new one finds the same stores and the browser state left behind. */
async function restartWorker(h: Harness, at = NOW) {
  const restarted = createHarness({
    persisted: h.storage.persisted,
    transient: h.storage.transient,
    security: h.securityStorage.state ?? undefined,
  });
  restarted.setNow(at);
  restarted.identity.deviceIds = new Map(h.identity.deviceIds);
  restarted.safety.status = structuredClone(h.safety.status);
  restarted.proxy.level = h.proxy.level;
  restarted.proxy.active = h.proxy.active;
  restarted.proxy.blockingRoute = h.proxy.blockingRoute;
  // The server would still refuse, but a suspended protection asks nothing by itself.
  restarted.api.createError = h.api.createError;
  await restarted.controller.initialize();
  expect(restarted.api.proofs).toHaveLength(0);
  expect(restarted.controller.getSnapshot()).toMatchObject({
    status: "blocked",
    protected: false,
    trafficBlocked: true,
    nextRetryAt: null,
  });
  return restarted;
}

describe("the cause of suspended protection after a worker restart", () => {
  it("still reports a full location, whose block is stored", async () => {
    const h = await refusedConnection("server_full", 409);
    expect(h.securityStorage.state?.capacityBlockedLocationId).toBe("frankfurt-01");

    const restarted = await restartWorker(h);
    expect(restarted.controller.getSnapshot().error).toBe("server_full");
  });

  it.each([
    ["subscription_required", 403],
    ["email_verification_required", 403],
    ["device_limit", 409],
  ] as const)("still reports %s, which only the user can resolve", async (code, status) => {
    const h = await refusedConnection(code, status);

    const restarted = await restartWorker(h);
    // The user is still told what to resolve, not that the proxy is unavailable.
    expect(restarted.controller.getSnapshot().error).toBe(code);
  });
});

describe("a worker stopped as soon as the server has refused the session", () => {
  /** What storage holds after each write which follows the refusal, the last one included. */
  async function writesAfterRefusal(error: ApiError) {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    await h.controller.initialize();
    const written: SecurityState[] = [];
    let refused = false;
    vi.spyOn(h.api, "createProxySession").mockImplementation(async () => {
      refused = true;
      throw error;
    });
    const write = h.securityStorage.write.bind(h.securityStorage);
    vi.spyOn(h.securityStorage, "write").mockImplementation(async (state, commit) => {
      await write(state, commit);
      if (refused) written.push(structuredClone(h.securityStorage.state!));
    });
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(written).not.toHaveLength(0);
    return { h, written };
  }

  it.each([
    ["email_verification_required", 403],
    ["subscription_required", 403],
  ] as const)("leaves the reason to the next one (%s)", async (code, status) => {
    const { h, written } = await writesAfterRefusal(new ApiError(code, status));
    for (const state of written) {
      h.securityStorage.state = state;
      const next = await restartWorker(h);
      expect(next.controller.getSnapshot().error).toBe(code);
    }
  });

  it("leaves a retry to the next one when nothing had to be resolved", async () => {
    const { h, written } = await writesAfterRefusal(new ApiError("rate_limited", 429, 30));
    for (const state of written) {
      const next = createHarness({
        persisted: h.storage.persisted,
        security: state,
        safety: h.safety,
      });
      next.identity.deviceId = "browser-device-1";
      const later = NOW + 30_000;
      next.setNow(later);
      next.api.sessions = [
        proxySession(
          "later",
          "frankfurt-01",
          new Date(later).toISOString(),
          new Date(later + 600_000).toISOString(),
        ),
      ];
      await next.controller.initialize();
      await next.controller.startupConnectionSettled();
      if (!next.controller.getSnapshot().protected)
        await next.controller.handleAlarm(ALARM_RECONNECT);
      expect(next.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
    }
  });
});

/** Every read of the account which the popup or a setting makes while protection waits. */
const readsAndSettings = async ({ controller }: Harness) => {
  expect(await controller.refreshAccount()).toEqual({ ok: true });
  expect(await controller.refreshDevices()).toEqual({ ok: true });
  expect(await controller.updateSecurityPreferences(true, false)).toEqual({ ok: true });
};

describe("the cause of suspended protection, for as long as it is suspended", () => {
  it("OK V6 keeps every refusal which the user must resolve through reads and restarts", async () => {
    for (const [code, status] of [
      ["device_exists", 409],
      ["invalid_location", 422],
      ["subscription_required", 403],
    ] as const) {
      const h = await refusedConnection(code, status);
      await readsAndSettings(h);
      expect(h.controller.getSnapshot()).toMatchObject({ status: "blocked", error: code });

      const second = await restartWorker(h, NOW + 60_000);
      expect(second.controller.getSnapshot().error).toBe(code);
      await readsAndSettings(second);
      expect(second.controller.getSnapshot().error).toBe(code);
      const third = await restartWorker(second, NOW + 3_600_000);
      expect(third.controller.getSnapshot().error).toBe(code);
    }
  });

  it("keeps an answer which could not be read", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    const read = vi.spyOn(h.api, "getProfile");
    read.mockRejectedValue(new NetworkError("invalid_response"));
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    // It may be an accident: its retries end before anything is suspended.
    while (h.alarms.reconnectAt !== null) {
      h.setNow(h.alarms.reconnectAt);
      h.alarms.reconnectAt = null;
      await h.controller.handleAlarm(ALARM_RECONNECT);
    }
    read.mockRestore();
    await readsAndSettings(h);
    expect(h.controller.getSnapshot().error).toBe("invalid_response");
    expect((await restartWorker(h)).controller.getSnapshot().error).toBe("invalid_response");
  });

  it("keeps what this browser or its server left suspended, until the next attempt", async () => {
    const later = NOW + 30 * 60_000;
    const causes: [string, (h: Harness) => { mockRestore(): void }][] = [
      [
        "traffic_guard_failed",
        (h) =>
          vi.spyOn(h.safety, "allow").mockRejectedValue(new SafetyError("traffic_guard_failed")),
      ],
      // Enrolled again, the device is still not found.
      ["proxy_unavailable", (h) => refuseCreation(h, new ApiError("not_found", 404))],
      [
        "device_proof_replayed",
        (h) => refuseCreation(h, new ApiError("device_proof_replayed", 409)),
      ],
      // Its clock may be put right meanwhile: it is tried again too, a few times.
      ["device_proof_invalid", (h) => refuseCreation(h, new ApiError("device_proof_invalid", 403))],
      ["unknown_error", (h) => refuseCreation(h, new ApiError("a_later_code", 418))],
      [
        "storage_unavailable",
        (h) => vi.spyOn(h.storage, "writeTransient").mockRejectedValue(new Error("QUOTA_BYTES")),
      ],
    ];
    for (const [code, fail] of causes) {
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      const failure = fail(h);
      expect(await h.controller.connect("frankfurt-01"), code).toMatchObject({ ok: false });
      for (let due = h.alarms.reconnectAt; due !== null; due = h.alarms.reconnectAt) {
        h.setNow(due);
        h.alarms.reconnectAt = null;
        h.api.sessions = [sessionAt(due)];
        await h.controller.handleAlarm(ALARM_RECONNECT);
      }
      failure.mockRestore();
      await readsAndSettings(h);
      expect(h.controller.getSnapshot()).toMatchObject({ status: "blocked", error: code });

      const next = await restartWorker(h, later);
      expect(next.controller.getSnapshot().error).toBe(code);
      await readsAndSettings(next);
      expect(next.controller.getSnapshot().error).toBe(code);

      next.api.sessions = [sessionAt(later)];
      expect(await next.controller.retryConnection()).toEqual({ ok: true });
      expect(next.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
      expect(next.securityStorage.state).not.toHaveProperty("suspensionCause");
    }
  });

  it("forgets an unavailable location once another one is chosen", async () => {
    const h = await refusedConnection("invalid_location", 422);
    expect(await h.controller.selectLocation("frankfurt-02")).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      trafficBlocked: true,
      selectedLocationId: "frankfurt-02",
      error: null,
    });
    // Nothing else is said of it later, and nothing is connected without being asked for.
    const restarted = await restartWorker(h);
    expect(restarted.controller.getSnapshot().error).toBeNull();
  });

  it("OK N5 reports the refusal which followed an unanswered creation", async () => {
    for (const [code, status] of [
      ["email_verification_required", 403],
      ["subscription_required", 403],
      ["device_limit", 409],
      ["server_full", 409],
    ] as const) {
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      h.api.createError = new ProxyCreationUncertainError();
      await h.controller.connect("frankfurt-01");
      expect(h.controller.getSnapshot().error).toBe("proxy_creation_uncertain");
      h.api.createError = new ApiError(code, status);
      await h.controller.retryConnection();
      expect(h.controller.getSnapshot().error).toBe(code);
      // The marker of the earlier creation is still there: it is not the reason.
      expect(h.securityStorage.state?.proxyCreationUncertain).toBe(true);

      const soon = await restartWorker(h, NOW + 60_000);
      expect(soon.controller.getSnapshot().error).toBe(code);
      const later = await restartWorker(soon, NOW + 24 * 3_600_000);
      expect(later.controller.getSnapshot().error).toBe(code);
    }
  });

  it("still reports an unanswered creation which nothing followed", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    h.api.createError = new ProxyCreationUncertainError();
    await h.controller.connect("frankfurt-01");
    const next = createHarness({
      persisted: h.storage.persisted,
      security: h.securityStorage.state ?? undefined,
      safety: h.safety,
    });
    next.setNow(NOW + 60_000);
    await next.controller.initialize();
    expect(next.controller.getSnapshot().error).toBe("proxy_creation_uncertain");
  });
});

describe("an account which ended while protection was requested", () => {
  const signedOut = { profile: null, trafficBlocked: true, protectionRequested: true };

  it("OK REP1 tells every later worker why the account is gone", async () => {
    for (const during of ["connection", "renewal"] as const) {
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      if (during === "renewal")
        expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
      h.api.createError = UNAUTHORIZED;
      vi.spyOn(h.api, "getProfile").mockRejectedValue(UNAUTHORIZED);
      vi.spyOn(h.api, "getSubscription").mockRejectedValue(UNAUTHORIZED);
      if (during === "renewal") {
        h.setNow(NOW + 510_000);
        await h.controller.handleAlarm(ALARM_REFRESH);
      } else await h.controller.connect("frankfurt-01");
      expect(h.controller.getSnapshot()).toMatchObject({ ...signedOut, error: "unauthorized" });

      const second = await restartWorker(h, NOW + 600_000);
      expect(second.controller.getSnapshot()).toMatchObject({
        ...signedOut,
        error: "unauthorized",
      });
      const third = await restartWorker(second, NOW + 1_200_000);
      expect(third.controller.getSnapshot()).toMatchObject({ ...signedOut, error: "unauthorized" });
    }
  });

  it("no longer tells it once the user has signed in again", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    h.api.createError = UNAUTHORIZED;
    const profile = vi.spyOn(h.api, "getProfile").mockRejectedValue(UNAUTHORIZED);
    await h.controller.connect("frankfurt-01");
    expect(h.controller.getSnapshot().error).toBe("unauthorized");

    // The new session is accepted, but its account cannot be read yet.
    profile.mockRejectedValue(new NetworkError("network"));
    const before = h.snapshots.length;
    expect(await h.controller.login("client@example.com", "test-password")).toMatchObject({
      ok: false,
    });
    profile.mockRestore();
    h.setNow(NOW + 31_000);
    expect(await h.controller.refreshAccount()).toEqual({ ok: true });
    expect(h.controller.getSnapshot().profile).not.toBeNull();
    expect(h.snapshots.slice(before).map(({ error }) => error)).not.toContain("unauthorized");
    expect(h.securityStorage.state).not.toHaveProperty("suspensionCause");
  });

  it("tells it of a session which expired while no worker ran", async () => {
    const persisted = authenticatedState();
    persisted.auth = { ...persisted.auth!, expiresAt: new Date(NOW - 86_400_000).toISOString() };
    const h = createHarness({
      persisted,
      security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
    });
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({ ...signedOut, error: "api_token_expired" });
    const second = await restartWorker(h, NOW + 60_000);
    expect(second.controller.getSnapshot()).toMatchObject({
      ...signedOut,
      error: "api_token_expired",
    });
  });
});

describe("a security state stored by an earlier version", () => {
  const stored = {
    ...DEFAULT_SECURITY_STATE,
    protectionRequested: true,
    selectedLocationId: "frankfurt-01",
  };

  it("makes up no cause for a suspension stored without one", async () => {
    const h = createHarness({
      persisted: authenticatedState(),
      security: { ...stored, retrySuspended: true },
    });
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      trafficBlocked: true,
      protectionRequested: true,
      error: null,
    });
    // The user can still ask for the connection.
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });

  it.each([
    ["suspension", { retrySuspended: true, suspensionCause: "a_later_refusal" }],
    ["retry", { nextRetryAt: NOW + 30_000, retryCause: "a_later_failure" }],
  ])("reads a %s whose cause it does not know", async (_kind, unknown) => {
    const local = { [SECURITY_STORAGE_KEY]: { ...stored, ...unknown } };
    vi.stubGlobal("browser", {
      storage: { local: { get: async () => structuredClone(local) } },
    });
    try {
      const read = await new ExtensionSecurityStorage().read(false, null);
      expect(read).toMatchObject({ protectionRequested: true });
      expect(read).not.toHaveProperty("suspensionCause");
      expect(read).not.toHaveProperty("retryCause");
      const h = createHarness({ persisted: authenticatedState(), security: read });
      await h.controller.initialize();
      expect(h.controller.getSnapshot()).toMatchObject({ status: "blocked", trafficBlocked: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a retry stored without its cause as an unavailable proxy", async () => {
    const h = createHarness({
      persisted: authenticatedState(),
      security: { ...stored, nextRetryAt: NOW + 30_000, reconnectAttempts: 1 },
    });
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      error: "proxy_unavailable",
      nextRetryAt: NOW + 30_000,
    });
    expect(h.alarms.reconnectAt).toBe(NOW + 30_000);
  });
});
