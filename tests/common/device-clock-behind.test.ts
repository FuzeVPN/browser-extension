// SPDX-License-Identifier: MPL-2.0

import { localExpiry, type ProxySession } from "../../src/core/api/types";
import { computeRefreshAt, ExtensionAlarmService } from "../../src/core/background/session-refresh";
import { ALARM_EXPIRY, ALARM_REFRESH, PROXY_EXPIRY_MARGIN_MS } from "../../src/core/shared/config";
import { ExtensionStorageService } from "../../src/core/storage/storage";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const LIFETIME = 10 * MINUTE;

const issuedAt = (time: number, id: string) =>
  proxySession(
    id,
    "frankfurt-01",
    new Date(time).toISOString(),
    new Date(time + LIFETIME).toISOString(),
  );

/**
 * A device whose clock is `lag` behind the one of the server, which dates its sessions
 * and ends them by its own. The alarms are those which the browser would deliver.
 */
async function device(lag: number) {
  let server = NOW;
  let created = 0;
  const alarms = new Map<string, number>();
  const local = () => server - lag;

  const wire = (h: Harness) => {
    h.identity.deviceId = "browser-device-1";
    h.setNow(local());
    h.alarms.scheduleSession = async (session, refreshAt = computeRefreshAt(session, local())) => {
      if (refreshAt === null) alarms.delete(ALARM_REFRESH);
      else alarms.set(ALARM_REFRESH, refreshAt);
      alarms.set(ALARM_EXPIRY, localExpiry(session) - PROXY_EXPIRY_MARGIN_MS);
    };
    h.alarms.scheduleRetry = async (when) => void alarms.set(ALARM_REFRESH, when);
    h.alarms.clearRefresh = async () => void alarms.delete(ALARM_REFRESH);
    vi.spyOn(h.api, "createProxySession").mockImplementation(async () =>
      issuedAt(server, `session-${String(++created)}`),
    );
    return h;
  };
  let h = wire(createHarness({ persisted: authenticatedState() }));
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });

  return {
    harness: () => h,
    created: () => created,
    alarms,
    /** The next worker, with what the previous one stored. */
    async restart() {
      h = wire(
        createHarness({
          persisted: h.storage.persisted,
          transient: structuredClone(h.storage.transient),
          security: h.securityStorage.state!,
          activeProxy: h.proxy.active!,
          safety: h.safety,
        }),
      );
      await h.controller.initialize();
      await h.controller.startupConnectionSettled();
    },
    /** The time passes second by second; returns how long the session in use was over. */
    async pass(duration: number) {
      let over = 0;
      for (let second = 0; second < duration / SECOND; second += 1) {
        server += SECOND;
        h.setNow(local());
        for (const [name, when] of [...alarms])
          if (when <= local() && alarms.get(name) === when) {
            alarms.delete(name);
            await h.controller.handleAlarm(name);
          }
        const session = await h.controller.getActiveSession();
        if (session && Date.parse(session.expiresAt) <= server) over += 1;
        expect(h.controller.getSnapshot().protected).toBe(true);
      }
      return over;
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("a device whose clock is behind the one of the server", () => {
  it("OK TEMPS3 renews its session before the server ends it, whatever the worker", async () => {
    for (const lag of [0, MINUTE, 2 * MINUTE, 4 * MINUTE, 30 * MINUTE])
      for (const every of [LIFETIME, MINUTE]) {
        const label = `${String(lag / SECOND)} s behind, worker of ${String(every / SECOND)} s`;
        const d = await device(lag);
        for (let time = 0; time < 2 * LIFETIME; time += every) {
          expect(await d.pass(every), label).toBe(0);
          await d.restart();
        }
        expect(d.created(), label).toBe(3);
        vi.restoreAllMocks();
      }
  });

  it("ends a session which could not be renewed when the server does", async () => {
    const lag = 4 * MINUTE;
    const d = await device(lag);
    const session = d.harness().proxy.active!;
    expect(d.alarms.get(ALARM_EXPIRY)).toBe(NOW - lag + LIFETIME - PROXY_EXPIRY_MARGIN_MS);

    const h = d.harness();
    h.setNow(NOW - lag + LIFETIME - PROXY_EXPIRY_MARGIN_MS - 1);
    expect((await h.controller.getActiveSession())?.id).toBe(session.id);
    expect(h.controller.isSessionCurrentForProxyAuth(session)).toBe(true);
    h.setNow(NOW - lag + LIFETIME - PROXY_EXPIRY_MARGIN_MS);
    expect(h.controller.isSessionCurrentForProxyAuth(session)).toBe(false);
  });

  it("counts from the request, before which the session cannot have been issued", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = "browser-device-1";
    h.setNow(NOW - 2 * MINUTE);
    await h.controller.initialize();
    vi.spyOn(h.api, "createProxySession").mockImplementationOnce(async () => {
      // Ten seconds go by, the server answering in the middle of them.
      h.setNow(NOW - 2 * MINUTE + 10 * SECOND);
      return issuedAt(NOW + 5 * SECOND, "slow");
    });
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(localExpiry(h.proxy.active!)).toBe(NOW - 2 * MINUTE + LIFETIME);
    expect(h.storage.transient.proxySession).toEqual(h.proxy.active);
  });

  it("keeps the dates of the server when the clock is right, or ahead", async () => {
    for (const lag of [0, -2 * MINUTE]) {
      const d = await device(lag);
      const session = d.harness().proxy.active!;
      expect(session).toEqual(issuedAt(NOW, "session-1"));
      expect(localExpiry(session)).toBe(NOW + LIFETIME);
    }
  });

  it("reads a session which an earlier version stored, and no delay which is none", async () => {
    let stored: unknown;
    vi.stubGlobal("browser", {
      storage: { session: { get: () => Promise.resolve({ fuzevpnProxySession: stored }) } },
    });
    try {
      const read = async (session: object) => {
        stored = { proxySession: session, refreshAttempts: 0, retiredSessions: [] };
        return (await new ExtensionStorageService().readTransient()).proxySession;
      };
      const earlier = issuedAt(NOW, "earlier");
      expect(await read(earlier)).toEqual(earlier);
      // Behind the server, or ahead of it.
      for (const clockLagMs of [120_000, -7_200_000]) {
        const wrong: ProxySession = { ...earlier, clockLagMs };
        expect(await read(wrong)).toEqual(wrong);
      }
      for (const clockLagMs of [0, 1.5, "120000", null])
        expect(await read({ ...earlier, clockLagMs })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sets the alarms of the browser by the clock of this device", async () => {
    const alarms = new Map<string, { name: string; scheduledTime: number }>();
    vi.stubGlobal("browser", {
      alarms: {
        create: async (name: string, { when }: { when: number }) =>
          void alarms.set(name, { name, scheduledTime: when }),
        get: async (name: string) => alarms.get(name),
      },
    });
    const now = NOW - 2 * MINUTE;
    vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const session = { ...issuedAt(NOW, "late"), clockLagMs: 2 * MINUTE };
      await new ExtensionAlarmService().scheduleSession(session);
      expect(alarms.get(ALARM_REFRESH)?.scheduledTime).toBe(now + 510 * SECOND);
      expect(alarms.get(ALARM_EXPIRY)?.scheduledTime).toBe(now + LIFETIME - PROXY_EXPIRY_MARGIN_MS);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renews a session stored without its delay no later than one received now", () => {
    const earlier = issuedAt(NOW, "earlier");
    const now = NOW - 2 * MINUTE;
    expect(computeRefreshAt(earlier, now)).toBe(now + earlier.refreshAfterSeconds * SECOND);
  });
});
