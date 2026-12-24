// SPDX-License-Identifier: MPL-2.0

import { ApiClient } from "../../src/core/api/client";
import type { DeviceList } from "../../src/core/api/types";
import { authenticatedState, createHarness } from "./helpers";

const ROW = {
  device_id: "earlier-device",
  name: "Chrome – Windows",
  kind: "browser_extension",
  created_at: "2026-01-01T00:00:00Z",
  profiles: [],
};

/** The list as the API client decodes it from the answer of the server. */
function decoded(...rows: unknown[]): Promise<DeviceList> {
  const client = new ApiClient(
    async () =>
      new Response(JSON.stringify({ limit: 5, devices: rows }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  return client.getDevices("token");
}

function earlierVersion(devices: DeviceList) {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.legacyDeviceId = ROW.device_id;
  h.api.devices = devices;
  return h;
}

describe("the device identity of an earlier version", () => {
  it("OK CONTRAT2 is kept when the row of its device cannot be displayed", async () => {
    const list = await decoded({ ...ROW, created_at: "unreadable" });
    expect(list).toMatchObject({ devices: [], omittedDeviceIds: [ROW.device_id] });

    const connecting = earlierVersion(list);
    await connecting.controller.initialize();
    expect(await connecting.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(connecting.api.enrollCalls).toBe(0);
    expect(connecting.api.proofs[0]?.deviceId).toBe(ROW.device_id);
    expect(connecting.identity.legacyDeviceId).toBeNull();

    const listing = earlierVersion(list);
    await listing.controller.initialize();
    expect(await listing.controller.refreshDevices()).toEqual({ ok: true });
    expect(listing.identity.deviceId).toBe(ROW.device_id);
  });

  it.each([
    ["the server no longer lists it", [], 1],
    ["only a row without an identifier is left out", [{ ...ROW, device_id: 7 }], 1],
    ["its row can be displayed", [ROW], 0],
  ])("follows the list when %s", async (_name, rows, enrollments) => {
    const h = earlierVersion(await decoded(...rows));
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(h.api.enrollCalls).toBe(enrollments);
  });
});
