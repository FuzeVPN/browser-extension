// SPDX-License-Identifier: MPL-2.0

import { ApiError, ProxyCreationUncertainError } from "../../src/core/api/client";
import { ALARM_REFRESH } from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { authenticatedState, createHarness, NOW } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const DELAY = NOW + 600_000;
const waiting = {
  status: "blocked",
  protected: false,
  trafficBlocked: true,
  error: "rate_limited",
  nextRetryAt: DELAY,
};

/** The server refuses a connection and asks for ten minutes before the next one. */
async function rateLimited() {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  h.api.createError = new ApiError("rate_limited", 429, 600);
  expect(await h.controller.connect("frankfurt-01")).toMatchObject({
    ok: false,
    commandError: "rate_limited",
  });
  h.setNow(NOW + 10_000);
  return h;
}

/** Disconnected, then asked for again within the delay: no request is made for it. */
async function askedAgain() {
  const h = await rateLimited();
  expect(await h.controller.disconnect()).toEqual({ ok: true });
  expect(await h.controller.connect("frankfurt-01")).toEqual({
    ok: false,
    commandError: "rate_limited",
  });
  expect(h.api.proofs).toHaveLength(1);
  return h;
}

/** The next worker, on the same stores, guard and browser route. */
function nextWorker(h: Harness, at: number) {
  const next = createHarness({
    persisted: h.storage.persisted,
    transient: h.storage.transient,
    security: h.securityStorage.state!,
    safety: h.safety,
  });
  next.identity.deviceIds = new Map(h.identity.deviceIds);
  next.proxy.active = h.proxy.active;
  next.proxy.blockingRoute = h.proxy.blockingRoute;
  next.proxy.level = h.proxy.level;
  next.setNow(at);
  return next;
}

describe("a connection deferred by the delay which the server imposed", () => {
  it("OK A1 keeps its reason and its date through other choices and worker restarts", async () => {
    const h = await askedAgain();
    expect(h.controller.getSnapshot()).toMatchObject({ ...waiting, retryAfterSeconds: 590 });
    expect(h.securityStorage.state).toMatchObject({
      nextRetryAt: DELAY,
      retryCause: "rate_limited",
    });
    expect(h.alarms.reconnectAt).toBe(DELAY);

    expect(await h.controller.selectLocation("frankfurt-02")).toEqual({ ok: true });
    expect(await h.controller.updateSecurityPreferences(true, false)).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject(waiting);

    const next = nextWorker(h, NOW + 20_000);
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject({ ...waiting, retryAfterSeconds: 580 });
    expect(next.alarms.reconnectAt).toBe(DELAY);
  });

  it("says so when a suspended protection is tried again within the delay", async () => {
    const h = createHarness({
      persisted: authenticatedState(),
      security: {
        ...DEFAULT_SECURITY_STATE,
        protectionRequested: true,
        retrySuspended: true,
        suspensionCause: "device_proof_invalid",
        retryNotBefore: DELAY,
        retryAfterMs: 600_000,
        selectedLocationId: "frankfurt-01",
      },
    });
    await h.controller.initialize();
    expect(h.controller.getSnapshot().error).toBe("device_proof_invalid");
    expect(await h.controller.retryConnection()).toEqual({
      ok: false,
      commandError: "rate_limited",
    });
    expect(h.controller.getSnapshot()).toMatchObject(waiting);
    expect(h.securityStorage.state).toMatchObject({
      nextRetryAt: DELAY,
      retryCause: "rate_limited",
      retrySuspended: false,
    });
    // The user answered the earlier refusal: it is not shown again.
    expect(h.securityStorage.state).not.toHaveProperty("suspensionCause");
    expect(h.alarms.reconnectAt).toBe(DELAY);
    expect(h.api.proofs).toHaveLength(0);

    const next = nextWorker(h, NOW + 20_000);
    await next.controller.initialize();
    expect(next.controller.getSnapshot()).toMatchObject(waiting);
  });
});

describe("a retry which an unanswered creation defers", () => {
  /** The renewal gets no answer, then the session ends while no worker runs. */
  async function endedSession(at: number, prepare: (h: Harness) => void = () => undefined) {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    h.api.createError = new ProxyCreationUncertainError();
    h.setNow(NOW + 510_000);
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true });
    const next = nextWorker(h, at);
    prepare(next);
    await next.controller.initialize();
    return { next, until: h.securityStorage.state!.proxyCreationUncertainUntil! };
  }

  it("OK REP4 announces and stores the date of the retry with its alarm", async () => {
    const { next, until } = await endedSession(NOW + 601_000);
    expect(until).toBeGreaterThan(NOW + 601_000);
    expect(next.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      trafficBlocked: true,
      error: "proxy_creation_uncertain",
      nextRetryAt: until,
    });
    expect(next.alarms.reconnectAt).toBe(until);
    expect(next.securityStorage.state).toMatchObject({ nextRetryAt: until });

    const later = nextWorker(next, NOW + 620_000);
    await later.controller.initialize();
    expect(later.controller.getSnapshot()).toMatchObject({
      error: "proxy_creation_uncertain",
      nextRetryAt: until,
    });
    expect(later.alarms.reconnectAt).toBe(until);
  });

  it("schedules it even when its date cannot be stored", async () => {
    const { next, until } = await endedSession(NOW + 601_000, (h) => {
      vi.spyOn(h.securityStorage, "write").mockRejectedValue(new Error("QUOTA_BYTES"));
    });
    expect(next.controller.getSnapshot()).toMatchObject({ trafficBlocked: true });
    expect(next.alarms.reconnectAt).toBe(until);
  });
});
