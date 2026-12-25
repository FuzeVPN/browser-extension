// SPDX-License-Identifier: MPL-2.0

import { ProxyControlError } from "../../src/core/background/proxy-controller";
import type { StopOrder } from "../../src/core/storage/security-storage";
import {
  emptySiteExclusionRecord,
  type SiteExclusionRecord,
} from "../../src/core/storage/site-exclusion-storage";
import { AUTH, authenticatedState, createHarness, NOW, PROFILE, proxySession } from "./helpers";

type Harness = ReturnType<typeof createHarness>;

const settle = () => new Promise<void>((done) => setImmediate(done));
const never = () => new Promise<never>(() => undefined);
const refused = () => new Error("temporarily unavailable");

async function connected(): Promise<Harness> {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  return h;
}

/** The worker which starts over what storage and the browser hold at this instant. */
async function nextWorker(
  h: Harness,
  prepare?: (next: Harness) => void,
  exclusions?: SiteExclusionRecord,
): Promise<Harness> {
  const next = createHarness({
    persisted: structuredClone(h.storage.persisted),
    transient: structuredClone(h.storage.transient),
    security: structuredClone(h.securityStorage.state!),
    ...(exclusions
      ? {
          siteExclusionStorage: {
            read: async () => structuredClone(exclusions),
            write: async (record) => void Object.assign(exclusions, structuredClone(record)),
          },
        }
      : {}),
  });
  next.securityStorage.temporaryGuard = h.securityStorage.temporaryGuard;
  next.securityStorage.stopOrder = h.securityStorage.stopOrder;
  next.safety.status = structuredClone(h.safety.status);
  next.proxy.level = h.proxy.level;
  next.proxy.active = h.proxy.active;
  next.proxy.blockingRoute = h.proxy.blockingRoute;
  next.api.sessions = [proxySession("created-by-the-next-worker")];
  prepare?.(next);
  await next.controller.initialize();
  await next.controller.startupConnectionSettled();
  await settle();
  return next;
}

/** Nothing remains of the protection, in this worker as in what it leaves. */
function expectStopped(h: Harness, order: StopOrder, when: string) {
  expect(
    {
      status: h.controller.getSnapshot().status,
      account: h.controller.getSnapshot().profile?.userId ?? null,
      storedAccount: h.storage.persisted.auth?.accessToken ?? null,
      requested: h.securityStorage.state?.protectionRequested,
      blocked: h.controller.getSnapshot().trafficBlocked,
      route: h.proxy.active,
      session: h.storage.transient.proxySession,
      order: h.securityStorage.stopOrder,
    },
    when,
  ).toEqual({
    status: order === "disconnect" ? "disconnected" : "logged_out",
    account: order === "disconnect" ? PROFILE.userId : null,
    storedAccount: order === "disconnect" ? AUTH.accessToken : null,
    requested: false,
    blocked: false,
    route: null,
    session: null,
    order: null,
  });
}

/** The local steps of a stop. */
const STEPS = {
  route: (h: Harness) => vi.spyOn(h.proxy, "clear"),
  webrtc: (h: Harness) => vi.spyOn(h.safety, "setWebRtc"),
  rules: (h: Harness) => vi.spyOn(h.safety, "release"),
  "security state": (h: Harness) => vi.spyOn(h.securityStorage, "write"),
  alarms: (h: Harness) => vi.spyOn(h.alarms, "clearAll"),
  session: (h: Harness) => vi.spyOn(h.storage, "clearTransient"),
} as const;
const NAMES = Object.keys(STEPS) as (keyof typeof STEPS)[];
const ORDERS: StopOrder[] = ["disconnect", "logout"];

describe("a stop which its worker does not finish", () => {
  afterEach(() => vi.restoreAllMocks());

  it("OK ECR1 the next worker finishes the stop which was asked for", async () => {
    for (const order of ORDERS)
      for (const name of NAMES) {
        const h = await connected();
        // The step never returns to this worker, which the browser ends there.
        const step = STEPS[name](h).mockImplementation(never);
        void h.controller[order]();
        await vi.waitFor(() => expect(step).toHaveBeenCalled());
        await settle();

        const next = await nextWorker(h);
        expectStopped(next, order, `${order}, ${name}`);
        expect(next.api.proofs).toHaveLength(0);
      }
  });

  it("closes the account on the server as well, without holding the start-up for it", async () => {
    const h = await connected();
    vi.spyOn(h.storage, "clearPersisted").mockImplementation(never);
    void h.controller.logout();
    await vi.waitFor(() => expect(h.storage.clearPersisted).toHaveBeenCalled());
    let answer!: () => void;
    let revoke!: ReturnType<typeof vi.spyOn>;
    const next = await nextWorker(h, (worker) => {
      revoke = vi
        .spyOn(worker.api, "logout")
        .mockReturnValue(new Promise<void>((done) => (answer = done)));
    });
    expectStopped(next, "logout", "before the server has answered");
    expect(revoke).toHaveBeenCalledExactlyOnceWith(AUTH.accessToken);
    expect(next.controller.getSnapshot().logoutOutcome?.apiSession).toBe("pending");
    answer();
    await vi.waitFor(() =>
      expect(next.controller.getSnapshot().logoutOutcome?.apiSession).toBe("confirmed"),
    );
  });

  it("is carried out as well when it was still waiting behind another command", async () => {
    for (const order of ORDERS) {
      const h = await connected();
      const write = vi.spyOn(h.securityStorage, "write").mockImplementation(never);
      void h.controller.updateSecurityPreferences(false, true);
      await vi.waitFor(() => expect(write).toHaveBeenCalled());
      const clear = vi.spyOn(h.proxy, "clear");
      void h.controller[order]();
      await settle();
      expect(clear).not.toHaveBeenCalled();

      expectStopped(await nextWorker(h), order, order);
    }
  });

  it("needs no guard, whatever refuses it to the next worker", async () => {
    for (const order of ORDERS) {
      const h = await connected();
      vi.spyOn(h.proxy, "clear").mockImplementation(never);
      void h.controller[order]();
      await vi.waitFor(() => expect(h.proxy.clear).toHaveBeenCalled());
      const closing = (worker: Harness) =>
        vi.spyOn(worker.safety, "suspend").mockRejectedValue(refused());
      expectStopped(await nextWorker(h, closing), order, `${order}, guard refused`);

      // An exclusion change was interrupted as well, and its guard needs the proxy.
      const entries = [{ domain: "example.com", includeSubdomains: true }];
      const record: SiteExclusionRecord = {
        ...emptySiteExclusionRecord(),
        saved: { revision: 1, enabled: true, entries },
        pending: true,
      };
      const taken = (worker: Harness) => {
        worker.proxy.level = "controlled_by_other_extensions";
        worker.proxy.active = null;
      };
      expectStopped(await nextWorker(h, taken, record), order, `${order}, proxy taken`);
      expect(record).toMatchObject({ pending: false, saved: { enabled: false } });
    }
  });

  it("is tried again by a later start-up when the next one is refused too", async () => {
    const h = await connected();
    vi.spyOn(h.proxy, "clear").mockImplementation(never);
    void h.controller.disconnect();
    await vi.waitFor(() => expect(h.proxy.clear).toHaveBeenCalled());
    const next = await nextWorker(h, (worker) =>
      vi
        .spyOn(worker.safety, "release")
        .mockRejectedValueOnce(refused())
        .mockRejectedValueOnce(refused()),
    );
    expect(next.controller.getSnapshot().status).not.toBe("connected");
    expect(next.securityStorage.stopOrder).toBe("disconnect");
    await next.controller.initialize();
    await settle();
    expectStopped(next, "disconnect", "second start-up");
  });
});

describe("a stop which one refusal interrupts", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(ORDERS)("releases the browser all the same: %s", async (order) => {
    for (const name of NAMES) {
      const h = await connected();
      const step = STEPS[name](h).mockRejectedValueOnce(refused());
      expect(await h.controller[order](), name).toEqual({ ok: true });
      expect(step).toHaveBeenCalled();
      await settle();
      expectStopped(h, order, name);
      expectStopped(await nextWorker(h), order, `${name}, next worker`);
    }
  });

  it("does not wait for its record, nor depend on it", async () => {
    for (const answer of [never, async () => Promise.reject(refused())]) {
      const h = await connected();
      vi.spyOn(h.securityStorage, "writeStopOrder").mockImplementation(answer);
      expect(await h.controller.disconnect()).toEqual({ ok: true });
      expectStopped(h, "disconnect", "unrecorded");
    }
  });

  it("stays guarded while a refusal lasts, for the next worker to finish it", async () => {
    for (const order of ORDERS) {
      const h = await connected();
      const release = vi.spyOn(h.safety, "release").mockRejectedValue(refused());
      expect((await h.controller[order]()).ok).toBe(false);
      expect(h.controller.getSnapshot()).toMatchObject({ protected: false, trafficBlocked: true });
      expect(h.securityStorage.stopOrder).toBe(order);
      release.mockRestore();
      expectStopped(await nextWorker(h), order, order);

      // The same command repeated in this worker does the same.
      expect(await h.controller[order]()).toEqual({ ok: true });
      await settle();
      expectStopped(h, order, `${order}, repeated`);
    }
  });

  it("is finished by the event which would otherwise reconnect", async () => {
    const h = await connected();
    const lost = new ProxyControlError("host_permissions_required");
    const clear = vi.spyOn(h.proxy, "clear").mockRejectedValue(lost);
    expect(await h.controller.disconnect()).toEqual({
      ok: false,
      commandError: "host_permissions_required",
    });
    clear.mockRestore();
    const created = h.api.proofs.length;
    await h.controller.handleProxyPermissionsChanged();
    await settle();
    expectStopped(h, "disconnect", "permission granted again");
    expect(h.api.proofs).toHaveLength(created);
  });
});

describe("what is asked for after a stop", () => {
  afterEach(() => vi.restoreAllMocks());

  /** A disconnection which failed for good in this worker: its order stands. */
  async function failedStop(order: StopOrder = "disconnect") {
    const h = await connected();
    const release = vi.spyOn(h.safety, "release").mockRejectedValue(refused());
    expect((await h.controller[order]()).ok).toBe(false);
    release.mockRestore();
    expect(h.securityStorage.stopOrder).toBe(order);
    return h;
  }

  it("a connection withdraws the order before it requests any protection", async () => {
    const h = await failedStop();
    const orders: (StopOrder | null)[] = [];
    const write = h.securityStorage.write.bind(h.securityStorage);
    vi.spyOn(h.securityStorage, "write").mockImplementation(async (state) => {
      if (state.protectionRequested) orders.push(h.securityStorage.stopOrder);
      await write(state);
    });
    h.api.sessions = [proxySession("asked-for-again")];
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(orders.length).toBeGreaterThan(0);
    expect(orders.every((order) => order === null)).toBe(true);

    const next = await nextWorker(h);
    expect(next.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(next.proxy.active?.id).toBe("asked-for-again");
  });

  it("no connection is made while the order cannot be withdrawn", async () => {
    const h = await failedStop();
    const withdraw = vi.spyOn(h.securityStorage, "writeStopOrder").mockRejectedValue(refused());
    const created = h.api.proofs.length;
    expect(await h.controller.connect("frankfurt-01")).toEqual({
      ok: false,
      commandError: "storage_unavailable",
    });
    expect(h.api.proofs).toHaveLength(created);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: false, trafficBlocked: true });
    withdraw.mockRestore();
    h.api.sessions = [proxySession("asked-for-again")];
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(h.securityStorage.stopOrder).toBeNull();
  });

  it("the closure of an account is never carried out on the one which replaces it", async () => {
    const h = await failedStop("logout");
    h.api.auth = { ...AUTH, accessToken: "synthetic-new-account-token" };
    h.api.profile = { ...PROFILE, userId: "new-account" };
    const write = h.storage.writePersisted.bind(h.storage);
    vi.spyOn(h.storage, "writePersisted").mockImplementation(async (state) => {
      if (state.auth) expect(h.securityStorage.stopOrder).not.toBe("logout");
      await write(state);
    });
    expect(await h.controller.login("new@example.invalid", "synthetic")).toEqual({ ok: true });
    await settle();
    const next = await nextWorker(h, (worker) => {
      worker.api.auth = h.api.auth;
      worker.api.profile = h.api.profile;
    });
    expect(next.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      trafficBlocked: false,
      profile: { userId: "new-account" },
    });
    expect(next.storage.persisted.auth?.accessToken).toBe("synthetic-new-account-token");
  });

  it("a disconnection asked for meanwhile does not cancel the closure of the account", async () => {
    const h = await connected();
    vi.spyOn(h.storage, "clearPersisted").mockImplementation(never);
    void h.controller.logout();
    await vi.waitFor(() => expect(h.storage.clearPersisted).toHaveBeenCalled());
    const next = await nextWorker(h, (worker) =>
      vi.spyOn(worker.storage, "readTransient").mockRejectedValueOnce(refused()),
    );
    // The session was not readable at first: the account is shown, not closed yet.
    expect(next.storage.persisted.auth).toEqual(AUTH);
    expect(await next.controller.disconnect()).toEqual({ ok: true });
    await settle();
    expectStopped(next, "logout", "disconnected meanwhile");
  });

  it.each(["connect", "changeLocation"] as const)(
    "the closure of the account under way is not withdrawn by a connection: %s",
    async (command) => {
      // A disconnection holds the closure back when the location is clicked.
      const h = await connected();
      let answer!: () => void;
      const clear = h.proxy.clear.bind(h.proxy);
      vi.spyOn(h.proxy, "clear").mockImplementationOnce(async () => {
        await new Promise<void>((done) => (answer = done));
        await clear();
      });
      const stopping = [h.controller.disconnect(), h.controller.logout()];
      await vi.waitFor(() => expect(h.proxy.clear).toHaveBeenCalled());
      const clicked = h.controller[command]("frankfurt-01");
      await settle();
      expect(h.securityStorage.stopOrder).toBe("logout");
      expectStopped(await nextWorker(h), "logout", "its worker ended there");

      // The outcome is the same in the worker which goes on.
      answer();
      expect((await clicked).ok).toBe(false);
      await Promise.all(stopping);
      await settle();
      expectStopped(h, "logout", "its worker went on");
    },
  );

  it.each(["connect", "changeLocation"] as const)(
    "a disconnection asked for after a connection which waits for an earlier one stands: %s",
    async (command) => {
      // One more step of the first disconnection each time, up to its very last ones.
      for (let steps = 0; steps < 60; steps += 1) {
        const when = `after ${String(steps)} steps`;
        const h = await connected();
        h.api.sessions = [proxySession("asked-for-in-between")];
        const first = h.controller.disconnect();
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
        const clicked = h.controller[command]("frankfurt-01");
        const last = h.controller.disconnect();
        expect(await last, when).toEqual({ ok: true });
        expect((await clicked).ok).toBe(false);
        await first;
        await settle();
        expectStopped(h, "disconnect", when);
      }
    },
  );

  it.each(["connect", "changeLocation"] as const)(
    "a disconnection received along with an earlier connection stands: %s",
    async (command) => {
      for (const location of ["frankfurt-01", "frankfurt-02"])
        for (let steps = 0; steps < 10; steps += 1) {
          const h = await connected();
          h.api.sessions = [proxySession("asked-for-before", location)];
          const clicked = h.controller[command](location);
          for (let step = 0; step < steps; step += 1) await Promise.resolve();
          expect(await h.controller.disconnect()).toEqual({ ok: true });
          await clicked;
          await settle();
          expectStopped(h, "disconnect", `${location}, after ${String(steps)} steps`);
        }
    },
  );

  /** What the next worker does with an order when a command reaches it after some steps. */
  async function askedDuringStartup(
    order: StopOrder,
    steps: number,
    ask: (h: Harness) => Promise<unknown>,
  ) {
    const h = await connected();
    h.securityStorage.stopOrder = order;
    const written: (StopOrder | null)[] = [];
    let asked: Promise<unknown> | undefined;
    const next = await nextWorker(h, (worker) => {
      const slowly =
        <T extends unknown[], R>(call: (...args: T) => Promise<R>) =>
        async (...args: T) => {
          await settle();
          return call(...args);
        };
      const { storage, securityStorage } = worker;
      storage.configureTrustedContexts = slowly(storage.configureTrustedContexts.bind(storage));
      storage.readPersisted = slowly(storage.readPersisted.bind(storage));
      storage.readTransient = slowly(storage.readTransient.bind(storage));
      securityStorage.readStopOrder = slowly(securityStorage.readStopOrder.bind(securityStorage));
      const write = securityStorage.writeStopOrder.bind(securityStorage);
      securityStorage.writeStopOrder = slowly(async (next) => {
        if (storage.persisted.auth) written.push(next);
        await write(next);
      });
      const send = async () => {
        for (let step = 0; step < steps; step += 1) await settle();
        return ask(worker);
      };
      // Nothing awaited yet: the command which comes first reaches a worker which read nothing.
      asked = steps ? send() : ask(worker);
    });
    await asked;
    // The end of an order is written last, and nothing waits for it.
    for (let step = 0; step < 6; step += 1) await settle();
    return { next, written };
  }

  it.each([
    ["Disconnect", (h: Harness) => h.controller.disconnect()],
    ["Retry", (h: Harness) => h.controller.retryConnection()],
    ["Connect", (h: Harness) => h.controller.connect("frankfurt-01")],
    ["a location", (h: Harness) => h.controller.changeLocation("frankfurt-02")],
  ] as [string, (h: Harness) => Promise<unknown>][])(
    "the closure which an earlier worker left is read before %s replaces it",
    async (_name, ask) => {
      for (let steps = 0; steps < 12; steps += 1) {
        const { next, written } = await askedDuringStartup("logout", steps, ask);
        expectStopped(next, "logout", `asked for after ${String(steps)} steps`);
        // Its worker may end at any time: the account is still there to be closed.
        expect(written).toEqual([]);
      }
    },
  );

  it("a connection still replaces the disconnection which an earlier worker left", async () => {
    const { next } = await askedDuringStartup("disconnect", 0, (h) =>
      h.controller.connect("frankfurt-01"),
    );
    expect(next.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
    expect(next.securityStorage.stopOrder).toBeNull();
  });

  it("a read which fails erases no closure, and does not hold the disconnection", async () => {
    const h = await connected();
    h.securityStorage.stopOrder = "logout";
    let answered: unknown;
    const next = await nextWorker(h, (worker) => {
      vi.spyOn(worker.securityStorage, "readStopOrder").mockRejectedValue(refused());
      void worker.controller.disconnect().then((result) => (answered = result));
    });
    expect(answered).toMatchObject({ ok: false, commandError: "storage_unavailable" });
    expect(next.securityStorage.stopOrder).toBe("logout");
  });

  it.each(["connect", "changeLocation"] as const)(
    "no protection is requested once the account is closed: %s",
    async (command) => {
      const h = await connected();
      expect(await h.controller.logout()).toEqual({ ok: true });
      const outcome = h.controller.getSnapshot().logoutOutcome;
      expect(await h.controller[command]("frankfurt-01")).toEqual({
        ok: false,
        commandError: "unauthorized",
      });
      expectStopped(h, "logout", command);
      expect(h.proxy.blockingRoute).toBe(false);
      expect(h.controller.getSnapshot()).toMatchObject({ error: null, logoutOutcome: outcome });
      expect((await nextWorker(h)).controller.getSnapshot()).toMatchObject({
        status: "logged_out",
        trafficBlocked: false,
      });
    },
  );

  const RECEIVED_BEFORE: [string, (h: Harness) => Promise<unknown>][] = [
    ["a setting", (h) => h.controller.updateSecurityPreferences(false, true)],
    ["a permission event", (h) => h.controller.handleProxyPermissionsChanged()],
  ];

  it.each(RECEIVED_BEFORE)(
    "%s received during a disconnection does not cancel the closure asked for next",
    async (name, receive) => {
      const h = await connected();
      let answer!: () => void;
      const clear = h.proxy.clear.bind(h.proxy);
      vi.spyOn(h.proxy, "clear").mockImplementationOnce(async () => {
        await new Promise<void>((done) => (answer = done));
        await clear();
      });
      const stopping = h.controller.disconnect();
      await vi.waitFor(() => expect(h.proxy.clear).toHaveBeenCalled());
      const received = receive(h);
      const closing = h.controller.logout();
      answer();
      expect(await stopping).toEqual({ ok: true });
      expect(await closing).toEqual({ ok: true });
      await received;
      await settle();
      expectStopped(h, "logout", name);
      if (name === "a setting") expect(h.securityStorage.state?.killSwitchEnabled).toBe(false);
    },
  );

  it.each(RECEIVED_BEFORE)(
    "%s received during a start-up does not cancel the stop asked for next",
    async (name, receive) => {
      for (const order of ORDERS) {
        const h = await connected();
        let results: Promise<unknown[]> | undefined;
        const next = await nextWorker(h, (worker) => {
          void worker.controller.initialize();
          results = Promise.all([receive(worker), worker.controller[order]()]);
        });
        expect((await results!)[1]).toEqual({ ok: true });
        await settle();
        expectStopped(next, order, `${name} before ${order}`);
        if (name === "a setting") expect(next.securityStorage.state?.killSwitchEnabled).toBe(false);
      }
    },
  );

  it("nothing is written for it at a start-up which finds none", async () => {
    const h = await connected();
    h.setNow(NOW + 60_000);
    let write!: ReturnType<typeof vi.spyOn>;
    const next = await nextWorker(h, (worker) => {
      write = vi.spyOn(worker.securityStorage, "writeStopOrder");
    });
    expect(next.controller.getSnapshot().status).toBe("connected");
    expect(write).not.toHaveBeenCalled();
  });
});

describe("a stop whose secondary steps do not answer", () => {
  afterEach(() => vi.restoreAllMocks());

  it("OK ECH2 the route and the guard are released before the alarms and the purge answer", async () => {
    for (const order of ORDERS) {
      const h = await connected();
      const releases: (() => void)[] = [];
      const waiting = () => new Promise<void>((done) => releases.push(done));
      const purge = h.storage.clearTransient.bind(h.storage);
      vi.spyOn(h.alarms, "clearAll").mockImplementationOnce(waiting);
      vi.spyOn(h.storage, "clearTransient").mockImplementationOnce(async () => {
        await waiting();
        await purge();
      });
      const stopping = h.controller[order]();
      await vi.waitFor(() => expect(h.securityStorage.state?.protectionRequested).toBe(false));
      expect(h.proxy.active).toBeNull();
      expect(h.safety.status).toMatchObject({ filterActive: false, trafficBlocked: false });
      expect(releases).toHaveLength(2);
      for (const release of releases) release();
      expect(await stopping).toEqual({ ok: true });
      await settle();
      expectStopped(h, order, order);
    }
  });

  it.each(["alarms", "session"] as const)(
    "reports what lasts without blocking the browser again: %s",
    async (name) => {
      const h = await connected();
      const step = STEPS[name](h).mockRejectedValue(refused());
      expect((await h.controller.disconnect()).ok).toBe(false);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: "disconnected",
        protectionRequested: false,
        trafficBlocked: false,
      });
      expect(h.controller.getSnapshot().error).not.toBeNull();
      expect(h.proxy.active).toBeNull();
      // What was not erased is erased by the next worker.
      expect(h.securityStorage.stopOrder).toBe("disconnect");
      step.mockRestore();
      expectStopped(await nextWorker(h), "disconnect", name);
    },
  );
});
