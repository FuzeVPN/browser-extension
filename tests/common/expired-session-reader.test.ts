// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import type { ProxySession } from "../../src/core/api/types";
import {
  ALARM_EXPIRY,
  ALARM_RECONNECT,
  ALARM_REFRESH,
  PROXY_EXPIRY_MARGIN_MS,
} from "../../src/core/shared/config";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const EXPIRY = NOW + 600_000;
const WAKE = NOW + 8 * 3_600_000;

const at = (time: number, id: string, location = "frankfurt-01") =>
  proxySession(id, location, new Date(time).toISOString(), new Date(time + 600_000).toISOString());
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((done) => setImmediate(done));
};

async function connected() {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = "browser-device-1";
  await h.controller.initialize();
  h.api.sessions = [at(NOW, "before-sleep")];
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  return h;
}

/** The script of Firefox outlived the sleep, and its alarms still wait for their timers. */
async function awake() {
  const h = await connected();
  h.setNow(WAKE);
  h.api.sessions = [at(WAKE, "after-sleep")];
  return h;
}

/** The answer to the next session request, given when told. */
function heldCreation(h: Harness) {
  let answer!: (session: ProxySession) => void;
  const create = vi
    .spyOn(h.api, "createProxySession")
    .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  return { create, answer: (session: ProxySession) => answer(session) };
}

const READERS: Record<string, (h: Harness) => Promise<unknown>> = {
  "the popup": (h) => h.controller.ready({ retryProfile: true }),
  "a request": (h) => h.controller.ready(),
  "a proxy challenge": (h) => h.controller.getActiveSession(),
};

afterEach(() => vi.restoreAllMocks());

describe("a session found expired before its alarm is delivered", () => {
  it("OK TEMPS2 is replaced once by the first reader, whatever it reads", async () => {
    for (const [reader, read] of Object.entries(READERS)) {
      const h = await awake();
      await read(h);
      // The reader is answered first: it learns that nothing is protected any more.
      expect(h.controller.getSnapshot().protected, reader).toBe(false);
      for (const again of Object.values(READERS)) await again(h);
      await settle();
      expect(h.controller.getSnapshot(), reader).toMatchObject({
        status: "connected",
        protected: true,
        trafficBlocked: false,
        error: null,
      });
      expect(h.proxy.active?.id, reader).toBe("after-sleep");
      expect(h.api.proofs, reader).toHaveLength(2);

      // The alarms of the previous session arrive minutes later.
      h.setNow(WAKE + 360_000);
      await h.controller.handleAlarm(ALARM_EXPIRY);
      expect(h.api.proofs, reader).toHaveLength(2);
      expect(h.proxy.active?.id, reader).toBe("after-sleep");
    }
  });

  it("is replaced too when its renewal had failed before the sleep", async () => {
    const h = await connected();
    h.setNow(NOW + 510_000);
    h.api.createError = new ApiError("rate_limited", 429);
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "refreshing", protected: true });
    h.api.createError = null;
    h.setNow(WAKE);
    h.api.sessions = [at(WAKE, "after-sleep")];
    await h.controller.ready();
    await settle();
    expect(h.proxy.active?.id).toBe("after-sleep");
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });

  it("keeps the ordinary backoff when the server refuses, however often it is read", async () => {
    const h = await awake();
    h.api.createError = new ApiError("rate_limited", 429);
    for (let read = 0; read < 5; read += 1) {
      await h.controller.ready();
      await settle();
    }
    expect(h.api.proofs).toHaveLength(2);
    expect(h.alarms.reconnectAt).toBe(WAKE + 30_000);
    expect(h.securityStorage.state).toMatchObject({ reconnectAttempts: 1 });
  });

  it("leaves the renewal in progress to deal with it", async () => {
    const h = await connected();
    h.setNow(EXPIRY - PROXY_EXPIRY_MARGIN_MS - 1_000);
    const { create, answer } = heldCreation(h);
    const renewing = h.controller.handleAlarm(ALARM_REFRESH);
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    h.setNow(EXPIRY);
    await h.controller.ready();
    await settle();
    expect(create).toHaveBeenCalledOnce();
    answer(at(EXPIRY, "renewed"));
    await renewing;
    expect(h.proxy.active?.id).toBe("renewed");
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(create).toHaveBeenCalledOnce();
  });

  it.each(["at once", "while the session is being created"])(
    "answers a click on Retry with the same reconnection (%s)",
    async (moment) => {
      const h = await awake();
      const { create, answer } = heldCreation(h);
      await h.controller.ready({ retryProfile: true });
      if (moment !== "at once") await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      const retrying = h.controller.retryConnection();
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      answer(at(WAKE, "after-sleep"));
      expect(await retrying).toEqual({ ok: true });
      expect(create).toHaveBeenCalledOnce();
      expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    },
  );

  it("still makes the attempt of a click when that reconnection has failed", async () => {
    const h = await awake();
    vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(new ApiError("not_found", 404));
    await h.controller.ready({ retryProfile: true });
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
    expect(h.proxy.active?.id).toBe("after-sleep");
  });

  it("gives way to another location which is chosen meanwhile", async () => {
    const h = await awake();
    h.api.sessions = [at(WAKE, "chosen", "frankfurt-02")];
    await h.controller.ready({ retryProfile: true });
    expect(await h.controller.connect("frankfurt-02")).toEqual({ ok: true });
    await settle();
    expect(h.proxy.active?.id).toBe("chosen");
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      activeLocationId: "frankfurt-02",
    });
    expect(h.api.proofs).toHaveLength(2);
  });

  it.each(["disconnect", "logout"] as const)(
    "never outlives an explicit stop (%s)",
    async (stop) => {
      for (const inFlight of [false, true]) {
        const h = await awake();
        const { create, answer } = heldCreation(h);
        await h.controller.ready({ retryProfile: true });
        if (inFlight) await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
        const stopping = h.controller[stop]();
        answer(at(WAKE, "after-sleep"));
        expect(await stopping).toMatchObject({ ok: true });
        await settle();
        const requests = create.mock.calls.length;
        expect(requests).toBeLessThanOrEqual(1);
        await h.controller.ready({ retryProfile: true });
        h.setNow(WAKE + 3_600_000);
        await h.controller.handleAlarm(ALARM_RECONNECT);
        await settle();
        expect(create).toHaveBeenCalledTimes(requests);
        expect(h.proxy.active).toBeNull();
        expect(h.controller.getSnapshot()).toMatchObject({
          protectionRequested: false,
          protected: false,
          trafficBlocked: false,
        });
      }
    },
  );

  it("is not looked for once protection is no longer requested", async () => {
    const h = await connected();
    await h.controller.disconnect();
    h.setNow(WAKE);
    await h.controller.ready({ retryProfile: true });
    await settle();
    expect(h.api.proofs).toHaveLength(1);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnected" });
  });
});

it("an expiry alarm delivered before that time is set again", async () => {
  const h = await connected();
  h.setNow(EXPIRY - PROXY_EXPIRY_MARGIN_MS - 200);
  const schedule = vi.spyOn(h.alarms, "scheduleSession");
  await h.controller.handleAlarm(ALARM_EXPIRY);
  expect(schedule).toHaveBeenCalledOnce();
  expect(h.alarms.session?.id).toBe("before-sleep");
  expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  expect(h.api.proofs).toHaveLength(1);

  h.setNow(EXPIRY - PROXY_EXPIRY_MARGIN_MS);
  h.api.sessions = [at(EXPIRY - PROXY_EXPIRY_MARGIN_MS, "next")];
  await h.controller.handleAlarm(ALARM_EXPIRY);
  expect(h.proxy.active?.id).toBe("next");
});
