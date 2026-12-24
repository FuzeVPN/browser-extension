// SPDX-License-Identifier: MPL-2.0

import {
  emptySiteExclusionRecord,
  type SiteExclusionRecord,
  type SiteExclusionStorage,
} from "../../src/core/storage/site-exclusion-storage";
import { NetworkError } from "../../src/core/api/client";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { authenticatedState, createHarness, proxySession } from "./helpers";

const entry = { domain: "example.com", includeSubdomains: true };

class Policies implements SiteExclusionStorage {
  record: SiteExclusionRecord = emptySiteExclusionRecord();
  rejectCommit = false;

  async read() {
    return structuredClone(this.record);
  }

  async write(record: SiteExclusionRecord) {
    if (this.rejectCommit && !record.pending) throw new Error("exclusion commit unavailable");
    this.record = structuredClone(record);
  }
}

describe("the blocked status once its traffic guard is released", () => {
  it("returns to disconnected after a failed exclusion change is retried successfully", async () => {
    const policies = new Policies();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
    await h.controller.initialize();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
      trafficBlocked: false,
    });

    // Without a connection, an exclusion change which cannot commit keeps traffic guarded.
    policies.rejectCommit = true;
    await expect(
      h.controller.updateSiteExclusions(policies.record.saved.revision, true, [entry]),
    ).rejects.toThrow("exclusion commit unavailable");
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protectionRequested: false,
      trafficBlocked: true,
      siteExclusions: { pending: true, error: true },
    });

    // The retry commits the policy and releases that guard: nothing blocks any more.
    policies.rejectCommit = false;
    await h.controller.retrySiteExclusions();
    expect(h.safety.status.trafficBlocked).toBe(false);
    expect(h.controller.getSnapshot()).toMatchObject({
      protectionRequested: false,
      trafficBlocked: false,
      siteExclusions: { pending: false, error: false },
    });
    expect(h.controller.getSnapshot().status).toBe("disconnected");
  });
});

describe("an event received while a connection failure is being recorded", () => {
  type Harness = ReturnType<typeof createHarness>;

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  /** The node refuses the credentials; the failure is held while it stores its suspension. */
  async function recordingFailure(
    fail = (h: Harness) => h.controller.handleProxyAuthenticationFailure(h.proxy.active!),
  ) {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const recording = deferred();
    const held = deferred();
    const write = h.securityStorage.write.bind(h.securityStorage);
    vi.spyOn(h.securityStorage, "write").mockImplementation(async (state, commit) => {
      if (state.retrySuspended) {
        recording.resolve();
        await held.promise;
      }
      return write(state, commit);
    });
    const failing = fail(h);
    await recording.promise;
    return { h, failing, release: held.resolve };
  }

  async function turn() {
    await new Promise<void>((done) => setImmediate(done));
  }

  afterEach(() => vi.restoreAllMocks());

  it("OK CONC5 a permission event keeps the refusal and the block which it announces", async () => {
    const { h, failing, release } = await recordingFailure();
    const changed = h.controller.handleProxyPermissionsChanged();
    await turn();
    release();
    await Promise.all([failing, changed]);

    expect(await h.safety.inspect()).toMatchObject({ trafficBlocked: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protectionRequested: true,
      protected: false,
      trafficBlocked: true,
      error: "proxy_authentication_failed",
    });
    expect(h.securityStorage.state).toMatchObject({
      retrySuspended: true,
      suspensionCause: "proxy_authentication_failed",
    });
  });

  it("a settings change is applied after the failure, not in its place", async () => {
    const { h, failing, release } = await recordingFailure();
    const create = vi.spyOn(h.api, "createProxySession");
    const changing = h.controller.updateSecurityPreferences(true, false);
    await turn();
    release();
    await failing;
    expect(await changing).toEqual({ ok: true });

    // The refusal suspended the retries: the setting alone does not lift it.
    expect(create).not.toHaveBeenCalled();
    expect(h.securityStorage.state).toMatchObject({
      webRtcProtectionEnabled: false,
      retrySuspended: true,
      suspensionCause: "proxy_authentication_failed",
    });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      trafficBlocked: true,
    });
  });

  it.each(["connect", "changeLocation"] as const)(
    "gives way to a location asked for since, and leaves it the new settings: %s",
    async (command) => {
      const { h, failing, release } = await recordingFailure();
      const superseded = expect(failing).rejects.toMatchObject({ name: "AbortError" });
      h.api.sessions = [proxySession("asked-for-since", "frankfurt-02")];
      const changing = h.controller.updateSecurityPreferences(true, false);
      const event = h.controller.handleProxyPermissionsChanged();
      await turn();
      const connecting = h.controller[command]("frankfurt-02");
      await turn();
      release();
      expect(await connecting).toEqual({ ok: true });
      expect(await changing).toEqual({ ok: false, superseded: true });
      await Promise.all([event, superseded]);

      expect(h.controller.getSnapshot()).toMatchObject({
        status: "connected",
        protected: true,
        activeLocationId: "frankfurt-02",
        securityPreferences: { webRtcProtectionEnabled: false },
      });
      expect(h.proxy.active?.id).toBe("asked-for-since");
      expect(h.safety.status.webRtcProtected).toBe(false);
      expect(h.securityStorage.state).toMatchObject({
        protectionRequested: true,
        webRtcProtectionEnabled: false,
      });
    },
  );

  it("closes the guard of the connection asked for since with the new settings", async () => {
    const h = createHarness({
      persisted: authenticatedState({ profile: null }),
      security: { ...DEFAULT_SECURITY_STATE, killSwitchEnabled: false },
    });
    const profile = vi.spyOn(h.api, "getProfile").mockRejectedValue(new NetworkError("network"));
    await h.controller.initialize();
    const recording = deferred();
    const recorded = deferred();
    vi.spyOn(h.alarms, "scheduleReconnect").mockImplementationOnce(async () => {
      recording.resolve();
      await recorded.promise;
    });
    const failing = expect(h.controller.connect("frankfurt-01")).rejects.toMatchObject({
      name: "AbortError",
    });
    await recording.promise;
    profile.mockRestore();
    const changing = h.controller.updateSecurityPreferences(true, true);
    await turn();
    const create = h.api.createProxySession.bind(h.api);
    const creating = deferred();
    const answered = deferred();
    vi.spyOn(h.api, "createProxySession").mockImplementationOnce(async (...args) => {
      creating.resolve();
      await answered.promise;
      return create(...args);
    });
    const connecting = h.controller.connect("frankfurt-02");
    await turn();
    recorded.resolve();
    await Promise.all([failing, changing, creating.promise]);
    // Nothing leaves outside the VPN while that connection waits for its session.
    expect(await h.safety.inspect()).toMatchObject({ trafficBlocked: true });
    answered.resolve();
    expect(await connecting).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, trafficBlocked: false });
    expect(h.securityStorage.state).toMatchObject({ killSwitchEnabled: true });
  });

  it("still resumes a connection when only a location is chosen after the permission", async () => {
    const { h, failing, release } = await recordingFailure((harness) => {
      const missing = new ProxyControlError("host_permissions_required");
      vi.spyOn(harness.proxy, "assertControllable").mockRejectedValueOnce(missing);
      return harness.controller.handleProxyPermissionsChanged();
    });
    h.api.sessions = [proxySession("resumed", "frankfurt-02")];
    const event = h.controller.handleProxyPermissionsChanged();
    await turn();
    const choosing = h.controller.selectLocation("frankfurt-02");
    release();
    await Promise.all([failing, event]);
    expect(await choosing).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });

  it("a stop does not wait for the failure to be recorded", async () => {
    const { h, failing, release } = await recordingFailure();
    const superseded = expect(failing).rejects.toMatchObject({ name: "AbortError" });
    const stopping = h.controller.disconnect();
    await turn();
    expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnecting" });
    release();
    expect(await stopping).toEqual({ ok: true });
    await superseded;

    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
      trafficBlocked: false,
      error: null,
    });
  });
});
