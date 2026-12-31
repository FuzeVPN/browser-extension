// SPDX-License-Identifier: MPL-2.0

import {
  ConnectionJournal,
  type ConnectionTrace,
} from "../../src/core/background/connection-journal";

const NOW = Date.parse("2026-10-16T17:00:00Z");

function fixture() {
  let now = NOW;
  return {
    journal: new ConnectionJournal({ now: () => now }),
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe("local connection journal", () => {
  it("keeps only the latest 200 events and the inclusive ten-minute window", () => {
    const f = fixture();
    for (let index = 0; index < 205; index++) {
      f.setNow(NOW + index);
      f.journal.record({ event: "catalog", count: index, selectedPresent: false });
    }
    const retained = f.journal.snapshot();
    expect(retained).toHaveLength(200);
    expect(retained[0]).toMatchObject({ count: 5, sequence: 6 });
    expect(retained.at(-1)).toMatchObject({ count: 204, sequence: 205 });
    // The count and the export each leave out what is too old, whichever is read first.
    f.setNow(NOW + 600_005);
    expect(f.journal.snapshot()).toHaveLength(200);
    expect(f.journal.count()).toBe(200);
    f.setNow(NOW + 600_006);
    expect(f.journal.count()).toBe(199);
    expect(f.journal.snapshot()).toHaveLength(199);
    f.setNow(NOW + 600_205);
    expect(f.journal.snapshot()).toEqual([]);
    expect(f.journal.count()).toBe(0);
  });

  it("leaves out an event which a clock set back puts in the future", () => {
    const f = fixture();
    f.journal.record({ event: "catalog", count: 1, selectedPresent: false });
    f.setNow(NOW - 1);
    expect(f.journal.count()).toBe(0);
    expect(f.journal.snapshot()).toEqual([]);
  });

  it("records only fixed vocabulary, numbers and booleans", () => {
    const f = fixture();
    const known = {
      event: "failure",
      phase: "end",
      action: "connect",
      operation: 5,
      source: "api",
      reason: "catalog_missing",
      status: "error",
      error: "invalid_location",
      httpStatus: 400,
      count: 3,
      selectedPresent: false,
      requestedPresent: true,
      protected: false,
      protectionRequested: true,
      trafficBlocked: true,
    } as const;
    f.journal.record({
      ...known,
      token: "secret-token",
      locationId: "secret-location",
      address: "192.0.2.1",
      message: "https://private.invalid/",
    } as ConnectionTrace);
    f.journal.record({ event: "secret-event" } as unknown as ConnectionTrace);
    const snapshot = f.journal.snapshot();
    expect(snapshot).toEqual([{ ...known, at: NOW, sequence: 1 }]);
    expect(JSON.stringify(snapshot)).not.toMatch(/secret|192\.0\.2|private/);
  });

  it("rejects coercion, unbounded numbers and arbitrary error text on record", () => {
    const f = fixture();
    f.journal.record({
      event: "failure",
      action: "https://private.invalid/",
      operation: Infinity,
      source: ["api"],
      reason: "secret-reason",
      status: "secret-state",
      error: "secret-error",
      httpStatus: 600,
      count: -1,
      selectedPresent: 1,
      protected: "true",
      at: 1,
      sequence: 999,
      password: "secret-password",
    } as unknown as ConnectionTrace);
    f.journal.record({ event: ["command"] } as unknown as ConnectionTrace);
    f.journal.record({ event: "state", error: null, httpStatus: null, protected: true });
    expect(f.journal.snapshot()).toEqual([
      { event: "failure", at: NOW, sequence: 1 },
      { event: "state", error: null, httpStatus: null, protected: true, at: NOW, sequence: 2 },
    ]);
  });

  it("keeps recording and exporting although its observer fails", () => {
    const journal = new ConnectionJournal({
      now: () => NOW,
      onChanged: () => {
        throw new Error("observer_unavailable");
      },
    });
    expect(
      journal.record({ event: "state", status: "connected", protected: true }),
    ).toBeUndefined();
    expect(journal.snapshot()).toEqual([
      { event: "state", status: "connected", protected: true, at: NOW, sequence: 1 },
    ]);
    expect(() => journal.clear()).not.toThrow();
    expect(journal.snapshot()).toEqual([]);
  });

  it("exports copies", () => {
    const f = fixture();
    f.journal.record({ event: "state" });
    const old = f.journal.snapshot();
    old[0]!.event = "failure";
    f.journal.record({ event: "command", action: "get_snapshot" });
    expect(f.journal.snapshot()).toEqual([
      { event: "state", at: NOW, sequence: 1 },
      { event: "command", action: "get_snapshot", at: NOW, sequence: 2 },
    ]);
  });

  it("drops pre-clear command completions and operation traces while accepting new commands", () => {
    const f = fixture();
    const oldCommand = f.journal.capture();
    oldCommand({ event: "command", action: "connect", phase: "start" });
    oldCommand({ event: "target", operation: 7, source: "requested" });
    f.journal.clear();
    oldCommand({ event: "command", action: "connect", phase: "end" });
    oldCommand({ event: "failure", operation: 7, error: "network_error" });
    expect(f.journal.snapshot()).toEqual([]);
    f.journal.capture()({ event: "command", action: "disconnect", phase: "end" });
    f.journal.capture()({ event: "target", operation: 7, source: "automatic" });
    expect(f.journal.snapshot()).toEqual([
      expect.objectContaining({ event: "command", action: "disconnect" }),
      expect.objectContaining({ event: "target", operation: 7 }),
    ]);
  });

  it("invalidates work cleared before its first trace without retiring a reused operation ID", () => {
    const f = fixture();
    const oldOperation = f.journal.capture();
    f.journal.clear();
    oldOperation({ event: "catalog", operation: 1, count: 2 });
    oldOperation({ event: "target", operation: 1, source: "requested" });
    expect(f.journal.snapshot()).toEqual([]);
    f.journal.capture()({ event: "catalog", operation: 1, count: 3 });
    expect(f.journal.snapshot()).toEqual([
      expect.objectContaining({ event: "catalog", operation: 1, count: 3 }),
    ]);
  });
});
