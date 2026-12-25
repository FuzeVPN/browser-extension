// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../src/core/api/client";
import { SafetyError } from "../../src/core/background/network-safety";
import { failedCommand } from "../../src/core/background/state-machine";
import { ALARM_RECONNECT } from "../../src/core/shared/config";
import { emptySiteExclusionRecord } from "../../src/core/storage/site-exclusion-storage";
import {
  AUTH,
  authenticatedState,
  createHarness,
  NOW,
  proxySession,
  UNAUTHORIZED,
} from "./helpers";

type Harness = ReturnType<typeof createHarness>;
const quota = () => new Error("QUOTA_BYTES quota exceeded");
const database = () => new DOMException("The operation failed", "UnknownError");

async function signedIn() {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  expect(await h.controller.refreshAccount()).toEqual({ ok: true });
  expect(h.controller.getSnapshot().error).toBeNull();
  return h;
}

afterEach(() => vi.restoreAllMocks());

describe("what is said when the browser refuses to store or read something", () => {
  it("OK V4 names the local storage, not the traffic guard nor an unexpected error", async () => {
    const refusals: [string, (h: Harness) => unknown, (h: Harness) => Promise<unknown>][] = [
      [
        "security state",
        (h) => vi.spyOn(h.securityStorage, "write").mockRejectedValue(quota()),
        (h) => h.controller.connect("frankfurt-01"),
      ],
      [
        "proxy session",
        (h) => vi.spyOn(h.storage, "writeTransient").mockRejectedValue(quota()),
        (h) => h.controller.connect("frankfurt-01"),
      ],
      [
        "device key",
        (h) => vi.spyOn(h.identity, "createProof").mockRejectedValue(database()),
        (h) => h.controller.connect("frankfurt-01"),
      ],
      [
        "device identity",
        (h) => vi.spyOn(h.identity, "getDeviceId").mockRejectedValue(database()),
        (h) => h.controller.refreshDevices(),
      ],
      [
        "chosen location",
        (h) => vi.spyOn(h.storage, "writePersisted").mockRejectedValue(quota()),
        (h) => h.controller.selectLocation("frankfurt-02"),
      ],
      [
        "protection settings",
        (h) => vi.spyOn(h.securityStorage, "write").mockRejectedValue(quota()),
        (h) => h.controller.updateSecurityPreferences(false, true),
      ],
    ];
    for (const [what, refuse, run] of refusals) {
      const h = await signedIn();
      refuse(h);
      const result = await run(h).catch(failedCommand);
      expect(result, what).toMatchObject({ ok: false, commandError: "storage_unavailable" });
    }
  });

  it("names it for an interrupted change of the exclusions which a start-up resumes", async () => {
    const saved = {
      revision: 1,
      enabled: true,
      entries: [{ domain: "example.com", includeSubdomains: false }],
    };
    const h = createHarness({
      persisted: authenticatedState(),
      siteExclusionStorage: {
        read: async () => ({ ...emptySiteExclusionRecord(), saved, pending: true }),
        write: async () => Promise.reject(quota()),
      },
    });
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      trafficBlocked: true,
      error: "storage_unavailable",
    });
  });

  it("keeps blocking what it announces as blocked", async () => {
    const h = await signedIn();
    vi.spyOn(h.securityStorage, "write").mockRejectedValue(quota());
    await h.controller.connect("frankfurt-01");
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      trafficBlocked: true,
      blockingScope: "all",
      protected: false,
      error: "storage_unavailable",
    });
    expect(h.api.proofs).toHaveLength(0);
  });

  it("still names a traffic guard which failed, whatever storage refused as well", async () => {
    const h = await signedIn();
    vi.spyOn(h.safety, "block").mockRejectedValue(new SafetyError("traffic_guard_failed"));
    vi.spyOn(h.securityStorage, "write").mockRejectedValue(quota());
    await h.controller.connect("frankfurt-01");
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "traffic_guard_failed",
    });
  });

  it("still names the traffic guard when a retry could not be scheduled", async () => {
    const h = await signedIn();
    h.api.createError = new NetworkError("network");
    vi.spyOn(h.alarms, "scheduleReconnect").mockRejectedValue(new Error("alarms"));
    await h.controller.connect("frankfurt-01");
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: true,
      error: "traffic_guard_failed",
      nextRetryAt: null,
    });
  });

  it("does not take the sign-in away from an account which could not be stored", async () => {
    const h = createHarness();
    await h.controller.initialize();
    const write = vi.spyOn(h.storage, "writePersisted").mockRejectedValue(quota());
    expect(await h.controller.login("client@example.com", "test-password")).toMatchObject({
      ok: false,
    });
    // storage_unavailable without a profile stands for an account to be read again.
    expect(h.controller.getSnapshot()).toMatchObject({ profile: null, error: "unknown_error" });
    write.mockRestore();
    expect(await h.controller.login("client@example.com", "test-password")).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });
  });

  it("tells why the account ended although its removal was refused", async () => {
    const h = await signedIn();
    vi.spyOn(h.storage, "clearPersisted").mockRejectedValue(quota());
    vi.spyOn(h.api, "getProfile").mockRejectedValue(UNAUTHORIZED);
    await h.controller.refreshAccount();
    expect(h.controller.getSnapshot()).toMatchObject({ profile: null, error: "unauthorized" });

    // Its credential is still stored: the next worker removes the account again.
    expect(h.storage.persisted.auth).toEqual(AUTH);
    const next = createHarness({ persisted: h.storage.persisted });
    vi.spyOn(next.api, "getProfile").mockRejectedValue(UNAUTHORIZED);
    await next.controller.initialize();
    await vi.waitFor(() => {
      expect(next.storage.persisted.auth).toBeNull();
    });
    expect(next.controller.getSnapshot()).toMatchObject({ profile: null, error: "unauthorized" });
  });

  it("lets the user try again once storage accepts writes", async () => {
    const h = await signedIn();
    const write = vi.spyOn(h.storage, "writeTransient").mockRejectedValue(quota());
    await h.controller.connect("frankfurt-01");
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: true,
      error: "storage_unavailable",
    });
    write.mockRestore();
    h.api.sessions = [proxySession("second-session")];
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
    h.setNow(NOW + 1_000);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
  });
});
