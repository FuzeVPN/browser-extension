// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import type { Device } from "../../src/core/api/types";
import { authenticatedState, createHarness } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const device = (deviceId: string): Device => ({
  deviceId,
  name: deviceId,
  kind: "browser_extension",
  profiles: [],
  createdAt: "2026-08-26T12:00:00Z",
});

/** An open account, whose protection nobody asked for. */
async function idle() {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  h.api.devices = { limit: 2, devices: [device("browser-device-1"), device("phone")] };
  await h.controller.initialize();
  expect(await h.controller.refreshAccount()).toEqual({ ok: true });
  expect(await h.controller.refreshDevices()).toEqual({ ok: true });
  expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });
  return h;
}

const failures: [string, (h: Harness) => Promise<unknown>][] = [
  [
    "network_error",
    (h) => {
      vi.spyOn(h.api, "deleteDevice").mockRejectedValueOnce(new NetworkError("network"));
      return h.controller.deleteDevice("phone");
    },
  ],
  [
    "verification_email_cooldown",
    (h) => {
      vi.spyOn(h.api, "resendVerification").mockRejectedValueOnce(
        new ApiError("verification_email_cooldown", 429, 60),
      );
      return h.controller.resendVerification();
    },
  ],
  [
    "request_timeout",
    (h) => {
      vi.spyOn(h.api, "getDevices").mockRejectedValueOnce(new NetworkError("timeout"));
      return h.controller.refreshDevices();
    },
  ],
  [
    "storage_unavailable",
    (h) => {
      vi.spyOn(h.securityStorage, "write").mockRejectedValueOnce(new Error("QUOTA_BYTES"));
      return h.controller.updateSecurityPreferences(false, true);
    },
  ],
];

afterEach(() => vi.restoreAllMocks());

describe("an account command which fails while protection is off", () => {
  it("OK V2 does not present a stopped protection as an interrupted one", async () => {
    for (const [error, fail] of failures) {
      const h = await idle();
      expect(await fail(h), error).toMatchObject({ ok: false, commandError: error });
      expect(h.controller.getSnapshot(), error).toMatchObject({
        status: "disconnected",
        protected: false,
        protectionRequested: false,
        trafficBlocked: false,
        error,
      });
    }
  });

  it("still presents it as interrupted until nothing is known to be blocked", async () => {
    const h = await idle();
    vi.spyOn(h.safety, "inspect").mockResolvedValue({
      ...h.safety.status,
      blockingScope: "unverified",
    });
    vi.spyOn(h.securityStorage, "write").mockRejectedValueOnce(new Error("QUOTA_BYTES"));
    expect(await h.controller.updateSecurityPreferences(false, true)).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "error",
      protectionRequested: false,
      blockingScope: "unverified",
      error: "storage_unavailable",
    });
  });

  it("still presents a requested protection as interrupted when it blocks nothing", async () => {
    const h = await idle();
    expect(await h.controller.updateSecurityPreferences(false, true)).toEqual({ ok: true });
    h.api.createError = new ApiError("subscription_required", 403);
    await h.controller.connect("frankfurt-01");
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "error",
      protectionRequested: true,
      trafficBlocked: false,
      error: "subscription_required",
    });
  });

  it("still presents the protection which was requested as interrupted", async () => {
    const h = await idle();
    h.api.createError = new ApiError("subscription_required", 403);
    await h.controller.connect("frankfurt-01");
    vi.spyOn(h.api, "deleteDevice").mockRejectedValueOnce(new NetworkError("network"));
    expect(await h.controller.deleteDevice("phone")).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protectionRequested: true,
      trafficBlocked: true,
      error: "network_error",
    });
  });
});
