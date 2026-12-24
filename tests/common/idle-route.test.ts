// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import type { Location } from "../../src/core/api/types";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { SafetyError } from "../../src/core/background/network-safety";
import { ALARM_EXPIRY, ALARM_REFRESH } from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import {
  emptySiteExclusionRecord,
  type SiteExclusionRecord,
  type SiteExclusionStorage,
} from "../../src/core/storage/site-exclusion-storage";
import { authenticatedState, createHarness, LOCATIONS, NOW } from "./helpers";

const HOUR = 60 * 60_000;
const ENTRY = { domain: "example.com", includeSubdomains: true };
const PARIS: Location = {
  id: "paris-01",
  city: "Paris",
  countryCode: "FR",
  displayName: "Paris 1",
  supportedProtocols: ["browser_proxy"],
};

class Policies implements SiteExclusionStorage {
  record: SiteExclusionRecord = emptySiteExclusionRecord();

  async read() {
    return structuredClone(this.record);
  }

  async write(record: SiteExclusionRecord) {
    this.record = structuredClone(record);
  }
}

type Harness = ReturnType<typeof createHarness>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settle() {
  for (let turn = 0; turn < 30; turn++) await new Promise<void>((done) => setImmediate(done));
}

/** What a page meets: the node of a session, the route which refuses all of them, or neither. */
function route(h: Harness): "session" | "blocking" | "none" {
  if (h.proxy.active) return "session";
  return h.proxy.blockingRoute ? "blocking" : "none";
}

async function signedIn(killSwitchEnabled: boolean) {
  const h = createHarness({
    persisted: authenticatedState(),
    security: { ...DEFAULT_SECURITY_STATE, killSwitchEnabled },
    siteExclusionStorage: new Policies(),
  });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  await settle();
  h.proxy.clearCalls = 0;
  return h;
}

async function connected(killSwitchEnabled: boolean) {
  const h = await signedIn(killSwitchEnabled);
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  await settle();
  expect(route(h)).toBe("session");
  return h;
}

/** The worker which the browser starts next, over the storage, the route and the guard. */
function nextWorker(previous: Harness, elapsed: number) {
  const h = createHarness({
    persisted: previous.storage.persisted,
    transient: previous.storage.transient,
    security: previous.securityStorage.state!,
    activeProxy: previous.proxy.active!,
    safety: previous.safety,
    siteExclusionStorage: new Policies(),
  });
  h.identity.deviceId = "browser-device-1";
  h.api.locations = [...LOCATIONS, PARIS];
  h.setNow(NOW + elapsed);
  return h;
}

async function started(h: Harness) {
  await h.controller.initialize();
  await h.controller.startupConnectionSettled();
  await settle();
}

/** Another extension takes the WebRTC setting and keeps it. */
function loseWebRtc(h: Harness) {
  h.safety.status.webRtcProtected = false;
  vi.spyOn(h.safety, "setWebRtc").mockImplementation(async (enabled) => {
    if (enabled) throw new SafetyError("webrtc_control_unavailable");
  });
}

async function refusedConnection(killSwitchEnabled: boolean) {
  const h = await signedIn(killSwitchEnabled);
  h.api.createError = new ApiError("server_full", 409);
  expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
  await settle();
  return h;
}

/** The renewal was refused for good, and no later alarm of the session reached a worker. */
async function endedDuringSleep(killSwitchEnabled: boolean) {
  const h = await connected(killSwitchEnabled);
  h.api.createError = new ApiError("server_full", 409);
  await h.controller.handleAlarm(ALARM_REFRESH);
  await settle();
  expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  return h;
}

afterEach(() => vi.restoreAllMocks());

describe("a route left without a session while the kill switch is off", () => {
  it("OK N1 an exclusion saved after a refused connection leaves ordinary browsing open", async () => {
    const h = await refusedConnection(false);
    expect(route(h)).toBe("none");

    await h.controller.updateSiteExclusions(0, true, [ENTRY]);
    await settle();

    expect(route(h)).toBe("none");
    expect(h.controller.getSnapshot()).toMatchObject({
      protectionRequested: true,
      protected: false,
      trafficBlocked: false,
      siteExclusions: { pending: false, error: false },
    });
  });

  it("OK N2 a worker started after the session ended gives its route back", async () => {
    const h = nextWorker(await endedDuringSleep(false), HOUR);
    await started(h);
    await h.controller.handleAlarm(ALARM_EXPIRY);
    await settle();

    expect(h.controller.getSnapshot()).toMatchObject({
      protectionRequested: true,
      protected: false,
      trafficBlocked: false,
      error: "server_full",
      nextRetryAt: null,
    });
    expect(route(h)).toBe("none");
  });

  it("is given back by a permission event which finds the session ended", async () => {
    const h = await endedDuringSleep(false);
    h.setNow(NOW + HOUR);
    await h.controller.handleProxyPermissionsChanged();
    await settle();

    expect(h.controller.getSnapshot()).toMatchObject({ protected: false, trafficBlocked: false });
    expect(route(h)).toBe("none");
  });

  it("OK N6 losing the WebRTC setting to another extension gives the route back", async () => {
    const h = await connected(false);
    loseWebRtc(h);
    await h.controller.handlePrivacyChange();
    await settle();

    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: false,
      error: "webrtc_control_unavailable",
    });
    expect(route(h)).toBe("none");
  });

  it("is given back by the start-up which finds that setting taken", async () => {
    const h = nextWorker(await connected(false), 1_000);
    loseWebRtc(h);
    await started(h);

    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: false,
      error: "webrtc_control_unavailable",
    });
    expect(route(h)).toBe("none");
  });

  it("is given back by a start-up which cannot connect for want of a permission", async () => {
    const refused = async (killSwitchEnabled: boolean) => {
      const h = createHarness({
        persisted: authenticatedState(),
        security: {
          ...DEFAULT_SECURITY_STATE,
          protectionRequested: true,
          retrySuspended: true,
          suspensionCause: "host_permissions_required",
          killSwitchEnabled,
        },
      });
      h.proxy.level = "controlled_by_this_extension";
      h.proxy.blockingRoute = true;
      vi.spyOn(h.proxy, "assertControllable").mockRejectedValue(
        new ProxyControlError("host_permissions_required"),
      );
      await started(h);
      expect(h.controller.getSnapshot()).toMatchObject({
        trafficBlocked: killSwitchEnabled,
        error: "host_permissions_required",
      });
      return h;
    };
    expect(route(await refused(false))).toBe("none");

    // The popup may still turn the kill switch off, before the permission is granted.
    const h = await refused(true);
    expect(route(h)).toBe("blocking");
    await h.controller.updateSecurityPreferences(false, true);
    expect(h.controller.getSnapshot()).toMatchObject({ trafficBlocked: false });
    expect(route(h)).toBe("none");
  });

  it("does not come back when another extension lets go of the proxy", async () => {
    const h = await connected(false);
    loseWebRtc(h);
    h.proxy.level = "controlled_by_other_extensions";
    await h.controller.handlePrivacyChange();
    await settle();

    expect(route(h)).toBe("none");
  });

  it("is given back by the next change when its removal was refused", async () => {
    const h = await connected(false);
    loseWebRtc(h);
    vi.spyOn(h.proxy, "clear").mockRejectedValue(new Error("settings unavailable"));
    await h.controller.handlePrivacyChange();
    await settle();
    expect(route(h)).toBe("session");
    expect(h.controller.getSnapshot().error).toBe("webrtc_control_unavailable");

    vi.mocked(h.proxy.clear).mockRestore();
    await h.controller.handlePrivacyChange();
    await settle();
    expect(route(h)).toBe("none");
  });
});

describe("a guard armed for an exclusion change while the VPN is stopped", () => {
  /** Holds the exclusion change while its guard stands, until a newer command was received. */
  async function supersededBy(command: (h: Harness) => Promise<unknown>) {
    const h = await signedIn(true);
    const applying = deferred();
    h.proxy.exclusionWait = applying.promise;
    const excluding = h.controller.updateSiteExclusions(0, true, [ENTRY]);
    await settle();
    expect(route(h)).toBe("blocking");
    const received = command(h);
    await settle();
    applying.resolve();
    await excluding.catch(() => undefined);
    expect(await received).toEqual({ ok: true });
    await settle();
    return h;
  }

  async function expectReleased(h: Harness) {
    expect(route(h)).toBe("none");
    expect(await h.safety.inspect()).toMatchObject({ filterActive: false, trafficBlocked: false });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
      trafficBlocked: false,
      error: null,
      siteExclusions: { pending: false, error: false },
    });
  }

  it("OK G1 is released by that change although a newer sign-in superseded it", async () => {
    await expectReleased(
      await supersededBy((h) => h.controller.login("client@example.com", "test-password")),
    );
  });

  it("is released although a newer settings change superseded it", async () => {
    await expectReleased(
      await supersededBy((h) => h.controller.updateSecurityPreferences(true, false)),
    );
  });
});

describe("a route without a session which must stay", () => {
  it.each<[string, () => Promise<Harness>]>([
    [
      "an exclusion saved after a refused connection",
      async () => {
        const h = await refusedConnection(true);
        await h.controller.updateSiteExclusions(0, true, [ENTRY]);
        return h;
      },
    ],
    [
      "a worker started after the session ended",
      async () => {
        const h = nextWorker(await endedDuringSleep(true), HOUR);
        await started(h);
        return h;
      },
    ],
    [
      "a WebRTC setting lost to another extension",
      async () => {
        const h = await connected(true);
        loseWebRtc(h);
        await h.controller.handlePrivacyChange();
        return h;
      },
    ],
    [
      "a start-up which finds that setting taken",
      async () => {
        const h = nextWorker(await connected(true), 1_000);
        loseWebRtc(h);
        await started(h);
        return h;
      },
    ],
  ])("keeps blocking traffic with the kill switch on: %s", async (_name, reach) => {
    const h = await reach();
    await settle();

    expect(route(h)).not.toBe("none");
    expect(h.safety.status.trafficBlocked).toBe(true);
    expect(h.proxy.clearCalls).toBe(0);
    expect(h.controller.getSnapshot()).toMatchObject({
      protectionRequested: true,
      protected: false,
    });
  });

  it.each([
    ["getSubscription", false],
    ["getSubscription", true],
    ["createProxySession", false],
    ["createProxySession", true],
  ] as const)(
    "stands while a start-up reconnects, whatever is chosen during %s, kill switch %s",
    async (request, killSwitchEnabled) => {
      const h = nextWorker(await connected(killSwitchEnabled), HOUR);
      const answer = deferred();
      const send = h.api[request].bind(h.api) as (...args: unknown[]) => Promise<never>;
      const sent = vi.spyOn(h.api, request).mockImplementationOnce(async (...args: unknown[]) => {
        await answer.promise;
        return send(...args);
      });
      await h.controller.initialize();
      await vi.waitFor(() => expect(sent).toHaveBeenCalled());
      expect(route(h)).toBe("session");

      // The choice publishes a status of its own: the attempt is still in progress.
      expect(await h.controller.selectLocation(PARIS.id)).toEqual({ ok: true });
      await settle();
      expect(route(h)).toBe("session");
      expect(h.proxy.clearCalls).toBe(0);

      // The attempt ends for the newer choice, whose own reconnection is only scheduled.
      answer.resolve();
      await h.controller.startupConnectionSettled();
      await settle();
      expect(h.controller.getSnapshot().protected).toBe(false);
      expect(h.alarms.reconnectAt).toBeGreaterThan(NOW + HOUR);
      expect(route(h)).toBe(killSwitchEnabled ? "session" : "none");
      expect(h.safety.status.trafficBlocked).toBe(killSwitchEnabled);
    },
  );
});
