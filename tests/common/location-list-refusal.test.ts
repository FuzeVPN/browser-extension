// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import { ALARM_RECONNECT } from "../../src/core/shared/config";
import { AUTH, authenticatedState, createHarness, PROFILE, UNAUTHORIZED } from "./helpers";

async function signedIn() {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  expect(await h.controller.refreshAccount()).toEqual({ ok: true });
  const locations = vi.spyOn(h.api, "getLocations");
  return { ...h, locations };
}

afterEach(() => vi.restoreAllMocks());

describe("a 401 answered to the list of locations, which is asked for without a credential", () => {
  it("OK CONTRAT1 keeps the account and the connection in use", async () => {
    const h = await signedIn();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    h.locations.mockRejectedValue(new ApiError("server_error", 401));
    expect(await h.controller.refreshLocations()).toMatchObject({ ok: false });
    expect(h.storage.persisted.auth).toEqual(AUTH);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      profile: PROFILE,
      locationsError: "proxy_unavailable",
    });
    // The list already read remains usable.
    expect(h.controller.getSnapshot().locations).toHaveLength(2);
  });

  it("tries the connection again by itself, like after any failure of the service", async () => {
    const h = await signedIn();
    h.locations.mockRejectedValue(new ApiError("unauthorized", 401));
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    expect(h.storage.persisted.auth).toEqual(AUTH);
    const { nextRetryAt, trafficBlocked } = h.controller.getSnapshot();
    expect(trafficBlocked).toBe(true);
    expect(nextRetryAt).not.toBeNull();
    expect(h.alarms.reconnectAt).toBe(nextRetryAt);

    h.locations.mockRestore();
    h.setNow(nextRetryAt! + 1);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });

  it("still closes an account whose own requests are refused", async () => {
    const h = await signedIn();
    vi.spyOn(h.api, "getProfile").mockRejectedValue(UNAUTHORIZED);
    await h.controller.refreshAccount();
    expect(h.storage.persisted.auth).toBeNull();
    expect(h.controller.getSnapshot()).toMatchObject({ profile: null, error: "unauthorized" });
  });

  it.each(["refreshAccount", "connect"] as const)(
    "closes a refused account although its list of locations was refused first (%s)",
    async (command) => {
      const h = await signedIn();
      h.locations.mockRejectedValue(new ApiError("unauthorized", 401));
      const late = () =>
        new Promise<never>((_, reject) => setTimeout(() => reject(UNAUTHORIZED), 20));
      vi.spyOn(h.api, "getProfile").mockImplementation(late);
      vi.spyOn(h.api, "getSubscription").mockImplementation(late);
      expect(
        await (command === "connect"
          ? h.controller.connect("frankfurt-01")
          : h.controller.refreshAccount()),
      ).toEqual({ ok: false, commandError: "unauthorized" });
      expect(h.storage.persisted.auth).toBeNull();
      expect(h.controller.getSnapshot()).toMatchObject({ profile: null, error: "unauthorized" });
    },
  );
});
