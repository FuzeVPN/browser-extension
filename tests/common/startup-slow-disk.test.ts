// SPDX-License-Identifier: MPL-2.0

import { boundedRead, nativeRead } from "../../src/core/shared/read-deadline";
import { DEFAULT_SECURITY_STATE, type SecurityStatus } from "../../src/core/shared/security";
import { ExtensionStorageService } from "../../src/core/storage/storage";
import { authenticatedState, createHarness, FakeSafety, proxySession } from "./helpers";

const NEVER = Number.POSITIVE_INFINITY;

const after = (ms: number) =>
  new Promise<void>((resolve) => {
    if (Number.isFinite(ms)) setTimeout(resolve, Math.max(0, ms));
  });

/** When each store opens, on one clock which starts with the browser. */
class Disk {
  private readonly started = performance.now();
  constructor(
    private readonly state: number,
    private readonly rules = state,
    private readonly database = state,
  ) {}

  private until(ms: number) {
    return after(ms - (performance.now() - this.started));
  }
  storage() {
    return this.until(this.state);
  }
  identity() {
    return this.until(this.database);
  }
  /** As both platforms do: a silence is reported, not thrown, and a stop shortens it. */
  readRules(): Promise<boolean> {
    return nativeRead(() => this.until(this.rules).then(() => true)).catch(() => false);
  }
}

class SlowSafety extends FakeSafety {
  blocks = 0;
  constructor(private readonly disk: Disk) {
    super();
  }
  override async inspect(): Promise<SecurityStatus> {
    if (await this.disk.readRules()) return super.inspect();
    return {
      trafficBlocked: false,
      webRtcProtected: false,
      filterActive: false,
      blockingScope: "unverified",
      filterUnread: true,
    };
  }
  override async block(enabled: boolean) {
    this.blocks += 1;
    return super.block(enabled);
  }
}

type Profile = "nobody" | "account" | "protected";

function start(who: Profile, disk: Disk) {
  const saved = proxySession("restored");
  const safety = new SlowSafety(disk);
  const h = createHarness({
    safety,
    ...(who === "nobody" ? {} : { persisted: authenticatedState() }),
    ...(who === "protected"
      ? {
          security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
          activeProxy: saved,
          transient: { proxySession: saved, refreshAttempts: 0, retiredSessions: [] },
        }
      : {}),
  });
  const { readPersisted } = h.storage;
  Object.assign(h.storage, {
    opened: () => disk.storage(),
    readPersisted: () => disk.storage().then(() => readPersisted.call(h.storage)),
  });
  const { getDeviceId, getRecovery } = h.identity;
  Object.assign(h.identity, {
    opened: () => disk.identity(),
    getDeviceId: (user: string) =>
      boundedRead(disk.identity()).then(() => getDeviceId.call(h.identity, user)),
    getRecovery: (user: string) =>
      boundedRead(disk.identity()).then(() => getRecovery.call(h.identity, user)),
  });
  const started = vi.fn();
  void h.controller.initialize().then(started);
  return { ...h, safety, started, intent: () => h.securityStorage.state?.protectionRequested };
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
});
afterEach(() => vi.useRealTimers());

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe.each([
  ["seconds", 5_000],
  ["longer than the first wait", 9_000],
  ["as long as the slowest start measured", 16_400],
])("a disk which takes %s to open", (_, opens) => {
  it.each([
    ["nobody", "logged_out"],
    ["account", "disconnected"],
  ] as const)("never closes the browser of %s", async (who, status) => {
    const h = start(who, new Disk(opens));
    await wait(opens - 1);
    expect(h.started).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot().error).toBeNull();
    await wait(100);
    expect(h.started).toHaveBeenCalledOnce();
    expect(h.controller.getSnapshot()).toMatchObject({
      status,
      error: null,
      trafficBlocked: false,
    });
    expect(h.safety.blocks).toBe(0);
    expect(h.intent()).not.toBe(true);
    expect(h.alarms.reconnectAt).toBeNull();
  });

  it("restores a requested protection as soon as it opens", async () => {
    const h = start("protected", new Disk(opens));
    await wait(opens - 1);
    expect(h.controller.getSnapshot().protected).toBe(false);
    await wait(100);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      error: null,
    });
  });
});

describe("a disk which stays silent", () => {
  it.each(["nobody", "account"] as const)(
    "OK TEMPS6 is reported to %s, decides nothing, and is obeyed when it opens",
    async (who) => {
      const h = start(who, new Disk(60_000));
      await wait(17_100);
      expect(h.started).toHaveBeenCalledOnce();
      expect(h.controller.getSnapshot()).toMatchObject({ error: "storage_unavailable" });
      expect(h.alarms.reconnectAt).not.toBeNull();
      // The alarm waits for the same disk: the answer itself starts the next attempt.
      await wait(43_000);
      expect(h.controller.getSnapshot()).toMatchObject({
        status: who === "nobody" ? "logged_out" : "disconnected",
        error: null,
        trafficBlocked: false,
        protectionRequested: false,
      });
      expect(h.safety.blocks).toBe(0);
      expect(h.intent()).not.toBe(true);
      expect(h.api.proofs).toHaveLength(0);
    },
  );

  it("OK TEMPS6 gives a requested protection back when it opens", async () => {
    const h = start("protected", new Disk(20_000));
    await wait(17_100);
    expect(h.controller.getSnapshot()).toMatchObject({
      error: "storage_unavailable",
      protected: false,
    });
    await wait(3_000);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });
  });

  it("closes the browser when the rules answer and the state does not", async () => {
    const h = start("account", new Disk(20_000, 0));
    await wait(8_900);
    expect(h.safety.blocks).toBe(0);
    await wait(200);
    expect(h.controller.getSnapshot()).toMatchObject({
      error: "storage_unavailable",
      trafficBlocked: true,
    });
    // Its own guard, recorded as such, is released with the answer.
    await wait(11_000);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      error: null,
      trafficBlocked: false,
      protectionRequested: false,
    });
  });

  it("is not waited for again by a worker which it has answered", async () => {
    const get = vi.fn(async () => ({}));
    vi.stubGlobal("browser", { storage: { local: { get } } });
    try {
      const storage = new ExtensionStorageService();
      await storage.readPersisted();
      // An allowance found in place by that read would otherwise stand for as long.
      get.mockReturnValue(new Promise<never>(() => {}));
      await storage.opened();
      expect(get).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("asks once more for an answer which was lost", async () => {
    const opened = vi.fn(async () => undefined);
    opened.mockReturnValueOnce(new Promise<never>(() => {}));
    const h = createHarness();
    Object.assign(h.storage, { opened });
    void h.controller.initialize();
    await wait(600);
    expect(opened).toHaveBeenCalledTimes(2);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "logged_out", error: null });
  });

  it.each(["disconnect", "logout"] as const)(
    "answers a %s within seconds, and never connects after it",
    async (stop) => {
      const h = start("protected", new Disk(20_000));
      await wait(1_500);
      const answered = vi.fn();
      void h.controller[stop]().then(answered);
      await wait(3_000);
      expect(answered).toHaveBeenCalledOnce();
      expect(h.controller.getSnapshot().protected).toBe(false);
      await wait(60_000);
      expect(h.controller.getSnapshot()).toMatchObject({
        protected: false,
        protectionRequested: false,
        trafficBlocked: false,
      });
      expect(h.intent()).not.toBe(true);
    },
  );

  it("lets a connection asked for after that stop go through", async () => {
    const h = start("account", new Disk(1_300));
    await wait(250);
    void h.controller.disconnect().catch(() => undefined);
    await wait(250);
    const connected = h.controller.connect("frankfurt-01");
    await wait(3_000);
    expect(await connected).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });
});

describe("a device database which opens after the state", () => {
  it("holds back only the restoration which needs it", async () => {
    const h = start("protected", new Disk(0, 0, 5_000));
    await wait(4_900);
    expect(h.controller.getSnapshot()).toMatchObject({ protected: false, error: null });
    await wait(200);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });

    const idle = start("account", new Disk(0, 0, NEVER));
    await wait(1_100);
    expect(idle.controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });
    expect(idle.safety.blocks).toBe(0);
  });

  it("gives a requested protection back when it opens, however late", async () => {
    const h = start("protected", new Disk(0, 0, 20_000));
    await wait(10_500);
    expect(h.controller.getSnapshot()).toMatchObject({
      error: "storage_unavailable",
      trafficBlocked: true,
    });
    await wait(9_400);
    expect(h.controller.getSnapshot().protected).toBe(false);
    await wait(200);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", error: null });
  });

  it("OK TEMPS6 does not refuse the first connection", async () => {
    const h = start("account", new Disk(0, 0, 5_000));
    await wait(1_100);
    const connected = h.controller.connect("frankfurt-01");
    await wait(4_000);
    expect(await connected).toEqual({ ok: true });
  });

  it("does not hold a stop which ends that connection", async () => {
    const h = start("account", new Disk(0, 0, NEVER));
    await wait(1_100);
    const connected = h.controller.connect("frankfurt-01");
    await wait(500);
    const stopped = vi.fn();
    void h.controller.disconnect().then(stopped);
    await wait(2_500);
    expect(stopped).toHaveBeenCalledExactlyOnceWith({ ok: true });
    expect(await connected).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot()).toMatchObject({ status: "disconnected", error: null });
  });

  it("is reported when it never opens", async () => {
    const h = start("account", new Disk(0, 0, NEVER));
    await wait(1_100);
    const connected = h.controller.connect("frankfurt-01").catch((error: unknown) => error);
    await wait(12_000);
    expect(await connected).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot().error).toBe("storage_unavailable");
  });
});
