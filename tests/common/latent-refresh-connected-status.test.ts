// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { authenticatedState, createHarness, NOW } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const ACCOUNT_READS = [
  [
    "refreshAccount",
    (h: Harness) => vi.spyOn(h.api, "getProfile"),
    (h: Harness) => h.controller.refreshAccount(),
  ],
  [
    "refreshDevices",
    (h: Harness) => vi.spyOn(h.api, "getDevices"),
    (h: Harness) => h.controller.refreshDevices(),
  ],
] as const;

async function connected() {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  expect(h.controller.getSnapshot()).toMatchObject({
    status: "connected",
    protected: true,
    error: null,
  });
  return h;
}

describe("the status of a startup connection across a failed account read", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(ACCOUNT_READS)(
    "keeps connecting when %s fails before the restart attempt schedules its retry",
    async (_name, request, read) => {
      const h = createHarness({
        persisted: authenticatedState({ autoConnect: true }),
        security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
      });
      const unavailable = new ApiError("server_error", 503);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const profile = vi.spyOn(h.api, "getProfile").mockImplementationOnce(async () => {
        await pending;
        throw unavailable;
      });
      await h.controller.initialize();
      await vi.waitFor(() => expect(profile).toHaveBeenCalledOnce());
      const from = h.snapshots.length;
      try {
        request(h).mockRejectedValueOnce(unavailable);
        expect(await read(h)).toEqual({ ok: false, commandError: "proxy_unavailable" });
        expect(h.controller.getSnapshot()).toMatchObject({
          status: "connecting",
          protectionRequested: true,
          protected: false,
          trafficBlocked: true,
          nextRetryAt: null,
        });
        expect(h.alarms.reconnectAt).toBeNull();
      } finally {
        release();
        await h.controller.startupConnectionSettled();
      }

      expect(h.alarms.reconnectAt).toBe(NOW + 30_000);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "blocked",
        error: "proxy_unavailable",
        protected: false,
        trafficBlocked: true,
        nextRetryAt: h.alarms.reconnectAt,
      });
      expect(h.snapshots.slice(from)).not.toContainEqual(
        expect.objectContaining({ status: "blocked", nextRetryAt: null }),
      );
    },
  );
});

describe("the status of a live connection across a failed account read", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(ACCOUNT_READS)(
    "is connected again once %s succeeds after a 503",
    async (_name, request, read) => {
      const h = await connected();
      const session = h.proxy.active!;

      request(h).mockRejectedValueOnce(new ApiError("server_error", 503));
      expect(await read(h)).toEqual({ ok: false, commandError: "proxy_unavailable" });
      // The account read failed; the VPN session itself is untouched.
      expect(h.proxy.active).toEqual(session);
      expect(h.storage.transient.proxySession).toEqual(session);
      expect(await h.controller.getActiveSession()).toEqual(session);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: true,
        activeLocationId: "frankfurt-01",
        error: "proxy_unavailable",
      });

      expect(await read(h)).toEqual({ ok: true });
      expect(h.proxy.active).toEqual(session);
      expect(h.controller.getSnapshot()).toMatchObject({ protected: true, error: null });
      expect(h.controller.getSnapshot().status).toBe("connected");
    },
  );
});
