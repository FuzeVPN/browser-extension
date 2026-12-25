// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../src/core/api/client";
import { AppController } from "../../src/core/background/state-machine";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { authenticatedState, createHarness, NOW, PROFILE } from "./helpers";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

const CURRENT = {
  deviceId: "current-A",
  name: "Browser A",
  kind: "browser_extension",
  profiles: [],
  createdAt: "2026-08-26T12:00:00Z",
};

async function withListedDevice() {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = CURRENT.deviceId;
  h.api.devices = { limit: 2, devices: [CURRENT] };
  await h.controller.initialize();
  expect(await h.controller.refreshDevices()).toEqual({ ok: true });
  return h;
}

describe("device operations across account and connection changes", () => {
  it("discards the previous device list and late reads when the profile owner changes", async () => {
    const h = await withListedDevice();
    const entered = deferred<undefined>();
    const delayed = deferred<typeof h.api.devices>();
    vi.spyOn(h.api, "getDevices").mockImplementationOnce(() => {
      entered.resolve(undefined);
      return delayed.promise;
    });
    const refreshing = h.controller.refreshDevices();
    await entered.promise;
    h.api.profile = { ...PROFILE, userId: "account-b", email: "b@example.invalid" };
    h.api.devices = { limit: 5, devices: [] };
    expect(await h.controller.refreshAccount()).toEqual({ ok: true });
    const cleared = {
      profile: { userId: "account-b" },
      devices: [],
      currentDeviceId: null,
      deviceLimit: null,
    };
    expect(h.controller.getSnapshot()).toMatchObject(cleared);
    delayed.resolve({ limit: 3, devices: [{ ...CURRENT, name: "Device A, delayed" }] });
    expect(await refreshing).toEqual({ ok: false, superseded: true });
    expect(h.controller.getSnapshot()).toMatchObject(cleared);
    expect(await h.controller.refreshDevices()).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ ...cleared, deviceLimit: 5 });
    expect(h.identity.deviceId).toBe(CURRENT.deviceId);
  });

  it("drops a deletion waiting for identity during a profile correction and reversal", async () => {
    const h = await withListedDevice();
    const entered = deferred<undefined>();
    const delayed = deferred<string>();
    vi.spyOn(h.identity, "getDeviceId").mockImplementationOnce(() => {
      entered.resolve(undefined);
      return delayed.promise;
    });
    const deleting = h.controller.deleteDevice(CURRENT.deviceId);
    await entered.promise;
    h.api.profile = { ...PROFILE, userId: "account-b" };
    expect(await h.controller.refreshAccount()).toEqual({ ok: true });
    h.api.profile = PROFILE;
    expect(await h.controller.refreshAccount()).toEqual({ ok: true });
    delayed.resolve(CURRENT.deviceId);
    expect(await deleting).toEqual({ ok: false, superseded: true });
    expect(h.api.deletedDevices).toEqual([]);
    expect(h.identity.deviceId).toBe(CURRENT.deviceId);
  });

  it.each(["refresh", "repeat", "restart", "replaced"])(
    "keeps a confirmed deletion removed while local cleanup is retried (%s)",
    async (action) => {
      const h = await withListedDevice();
      const entered = deferred<undefined>();
      const refusal = deferred<undefined>();
      vi.spyOn(h.identity, "clear").mockImplementationOnce(async () => {
        entered.resolve(undefined);
        await refusal.promise;
        throw new Error("device_identity_storage_unavailable");
      });
      const deleting = h.controller.deleteDevice(CURRENT.deviceId);
      await entered.promise;
      const removed = { devices: [], currentDeviceId: null, protectionRequested: false };
      expect(h.controller.getSnapshot()).toMatchObject(removed);
      refusal.resolve(undefined);
      expect(await deleting).toEqual({ ok: false, commandError: "storage_unavailable" });
      expect(h.controller.getSnapshot()).toMatchObject(removed);
      expect(h.identity.deviceId).toBe(CURRENT.deviceId);
      expect(h.storage.persisted.pendingDeviceCleanup).toBe(CURRENT.deviceId);
      if (action === "replaced") h.identity.deviceId = "replacement";
      const next =
        action === "restart"
          ? new AppController({
              api: h.api,
              storage: h.storage,
              identity: h.identity,
              proxy: h.proxy,
              alarms: h.alarms,
              safety: h.safety,
              securityStorage: h.securityStorage,
              now: () => NOW,
              onStateChanged: (snapshot) => h.snapshots.push(snapshot),
            })
          : h.controller;
      await next.initialize();
      expect(next.getSnapshot()).toMatchObject(removed);
      const retry =
        action === "repeat"
          ? await next.deleteDevice(CURRENT.deviceId)
          : await next.refreshDevices();
      expect(retry).toEqual({ ok: true });
      expect(h.api.deletedDevices).toEqual([CURRENT.deviceId]);
      const currentDeviceId = action === "replaced" ? "replacement" : null;
      expect(h.identity.deviceId).toBe(currentDeviceId);
      expect(h.storage.persisted.pendingDeviceCleanup).toBeUndefined();
      expect(next.getSnapshot()).toMatchObject({ ...removed, currentDeviceId, error: null });
      expect(h.api.enrollCalls).toBe(0);
    },
  );

  it.each(["a deletion", "a reset"])(
    "carries out %s of this device after a start-up which another extension refused",
    async (command) => {
      const h = createHarness({
        persisted: authenticatedState(),
        security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
      });
      h.identity.deviceId = CURRENT.deviceId;
      h.api.devices = { limit: 2, devices: [CURRENT] };
      h.proxy.level = "controlled_by_other_extensions";
      await h.controller.initialize();
      expect(h.controller.getSnapshot().error).toBe("proxy_controlled_by_extension");
      // The browser reports each setting which the stop gives back.
      const clear = h.proxy.clear.bind(h.proxy);
      vi.spyOn(h.proxy, "clear").mockImplementation(async () => {
        await clear();
        void h.controller.handlePrivacyChange().catch(() => undefined);
      });
      const result =
        command === "a reset"
          ? await h.controller.resetDeviceIdentity()
          : await h.controller.deleteDevice(CURRENT.deviceId);
      expect(result).toEqual({ ok: true });
      expect(h.api.deletedDevices).toEqual(command === "a reset" ? [] : [CURRENT.deviceId]);
      expect(h.identity.deviceId).toBeNull();
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "disconnected",
        protectionRequested: false,
        trafficBlocked: false,
        currentDeviceId: null,
      });
    },
  );

  it.each(["a deletion", "a reset"])(
    "gives %s of this device up for a connection asked for meanwhile",
    async (command) => {
      const h = createHarness({
        persisted: authenticatedState(),
        security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
      });
      h.identity.deviceId = CURRENT.deviceId;
      h.api.devices = { limit: 2, devices: [CURRENT] };
      h.proxy.level = "controlled_by_other_extensions";
      await h.controller.initialize();
      const released = deferred<undefined>();
      const release = h.safety.release.bind(h.safety);
      const releasing = vi.spyOn(h.safety, "release").mockImplementationOnce(async () => {
        await released.promise;
        await release();
      });
      const running =
        command === "a reset"
          ? h.controller.resetDeviceIdentity()
          : h.controller.deleteDevice(CURRENT.deviceId);
      await vi.waitFor(() => expect(releasing).toHaveBeenCalled());
      h.proxy.level = "controllable_by_this_extension";
      const connecting = h.controller.connect("frankfurt-01");
      released.resolve(undefined);
      expect(await running).toEqual({ ok: false, superseded: true });
      expect(await connecting).toEqual({ ok: true });
      expect(h.api.deletedDevices).toEqual([]);
      expect(h.identity.deviceId).toBe(CURRENT.deviceId);
      expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    },
  );

  it.each(["a sign-out", "a refusal of the account"])(
    "leaves %s received during its own stop to end, before a reset of this device",
    async (received) => {
      const h = await withListedDevice();
      await h.controller.connect("frankfurt-01");
      const released = deferred<undefined>();
      const release = h.safety.release.bind(h.safety);
      const releasing = vi.spyOn(h.safety, "release").mockImplementationOnce(async () => {
        await released.promise;
        await release();
      });
      const reset = h.controller.resetDeviceIdentity();
      await vi.waitFor(() => expect(releasing).toHaveBeenCalled());
      let other: Promise<unknown>;
      if (received === "a sign-out") other = h.controller.logout();
      else {
        vi.spyOn(h.api, "getProfile").mockRejectedValue(new ApiError("unauthorized", 401));
        other = h.controller.refreshAccount();
      }
      for (let turn = 0; turn < 20; turn++) await new Promise((done) => setTimeout(done));
      released.resolve(undefined);

      expect(await reset).toEqual({ ok: false, superseded: true });
      await other;
      await vi.waitFor(() =>
        expect(h.controller.getSnapshot()).toMatchObject({ status: "logged_out", profile: null }),
      );
      expect(h.storage.persisted.auth).toBeNull();
      expect(h.identity.deviceId).toBe(CURRENT.deviceId);
    },
  );

  it("does not apply pending browser cleanup to a corrected profile", async () => {
    const h = await withListedDevice();
    vi.spyOn(h.identity, "clear").mockRejectedValueOnce(new Error("storage"));
    expect(await h.controller.deleteDevice(CURRENT.deviceId)).toMatchObject({
      commandError: "storage_unavailable",
    });
    h.api.profile = { ...PROFILE, userId: "account-b" };
    h.identity.deviceIds.set("account-b", CURRENT.deviceId);
    expect(await h.controller.refreshAccount()).toEqual({ ok: true });
    expect(await h.controller.refreshDevices()).toEqual({ ok: true });
    expect(h.storage.persisted.pendingDeviceCleanup).toBeUndefined();
    expect(h.identity.clear).toHaveBeenCalledOnce();
    expect(await h.identity.getDeviceId("account-b")).toBe(CURRENT.deviceId);
  });

  it("does not restore the logged-out account after a delayed cleanup write", async () => {
    const h = await withListedDevice();
    vi.spyOn(h.identity, "clear").mockRejectedValueOnce(new Error("storage"));
    await h.controller.deleteDevice(CURRENT.deviceId);
    const entered = deferred<undefined>();
    const release = deferred<undefined>();
    const save = h.storage.writePersisted.bind(h.storage);
    vi.spyOn(h.storage, "writePersisted").mockImplementationOnce(async (record) => {
      entered.resolve(undefined);
      await release.promise;
      await save(record);
    });
    const refresh = h.controller.refreshDevices();
    await entered.promise;
    const logout = h.controller.logout();
    await vi.waitFor(() => expect(h.controller.getSnapshot().status).toBe("disconnecting"));
    release.resolve(undefined);
    expect(await logout).toEqual({ ok: true });
    await expect(refresh).resolves.toEqual({ ok: false, superseded: true });
    expect(h.storage.persisted.auth).toBeNull();
    expect(h.controller.getSnapshot().profile).toBeNull();
    expect(h.api.deletedDevices).toEqual([CURRENT.deviceId]);
  });

  it("does not restore a stale identity after its explicit reset completes", async () => {
    const harness = createHarness({ persisted: authenticatedState() });
    harness.identity.deviceId = "old-device";
    await harness.controller.initialize();
    const clearEntered = deferred<undefined>();
    const finishClear = deferred<undefined>();
    const finishReadingIdentity = deferred<undefined>();
    const identityRead = deferred<undefined>();
    const clearIdentity = harness.identity.clear.bind(harness.identity);
    harness.identity.clear = async (userId) => {
      clearEntered.resolve(undefined);
      await finishClear.promise;
      await clearIdentity(userId);
    };
    harness.identity.getDeviceId = async (userId) => {
      const oldIdentity = harness.identity.deviceIds.get(userId) ?? null;
      identityRead.resolve(undefined);
      await finishReadingIdentity.promise;
      return oldIdentity;
    };

    const reset = harness.controller.resetDeviceIdentity();
    await clearEntered.promise;
    const refresh = harness.controller.refreshDevices();
    await identityRead.promise;
    finishClear.resolve(undefined);
    await reset;
    expect(harness.controller.getSnapshot().currentDeviceId).toBeNull();
    finishReadingIdentity.resolve(undefined);
    await refresh;

    expect(harness.identity.deviceId).toBeNull();
    expect(harness.controller.getSnapshot().currentDeviceId).toBeNull();
    expect(harness.controller.getSnapshot().status).toBe("disconnected");
    expect(harness.controller.getSnapshot().profile?.userId).toBe(PROFILE.userId);
  });

  it("ignores an old deletion failure after login to a new account", async () => {
    const harness = createHarness({ persisted: authenticatedState() });
    await harness.controller.initialize();
    const deletion = deferred<undefined>();
    const entered = deferred<undefined>();
    harness.api.deleteDevice = async () => {
      entered.resolve(undefined);
      return deletion.promise;
    };
    const pending = harness.controller.deleteDevice("another-device");
    await entered.promise;
    harness.api.profile = { ...PROFILE, email: "new-account@example.com" };
    await harness.controller.login("new-account@example.com", "test-only");
    deletion.reject(new ApiError("unauthorized", 401));
    await pending;
    expect(harness.controller.getSnapshot().profile?.email).toBe("new-account@example.com");
    expect(harness.storage.persisted.profile?.email).toBe("new-account@example.com");
    expect(harness.controller.getSnapshot().error).toBeNull();
  });

  it("ignores an old post-deletion list failure after login to a new account", async () => {
    const harness = createHarness({ persisted: authenticatedState() });
    await harness.controller.initialize();
    const listing = deferred<Awaited<ReturnType<typeof harness.api.getDevices>>>();
    const entered = deferred<undefined>();
    harness.api.getDevices = async () => {
      entered.resolve(undefined);
      return listing.promise;
    };
    const pending = harness.controller.deleteDevice("another-device");
    await entered.promise;
    harness.api.profile = { ...PROFILE, email: "new-account@example.com" };
    await harness.controller.login("new-account@example.com", "test-only");
    listing.reject(new ApiError("unauthorized", 401));
    await pending;
    expect(harness.controller.getSnapshot().profile?.email).toBe("new-account@example.com");
    expect(harness.controller.getSnapshot().error).toBeNull();
  });

  it("removes a confirmed remote deletion before a slow refresh and keeps it removed on refresh failure", async () => {
    const harness = createHarness({ persisted: authenticatedState() });
    harness.identity.deviceId = "current-device";
    const current = {
      deviceId: "current-device",
      name: "Current browser",
      kind: "browser_extension" as const,
      createdAt: "2026-08-26T12:00:00Z",
      profiles: [],
    };
    const remote = { ...current, deviceId: "remote-device", name: "Other browser" };
    harness.api.devices.devices = [current, remote];
    await harness.controller.connect("frankfurt-01");
    await harness.controller.refreshDevices();
    const sessionId = harness.proxy.active?.id;
    const listing = deferred<Awaited<ReturnType<typeof harness.api.getDevices>>>();
    const entered = deferred<undefined>();
    harness.api.getDevices = async () => {
      entered.resolve(undefined);
      return listing.promise;
    };

    const pending = harness.controller.deleteDevice(remote.deviceId);
    await entered.promise;
    expect(harness.api.deletedDevices).toEqual([remote.deviceId]);
    expect(harness.controller.getSnapshot().devices).toEqual([current]);
    expect(harness.controller.getSnapshot().currentDeviceId).toBe(current.deviceId);
    listing.reject(new NetworkError("timeout"));

    await expect(pending).resolves.toEqual({ ok: false, commandError: "request_timeout" });
    expect(harness.controller.getSnapshot().devices).toEqual([current]);
    expect(harness.controller.getSnapshot().error).toBe("request_timeout");
    expect(harness.controller.getSnapshot().protected).toBe(true);
    expect(harness.proxy.active?.id).toBe(sessionId);
    expect(harness.identity.deviceId).toBe(current.deviceId);
    expect(harness.identity.clearCalls).toBe(0);
  });

  it.each(["different-account", "same-account"])(
    "does not filter a newer %s list when an old successful deletion finishes",
    async (account) => {
      const harness = createHarness({ persisted: authenticatedState() });
      await harness.controller.initialize();
      const deletion = deferred<undefined>();
      const entered = deferred<undefined>();
      harness.api.deleteDevice = async () => {
        entered.resolve(undefined);
        return deletion.promise;
      };
      const pending = harness.controller.deleteDevice("remote-device");
      await entered.promise;
      harness.api.profile = {
        ...PROFILE,
        userId: account === "same-account" ? PROFILE.userId : "new-account",
        email: "new-session@example.com",
      };
      await harness.controller.login("new-session@example.com", "test-only");
      const refreshed = {
        deviceId: "remote-device",
        name: "New session's device list",
        kind: "browser_extension" as const,
        createdAt: "2026-08-26T12:00:00Z",
        profiles: [],
      };
      harness.api.devices.devices = [refreshed];
      await harness.controller.refreshDevices();
      deletion.resolve(undefined);

      await expect(pending).resolves.toEqual({ ok: false, superseded: true });
      expect(harness.controller.getSnapshot().devices).toEqual([refreshed]);
      expect(harness.controller.getSnapshot().error).toBeNull();
      expect(harness.identity.clearCalls).toBe(0);
    },
  );

  it("does not erase a new identity after an old current-device deletion completes", async () => {
    const harness = createHarness({ persisted: authenticatedState() });
    harness.identity.deviceId = "old-device";
    await harness.controller.initialize();
    const deletion = deferred<undefined>();
    const entered = deferred<undefined>();
    harness.api.deleteDevice = async () => {
      entered.resolve(undefined);
      return deletion.promise;
    };
    const pending = harness.controller.deleteDevice("old-device").catch(() => undefined);
    await entered.promise;
    harness.api.profile = { ...PROFILE, email: "new-account@example.com" };
    await harness.controller.login("new-account@example.com", "test-only");
    harness.identity.deviceId = "new-device";
    deletion.resolve(undefined);
    await pending;
    expect(harness.identity.deviceId).toBe("new-device");
    expect(harness.identity.clearCalls).toBe(0);
    expect(harness.controller.getSnapshot().profile?.email).toBe("new-account@example.com");
  });

  it("does not cancel a connection when deleting another device", async () => {
    const harness = createHarness({ persisted: authenticatedState() });
    await harness.controller.initialize();
    const session = deferred<undefined>();
    harness.api.createWait = session.promise;
    const connecting = harness.controller.connect("frankfurt-01");
    await vi.waitFor(() => expect(harness.api.proofs).toHaveLength(1));
    await harness.controller.deleteDevice("another-device");
    session.resolve(undefined);
    await connecting;
    expect(harness.controller.getSnapshot().protected).toBe(true);
    expect(harness.controller.getSnapshot().activeLocationId).toBe("frankfurt-01");
  });

  it("retains verified protection when deleting another device fails", async () => {
    const harness = createHarness({ persisted: authenticatedState() });
    await harness.controller.initialize();
    await harness.controller.connect("frankfurt-01");
    const sessionId = harness.proxy.active?.id;
    harness.api.deleteDevice = async () => {
      throw new NetworkError("network");
    };
    await harness.controller.deleteDevice("another-device");
    expect(harness.controller.getSnapshot().protected).toBe(true);
    expect(harness.controller.getSnapshot().error).toBe("network_error");
    expect(harness.proxy.active?.id).toBe(sessionId);
    expect(harness.controller.getSnapshot().trafficBlocked).toBe(false);
  });
});
