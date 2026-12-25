// SPDX-License-Identifier: MPL-2.0

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface SessionCounts {
  attempts: number;
  creations: number;
}

const observationsUrl = pathToFileURL(
  resolve(import.meta.dirname, "../browser/observations.mjs"),
).href;
const { assertSingleConnection, assertNoApiRequests, checkBetweenRetries } = (await import(
  observationsUrl
)) as {
  assertSingleConnection: (before: SessionCounts, observed: SessionCounts) => void;
  assertNoApiRequests: (requests: { path: string; method: string }[]) => void;
  checkBetweenRetries: <T>(
    items: string[],
    steps: {
      open(): Promise<number>;
      check(item: string): Promise<void>;
      observe(): Promise<T>;
      assertQuiet(observed: T, item: string): void;
      now(): number;
    },
  ) => Promise<{ windows: number; repeated: string[] }>;
};

describe("native browser observations", () => {
  it("requires one connection through an IP outage and recovery, including failed attempts", () => {
    const before = { attempts: 5, creations: 3 };
    const unavailable = { attempts: 6, creations: 4 };
    expect(() => assertSingleConnection(before, unavailable)).not.toThrow();
    expect(() => assertSingleConnection(before, { ...unavailable })).not.toThrow();
    for (const observed of [
      before,
      { attempts: 7, creations: 4 },
      { attempts: 6, creations: 5 },
      { attempts: 7, creations: 5 },
    ]) {
      expect(() => assertSingleConnection(before, observed)).toThrow("one connection attempt");
    }
  });

  it.each(["/v1/me", "/v1/devices", "/v1/anything-else"])(
    "rejects a request to %s during a quiet worker restart",
    (path) => {
      expect(() => assertNoApiRequests([])).not.toThrow();
      expect(() => assertNoApiRequests([{ method: "GET", path }])).toThrow(
        "Unexpected API request",
      );
    },
  );
});

describe("checks made between two planned retries", () => {
  const items = Array.from({ length: 12 }, (_, index) => `item-${String(index)}`);

  /** A connection retried after ever longer delays, which asks the service once each time. */
  function connection(duration: (item: string, attempt: number) => number, leaking = "") {
    let time = 0;
    let deadline = 30;
    let delay = 30;
    let requests = 0;
    let opened = 0;
    const attempts = new Map<string, number>();
    const advance = (ms: number) => {
      time += ms;
      while (time >= deadline) {
        requests += 1;
        deadline += delay *= 2;
      }
    };
    return {
      attempts,
      run: () =>
        checkBetweenRetries(items, {
          now: () => time,
          open: async () => {
            if (opened) advance(Math.max(0, opened - time));
            opened = deadline;
            requests = 0;
            return deadline;
          },
          check: async (item) => {
            const attempt = (attempts.get(item) ?? 0) + 1;
            attempts.set(item, attempt);
            if (item === leaking) requests += 1;
            advance(duration(item, attempt));
          },
          observe: async () => requests,
          assertQuiet: (observed, item) => expect(observed, item).toBe(0),
        }),
    };
  }

  it("never counts a planned retry, however slow the computer is", async () => {
    for (const slowness of [1, 5, 9, 17, 28]) {
      const subject = connection(() => slowness);
      const { windows, repeated } = await subject.run();
      expect(windows > 1).toBe(slowness * items.length > 25);
      for (const item of items)
        expect(subject.attempts.get(item)).toBe(repeated.includes(item) ? 2 : 1);
    }
  });

  it.each(items)("still finds the request which the check of %s makes", async (item) => {
    for (const slowness of [1, 9, 28])
      await expect(connection(() => slowness, item).run()).rejects.toThrow(item);
  });

  it("makes a check again in full when a retry fell into it, and once only", async () => {
    const late = connection((item, attempt) => (item === "item-3" && attempt === 1 ? 40 : 1));
    expect(await late.run()).toEqual({ windows: 2, repeated: ["item-3"] });
    const endless = connection((item) => (item === "item-3" ? 1_000 : 1));
    await expect(endless.run()).rejects.toThrow("The check of item-3 outlasted two retry windows");
  });

  it("uses a single window for a connection which plans no retry", async () => {
    const check = vi.fn(async () => undefined);
    const steps = { check, observe: async () => 0, assertQuiet: () => undefined };
    expect(
      await checkBetweenRetries(items, { ...steps, open: async () => Infinity, now: () => 5 }),
    ).toEqual({ windows: 1, repeated: [] });
    expect(check).toHaveBeenCalledTimes(items.length);
  });
});
