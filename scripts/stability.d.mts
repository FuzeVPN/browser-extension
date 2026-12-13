// SPDX-License-Identifier: MPL-2.0

interface Finding {
  baseline: string;
  id: string;
  priority: "P1" | "P2" | "P3";
  group: number;
  status: "corrected" | "open" | "deferred";
  tests: string[];
}

export function readStabilityRegister(): Finding[];
export function assertNoBlockers(rows: Finding[]): void;
export function acceptanceResults(
  rows: Finding[],
  suites: { assertionResults: { title: string; status: string }[] }[],
): { total: number; passed: number; failures: { title: string; statuses: string[] }[] };
