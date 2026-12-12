// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../src/core/api/client";
import type { PendingProxyRevocation } from "../../src/core/storage/proxy-cleanup-storage";
import { AUTH, NOW, PROFILE, authenticatedState, createHarness } from "./helpers";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function cleanup(initial: PendingProxyRevocation[] = []) {
  let sessions = structuredClone(initial);
  return {
    async read() {
      return structuredClone(sessions);
    },
    async write(value: PendingProxyRevocation[]) {
      sessions = structuredClone(value);
    },
    get sessions() {
      return structuredClone(sessions);
    },
  };
}

const pending = (sessionId: string, userId = PROFILE.userId): PendingProxyRevocation => ({
  userId,
  sessionId,
  expiresAt: new Date(NOW + 600_000).toISOString(),
});
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("an explicit local stop takes priority over settings and permission changes", () => {
  it.each([
    ["disconnect", "permissions"],
    ["disconnect", "settings"],
    ["logout", "permissions"],
    ["logout", "settings"],
  ] as const)("finishes %s before re-evaluating %s", async (stop, change) => {
    const h = createHarness({ persisted: authenticatedState(), cleanupStorage: cleanup() });
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const started = deferred();
    const release = deferred();
    const delay = async () => {
      started.resolve();
      await release.promise;
    };
    if (change === "permissions") {
      const clear = h.alarms.clearAll.bind(h.alarms);
      vi.spyOn(h.alarms, "clearAll").mockImplementationOnce(async () => {
        await delay();
        await clear();
      });
    } else {
      const clear = h.storage.clearTransient.bind(h.storage);
      vi.spyOn(h.storage, "clearTransient").mockImplementationOnce(async () => {
        await delay();
        await clear();
      });
    }
    if (stop === "logout")
      vi.spyOn(h.api, "logout").mockRejectedValueOnce(new NetworkError("network"));
    const stopping = h.controller[stop]();
    await started.promise;
    const prefs = h.controller.getSnapshot().securityPreferences;
    const updating =
      change === "permissions"
        ? h.controller.handleProxyPermissionsChanged()
        : h.controller.updateSecurityPreferences(
            prefs.killSwitchEnabled,
            !prefs.webRtcProtectionEnabled,
          );
    await settle();
    release.resolve();
    expect(await stopping).toEqual({ ok: true });
    await updating;
    expect(h.api.proofs).toHaveLength(1);
    expect(h.storage.transient.proxySession).toBeNull();
    expect(h.storage.persisted.autoConnect).toBe(false);
    if (change === "settings")
      expect(h.securityStorage.state?.webRtcProtectionEnabled).toBe(!prefs.webRtcProtectionEnabled);
    const expected = {
      status: stop === "logout" ? "logged_out" : "disconnected",
      profile: stop === "logout" ? null : PROFILE,
      protected: false,
      protectionRequested: false,
    };
    expect(h.controller.getSnapshot()).toMatchObject(expected);
    if (stop === "logout") {
      expect(h.storage.persisted.auth).toBeNull();
      expect(h.controller.getSnapshot().logoutOutcome?.apiSession).toBe("unconfirmed");
    }
    const next = createHarness({
      persisted: h.storage.persisted,
      security: h.securityStorage.state!,
      transient: h.storage.transient,
    });
    await next.controller.initialize();
    await next.controller.startupConnectionSettled();
    expect(next.controller.getSnapshot()).toMatchObject(expected);
    expect(next.api.proofs).toHaveLength(0);
  });

  it("allows preference changes once only the remote logout is pending", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    const pending = deferred();
    const remote = vi.spyOn(h.api, "logout").mockReturnValueOnce(pending.promise);
    const stopping = h.controller.logout();
    await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());
    try {
      expect(await h.controller.updateSecurityPreferences(false, false)).toEqual({ ok: true });
      expect(h.securityStorage.state?.killSwitchEnabled).toBe(false);
    } finally {
      pending.resolve();
      await stopping;
    }
  });

  it("does not reconnect from a preference inspection superseded by a newer stop", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const started = deferred();
    const release = deferred();
    vi.spyOn(h.proxy, "isActiveConfiguration").mockResolvedValueOnce(false);
    const inspect = h.safety.inspect.bind(h.safety);
    vi.spyOn(h.safety, "inspect").mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return inspect();
    });
    const updating = h.controller.updateSecurityPreferences(false, false);
    await started.promise;
    const stopping = h.controller.disconnect();
    await settle();
    release.resolve();
    expect(await stopping).toEqual({ ok: true });
    await updating;
    expect(h.api.proofs).toHaveLength(1);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
    });
  });
});

describe("opportunistic disconnect cleanup after worker restart", () => {
  it("retries a durable failed revocation after restart without waiting for its response", async () => {
    const ledger = cleanup();
    const first = createHarness({ persisted: authenticatedState(), cleanupStorage: ledger });
    await first.controller.initialize();
    expect(await first.controller.connect("frankfurt-01")).toEqual({ ok: true });
    vi.spyOn(first.api, "revokeProxySession").mockRejectedValue(new NetworkError("network"));
    expect(await first.controller.disconnect()).toEqual({ ok: true });
    await settle();
    expect(ledger.sessions.map(({ sessionId }) => sessionId)).toEqual(["proxy-session-1"]);
    const restarted = createHarness({
      persisted: first.storage.persisted,
      security: first.securityStorage.state!,
      cleanupStorage: ledger,
    });
    await restarted.controller.initialize();
    const response = deferred();
    const revoke = vi
      .spyOn(restarted.api, "revokeProxySession")
      .mockImplementation(async () => response.promise);

    expect(await restarted.controller.disconnect()).toEqual({ ok: true });
    await settle();

    expect(revoke).toHaveBeenCalledExactlyOnceWith(AUTH.accessToken, "proxy-session-1");
    expect(restarted.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protected: false,
      trafficBlocked: false,
    });
    expect(ledger.sessions).toHaveLength(1);
    response.resolve();
    await vi.waitFor(() => expect(ledger.sessions).toEqual([]));
  });

  it("only revokes live entries owned by the current account", async () => {
    const ledger = cleanup([
      pending("current-account"),
      pending("other-account", "another-user"),
      { ...pending("expired"), expiresAt: new Date(NOW - 1).toISOString() },
    ]);
    const h = createHarness({ persisted: authenticatedState(), cleanupStorage: ledger });
    const revoke = vi.spyOn(h.api, "revokeProxySession");
    await h.controller.initialize();

    expect(await h.controller.disconnect()).toEqual({ ok: true });
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));

    expect(revoke).toHaveBeenCalledWith(AUTH.accessToken, "current-account");
    await vi.waitFor(() =>
      expect(ledger.sessions.map(({ sessionId }) => sessionId)).toEqual(["other-account"]),
    );
  });

  it("retains failed cleanup for the next disconnect and absorbs its rejection", async () => {
    const ledger = cleanup([pending("retry-later")]);
    const h = createHarness({ persisted: authenticatedState(), cleanupStorage: ledger });
    const revoke = vi
      .spyOn(h.api, "revokeProxySession")
      .mockRejectedValueOnce(new NetworkError("network"));
    await h.controller.initialize();

    expect(await h.controller.disconnect()).toEqual({ ok: true });
    await settle();
    expect(ledger.sessions.map(({ sessionId }) => sessionId)).toEqual(["retry-later"]);
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    await vi.waitFor(() => expect(ledger.sessions).toEqual([]));
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it("keeps logout waiting for an in-flight opportunistic revocation before confirming cleanup", async () => {
    const ledger = cleanup([pending("logout-waits")]);
    const h = createHarness({ persisted: authenticatedState(), cleanupStorage: ledger });
    const response = deferred();
    const revoke = vi
      .spyOn(h.api, "revokeProxySession")
      .mockImplementation(async () => response.promise);
    const logoutApi = vi.spyOn(h.api, "logout");
    await h.controller.initialize();
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    await settle();
    let completed = false;

    const loggingOut = h.controller.logout().then((result) => {
      completed = true;
      return result;
    });
    await settle();

    expect(completed).toBe(false);
    expect(logoutApi).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledTimes(1);
    response.resolve();
    expect(await loggingOut).toEqual({ ok: true });
    expect(logoutApi).toHaveBeenCalledExactlyOnceWith(AUTH.accessToken);
    expect(h.controller.getSnapshot().logoutOutcome).toEqual({
      apiSession: "confirmed",
      proxySessions: "confirmed",
    });
    expect(ledger.sessions).toEqual([]);
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});
