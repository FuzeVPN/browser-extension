// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../src/core/api/client";
import * as actions from "../../src/core/background/controller/actions";
import { serverDelayRemaining } from "../../src/core/background/controller/clock";
import * as diagnostics from "../../src/core/background/controller/diagnostics";
import { AppController as ControllerInstance } from "../../src/core/background/controller/state";
import { AppController } from "../../src/core/background/state-machine";
import { EXPIRY_RECONNECT_DELAY_MS } from "../../src/core/shared/config";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { EMPTY_SNAPSHOT } from "../../src/core/shared/state";
import { authenticatedState, createHarness, FakeProxy, NOW, proxySession } from "./helpers";

function barrier() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

describe("controller composition", () => {
  it("rechecks a short retry on the owning worker when its timer fires", async () => {
    vi.useFakeTimers();
    try {
      async function scheduleRetry() {
        const { controller: worker } = createHarness({ persisted: authenticatedState() });
        if (!(worker instanceof ControllerInstance)) throw new Error("Missing controller state");
        await worker.initialize();
        worker.security = { ...worker.security, protectionRequested: true };
        const scheduled = await worker.withStateMutation(() =>
          worker.resumeReconnection(worker.operationId, EXPIRY_RECONNECT_DELAY_MS),
        );
        expect(scheduled).toBe(true);
        const retry = vi.spyOn(worker, "retryConnection").mockResolvedValue({ ok: true });
        return { worker, retry };
      }
      const timers = await Promise.all([
        scheduleRetry(),
        scheduleRetry(),
        scheduleRetry(),
        scheduleRetry(),
      ]);
      const [due, replaced, suspended, busy] = timers;
      replaced.worker.security.nextRetryAt = null;
      suspended.worker.security.retrySuspended = true;
      busy.worker.snapshot.status = "connecting";
      busy.worker.statusOperation = busy.worker.operationId;
      await vi.advanceTimersByTimeAsync(EXPIRY_RECONNECT_DELAY_MS - 1);
      for (const { retry } of timers) expect(retry).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(due.retry).toHaveBeenCalledExactlyOnceWith(true);
      for (const { retry } of timers.slice(1)) expect(retry).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("allows an override to call the original prototype method", async () => {
    class ObservedController extends AppController {
      reads = 0;
      override isSignedOut(): boolean {
        this.reads++;
        return super.isSignedOut();
      }
    }
    const { api, storage, proxy, alarms, safety, securityStorage, identity, snapshots } =
      createHarness();
    const controller = new ObservedController({
      api,
      storage,
      proxy,
      alarms,
      safety,
      securityStorage,
      identity,
      now: () => NOW,
      onStateChanged: (snapshot) => snapshots.push(snapshot),
    });
    expect(controller.isSignedOut()).toBe(false);
    await controller.initialize();
    const before = controller.reads;
    expect(controller.isSignedOut()).toBe(true);
    expect(controller.reads).toBe(before + 1);
  });

  it("shares the original action functions as ordinary class methods", () => {
    const { controller } = createHarness();
    expect(controller).toBeInstanceOf(AppController);
    expect(controller.initialize).toBe(actions.initialize);
    for (const [name, action] of Object.entries(actions)) {
      expect(Object.hasOwn(controller, name), name).toBe(false);
      expect(Object.getOwnPropertyDescriptor(AppController.prototype, name), name).toEqual({
        value: action,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  });

  it("shares an in-flight restoration only among callers of the same controller", async () => {
    const first = createHarness({ persisted: authenticatedState() });
    const second = createHarness();
    const restoring = first.controller.initialize();
    const other = second.controller.initialize();
    expect(first.controller.initialize()).toBe(restoring);
    expect(second.controller.initialize()).toBe(other);
    expect(restoring).not.toBe(other);
    await Promise.all([restoring, other]);
    expect(first.controller.isSignedOut()).toBe(false);
    expect(second.controller.isSignedOut()).toBe(true);
  });

  it("keeps the second preference change across a failed first write and a restart", async () => {
    const { controller, securityStorage } = createHarness({ persisted: authenticatedState() });
    await controller.initialize();
    const entered = barrier();
    const finish = barrier();
    const write = vi.spyOn(securityStorage, "write").mockImplementationOnce(async () => {
      entered.release();
      await finish.pending;
      throw new Error("first write refused");
    });
    const first = controller.updateSecurityPreferences(false, false);
    await entered.pending;
    const second = controller.updateSecurityPreferences(true, false);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      finish.release();
    }
    const [rejected, saved] = await Promise.all([first, second]);
    expect(rejected.ok).toBe(false);
    expect(saved.ok).toBe(true);
    const expected = { killSwitchEnabled: true, webRtcProtectionEnabled: false };
    expect(controller.getSnapshot().securityPreferences).toEqual(expected);
    expect(securityStorage.state).toMatchObject(expected);
    const restarted = createHarness({
      persisted: authenticatedState(),
      security: securityStorage.state ?? undefined,
    });
    await restarted.controller.initialize();
    expect(restarted.controller.getSnapshot().securityPreferences).toEqual(expected);
  });

  it("discards a late proxy confirmation without changing the last published snapshot", async () => {
    const { controller, api, proxy, setNow } = createHarness({ persisted: authenticatedState() });
    const session = proxySession();
    api.sessions = [session];
    expect(await controller.connect(session.locationId)).toEqual({ ok: true });
    const original = controller.getSnapshot();
    const copy = structuredClone(original);
    expect(original.protected).toBe(true);
    const checked = barrier();
    const inspection = vi
      .spyOn(proxy, "isActiveConfiguration")
      .mockImplementationOnce(() => checked.pending.then(() => true));
    const result = controller.verifyDiagnosticProxy();
    expect(inspection).toHaveBeenCalledOnce();
    setNow(Date.parse(session.expiresAt) + 1);
    checked.release();
    expect(await result).toBeNull();
    expect(controller.getSnapshot()).toMatchObject({ protected: false, activeLocationId: null });
    expect(original).toEqual(copy);
  });

  it("keeps a diagnostic account hidden during overlapping changes without a controller", () => {
    const persisted = authenticatedState();
    const snapshot = { ...EMPTY_SNAPSHOT, profile: persisted.profile };
    const members = {
      ...diagnostics,
      dependencies: { proxy: new FakeProxy() },
      persisted,
      snapshot,
      getSnapshot: () => snapshot,
      startupStorageLoaded: true,
      diagnosticAccountGeneration: 0,
      diagnosticAccountChanging: false,
      hasValidApiSession: () => true,
      activeSession: null,
      isProxyExpired: () => false,
      security: DEFAULT_SECURITY_STATE,
      safetyStatus: { trafficBlocked: false, webRtcProtected: false, filterActive: false },
    };
    const context = members as unknown as ControllerInstance;
    expect(context.getDiagnosticAccount()?.generation).toBe(0);
    const earlier = context.beginDiagnosticAccountChange();
    const latest = context.beginDiagnosticAccountChange();
    context.endDiagnosticAccountChange(earlier);
    expect(context.getDiagnosticAccount()).toBeNull();
    context.endDiagnosticAccountChange(latest);
    expect(context.getDiagnosticAccount()?.generation).toBe(latest);
  });

  it("measures server delays with just the deadline table and a monotonic clock", () => {
    const refusal = new ApiError("rate_limited", 429, 5);
    const creationDelay = new WeakMap<ApiError, number>();
    let now = 100;
    const members = { creationDelay, monotonicNow: () => now, serverDelayRemaining };
    const context = members as unknown as ControllerInstance;
    expect(context.serverDelayRemaining(refusal)).toBe(5_000);
    creationDelay.set(refusal, now + 5_000);
    now += 1_500;
    expect(context.serverDelayRemaining(refusal)).toBe(3_500);
    now += 4_000;
    expect(context.serverDelayRemaining(refusal)).toBe(0);
  });

  it("disconnects one controller without changing the other controller's route or credentials", async () => {
    const first = createHarness({ persisted: authenticatedState() });
    const second = createHarness({ persisted: authenticatedState() });
    const left = proxySession("left", "frankfurt-01");
    const right = proxySession("right", "frankfurt-02");
    first.api.sessions = [left];
    second.api.sessions = [right];
    const results = await Promise.all([
      first.controller.connect(left.locationId),
      second.controller.connect(right.locationId),
    ]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(first.controller.isSessionCurrentForProxyAuth(left)).toBe(true);
    expect(second.controller.isSessionCurrentForProxyAuth(left)).toBe(false);
    const before = second.controller.getSnapshot();
    expect(before).toMatchObject({ protected: true, activeLocationId: right.locationId });

    expect(await first.controller.disconnect()).toEqual({ ok: true });
    expect(await first.controller.getActiveSession()).toBeNull();
    expect(second.controller.getSnapshot()).toEqual(before);
    expect(second.controller.isSessionCurrentForProxyAuth(right)).toBe(true);
    expect(second.proxy.active?.id).toBe(right.id);
    expect(second.storage.transient.proxySession?.id).toBe(right.id);
    expect(second.api.revoked).toEqual([]);
  });
});
