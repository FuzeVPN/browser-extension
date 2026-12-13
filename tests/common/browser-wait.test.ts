// SPDX-License-Identifier: MPL-2.0

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { EventEmitter } from "node:events";

interface BrowserWaitModule {
  waitForPopupSignIn<T extends { profile: unknown; webLoginPending: boolean; status: string }>(
    read: () => Promise<T>,
  ): Promise<T>;
  waitForRead<T>(
    read: () => Promise<T>,
    matches: (value: T) => boolean | Promise<boolean>,
    options?: { timeoutMs?: number; intervalMs?: number; message?: string },
  ): Promise<T>;
  waitForFirefox<T>(
    read: () => Promise<T>,
    matches: (value: T) => boolean | Promise<boolean>,
    label: string,
    timeout?: number,
  ): Promise<T>;
}

const moduleUrl = pathToFileURL(
  resolve(import.meta.dirname, "../../scripts/browser-wait.mjs"),
).href;
const { waitForRead, waitForFirefox, waitForPopupSignIn } = (await import(
  moduleUrl
)) as BrowserWaitModule;
const qualificationUrl = pathToFileURL(
  resolve(import.meta.dirname, "../browser/firefox/qualification.mjs"),
).href;
const { waitForFirefoxExit } = (await import(qualificationUrl)) as {
  waitForFirefoxExit: (
    child: EventEmitter,
    mode: string,
    terminate: (child: EventEmitter) => void,
    timeout?: number,
  ) => Promise<number | null>;
};

describe("asynchronous browser state polling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits for sign-in to finish even if the popup already displays a profile", async () => {
    const ready = { profile: {}, status: "disconnected", webLoginPending: false };
    const read = vi
      .fn(async () => ready)
      .mockResolvedValueOnce({ ...ready, status: "connecting", webLoginPending: true })
      .mockResolvedValueOnce({ ...ready, webLoginPending: true });
    const connect = vi.fn();
    const operation = waitForPopupSignIn(read).then(connect);
    await vi.advanceTimersByTimeAsync(25);
    expect(connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    await operation;
    expect(connect).toHaveBeenCalledExactlyOnceWith(ready);
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { profile: null, status: "disconnected" },
    { profile: {}, status: "error" },
  ])("rejects a completed but invalid sign-in without polling again", async (state) => {
    const read = vi.fn(async () => ({ ...state, webLoginPending: false }));
    await expect(waitForPopupSignIn(read)).rejects.toThrow("Unexpected state after sign-in");
    expect(read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits through false asynchronous results and returns the matching snapshot", async () => {
    const connected = { status: "connected", trafficBlocked: false };
    const blocked = { status: "blocked", trafficBlocked: true };
    const read = vi.fn(async () => blocked).mockResolvedValueOnce(connected);
    const completed = vi.fn();
    const operation = waitForRead(read, async (value) => value.trafficBlocked, {
      timeoutMs: 100,
      intervalMs: 10,
    });
    void operation.then(completed);
    await vi.advanceTimersByTimeAsync(9);
    expect(read).toHaveBeenCalledOnce();
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(operation).resolves.toBe(blocked);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a permanently false condition at the deadline and stops polling", async () => {
    const read = vi.fn(async () => false);
    const operation = waitForRead(read, (value) => value, {
      timeoutMs: 100,
      intervalMs: 10,
      message: "Expected state never arrived",
    });
    const failure = expect(operation).rejects.toThrow("Expected state never arrived");
    await vi.advanceTimersByTimeAsync(100);
    await failure;
    const attempts = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(attempts);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("also bounds an unresolved browser read", async () => {
    const read = vi.fn(() => new Promise<boolean>(() => undefined));
    const operation = waitForRead(read, (value) => value, { timeoutMs: 100 });
    const failure = expect(operation).rejects.toThrow("Timed out waiting for browser state");
    await vi.advanceTimersByTimeAsync(100);
    await failure;
    expect(read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["read", "predicate"])("bounds an unresolved Firefox %s", async (step) => {
    const pending = new Promise<boolean>(() => undefined);
    const operation = waitForFirefox(
      async () => (step === "read" ? pending : true),
      () => (step === "predicate" ? pending : true),
      "popup",
      20,
    );
    const failure = expect(operation).rejects.toThrow("Firefox timed out after 20 ms: popup");
    await vi.advanceTimersByTimeAsync(20);
    await failure;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["read", "predicate"])("rejects a matching but late Firefox %s", async (step) => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const operation = waitForFirefox(
        async () => {
          if (step === "read") clock.mockReturnValue(19000);
          return true;
        },
        () => {
          if (step === "predicate") clock.mockReturnValue(19000);
          return true;
        },
        "popup",
      );
      await expect(operation).rejects.toThrow("Firefox timed out after 15000 ms: popup");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("terminates a stalled Firefox suite and rejects even if termination reports success", async () => {
    const child = new EventEmitter();
    const terminate = vi.fn(() => child.emit("close", 0));
    const operation = waitForFirefoxExit(child, "full", terminate, 100);
    const failure = expect(operation).rejects.toThrow("Firefox full exceeded 100 ms");
    await vi.advanceTimersByTimeAsync(100);
    await failure;
    expect(terminate).toHaveBeenCalledWith(child);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the Firefox watchdog and preserves an early child exit status", async () => {
    const child = new EventEmitter();
    const terminate = vi.fn();
    const operation = waitForFirefoxExit(child, "full", terminate, 100);
    child.emit("close", 2);
    await expect(operation).resolves.toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(terminate).not.toHaveBeenCalled();
  });
});
