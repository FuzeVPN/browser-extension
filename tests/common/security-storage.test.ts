// SPDX-License-Identifier: MPL-2.0

import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import {
  ExtensionSecurityStorage,
  SECURITY_STORAGE_KEY,
  STOP_ORDER_KEY,
} from "../../src/core/storage/security-storage";
import { ExtensionStorageService } from "../../src/core/storage/storage";

describe("independent security preferences", () => {
  let local: Record<string, unknown> = {};
  let rejectWrite = false;
  let ignoreWrite = false;

  beforeEach(() => {
    local = {};
    rejectWrite = false;
    ignoreWrite = false;
    vi.stubGlobal("browser", {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: structuredClone(local[key]) }),
          set: async (data: Record<string, unknown>) => {
            if (rejectWrite) throw new Error("storage unavailable");
            if (!ignoreWrite) Object.assign(local, structuredClone(data));
          },
          remove: async (key: string) => {
            Reflect.deleteProperty(local, key);
          },
        },
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("enables both preferences by default and migrates existing reconnect intent once", async () => {
    const storage = new ExtensionSecurityStorage();
    await expect(storage.read(true, "paris")).resolves.toEqual({
      ...DEFAULT_SECURITY_STATE,
      protectionRequested: true,
      selectedLocationId: "paris",
    });
    await expect(storage.read(false, "frankfurt")).resolves.toEqual({
      ...DEFAULT_SECURITY_STATE,
      protectionRequested: true,
      selectedLocationId: "paris",
    });
  });

  it("keeps new installations unarmed", async () => {
    await expect(new ExtensionSecurityStorage().read(false, null)).resolves.toEqual(
      DEFAULT_SECURITY_STATE,
    );
  });

  it.each([200, 201, 256, 257])(
    "restores a %i-character location ID consistently",
    async (length) => {
      const id = "x".repeat(length);
      const expected = length <= 256 ? id : null;
      local.fuzevpnState = { selectedLocationId: id };
      local[SECURITY_STORAGE_KEY] = {
        ...DEFAULT_SECURITY_STATE,
        selectedLocationId: id,
        capacityBlockedLocationId: id,
      };
      await expect(new ExtensionStorageService().readPersisted()).resolves.toMatchObject({
        selectedLocationId: expected,
      });
      await expect(new ExtensionSecurityStorage().read(false, null)).resolves.toMatchObject({
        selectedLocationId: expected,
        capacityBlockedLocationId: expected,
      });
    },
  );

  it("verifies the temporary guard marker before trusting a disconnected transaction", async () => {
    const storage = new ExtensionSecurityStorage();
    ignoreWrite = true;
    await expect(storage.writeTemporaryGuard(true)).rejects.toThrow("security_storage_failed");
    ignoreWrite = false;
    await storage.writeTemporaryGuard(true);
    expect(await storage.readTemporaryGuard()).toBe(true);
    await storage.writeTemporaryGuard(false);
    expect(await storage.readTemporaryGuard()).toBe(false);
  });

  it("keeps explicit preferences and intent when account storage is cleared", async () => {
    const state = {
      ...DEFAULT_SECURITY_STATE,
      killSwitchEnabled: false,
      webRtcProtectionEnabled: false,
      protectionRequested: true,
      reconnectAttempts: 4,
      nextRetryAt: 1_800_000_000_000,
      retryNotBefore: 1_800_000_000_000,
      retrySuspended: true,
      proxyCreationUncertain: true,
      proxyCleanupUncertain: true,
      selectedLocationId: "frankfurt",
      capacityBlockedLocationId: "frankfurt",
    };
    const storage = new ExtensionSecurityStorage();
    await storage.write(state);
    local.fuzevpnState = { auth: { accessToken: "must-not-be-in-security-state" } };
    await new ExtensionStorageService().clearPersisted();
    await expect(storage.read(false, null)).resolves.toEqual(state);
    expect(local.fuzevpnState).toBeUndefined();
    expect(JSON.stringify(local[SECURITY_STORAGE_KEY])).not.toContain("accessToken");
  });

  it("sanitizes preferences and retry metadata without importing account fields", async () => {
    local[SECURITY_STORAGE_KEY] = {
      killSwitchEnabled: "false",
      webRtcProtectionEnabled: null,
      protectionRequested: true,
      reconnectAttempts: -1,
      nextRetryAt: Infinity,
      retryNotBefore: -1,
      retrySuspended: "true",
      proxyCreationUncertain: "true",
      proxyCleanupUncertain: "true",
      selectedLocationId: 42,
      accessToken: "secret",
    };
    await expect(new ExtensionSecurityStorage().read(false, null)).resolves.toEqual({
      ...DEFAULT_SECURITY_STATE,
      protectionRequested: true,
    });
  });

  it.each([
    [2, { withdrawnExclusions: 2 }],
    [0, {}],
    [1.5, {}],
    ["2", {}],
  ])("keeps the change which a stop withdrew by its revision: %j", async (revision, kept) => {
    local[SECURITY_STORAGE_KEY] = { ...DEFAULT_SECURITY_STATE, withdrawnExclusions: revision };
    await expect(new ExtensionSecurityStorage().read(false, null)).resolves.toEqual({
      ...DEFAULT_SECURITY_STATE,
      ...kept,
    });
  });

  it.each(["", "x".repeat(257), 42, { id: "full-server" }])(
    "does not restore malformed capacity blocks: %j",
    async (capacityBlockedLocationId) => {
      local[SECURITY_STORAGE_KEY] = { ...DEFAULT_SECURITY_STATE, capacityBlockedLocationId };
      const actual = await new ExtensionSecurityStorage().read(false, null);
      expect(actual.capacityBlockedLocationId).toBeNull();
    },
  );

  it.each([null, [], "corrupt", {}, { protectionRequested: "false" }])(
    "rejects unknown persisted intent instead of disarming protection: %j",
    async (value) => {
      local[SECURITY_STORAGE_KEY] = value;
      await expect(new ExtensionSecurityStorage().read(true, "paris")).rejects.toThrow(
        "security_storage_failed",
      );
    },
  );

  it("does not report a migrated intent until storage confirms it", async () => {
    rejectWrite = true;
    await expect(new ExtensionSecurityStorage().read(true, "paris")).rejects.toThrow(
      "storage unavailable",
    );
  });

  it("rejects an acknowledged write that Firefox does not retain", async () => {
    ignoreWrite = true;
    await expect(new ExtensionSecurityStorage().write(DEFAULT_SECURITY_STATE)).rejects.toThrow(
      "security_storage_failed",
    );
  });

  it("does not mistake a partial write for successful persistence", async () => {
    local[SECURITY_STORAGE_KEY] = { protectionRequested: false };
    ignoreWrite = true;
    await expect(new ExtensionSecurityStorage().write(DEFAULT_SECURITY_STATE)).rejects.toThrow(
      "security_storage_failed",
    );
  });

  it("keeps a stop which was asked for apart from the preferences, until it has ended", async () => {
    const storage = new ExtensionSecurityStorage();
    await storage.write({ ...DEFAULT_SECURITY_STATE, protectionRequested: true });
    const preferences = structuredClone(local[SECURITY_STORAGE_KEY]);
    expect(await storage.readStopOrder()).toBeNull();
    for (const order of ["disconnect", "logout"] as const) {
      await storage.writeStopOrder(order);
      expect(await new ExtensionSecurityStorage().readStopOrder()).toBe(order);
    }
    expect(local[SECURITY_STORAGE_KEY]).toEqual(preferences);
    await storage.writeStopOrder(null);
    expect(local).not.toHaveProperty(STOP_ORDER_KEY);
    local[STOP_ORDER_KEY] = "unknown";
    expect(await storage.readStopOrder()).toBeNull();
  });

  it("does not take a stop for withdrawn while storage still holds it", async () => {
    const storage = new ExtensionSecurityStorage();
    await storage.writeStopOrder("disconnect");
    vi.spyOn(browser.storage.local, "remove").mockResolvedValue(undefined);
    await expect(storage.writeStopOrder(null)).rejects.toThrow("security_storage_failed");
  });
});
