// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import type { Location } from "../../src/core/api/types";
import { AppController } from "../../src/core/background/state-machine";
import { ALARM_EXPIRY, ALARM_RECONNECT } from "../../src/core/shared/config";
import {
  DEFAULT_SECURITY_STATE,
  MAX_LIMITED_RETRIES,
  type SecurityState,
} from "../../src/core/shared/security";
import { authenticatedState, createHarness, LOCATIONS, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;
const MINUTE = 60_000;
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

async function deliverReconnection(h: Harness) {
  const due = h.alarms.reconnectAt;
  expect(due).not.toBeNull();
  h.setNow(due!);
  h.alarms.reconnectAt = null;
  h.api.sessions = [at(due!, "reconnected")];
  await h.controller.handleAlarm(ALARM_RECONNECT);
  await h.controller.startupConnectionSettled();
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "connected",
    protected: true,
    error: null,
  });
}

afterEach(() => vi.restoreAllMocks());

describe("the reconnection which a start-up leaves to its alarm", () => {
  it("OK TEMPS5 is still due after the alarm woke a worker which could not read a store", async () => {
    for (const store of ["readTransient", "readPersisted"] as const) {
      const h = createHarness({
        persisted: authenticatedState({ autoConnect: true }),
        security: {
          ...requested,
          reconnectAttempts: 1,
          nextRetryAt: NOW,
          retryCause: "network_error",
        },
      });
      vi.spyOn(h.storage, store).mockRejectedValueOnce(new Error("refused"));
      // The alarm is the event which started the worker: the browser has no other one.
      const started = h.controller.initialize();
      await h.controller.handleAlarm(ALARM_RECONNECT);
      await started;
      expect(h.controller.getSnapshot(), store).toMatchObject({
        protected: false,
        trafficBlocked: true,
        error: "storage_unavailable",
      });
      expect(h.api.proofs, store).toHaveLength(0);
      await deliverReconnection(h);
    }
  });

  it("connects nothing by that alarm when no protection was requested", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    vi.spyOn(h.storage, "readTransient").mockRejectedValueOnce(new Error("refused"));
    await h.controller.initialize();
    expect(h.controller.getSnapshot().trafficBlocked).toBe(true);
    h.setNow(h.alarms.reconnectAt!);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    await h.controller.startupConnectionSettled();
    expect(h.api.proofs).toHaveLength(0);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      trafficBlocked: false,
    });
  });

  it("OK CONC3 is scheduled when the proxy refuses the session which is being restored", async () => {
    // Before the session is authorized, and at the very end of its authorization.
    for (const step of ["scheduleSession", "clearReconnect"] as const) {
      const session = at(NOW, "restored");
      const h = createHarness({
        persisted: authenticatedState({ autoConnect: true }),
        transient: { proxySession: session, refreshAttempts: 0, retiredSessions: [] },
        activeProxy: session,
        security: requested,
      });
      h.identity.deviceId = "browser-device-1";
      let refusal: Promise<void> | undefined;
      vi.spyOn(h.alarms, step).mockImplementationOnce(async () => {
        refusal = h.controller.handleProxyError("proxy_tls_error", true, session);
      });
      await h.controller.initialize();
      await refusal;
      expect(h.controller.getSnapshot(), step).toMatchObject({
        status: "blocked",
        protected: false,
        trafficBlocked: true,
        error: "proxy_unavailable",
      });
      expect(h.securityStorage.state, step).toMatchObject({ retrySuspended: false });
      await deliverReconnection(h);
    }
  });
});

/** Connected, with the location picked by the browser unless `automatic` is false. */
async function connectedOnce(automatic: boolean) {
  const h = createHarness({ persisted: authenticatedState() });
  let now = NOW;
  h.setNow = (value) => (now = value);
  h.controller = new AppController({
    api: h.api,
    storage: h.storage,
    identity: h.identity,
    proxy: h.proxy,
    alarms: h.alarms,
    securityStorage: h.securityStorage,
    safety: h.safety,
    now: () => now,
    monotonicNow: () => now,
    random: () => 0.5,
    onStateChanged: () => undefined,
    ...(automatic
      ? { resolveAutomaticLocation: (locations: Location[]) => locations[0]?.id ?? null }
      : {}),
  });
  await h.controller.initialize();
  await h.controller.startupConnectionSettled();
  h.api.sessions = [at(NOW, "first")];
  expect(await h.controller.connect(automatic ? null : "frankfurt-01")).toEqual({ ok: true });
  h.setNow(NOW + 10 * MINUTE);
  return h;
}

describe("an automatic reconnection which finds an empty catalogue", () => {
  it("OK C6 waits for the catalogue instead of suspending the retries", async () => {
    const h = await connectedOnce(true);
    h.api.locations = [];
    await h.controller.handleAlarm(ALARM_EXPIRY);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "capacity_unavailable",
    });
    expect(h.securityStorage.state).toMatchObject({ retrySuspended: false });
    h.api.locations = LOCATIONS;
    await deliverReconnection(h);
  });

  it("still tells a user who asks for a connection that no location is available", async () => {
    const h = await connectedOnce(true);
    h.api.locations = [];
    expect(await h.controller.connect(null)).toEqual({
      ok: false,
      commandError: "invalid_location",
    });
    expect(h.alarms.reconnectAt).toBeNull();
  });

  it("OK ATT3 comes back by itself to a location which its maintenance took off the list", async () => {
    const h = await connectedOnce(false);
    h.api.locations = LOCATIONS.slice(1);
    await h.controller.handleAlarm(ALARM_EXPIRY);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "proxy_unavailable",
    });
    expect(h.securityStorage.state).toMatchObject({ retrySuspended: false });
    h.api.locations = LOCATIONS;
    await deliverReconnection(h);
  });

  it("OK ATT3 waits for the user when the location which was chosen stays off the list", async () => {
    const h = await connectedOnce(false);
    h.api.locations = LOCATIONS.slice(1);
    await h.controller.handleAlarm(ALARM_EXPIRY);
    let attempts = 1;
    for (; h.alarms.reconnectAt !== null && attempts < 20; attempts += 1) {
      h.setNow(h.alarms.reconnectAt);
      await h.controller.handleAlarm(ALARM_RECONNECT);
      await h.controller.startupConnectionSettled();
    }
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "invalid_location",
    });
    expect(h.alarms.reconnectAt).toBeNull();
    expect(attempts).toBe(MAX_LIMITED_RETRIES + 1);
  });

  it("OK ATT3 comes back to a server which closed just as the connection was asked for", async () => {
    const h = await connectedOnce(false);
    // The service refuses for certain: nothing is left in doubt.
    vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(
      new ApiError("proxy_unavailable", 503),
    );
    await h.controller.handleAlarm(ALARM_EXPIRY);
    expect(h.securityStorage.state?.proxyCreationUncertain).toBe(false);
    h.api.locations = LOCATIONS.slice(1);
    h.setNow(h.alarms.reconnectAt!);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    await h.controller.startupConnectionSettled();
    expect(h.controller.getSnapshot()).toMatchObject({ error: "proxy_unavailable" });
    h.api.locations = LOCATIONS;
    await deliverReconnection(h);
  });

  it("OK ATT3 a click during the maintenance never ends the retry which waits", async () => {
    const h = await connectedOnce(false);
    h.api.locations = LOCATIONS.slice(1);
    await h.controller.handleAlarm(ALARM_EXPIRY);
    const due = h.alarms.reconnectAt;
    expect(due).not.toBeNull();
    // As often as an impatient user may click.
    for (let click = 1; click <= 2 * MAX_LIMITED_RETRIES; click += 1) {
      h.setNow(due! - 25_000 + click * 1_000);
      expect(await h.controller.retryConnection()).toMatchObject({
        ok: false,
        commandError: "proxy_unavailable",
      });
      expect(h.alarms.reconnectAt).toBe(due);
    }
    // Nor do these clicks use up the attempts which are made without them.
    h.setNow(due!);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    await h.controller.startupConnectionSettled();
    expect(h.controller.getSnapshot()).toMatchObject({ error: "proxy_unavailable" });
    h.api.locations = LOCATIONS;
    await deliverReconnection(h);
  });

  it("tells a user at once that the location is gone when nothing waits for it", async () => {
    const h = createHarness({
      persisted: authenticatedState({ autoConnect: false }),
      security: { ...DEFAULT_SECURITY_STATE, selectedLocationId: "frankfurt-01" },
    });
    h.api.locations = LOCATIONS.slice(1);
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({
      ok: false,
      commandError: "invalid_location",
    });
    expect(h.alarms.reconnectAt).toBeNull();
  });
});
