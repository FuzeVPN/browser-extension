// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";

export function readStabilityRegister() {
  const rows = JSON.parse(readFileSync(new URL("./stability.json", import.meta.url), "utf8"));
  if (!Array.isArray(rows) || !rows.length) throw new Error("Missing stability register");
  const keys = new Set();
  const names = new Set();
  for (const row of rows) {
    const key = row.baseline + "/" + row.id;
    if (
      !/^\d+\.\d+\.\d+$/.test(row.baseline) ||
      !/^[A-Z]+[0-9]+$/.test(row.id) ||
      keys.has(key) ||
      !Number.isInteger(row.group) ||
      row.group < 1 ||
      !["P1", "P2", "P3"].includes(row.priority) ||
      !["open", "corrected", "deferred"].includes(row.status) ||
      !Array.isArray(row.tests)
    )
      throw new Error("Invalid stability record " + key);
    keys.add(key);
    for (const name of row.tests) {
      if (!name.startsWith("OK " + row.id + " ") || names.has(name))
        throw new Error("Invalid acceptance test " + name);
      names.add(name);
    }
  }
  return rows;
}

// Every P2 in the current register is release blocking until corrected.
export function assertNoBlockers(rows) {
  const open = rows
    .filter((row) => row.priority !== "P3" && row.status !== "corrected")
    .map((row) => row.baseline + "/" + row.id);
  if (open.length) throw new Error("Release blocked by " + open.join(", "));
}

export function acceptanceResults(rows, suites) {
  const tests = new Map(rows.flatMap((row) => row.tests).map((name) => [name, []]));
  for (const suite of suites)
    for (const test of suite.assertionResults) tests.get(test.title)?.push(test.status);
  const failures = Array.from(tests, ([title, statuses]) => ({ title, statuses })).filter(
    ({ statuses }) => statuses.length !== 1 || statuses[0] !== "passed",
  );
  return { total: tests.size, passed: tests.size - failures.length, failures };
}
