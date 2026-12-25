// SPDX-License-Identifier: MPL-2.0

import type { NetworkSafetyService } from "../../src/core/background/network-safety";
import { AppController } from "../../src/core/background/state-machine";
import { DEFAULT_SECURITY_STATE, type SecurityState } from "../../src/core/shared/security";
import { authenticatedState, createHarness, FakeSafety, LOCATIONS, NOW } from "./helpers";

/** A guard which can attest its rules, those of the kill switch included. */
class AttestingGuard extends FakeSafety implements NetworkSafetyService {
  killSwitchRule = false;
  allowed = false;

  override async suspend(): Promise<void> {
    await super.suspend();
    this.allowed = false;
  }
  override async block(killSwitchEnabled: boolean): Promise<void> {
    await super.block(killSwitchEnabled);
    this.killSwitchRule = killSwitchEnabled;
    this.allowed = false;
  }
  override async allow(): Promise<void> {
    await super.allow();
    this.allowed = true;
  }
  async verifyAllowance(killSwitchEnabled: boolean, webRtcRequired: boolean): Promise<boolean> {
    return (
      this.allowed &&
      this.killSwitchRule === killSwitchEnabled &&
      (!webRtcRequired || this.status.webRtcProtected)
    );
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A protected connection of an account which can hand its choice of location to the extension. */
async function connected(safety: FakeSafety, security: Partial<SecurityState> = {}) {
  const h = createHarness({
    persisted: authenticatedState(),
    security: { ...DEFAULT_SECURITY_STATE, ...security },
    safety,
  });
  const automaticChoices: boolean[] = [];
  const controller = new AppController({
    api: h.api,
    storage: h.storage,
    identity: h.identity,
    proxy: h.proxy,
    alarms: h.alarms,
    safety: h.safety,
    securityStorage: h.securityStorage,
    now: () => NOW,
    onStateChanged: () => undefined,
    resolveAutomaticLocation: (_locations, automatic) => (automatic ? LOCATIONS[0]!.id : undefined),
    preferences: {
      matches: async () => true,
      invalidate: () => undefined,
      ready: () => true,
      selectLocation: async (automatic, commit) => {
        automaticChoices.push(automatic);
        await commit(
          async () => undefined,
          async () => undefined,
        );
      },
      adopt: async () => undefined,
    },
  });
  await controller.initialize();
  expect(await controller.connect(LOCATIONS[0]!.id)).toEqual({ ok: true });
  expect(controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  automaticChoices.length = 0;
  safety.events = [];
  return { ...h, controller, automaticChoices };
}

type Connected = Awaited<ReturnType<typeof connected>>;

/** Changes a setting, then chooses while the given step of that change is running. */
async function chooseDuring(
  h: Connected,
  step: "guard" | "write",
  [killSwitchEnabled, webRtcProtectionEnabled]: [boolean, boolean],
  choose: () => Promise<unknown>,
) {
  const entered = deferred();
  const held = deferred();
  const hold = async () => {
    entered.resolve();
    await held.promise;
  };
  if (step === "guard") {
    const block = h.safety.block.bind(h.safety);
    vi.spyOn(h.safety, "block").mockImplementationOnce(async (kill) => {
      await block(kill);
      await hold();
    });
  } else {
    const write = h.securityStorage.write.bind(h.securityStorage);
    vi.spyOn(h.securityStorage, "write").mockImplementationOnce(async (...args) => {
      await write(...args);
      await hold();
    });
  }
  const changing = h.controller.updateSecurityPreferences(
    killSwitchEnabled,
    webRtcProtectionEnabled,
  );
  await entered.promise;
  const choosing = choose();
  held.resolve();
  expect(await choosing).toEqual({ ok: true });
  expect(await changing).toEqual({ ok: false, superseded: true });
}

afterEach(() => vi.restoreAllMocks());

describe("choosing the location in use while a protection setting is being applied", () => {
  it("OK N8 applies the setting and leaves the protected connection usable", async () => {
    const h = await connected(new FakeSafety());
    const session = h.proxy.active;
    await chooseDuring(h, "guard", [true, false], () => h.controller.connect(null));

    // What the popup announces is what a page meets.
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      trafficBlocked: false,
      selectedLocationId: LOCATIONS[0]!.id,
    });
    expect(h.safety.status).toEqual({
      trafficBlocked: false,
      webRtcProtected: false,
      filterActive: true,
    });
    expect(h.proxy.active).toEqual(session);
    expect(h.securityStorage.state).toMatchObject({
      webRtcProtectionEnabled: false,
      selectedLocationId: LOCATIONS[0]!.id,
    });
    // The choice itself is stored once, whether or not the session is authorized again.
    expect(h.automaticChoices).toEqual([true]);
  });

  it("arms a kill switch whose rule the superseded change had not written", async () => {
    const guard = new AttestingGuard();
    const h = await connected(guard, { killSwitchEnabled: false });
    expect(guard.killSwitchRule).toBe(false);
    await chooseDuring(h, "write", [true, true], () => h.controller.connect(LOCATIONS[0]!.id));

    expect(h.securityStorage.state?.killSwitchEnabled).toBe(true);
    expect(guard).toMatchObject({ killSwitchRule: true, allowed: true });
    expect(h.controller.getSnapshot()).toMatchObject({ protected: true, trafficBlocked: false });
  });

  it("does not touch a guard which matches the preferences", async () => {
    const guard = new AttestingGuard();
    const h = await connected(guard);
    expect(await h.controller.connect(null)).toEqual({ ok: true });
    expect(guard.events).toEqual([]);
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connected", protected: true });
  });
});
