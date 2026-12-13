// SPDX-License-Identifier: MPL-2.0

interface ChromiumSuite {
  name: string;
  script: string;
  report?: string;
  stdoutReport?: boolean;
}

export const chromiumSuites: readonly ChromiumSuite[];
export function inputPin(inputs: {
  sources: Record<string, string>;
  dist: Record<string, string>;
}): {
  sourcesSha256: string;
  distSha256: string;
  manifestSha256: string;
  workerSha256: string;
};
export function inspectReport(
  report: unknown,
  suite: ChromiumSuite,
  browserVersion: string,
): { checks: number; failedChecks: number; valid: boolean };
export function verifyChromiumQualification(
  evidence: string,
  target: "chrome" | "edge",
  candidate: { version: string; sourceSha256: string; distSha256: string },
): Record<string, number>;
