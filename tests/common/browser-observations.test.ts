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
const { assertSingleConnection, assertNoApiRequests } = (await import(observationsUrl)) as {
  assertSingleConnection: (before: SessionCounts, observed: SessionCounts) => void;
  assertNoApiRequests: (requests: { path: string; method: string }[]) => void;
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
