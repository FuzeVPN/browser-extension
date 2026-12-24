// SPDX-License-Identifier: MPL-2.0

import { ProxyCreationUncertainError } from "../../src/core/api/client";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { ALARM_RECONNECT } from "../../src/core/shared/config";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;
type Code = "host_permissions_required" | "private_browsing_required";
/**
 * Firefox refuses the blocking route with the control of the proxy. Chromium keeps the
 * route it can still install, and only refuses to authenticate a session through it.
 */
type Refusal = "control and route" | "control only";

/** The permission is missing, until the returned function grants it. */
function deny(h: Harness, code: Code, refusal: Refusal) {
  const missing = new ProxyControlError(code);
  const spies = [vi.spyOn(h.proxy, "assertControllable").mockRejectedValue(missing)];
  spies.push(
    refusal === "control and route"
      ? vi.spyOn(h.proxy, "ensureBlockingConfiguration").mockRejectedValue(missing)
      : vi.spyOn(h.proxy, "ensureBlockingConfiguration").mockImplementation(async () => {
          h.proxy.active = null;
          h.proxy.blockingRoute = true;
          h.proxy.activeExclusions = structuredClone(h.proxy.exclusions);
          h.proxy.level = "controlled_by_this_extension";
        }),
  );
  return () => spies.forEach((spy) => spy.mockRestore());
}

/** The clock, and what the server gives from then on. */
function setTime(h: Harness, at: number) {
  h.setNow(at);
  h.api.sessions = [
    proxySession(
      "later-session",
      "frankfurt-01",
      new Date(at).toISOString(),
      new Date(at + 600_000).toISOString(),
    ),
  ];
}

/** The next worker, on the same stores, guard and browser route. */
function nextWorker(h: Harness, at = NOW) {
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
  setTime(next, at);
  return next;
}

/** A connection which the user asked for, refused because the permission is missing. */
async function refused(code: Code, refusal: Refusal) {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  const grant = deny(h, code, refusal);
  expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
  expect(h.controller.getSnapshot()).toMatchObject({
    protected: false,
    protectionRequested: true,
    error: code,
  });
  expect(h.api.proofs).toHaveLength(0);
  return { h, grant };
}

const start = async (h: Harness) => {
  await h.controller.initialize();
  await h.controller.startupConnectionSettled();
};
const connected = { status: "connected", protected: true, error: null };

afterEach(() => vi.restoreAllMocks());

describe("protection which waits for a permission", () => {
  it("OK B2 reconnects once the permission is granted, whichever worker learns of it", async () => {
    for (const code of ["host_permissions_required", "private_browsing_required"] as const) {
      // Firefox restarts the extension when access to private windows is granted.
      const reloaded = await refused(code, "control and route");
      const next = nextWorker(reloaded.h);
      await start(next);
      expect(next.controller.getSnapshot()).toMatchObject(connected);
      expect(next.securityStorage.state).toMatchObject({ retrySuspended: false });
      expect(next.securityStorage.state).not.toHaveProperty("suspensionCause");

      const running = await refused(code, "control and route");
      running.grant();
      await running.h.controller.handleProxyPermissionsChanged();
      expect(running.h.controller.getSnapshot()).toMatchObject(connected);
    }
  });

  it("OK ET1 reconnects when site access returns although the route could still block", async () => {
    const running = await refused("host_permissions_required", "control only");
    // The page is blocked meanwhile, by the route which needs no such access.
    expect(running.h.controller.getSnapshot()).toMatchObject({ trafficBlocked: true });
    running.grant();
    await running.h.controller.handleProxyPermissionsChanged();
    expect(running.h.controller.getSnapshot()).toMatchObject(connected);

    const asleep = await refused("host_permissions_required", "control only");
    const next = nextWorker(asleep.h);
    await start(next);
    expect(next.controller.getSnapshot()).toMatchObject(connected);
  });

  it.each(["control and route", "control only"] as const)(
    "keeps waiting, with its reason, while the permission is missing (%s)",
    async (refusal) => {
      const { h } = await refused("host_permissions_required", refusal);
      const next = nextWorker(h, NOW + 3_600_000);
      const grant = deny(next, "host_permissions_required", refusal);
      await start(next);
      expect(next.controller.getSnapshot()).toMatchObject({
        protected: false,
        protectionRequested: true,
        error: "host_permissions_required",
      });
      // Another permission changed: this one is still missing.
      await next.controller.handleProxyPermissionsChanged();
      expect(next.controller.getSnapshot()).toMatchObject({
        protected: false,
        error: "host_permissions_required",
      });
      expect(next.api.proofs).toHaveLength(0);

      grant();
      await next.controller.handleProxyPermissionsChanged();
      expect(next.controller.getSnapshot()).toMatchObject(connected);
    },
  );

  it("reconnects nothing which was stopped while the permission was missing", async () => {
    const { h, grant } = await refused("host_permissions_required", "control only");
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    grant();
    await h.controller.handleProxyPermissionsChanged();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
      trafficBlocked: false,
    });
    const next = nextWorker(h);
    await start(next);
    expect(next.controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });
    expect(h.api.proofs.length + next.api.proofs.length).toBe(0);
  });

  it("does not lift the refusal of the account with the permission", async () => {
    const { h } = await refused("host_permissions_required", "control only");
    h.securityStorage.state = {
      ...h.securityStorage.state!,
      suspensionCause: "subscription_required",
    };
    const next = nextWorker(h);
    await start(next);
    await next.controller.handleProxyPermissionsChanged();
    expect(next.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      trafficBlocked: true,
      error: "subscription_required",
    });
    expect(next.api.proofs).toHaveLength(0);
  });

  it.each(["event", "next worker"] as const)(
    "waits for the end of an unanswered creation once the permission is back (%s)",
    async (moment) => {
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      h.api.createError = new ProxyCreationUncertainError();
      await h.controller.connect("frankfurt-01");
      const until = h.securityStorage.state!.proxyCreationUncertainUntil!;
      expect(until).toBeGreaterThan(NOW);
      h.api.createError = null;
      const grant = deny(h, "host_permissions_required", "control and route");
      await h.controller.handleProxyPermissionsChanged();
      expect(h.controller.getSnapshot().error).toBe("host_permissions_required");

      const waiting = moment === "event" ? h : nextWorker(h, NOW + 5_000);
      if (moment === "event") {
        grant();
        await h.controller.handleProxyPermissionsChanged();
      } else await start(waiting);
      expect(waiting.controller.getSnapshot()).toMatchObject({
        protected: false,
        trafficBlocked: true,
        error: "proxy_creation_uncertain",
        nextRetryAt: until,
      });
      expect(waiting.alarms.reconnectAt).toBe(until);

      setTime(waiting, until + 1);
      await waiting.controller.handleAlarm(ALARM_RECONNECT);
      expect(waiting.controller.getSnapshot()).toMatchObject(connected);
    },
  );
});
