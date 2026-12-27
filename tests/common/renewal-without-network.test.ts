// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import { ALARM_EXPIRY, ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const RENEWAL = NOW + 510 * SECOND;

type Harness = ReturnType<typeof createHarness>;

async function connected() {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  await h.controller.startupConnectionSettled();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  h.setNow(RENEWAL);
  h.api.sessions = [
    proxySession(
      "renewed",
      "frankfurt-01",
      new Date(RENEWAL).toISOString(),
      new Date(RENEWAL + 10 * MINUTE).toISOString(),
    ),
  ];
  return h;
}

/**
 * Lives through a cut of the network, with every alarm delivered at its time. Returns for
 * how long browsing was blocked.
 */
async function blockedDuring(
  from: number,
  length: number,
  seenByBrowser: boolean,
  wronglyOffline = false,
) {
  const h = createHarness({ persisted: authenticatedState() });
  let now = NOW;
  const cut = () => now >= from && now < from + length;
  vi.stubGlobal("navigator", {
    get onLine() {
      return !wronglyOffline && !(seenByBrowser && cut());
    },
  });
  const overNetwork =
    <T extends unknown[], R>(call: (...args: T) => Promise<R>) =>
    (...args: T) =>
      cut() ? Promise.reject(new NetworkError("network")) : call(...args);
  h.api.getProfile = overNetwork(h.api.getProfile.bind(h.api));
  h.api.getSubscription = overNetwork(h.api.getSubscription.bind(h.api));
  h.api.getLocations = overNetwork(h.api.getLocations.bind(h.api));
  const create = h.api.createProxySession.bind(h.api);
  h.api.createProxySession = overNetwork((...args: Parameters<typeof create>) => {
    h.api.sessions = [
      proxySession(
        `session-${String(now)}`,
        "frankfurt-01",
        new Date(now).toISOString(),
        new Date(now + 10 * MINUTE).toISOString(),
      ),
    ];
    return create(...args);
  });
  h.alarms.scheduleSession = async (session, refreshAt) => {
    h.alarms.session = session;
    h.alarms.retryAt =
      refreshAt === undefined ? Date.parse(session.issuedAt) + 510 * SECOND : refreshAt;
  };
  await h.controller.initialize();
  await h.controller.startupConnectionSettled();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });

  let blocked = 0;
  while (now < NOW + 25 * MINUTE) {
    now += SECOND;
    h.setNow(now);
    if (h.alarms.retryAt !== null && h.alarms.retryAt <= now) {
      h.alarms.retryAt = null;
      await h.controller.handleAlarm(ALARM_REFRESH);
    }
    const { session } = h.alarms;
    if (session && Date.parse(session.expiresAt) - 5 * SECOND <= now)
      await h.controller.handleAlarm(ALARM_EXPIRY);
    if (h.alarms.reconnectAt !== null && h.alarms.reconnectAt <= now) {
      h.alarms.reconnectAt = null;
      await h.controller.handleAlarm(ALARM_RECONNECT);
    }
    if (h.controller.getSnapshot().trafficBlocked) blocked += SECOND;
  }
  expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
  return blocked;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a renewal which falls due without a network", () => {
  it("OK C2 costs no blocked browsing, whether the browser knows of the cut or not", async () => {
    for (const seenByBrowser of [true, false])
      for (const length of [10, 25, 45])
        expect(
          await blockedDuring(RENEWAL - SECOND, length * SECOND, seenByBrowser),
          `${String(length)} s, seen by the browser: ${String(seenByBrowser)}`,
        ).toBe(0);
    // Beyond the end of the session, only the time which the cut and one retry last.
    expect(await blockedDuring(RENEWAL - SECOND, 100 * SECOND, false)).toBeLessThanOrEqual(MINUTE);
  });

  it("sends nothing at all once the browser says that it is offline", async () => {
    const h = await connected();
    vi.stubGlobal("navigator", { onLine: false });
    const read = vi.spyOn(h.api, "getLocations");
    const create = vi.spyOn(h.api, "createProxySession");
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(read).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(h.alarms.retryAt).toBe(RENEWAL + 30 * SECOND);
    expect(h.securityStorage.state).toMatchObject({
      proxyCreationUncertain: false,
      retrySuspended: false,
    });
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: "network_error" });
  });

  it("sends no creation either when the network leaves during the attempt", async () => {
    const h = await connected();
    const read = vi.spyOn(h.api, "getLocations").mockImplementationOnce(async () => {
      vi.stubGlobal("navigator", { onLine: false });
      return h.api.locations;
    });
    const create = vi.spyOn(h.api, "createProxySession");
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(read).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    expect(h.securityStorage.state?.proxyCreationUncertain).toBe(false);
    expect(h.controller.getSnapshot().protected).toBe(true);
  });

  it.each([
    ["a refusal", new ApiError("unauthorized", 401)],
    ["an unreadable list", new NetworkError("invalid_response")],
  ])("is not prevented by %s of the read which precedes it", async (_name, error) => {
    const h = await connected();
    vi.spyOn(h.api, "getLocations").mockRejectedValueOnce(error);
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.proxy.active?.id).toBe("renewed");
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });
  });

  it("OK ATT3 sends no creation to a service which is down for a moment", async () => {
    const h = await connected();
    const read = vi
      .spyOn(h.api, "getLocations")
      .mockRejectedValueOnce(new ApiError("server_error", 502))
      .mockRejectedValueOnce(new ApiError("server_error", 502));
    const create = vi.spyOn(h.api, "createProxySession");
    // The service stops twice in a row, as when it is updated.
    for (const attempt of [1, 2]) {
      await h.controller.handleAlarm(ALARM_REFRESH);
      expect(read).toHaveBeenCalledTimes(attempt);
      expect(create).not.toHaveBeenCalled();
      expect(h.securityStorage.state?.proxyCreationUncertain).toBe(false);
      expect(h.controller.getSnapshot()).toMatchObject({ protected: true });
      h.setNow(h.alarms.retryAt!);
    }
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.proxy.active?.id).toBe("renewed");
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });
  });

  it("OK ATT3 sends no creation after the last attempt either when the whole service is down", async () => {
    const h = await connected();
    const down = new ApiError("server_error", 502);
    vi.spyOn(h.api, "getLocations").mockRejectedValue(down);
    const sessions = vi.fn(async () => {
      throw down;
    });
    Object.assign(h.api, { getProxySessions: sessions });
    const create = vi.spyOn(h.api, "createProxySession");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await h.controller.handleAlarm(ALARM_REFRESH);
      if (h.alarms.retryAt !== null) h.setNow(h.alarms.retryAt);
    }
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    // Nothing is left in doubt: the reconnection starts with the end of this session.
    expect(h.securityStorage.state?.proxyCreationUncertain).toBe(false);
  });

  it.each([
    ["the next attempt might come too late", false],
    ["a user asks for the renewal", true],
  ])("asks for a session after a failed list when %s", async (_when, manual) => {
    const h = await connected();
    const create = vi.spyOn(h.api, "createProxySession");
    const down = new ApiError("server_error", 502);
    vi.spyOn(h.api, "getLocations").mockRejectedValue(down);
    if (manual) {
      // What a user asks for is sent, whatever these reads tell.
      Object.assign(h.api, { getProxySessions: () => Promise.reject(down) });
      await h.controller.retryConnection();
    } else {
      // Thirty seconds would do, were the answer not to take its time.
      h.setNow(RENEWAL + 45_000);
      await h.controller.handleAlarm(ALARM_REFRESH);
    }
    expect(create).toHaveBeenCalledTimes(1);
    expect(h.proxy.active?.id).toBe("renewed");
  });

  it("renews before a delay from the server which would outlast the session", async () => {
    const h = await connected();
    vi.spyOn(h.api, "getLocations").mockRejectedValue(new ApiError("server_error", 503, 120));
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.proxy.active?.id).toBe("renewed");
  });

  it("still asks for a session when only the list fails and the renewal cannot wait", async () => {
    const h = await connected();
    vi.spyOn(h.api, "getLocations").mockRejectedValue(new ApiError("server_error", 503));
    for (let attempt = 0; attempt < 3 && h.proxy.active?.id !== "renewed"; attempt += 1) {
      await h.controller.handleAlarm(ALARM_REFRESH);
      if (h.alarms.retryAt !== null) h.setNow(h.alarms.retryAt);
    }
    expect(h.proxy.active?.id).toBe("renewed");
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });
  });

  it("still keeps in doubt a creation which was sent and got no answer", async () => {
    const h = await connected();
    vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(new NetworkError("network"));
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      error: "proxy_creation_uncertain",
    });
    expect(h.securityStorage.state).toMatchObject({
      proxyCreationUncertain: true,
      retrySuspended: true,
    });
    expect(h.alarms.retryAt).toBeNull();
  });
});

describe("a browser which says that it is offline while the network answers", () => {
  const offline = () => vi.stubGlobal("navigator", { onLine: false });

  it("connects when the user asks for it, then stays connected", async () => {
    expect(await blockedDuring(0, 0, false, true)).toBe(0);
  });

  it.each([
    ["Connect", (h: Harness) => h.controller.connect("frankfurt-01")],
    ["Retry", (h: Harness) => h.controller.retryConnection()],
    ["the alarm of its retry", (h: Harness) => h.controller.handleAlarm(ALARM_RECONNECT)],
  ])("connects on %s after a failure", async (_name, ask) => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    vi.spyOn(h.api, "getSubscription").mockRejectedValueOnce(new NetworkError("network"));
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    offline();
    h.setNow(h.alarms.reconnectAt!);
    await ask(h);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
  });

  it("changes the location, and renews at once when the user asks for it", async () => {
    const h = await connected();
    offline();
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
    expect(h.proxy.active?.id).toBe("renewed");
    h.api.sessions = [];
    expect(await h.controller.changeLocation("frankfurt-02")).toEqual({ ok: true });
    expect(h.proxy.active?.locationId).toBe("frankfurt-02");
  });

  it("postpones a renewal once, and only while its session can wait", async () => {
    const early = await connected();
    offline();
    await early.controller.handleAlarm(ALARM_REFRESH);
    expect(early.proxy.active?.id).not.toBe("renewed");
    early.setNow(early.alarms.retryAt!);
    await early.controller.handleAlarm(ALARM_REFRESH);
    expect(early.proxy.active?.id).toBe("renewed");

    vi.unstubAllGlobals();
    const late = await connected();
    offline();
    late.setNow(RENEWAL + 60 * SECOND);
    await late.controller.handleAlarm(ALARM_REFRESH);
    expect(late.proxy.active?.id).toBe("renewed");
  });

  it("sends no creation for a user whose network is really away", async () => {
    const h = await connected();
    offline();
    vi.spyOn(h.api, "getLocations").mockRejectedValueOnce(new NetworkError("network"));
    const create = vi.spyOn(h.api, "createProxySession");
    expect(await h.controller.retryConnection()).toMatchObject({ commandError: "network_error" });
    expect(create).not.toHaveBeenCalled();
    expect(h.securityStorage.state?.proxyCreationUncertain).toBe(false);
    expect(h.controller.getSnapshot().protected).toBe(true);
  });
});

describe("a worker which starts after a renewal failed", () => {
  /** The worker which failed to renew that session ended before trying again. */
  async function restarted(at: number, refreshRetryAt: number) {
    const session = proxySession();
    const h = createHarness({
      persisted: authenticatedState(),
      security: {
        ...DEFAULT_SECURITY_STATE,
        protectionRequested: true,
        selectedLocationId: "frankfurt-01",
      },
      transient: {
        proxySession: session,
        refreshAttempts: 1,
        refreshRetryAt,
        retiredSessions: [],
      },
      activeProxy: session,
    });
    h.setNow(at);
    await h.controller.initialize();
    return h;
  }

  it.each([
    ["before the time of its retry", 75 * SECOND],
    ["once that time has passed", 200 * SECOND],
  ])(
    "does not show a renewal asked for early as in progress for minutes, %s",
    async (_name, elapsed) => {
      const h = await restarted(NOW + elapsed, NOW + 100 * SECOND);
      expect(h.alarms.retryAt).toBe(RENEWAL);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "connected",
        protected: true,
        error: null,
      });
    },
  );

  it.each([
    ["is still to come", RENEWAL + 10 * SECOND, RENEWAL + 30 * SECOND],
    ["is due", RENEWAL + 40 * SECOND, RENEWAL + 30 * SECOND],
  ])(
    "still shows the renewal of a session about to end while its retry %s",
    async (_name, at, retry) => {
      const h = await restarted(at, retry);
      expect(h.alarms.retryAt).toBe(Math.max(at + SECOND, retry));
      expect(h.controller.getSnapshot()).toMatchObject({ status: "refreshing", protected: true });
    },
  );
});
