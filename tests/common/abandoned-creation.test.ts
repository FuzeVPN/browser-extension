// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import type { ProxySession } from "../../src/core/api/types";
import {
  ALARM_RECONNECT,
  EXPIRY_RECONNECT_DELAY_MS,
  PROXY_CREATION_UNCERTAINTY_MS,
} from "../../src/core/shared/config";
import { AUTH, authenticatedState, createHarness, NOW, PROFILE, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;
type Answer = { session: ProxySession } | { error: Error };

const CHANGES: Record<string, (h: Harness) => Promise<unknown>> = {
  setting: (h) => h.controller.updateSecurityPreferences(true, false),
  permission: (h) => h.controller.handleProxyPermissionsChanged(),
};
const LOST = { error: new NetworkError("timeout") };
const ENDS: Record<string, Answer> = {
  "a session": { session: proxySession("abandoned") },
  "no answer": LOST,
  "a definitive refusal": { error: new ApiError("subscription_required", 403) },
  "a refusal which a new signature repairs": { error: new ApiError("device_proof_replayed", 409) },
  "a delay": { error: new ApiError("rate_limited", 429, 30) },
};

const at = (time: number, id: string) =>
  proxySession(
    id,
    "frankfurt-01",
    new Date(time).toISOString(),
    new Date(time + 600_000).toISOString(),
  );
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((done) => setImmediate(done));
};

/** A connection whose request to the server is in flight, and is answered when told. */
async function requestInFlight(retried = false) {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  let answer!: (answer: Answer) => void;
  const pending = new Promise<ProxySession>((resolve, reject) => {
    answer = (end) => ("session" in end ? resolve(end.session) : reject(end.error));
  });
  const create = vi.spyOn(h.api, "createProxySession");
  let connecting: Promise<unknown>;
  if (retried) {
    vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network"));
    await h.controller.connect("frankfurt-01");
    create.mockReturnValueOnce(pending);
    h.setNow(NOW + 30_000);
    connecting = h.controller.handleAlarm(ALARM_RECONNECT);
  } else {
    create.mockReturnValueOnce(pending);
    connecting = h.controller.connect("frankfurt-01");
  }
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  return {
    h,
    create,
    answer: async (end: Answer) => {
      answer(end);
      await connecting;
      await settle();
    },
  };
}

/** The local part of a stop never waits for a timer; the end of its remote part may. */
async function stopBy(h: Harness, stop: "disconnect" | "logout") {
  const stopping = h.controller[stop]();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await stopping).toMatchObject({ ok: true });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a session request whose connection a setting or a permission interrupted", () => {
  it("OK CONC1 reports a lost answer and connects once that session would have ended", async () => {
    for (const [name, change] of Object.entries(CHANGES))
      for (const retried of [false, true]) {
        const label = `${name}, automatic retry: ${String(retried)}`;
        const { h, create, answer } = await requestInFlight(retried);
        const until = NOW + (retried ? 30_000 : 0) + PROXY_CREATION_UNCERTAINTY_MS;
        await change(h);
        await answer(LOST);
        expect(h.controller.getSnapshot(), label).toMatchObject({
          status: "blocked",
          protected: false,
          trafficBlocked: true,
          error: "proxy_creation_uncertain",
          nextRetryAt: until,
        });
        expect(h.securityStorage.state, label).toMatchObject({
          proxyCreationUncertain: true,
          proxyCreationUncertainUntil: until,
          nextRetryAt: until,
        });
        expect(h.alarms.reconnectAt, label).toBe(until);

        // No second session while the first one may exist.
        h.setNow(until - 1);
        await h.controller.handleAlarm(ALARM_RECONNECT);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(create, label).toHaveBeenCalledOnce();

        h.setNow(until);
        h.api.sessions = [at(until, "next")];
        await h.controller.handleAlarm(ALARM_RECONNECT);
        expect(h.controller.getSnapshot(), label).toMatchObject({
          status: "connected",
          protected: true,
          error: null,
        });
      }
  });

  it.each(["a definitive refusal", "a refusal which a new signature repairs"])(
    "lets the retry of a later failure go on once it ends with %s",
    async (end) => {
      const { h, create, answer } = await requestInFlight();
      const until = NOW + PROXY_CREATION_UNCERTAINTY_MS;
      await h.controller.updateSecurityPreferences(true, false);
      vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network"));
      expect(await h.controller.retryConnection()).toMatchObject({ ok: false });
      // The first session may still exist: another one waits until it would have ended.
      expect(h.controller.getSnapshot()).toMatchObject({
        error: "network_error",
        nextRetryAt: until,
      });

      h.setNow(NOW + 5_000);
      await answer(ENDS[end]!);
      expect(create).toHaveBeenCalledOnce();
      expect(h.controller.getSnapshot()).toMatchObject({ error: "network_error" });
      expect(h.securityStorage.state).toMatchObject({
        retrySuspended: false,
        retryCause: "network_error",
      });
      expect(h.alarms.reconnectAt).toBeLessThanOrEqual(NOW + 5_000 + EXPIRY_RECONNECT_DELAY_MS);

      h.api.sessions = [at(NOW + 6_000, "next")];
      h.setNow(NOW + 6_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "connected",
        protected: true,
        error: null,
      });
    },
  );

  it.each(Object.keys(CHANGES))(
    "reports a definitive refusal and keeps its cause (%s)",
    async (name) => {
      const { h, create, answer } = await requestInFlight();
      await CHANGES[name]!(h);
      await answer(ENDS["a definitive refusal"]!);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "blocked",
        trafficBlocked: true,
        error: "subscription_required",
        nextRetryAt: null,
      });
      expect(h.securityStorage.state).toMatchObject({
        retrySuspended: true,
        suspensionCause: "subscription_required",
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(create).toHaveBeenCalledOnce();
    },
  );

  it.each(["device_proof_replayed", "device_identity_revoked", "invalid_device"])(
    "goes on after a refusal which the next attempt repairs (%s)",
    async (code) => {
      const { h, answer } = await requestInFlight();
      await CHANGES.setting!(h);
      await answer({ error: new ApiError(code, 409) });
      expect(h.securityStorage.state).toMatchObject({ proxyCreationUncertain: false });
      await vi.advanceTimersByTimeAsync(EXPIRY_RECONNECT_DELAY_MS);
      await settle();
      expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    },
  );

  it("goes on when the setting changed before the request was sent", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    await h.controller.initialize();
    const write = h.securityStorage.write.bind(h.securityStorage);
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const writing = vi.spyOn(h.securityStorage, "write").mockImplementation(async (state) => {
      if (state.proxyCreationUncertain) await held;
      await write(state);
    });
    const connecting = h.controller.connect("frankfurt-01");
    await vi.waitFor(() =>
      expect(writing).toHaveBeenCalledWith(
        expect.objectContaining({ proxyCreationUncertain: true }),
      ),
    );
    const changing = CHANGES.setting!(h);
    release();
    await Promise.all([connecting, changing]);
    await settle();
    expect(h.api.proofs).toHaveLength(0);
    expect(h.alarms.reconnectAt).toBe(NOW + 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });

  it("OK C5 connects by itself a second later, without waiting for a late alarm", async () => {
    for (const [name, change] of Object.entries(CHANGES)) {
      const { h, create, answer } = await requestInFlight();
      await change(h);
      await answer(ENDS["a session"]!);
      expect(h.controller.getSnapshot(), name).toMatchObject({
        protected: false,
        trafficBlocked: true,
      });
      expect(create, name).toHaveBeenCalledOnce();
      // The browser has not delivered the alarm, which stays set for another worker.
      expect(h.alarms.reconnectAt, name).toBe(NOW + 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(h.controller.getSnapshot(), name).toMatchObject({
        status: "connected",
        protected: true,
        trafficBlocked: false,
        nextRetryAt: null,
      });
      expect(create, name).toHaveBeenCalledTimes(2);
      expect(h.alarms.reconnectAt, name).toBeNull();
      // An alarm delivered late has nothing left to do.
      h.setNow(NOW + 30_000);
      await h.controller.handleAlarm(ALARM_RECONNECT);
      expect(create, name).toHaveBeenCalledTimes(2);
    }
  });

  it.each<[string, Answer]>([
    ["a session", ENDS["a session"]!],
    ["a delay", ENDS["a delay"]!],
    ["a full service", { error: new ApiError("capacity_unavailable", 503) }],
  ])("goes on when %s is answered while a permission event closes the guard", async (_, end) => {
    // The delays of the server run on this clock.
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const { h, create, answer } = await requestInFlight();
    let suspended!: () => void;
    const suspend = vi
      .spyOn(h.safety, "suspend")
      .mockReturnValueOnce(new Promise((resolve) => (suspended = resolve)));
    const changing = CHANGES.permission!(h);
    await vi.waitFor(() => expect(suspend).toHaveBeenCalled());
    await answer(end);
    suspended();
    await changing;
    await settle();
    expect(h.controller.getSnapshot()).toMatchObject({ protected: false, trafficBlocked: true });
    expect(h.securityStorage.state).toMatchObject({ retrySuspended: false });
    const due = h.alarms.reconnectAt;
    expect(due).not.toBeNull();
    h.setNow(due!);
    clock.mockReturnValue(1_000 + due! - NOW);
    h.api.sessions = [at(due!, "next")];
    await h.controller.handleAlarm(ALARM_RECONNECT);
    await settle();
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it.each(Object.keys(ENDS))("never connects after an explicit stop (%s)", async (end) => {
    for (const stop of ["disconnect", "logout"] as const)
      for (const stoppedFirst of [true, false]) {
        const { h, create, answer } = await requestInFlight();
        await CHANGES.setting!(h);
        if (stoppedFirst) await stopBy(h, stop);
        await answer(ENDS[end]!);
        if (!stoppedFirst) await stopBy(h, stop);
        const label = `${stop}, before the answer: ${String(stoppedFirst)}`;
        await vi.advanceTimersByTimeAsync(60_000);
        await settle();
        h.setNow(NOW + 24 * 3_600_000);
        await h.controller.handleAlarm(ALARM_RECONNECT);
        expect(create, label).toHaveBeenCalledOnce();
        expect(h.controller.getSnapshot(), label).toMatchObject({
          protectionRequested: false,
          protected: false,
          trafficBlocked: false,
        });
        expect(h.alarms.reconnectAt, label).toBeNull();
      }
  });

  it("leaves a newer attempt to report its own outcome", async () => {
    const { h, create, answer } = await requestInFlight();
    await CHANGES.setting!(h);
    let connect!: (session: ProxySession) => void;
    create.mockReturnValueOnce(new Promise((resolve) => (connect = resolve)));
    const retrying = h.controller.retryConnection();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    await answer(LOST);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connecting", error: null });
    connect(at(NOW, "newer"));
    expect(await retrying).toEqual({ ok: true });
    expect(h.proxy.active?.id).toBe("newer");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("changes nothing for the account which signed in since", async () => {
    const { h, create, answer } = await requestInFlight();
    await CHANGES.setting!(h);
    await stopBy(h, "logout");
    h.api.auth = { ...AUTH, accessToken: "token-of-another-account" };
    h.api.profile = { ...PROFILE, userId: "another-account" };
    await h.controller.login("other@example.invalid", "synthetic-password");
    const security = structuredClone(h.securityStorage.state);
    await answer(ENDS["a definitive refusal"]!);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.securityStorage.state).toEqual(security);
    expect(h.controller.getSnapshot()).toMatchObject({
      profile: { userId: "another-account" },
      protectionRequested: false,
      error: null,
    });
    expect(create).toHaveBeenCalledOnce();
  });
});
