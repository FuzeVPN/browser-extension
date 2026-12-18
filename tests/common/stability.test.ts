// SPDX-License-Identifier: MPL-2.0

import {
  acceptanceResults,
  assertNoBlockers,
  readStabilityRegister,
} from "../../scripts/stability.mjs";

describe("release stability", () => {
  const rows = readStabilityRegister();
  const baseline = rows.filter((row) => row.baseline === "1.1.7");

  it("retains the twelve groups, including the nine tooling findings", () => {
    expect(new Set(baseline.map((row) => row.group)).size).toBe(12);
    expect(
      ["P1", "P2", "P3"].map(
        (priority) => baseline.filter((row) => row.priority === priority).length,
      ),
    ).toEqual([1, 50, 36]);
    expect(baseline.filter((row) => row.tests.length === 0)).toEqual(
      baseline.filter((row) => row.group === 12),
    );
    expect(baseline.flatMap((row) => row.tests)).toHaveLength(143);
    expect(baseline.find((row) => row.id === "DG5")?.tests).toHaveLength(10);
    expect(rows.find((row) => row.baseline === "1.1.9" && row.id === "DG113")?.tests).toHaveLength(
      2,
    );
  });

  it.each(["P1", "P2"] as const)("blocks open and deferred %s findings", (priority) => {
    const row = baseline.find((entry) => entry.priority === priority)!;
    for (const status of ["open", "deferred"] as const)
      expect(() => assertNoBlockers([{ ...row, status }])).toThrow(row.id);
    expect(() => assertNoBlockers([{ ...row, status: "corrected" }])).not.toThrow();
  });

  it("reports missing, skipped, failed or duplicated cases even with the expected total", () => {
    const row = baseline.find((entry) => entry.tests.length === 5)!;
    const [first, second, third, fourth, fifth] = row.tests;
    const checks = [first!, first!, third!, fourth!, fifth!].map((title, i) => ({
      title,
      status: ["passed", "passed", "skipped", "failed", "passed"][i]!,
    }));
    const result = acceptanceResults([row], [{ assertionResults: checks }]);
    expect(result.passed).toBe(1);
    expect(result.failures.map((test) => test.title)).toEqual([first, second, third, fourth]);
  });
});
