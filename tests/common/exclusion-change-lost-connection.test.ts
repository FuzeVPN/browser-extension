// SPDX-License-Identifier: MPL-2.0

import { ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import {
  emptySiteExclusionRecord,
  type SiteExclusionRecord,
  type SiteExclusionStorage,
} from "../../src/core/storage/site-exclusion-storage";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

const ENTRIES = [{ domain: "example.com", includeSubdomains: true }];

class Policies implements SiteExclusionStorage {
  record: SiteExclusionRecord = emptySiteExclusionRecord();
  onSettled: (() => void) | null = null;

  async read() {
    return structuredClone(this.record);
  }

  async write(record: SiteExclusionRecord) {
    this.record = structuredClone(record);
    if (!record.pending && record.saved.enabled) this.onSettled?.();
  }
}

async function connected() {
  const policies = new Policies();
  const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: policies });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  await h.controller.connect("frankfurt-01");
  expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  return { h, policies };
}

afterEach(() => vi.restoreAllMocks());

describe("a connection which fails while an exclusion change is being applied", () => {
  it("OK CONC2 is reconnected, and the list which was saved is not reported as failed", async () => {
    const { h, policies } = await connected();
    let refusal: Promise<void> | undefined;
    policies.onSettled = () => {
      refusal = h.controller.handleProxyError("proxy_tls_error", true, h.proxy.active!);
    };
    await h.controller.updateSiteExclusions(0, true, ENTRIES);
    await refusal;
    policies.onSettled = null;
    expect(policies.record).toMatchObject({
      pending: false,
      saved: { enabled: true, entries: ENTRIES },
      applied: { enabled: true, entries: ENTRIES },
    });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      protected: false,
      trafficBlocked: true,
      error: "proxy_unavailable",
      siteExclusions: { pending: false, error: false },
    });

    const due = h.alarms.reconnectAt!;
    expect(due).toBe(NOW + 30_000);
    h.setNow(due);
    h.api.sessions = [
      proxySession(
        "reconnected",
        "frankfurt-01",
        new Date(due).toISOString(),
        new Date(due + 600_000).toISOString(),
      ),
    ];
    await h.controller.handleAlarm(ALARM_RECONNECT);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      trafficBlocked: false,
      error: null,
      siteExclusions: { pending: false, error: false },
    });
  });

  it("does not fail for a browser call which refuses once", async () => {
    const { h } = await connected();
    vi.spyOn(h.alarms, "clearReconnect").mockRejectedValueOnce(new Error("refused"));
    await h.controller.updateSiteExclusions(0, true, ENTRIES);
    expect(h.proxy.active?.id).toBe("proxy-session-1");
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      trafficBlocked: false,
      siteExclusions: { pending: false, error: false },
    });
  });
});

describe("a renewal due after an exclusion change was interrupted", () => {
  async function interrupted() {
    const { h, policies } = await connected();
    const write = policies.write.bind(policies);
    const refusal = vi.spyOn(policies, "write");
    refusal.mockImplementationOnce(write).mockRejectedValue(new Error("QUOTA_BYTES"));
    await expect(h.controller.updateSiteExclusions(0, true, ENTRIES)).rejects.toThrow();
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      siteExclusions: { pending: true, error: true },
    });
    const renewAt = NOW + 510_000;
    const at = (now: number) => {
      h.setNow(now);
      h.api.sessions = [
        proxySession(
          `session-${String(now)}`,
          "frankfurt-01",
          new Date(now).toISOString(),
          new Date(now + 600_000).toISOString(),
        ),
      ];
    };
    at(renewAt);
    return { h, refusal, at };
  }

  it("finishes that change first, then renews the session", async () => {
    const { h, refusal } = await interrupted();
    refusal.mockRestore();
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.api.proofs).toHaveLength(2);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      error: null,
      siteExclusions: { pending: false, error: false, applied: { entries: ENTRIES } },
    });
  });

  it("creates no session while that change cannot be finished, and tries again by itself", async () => {
    const { h, refusal, at } = await interrupted();
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.api.proofs).toHaveLength(1);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "storage_unavailable",
    });
    refusal.mockRestore();
    at(h.alarms.reconnectAt!);
    await h.controller.handleAlarm(ALARM_RECONNECT);
    expect(h.api.proofs).toHaveLength(2);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      error: null,
      siteExclusions: { pending: false, error: false },
    });
  });
});

describe("an exclusion change interrupted while the browser is connected", () => {
  type Harness = Awaited<ReturnType<typeof connected>>["h"];
  type Controller = Harness["controller"];

  /** The first write stages the change. Those after it are refused until `accept` is called. */
  async function interrupted() {
    const { h, policies } = await connected();
    const write = policies.write.bind(policies);
    const refusal = vi.spyOn(policies, "write");
    refusal.mockImplementationOnce(write).mockRejectedValue(new Error("QUOTA_BYTES"));
    let created = 0;
    let now = NOW;
    h.api.createProxySession = vi.fn(async (_token: string, locationId: string) => {
      const issued = new Date(now).toISOString();
      const expires = new Date(now + 600_000).toISOString();
      return proxySession(`later-${String(++created)}`, locationId, issued, expires);
    });
    await expect(h.controller.updateSiteExclusions(0, true, ENTRIES)).rejects.toThrow();
    refusal.mockClear();
    return {
      h,
      accept: () => refusal.mockImplementation(write),
      attempts: () => refusal.mock.calls.length,
      created: () => vi.mocked(h.api.createProxySession).mock.calls.map(([, id]) => id),
      /** Delivers the alarm which is set, at its time. False when there is none. */
      async retry() {
        if (h.alarms.reconnectAt === null) return false;
        now = h.alarms.reconnectAt;
        h.setNow(now);
        h.alarms.reconnectAt = null;
        await h.controller.handleAlarm(ALARM_RECONNECT);
        return true;
      },
    };
  }

  it("is tried once by each retry, five times after the user asked for it", async () => {
    const { h, attempts, retry, created } = await interrupted();
    expect(await h.controller.retryConnection()).toMatchObject({ ok: false });
    const perAttempt = attempts();
    expect(perAttempt).toBeGreaterThan(0);
    let retries = 0;
    while (await retry()) expect(attempts()).toBe(perAttempt * (++retries + 1));
    expect(retries).toBe(5);
    expect(created()).toEqual([]);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: "storage_unavailable",
      nextRetryAt: null,
    });
  });

  it("counts the retries made before the session it suspended was due for renewal", async () => {
    const { h, retry } = await interrupted();
    let retries = 0;
    for (; retries < 3; retries += 1) expect(await retry()).toBe(true);
    h.setNow(NOW + 510_000);
    await h.controller.handleAlarm(ALARM_REFRESH);
    while (await retry()) retries += 1;
    expect(retries).toBeLessThanOrEqual(5);
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: true,
      error: "storage_unavailable",
    });
  });

  const preference = (killSwitchEnabled: boolean) => (controller: Controller) =>
    controller.updateSecurityPreferences(killSwitchEnabled, true);

  it.each([
    ["the same settings", preference(true)],
    ["the kill switch disabled", preference(false)],
    ["a permission event", (controller: Controller) => controller.handleProxyPermissionsChanged()],
  ])("keeps its session and its retry through %s", async (_, event) => {
    const { h, accept, retry, created } = await interrupted();
    const due = h.alarms.reconnectAt;
    expect(due).toBe(NOW + 30_000);
    await event(h.controller);
    expect(h.alarms.reconnectAt).toBe(due);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      error: null,
      siteExclusions: { pending: true, error: true },
    });
    accept();
    expect(await retry()).toBe(true);
    expect(created()).toEqual([]);
    expect(h.proxy.active?.id).toBe("proxy-session-1");
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      trafficBlocked: false,
      error: null,
      siteExclusions: { pending: false, error: false, applied: { entries: ENTRIES } },
    });
  });

  it("keeps its session when a newer command overtook the settings", async () => {
    const { h, accept, retry, created } = await interrupted();
    const [settings] = await Promise.all([
      h.controller.updateSecurityPreferences(false, true),
      h.controller.handleProxyPermissionsChanged(),
    ]);
    expect(settings).toMatchObject({ superseded: true });
    accept();
    expect(await retry()).toBe(true);
    expect(created()).toEqual([]);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      securityPreferences: { killSwitchEnabled: false },
    });
  });

  it("is finished before the session moves to a location chosen meanwhile", async () => {
    const { h, accept, created } = await interrupted();
    accept();
    expect(await h.controller.selectLocation("frankfurt-02")).toEqual({ ok: true });
    expect(created()).toEqual(["frankfurt-02"]);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      activeLocationId: "frankfurt-02",
      error: null,
      siteExclusions: { pending: false, error: false, applied: { entries: ENTRIES } },
    });
  });

  it("keeps a location chosen while it cannot be finished for its retry", async () => {
    const { h, accept, retry, created } = await interrupted();
    expect(await h.controller.selectLocation("frankfurt-02")).toEqual({
      ok: false,
      commandError: "storage_unavailable",
    });
    expect(created()).toEqual([]);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      selectedLocationId: "frankfurt-02",
    });
    accept();
    expect(await retry()).toBe(true);
    expect(created()).toEqual(["frankfurt-02"]);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      activeLocationId: "frankfurt-02",
      siteExclusions: { pending: false, error: false },
    });
  });

  /** A location chosen, then another command at each interval until well after the first one. */
  async function overtaken(
    second: (controller: Controller) => Promise<unknown>,
    check: (h: Harness, steps: number, answer: unknown) => void,
    refused = false,
  ) {
    for (let steps = 1; steps < 240; steps += 1) {
      const { h, accept } = await interrupted();
      h.api.locations = [...h.api.locations, { ...h.api.locations[0]!, id: "paris-01" }];
      await h.controller.refreshAccount();
      if (!refused) accept();
      const first = h.controller.selectLocation("frankfurt-02").catch(() => undefined);
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      const answer = await second(h.controller);
      await first;
      check(h, steps, answer);
    }
  }
  /** As the popup asks for it, from what it shows. */
  const choose = (controller: Controller) =>
    controller.getSnapshot().protected
      ? controller.changeLocation("paris-01")
      : controller.selectLocation("paris-01");

  it.each([
    ["location", choose],
    ["connection", (controller: Controller) => controller.connect("paris-01")],
  ])("gives way to a %s asked for after the first choice, at any interval", async (_, second) => {
    await overtaken(second, (h, steps, answer) => {
      const { protected: shown, activeLocationId, selectedLocationId } = h.controller.getSnapshot();
      expect({ steps, answer, shown, activeLocationId, selectedLocationId }).toEqual({
        steps,
        answer: { ok: true },
        shown: true,
        activeLocationId: "paris-01",
        selectedLocationId: "paris-01",
      });
    });
  });

  it("keeps the last of two locations, and its retry, while it cannot be finished", async () => {
    await overtaken(
      choose,
      (h, steps) => {
        const { error, trafficBlocked, selectedLocationId } = h.controller.getSnapshot();
        const retry = h.alarms.reconnectAt !== null;
        expect({ steps, error, trafficBlocked, selectedLocationId, retry }).toEqual({
          steps,
          error: "storage_unavailable",
          trafficBlocked: true,
          selectedLocationId: "paris-01",
          retry: true,
        });
      },
      true,
    );
  });

  it("keeps that choice when the permissions change before it can be finished", async () => {
    await overtaken(
      (controller) => controller.handleProxyPermissionsChanged(),
      (h, steps) => {
        const { trafficBlocked, selectedLocationId } = h.controller.getSnapshot();
        expect({ steps, trafficBlocked, selectedLocationId }).toEqual({
          steps,
          trafficBlocked: true,
          selectedLocationId: "frankfurt-02",
        });
      },
      true,
    );
  });

  it.each([
    ["disconnection", (controller: Controller) => controller.disconnect()],
    ["logout", (controller: Controller) => controller.logout()],
  ])("never reconnects after a %s asked for during that choice", async (_, second) => {
    await overtaken(second, (h, steps, answer) => {
      const { protectionRequested, activeLocationId } = h.controller.getSnapshot();
      const { reconnectAt } = h.alarms;
      expect({ steps, answer, protectionRequested, activeLocationId, reconnectAt }).toEqual({
        steps,
        answer: { ok: true },
        protectionRequested: false,
        activeLocationId: null,
        reconnectAt: null,
      });
    });
  });

  it("is tried again although a choice of location overtook its retry", async () => {
    const { h, accept, retry } = await interrupted();
    await h.controller.retryConnection();
    let chosen: Promise<unknown> | undefined;
    const suspend = h.safety.suspend.bind(h.safety);
    vi.spyOn(h.safety, "suspend").mockImplementation(async () => {
      chosen ??= h.controller.selectLocation("frankfurt-02");
      await suspend();
    });
    await retry();
    expect(await chosen).toEqual({ ok: true });
    accept();
    expect(await retry()).toBe(true);
    await retry();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      activeLocationId: "frankfurt-02",
    });
  });
});
