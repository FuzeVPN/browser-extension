// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../src/core/api/client";
import { AlarmNotScheduledError } from "../../src/core/background/session-refresh";
import { ALARM_EXPIRY, ALARM_RECONNECT, ALARM_REFRESH } from "../../src/core/shared/config";
import { CallTimeoutError, NativeTimeoutError } from "../../src/core/shared/read-deadline";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";
import { duringOperation, nativeBrowser, unsettled, within } from "./native-browser";

type Harness = ReturnType<typeof createHarness>;

const quota = () => new Error("QUOTA_BYTES quota exceeded");

async function connected(): Promise<Harness> {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  return h;
}

describe("an alarm which the browser accepts and confirms late", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const late = { silent: (call: string) => call === "alarms.get", delay: 3_500 };

  it.each(["a connection", "a change of location", "a renewal", "a start-up"])(
    "does not end %s",
    async (operation) => {
      for (const fault of [late, { silent: late.silent }]) {
        const browser = await duringOperation("firefox", operation, fault, 60_000);
        expect(unsettled(browser, operation)).toBeNull();
        expect(browser.controller.getSnapshot().error).toBeNull();
        expect([...browser.alarms.keys()].sort()).toEqual([ALARM_EXPIRY, ALARM_REFRESH].sort());
      }
    },
  );

  it("still makes the retry which it announced", async () => {
    const browser = nativeBrowser("firefox");
    await browser.controller.initialize();
    Object.assign(browser.probe, { watched: true, ...late });
    browser.api.createError = new NetworkError("network");
    await within(browser.controller.connect("frankfurt-01"), 20_000);
    browser.clock.elapsed = 20_000;
    const { scheduledTime } = browser.alarms.get(ALARM_RECONNECT)!;
    expect(browser.controller.getSnapshot().nextRetryAt).toBe(scheduledTime);

    browser.api.createError = null;
    const dates = [scheduledTime, scheduledTime + 600_000].map((at) => new Date(at).toISOString());
    browser.api.sessions = [proxySession("session-later", "frankfurt-01", ...dates)];
    await vi.advanceTimersByTimeAsync(scheduledTime - NOW - browser.clock.elapsed);
    browser.clock.elapsed = scheduledTime - NOW;
    browser.alarms.delete(ALARM_RECONNECT);
    await within(browser.controller.handleAlarm(ALARM_RECONNECT), 60_000);
    expect(unsettled(browser, "a connection")).toBeNull();
  });

  it("is given its retry even when the record of it is not read back in time", async () => {
    vi.useRealTimers();
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    h.api.createError = new NetworkError("network");
    vi.spyOn(h.securityStorage, "write").mockRejectedValue(new NativeTimeoutError());
    await h.controller.connect("frankfurt-01");
    expect(h.alarms.reconnectAt).not.toBeNull();
    expect(h.controller.getSnapshot().nextRetryAt).toBe(h.alarms.reconnectAt);
  });

  it("is still a failure once it is refused", async () => {
    vi.useRealTimers();
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    h.api.createError = new NetworkError("network");
    vi.spyOn(h.alarms, "scheduleReconnect").mockRejectedValue(
      new AlarmNotScheduledError(ALARM_RECONNECT),
    );
    await h.controller.connect("frankfurt-01");
    expect(h.controller.getSnapshot()).toMatchObject({ nextRetryAt: null, trafficBlocked: true });
  });
});

describe("a stop whose erasures are confirmed late", () => {
  it.each(["disconnect", "logout"] as const)("%s succeeds, unlike a refused one", async (order) => {
    for (const [refusal, ok] of [
      [new CallTimeoutError(), true],
      [quota(), false],
    ] as const)
      for (const step of ["alarms", "session"]) {
        const h = await connected();
        if (step === "alarms") vi.spyOn(h.alarms, "clearAll").mockRejectedValue(refusal);
        else vi.spyOn(h.storage, "clearTransient").mockRejectedValue(refusal);
        const when = `${step}, ${refusal.message}`;
        expect((await h.controller[order]()).ok, when).toBe(ok);
        expect(h.proxy.active, when).toBeNull();
        if (ok) expect(h.controller.getSnapshot().error, when).toBeNull();
      }
  });

  it("closes the account without waiting for a check of what it released", async () => {
    vi.useFakeTimers();
    const browser = nativeBrowser("firefox");
    await browser.controller.connect("frankfurt-01");
    browser.api.logout = () => new Promise((resolve) => setTimeout(resolve, 500));
    const closing = browser.controller.logout();
    expect(await within(closing, 400)).toBe("pending");
    Object.assign(browser.probe, { watched: true, silent: () => true });
    void browser.controller.handlePrivacyChange();
    expect(await within(closing, 3_000)).toEqual({ ok: true });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

describe("a failure which could not be recorded", () => {
  it("is over with the stop which follows it", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    h.api.createError = new NetworkError("network");
    const refusing = vi.spyOn(h.alarms, "scheduleReconnect").mockRejectedValue(quota());
    await h.controller.connect("frankfurt-01");
    const { error } = h.controller.getSnapshot();
    refusing.mockRestore();
    expect(await h.controller.disconnect()).toEqual({ ok: true });

    h.snapshots.length = 0;
    const creation = vi.spyOn(h.api, "createProxySession");
    creation.mockReturnValue(new Promise(() => undefined));
    void h.controller.connect("frankfurt-01");
    await vi.waitFor(() => expect(creation).toHaveBeenCalled());
    await h.controller.handleProxyPermissionsChanged();
    expect(h.snapshots.map((snapshot) => snapshot.error)).not.toContain(error);
  });

  it.each([
    ["the security state", (h: Harness) => vi.spyOn(h.securityStorage, "write")],
    ["the alarm", (h: Harness) => vi.spyOn(h.alarms, "scheduleReconnect")],
  ])("stays displayed while %s is refused", async (_, refused) => {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    await h.controller.initialize();
    h.api.createError = new NetworkError("network");
    const refusing = refused(h).mockRejectedValue(quota());
    await h.controller.connect("frankfurt-01");
    const { error } = h.controller.getSnapshot();
    expect(error).not.toBeNull();
    await h.controller.refreshDevices();
    await h.controller.refreshAccount();
    expect(h.controller.getSnapshot()).toMatchObject({ error, trafficBlocked: true });

    refusing.mockRestore();
    h.api.createError = null;
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ error: null, protected: true });
    // Neither the loss of that connection nor what follows a stop has this cause.
    h.snapshots.length = 0;
    h.proxy.active = null;
    await h.controller.handleProxyPermissionsChanged();
    expect(h.snapshots.map((snapshot) => snapshot.error)).not.toContain(error);
  });
});
