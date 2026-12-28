// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertInsideProject } from "../../../scripts/validation-common.mjs";

// Keep the floor for each native suite independent of the child process. Extra
// checks are welcome, but cannot take the place of a missing restoration group.
const minimumChecks = {
  "web-auth-only": 19,
  "consent-only": 12,
  "proxy-conflict-only": 10,
  full: 72,
};
export const firefoxModes = Object.keys(minimumChecks);
export const accountEndpoints = ["/v1/locations", "/v1/me", "/v1/billing/subscription"];
const restorationChecks = [
  "open-page",
  "waking-request",
  ...accountEndpoints.map((path) => `cached-location:${path}`),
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

export function waitForFirefoxExit(child, mode, terminate, timeoutMs = 600_000) {
  return new Promise((resolve, reject) => {
    const expiresAt = performance.now() + timeoutMs;
    const failure = new Error(`Firefox ${mode} exceeded ${timeoutMs} ms`);
    const timer = setTimeout(() => {
      reject(failure);
      terminate(child);
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      if (performance.now() >= expiresAt) reject(failure);
      else resolve(status);
    });
  });
}

export function assertDelayedResponse(details, path, delayMs) {
  assert.equal(details.delayedEndpoint, path);
  assert.equal(details.delayMs, delayMs);
  assert(Number.isSafeInteger(details.cacheAgeMs) && details.cacheAgeMs >= 3_600_000);
  assert(Number.isSafeInteger(details.startedAt) && Number.isSafeInteger(details.elapsedMs));
  // An immediate duplicate of the target would also let the popup render
  // fresh data while the other response was held. Reject that case too.
  const delayed = details.apiRequests.filter(
    (request) => request.path === path || request.delayMs !== undefined,
  );
  assert(delayed.length > 0, `Missing delayed request for ${path}`);
  for (const request of delayed) {
    assert.equal(request.method, "GET");
    assert.equal(request.path, path);
    assert.equal(request.delayMs, delayMs);
    assert.equal(request.status, 200);
    assert(
      [request.at, request.heldAt, request.releasedAt].every(Number.isSafeInteger) &&
        details.startedAt <= request.at &&
        request.at <= request.heldAt &&
        request.releasedAt - request.heldAt >= delayMs &&
        request.releasedAt <= details.startedAt + details.elapsedMs,
      `Missing or incomplete ${delayMs} ms hold for ${path}`,
    );
  }
  return delayed[0];
}

/** How long the fixture holds one account response while a protected popup is restored. */
export const restorationHoldMs = 8_000;
/**
 * How long a wake may take to show or serve what it does not need the account for. It is less
 * than any wait which the extension could be in by mistake: 7 s for the browser to answer, 10 s
 * for the guard to hold a request, 8 s or more here for the account.
 */
export const usableAfterMs = 5_000;

export function assertDelayedRestoration(details, path) {
  const { heldAt, releasedAt } = assertDelayedResponse(details, path, restorationHoldMs);
  assert(
    details.samples.some(
      (sample) =>
        Number.isSafeInteger(sample.readStartedAt) &&
        Number.isSafeInteger(sample.ms) &&
        heldAt <= sample.readStartedAt &&
        sample.readStartedAt <= details.startedAt + sample.ms &&
        details.startedAt + sample.ms < releasedAt &&
        sample.ms < usableAfterMs &&
        sample.mainVisible === true &&
        sample.locationVisible === true &&
        sample.location?.includes("Paris") &&
        sample.protectText === "Déconnecter" &&
        (path === "/v1/locations" ||
          (sample.catalogOpen === true &&
            (sample.locations.includes("France") || sample.locations.includes("France — Paris")))),
    ),
    `Missing visible cached location during the delayed response for ${path}`,
  );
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
  if (
    mode === "web-auth-only" &&
    !report.checks.some(
      (check) =>
        check.name ===
        "Settings logout clears protection before and after the Firefox event page restarts",
    )
  )
    throw new Error("Missing Firefox settings logout check");
  if (mode === "full") {
    const observed = new Set(report.checks.map((check) => check.id));
    const missing = restorationChecks.filter((id) => !observed.has(id));
    if (missing.length)
      throw new Error(`Missing Firefox restoration checks: ${missing.join(", ")}`);
    const fresh = report.checks.find((entry) => entry.id === "waking-request").details;
    assert(
      Number.isSafeInteger(fresh.cacheAgeMs) &&
        fresh.cacheAgeMs >= 0 &&
        fresh.cacheAgeMs < 3_600_000,
    );
    assert.deepEqual(fresh.accountRequests, []);
    assert.equal(report.locationRestoration?.length, accountEndpoints.length);
    for (const path of accountEndpoints) {
      const check = report.checks.find((entry) => entry.id === `cached-location:${path}`);
      const details = report.locationRestoration.find((entry) => entry.delayedEndpoint === path);
      assert.deepEqual(check.details, details);
      assertDelayedRestoration(details, path);
    }
    assert.deepEqual(
      report.checks.find((entry) => entry.id === "disconnected-browsing").details,
      report.disconnectedRestoration,
    );
    assertDelayedResponse(report.disconnectedRestoration, "/v1/me", 12000);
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
