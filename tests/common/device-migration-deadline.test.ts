// SPDX-License-Identifier: MPL-2.0

import { IndexedDbDeviceIdentityService } from "../../src/core/device/device-identity";
import { authenticatedState, createHarness, NOW } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(["storage", "open"] as const)("legacy device migration waiting for %s", (phase) => {
  it.each(["disconnect", "logout"] as const)(
    "G03 AP1 releases %s and ignores a late migration reply",
    async (stop) => {
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      await new Promise<void>((done) => setImmediate(done));
      vi.useFakeTimers();

      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      const get = async (key: string) => {
        // The first read identifies the device. Migration verifies it again
        // under the controller's mutation lock after confirming ownership.
        if (++reads === 2 && phase === "storage") await held;
        return { [key]: "legacy-a" };
      };
      vi.stubGlobal("browser", { storage: { local: { get } } });
      const db = { close: vi.fn(), transaction: vi.fn() };
      const request = { result: db, onsuccess: () => undefined };
      const open = vi.fn(() => request);
      vi.stubGlobal("indexedDB", { open });
      const identity = new IndexedDbDeviceIdentityService();
      h.identity.getLegacyDeviceId = identity.getLegacyDeviceId.bind(identity);
      h.identity.migrateLegacy = identity.migrateLegacy.bind(identity);
      h.api.devices.devices = [
        {
          deviceId: "legacy-a",
          name: "Original",
          kind: "browser_extension",
          profiles: [],
          createdAt: new Date(NOW).toISOString(),
        },
      ];

      const connect = h.controller.connect("frankfurt-01");
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(2);
      expect(open).toHaveBeenCalledTimes(phase === "open" ? 1 : 0);
      const completed = vi.fn();
      const stopping = h.controller[stop]().then(completed);
      await vi.advanceTimersByTimeAsync(60_000);
      expect.soft(completed).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
      expect.soft(h.storage.persisted.autoConnect).toBe(false);
      expect.soft(h.securityStorage.state?.protectionRequested).toBe(false);

      release();
      if (phase === "open") request.onsuccess();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([stopping, connect]);
      expect(open).toHaveBeenCalledTimes(phase === "open" ? 1 : 0);
      expect(db.close).toHaveBeenCalledTimes(phase === "open" ? 1 : 0);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(h.api.proofs).toHaveLength(0);
      expect(h.api.enrollCalls).toBe(0);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: stop === "logout" ? "logged_out" : "disconnected",
        protectionRequested: false,
        protected: false,
      });
    },
  );
});
