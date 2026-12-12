// SPDX-License-Identifier: MPL-2.0

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertInsideProject } from "../../../scripts/validation-common.mjs";

// Keep the floor for each native suite independent of the child process. Extra
// checks are welcome, but cannot take the place of a missing restoration group.
const minimumChecks = {
  "web-auth-only": 17,
  "consent-only": 12,
  "proxy-conflict-only": 8,
  full: 72,
};
export const firefoxModes = Object.keys(minimumChecks);
const restorationChecks = [
  "open-page",
  "waking-request",
  "cached-location:/v1/locations",
  "cached-location:/v1/me",
  "cached-location:/v1/billing/subscription",
  "disconnected-browsing",
  "missing-selection",
  "location-retry",
];

export function firefoxSuiteEnvironment(environment, mode) {
  if (!firefoxModes.includes(mode)) throw new Error(`Unknown Firefox suite: ${mode}`);
  const env = { ...environment };
  // Windows treats environment names case-insensitively, ordinary JS objects do not.
  for (const key of Object.keys(env))
    if (/^FIREFOX_(?:.+_ONLY|LOCATION_AUDIT)$/i.test(key)) delete env[key];
  if (mode !== "full") env[`FIREFOX_${mode.toUpperCase().replaceAll("-", "_")}`] = "1";
  return env;
}

export function assertFirefoxReport(report, mode) {
  if (
    !firefoxModes.includes(mode) ||
    report.mode !== mode ||
    report.success !== true ||
    report.distUnchanged !== true ||
    !Array.isArray(report.checks) ||
    report.checks.some((check) => check.passed !== true || !check.name) ||
    new Set(report.checks.map((check) => check.name)).size < minimumChecks[mode]
  )
    throw new Error(`Incomplete Firefox suite: ${mode}`);
  if (mode === "full") {
    const observed = new Set(report.checks.map((check) => check.id));
    const missing = restorationChecks.filter((id) => !observed.has(id));
    if (missing.length)
      throw new Error(`Missing Firefox restoration checks: ${missing.join(", ")}`);
  }
}

// Read only this qualification's fresh evidence. A zero exit code alone is
// insufficient if the child stopped before writing a complete matrix.
export function verifyFirefoxQualification(evidence, distSha256) {
  const root = assertInsideProject(join(evidence, "firefox"));
  const counts = {};
  for (const entry of readdirSync(root)) {
    if (!entry.endsWith("-runtime")) continue;
    const path = assertInsideProject(join(root, entry, "report.json"));
    const report = JSON.parse(readFileSync(path, "utf8"));
    assertFirefoxReport(report, report.mode);
    if (Object.hasOwn(counts, report.mode) || report.distSha256 !== distSha256)
      throw new Error(`Duplicate or mismatched Firefox suite: ${report.mode}`);
    counts[report.mode] = report.checks.length;
  }
  for (const mode of firefoxModes)
    if (!Object.hasOwn(counts, mode)) throw new Error(`Missing Firefox suite: ${mode}`);
  return counts;
}
