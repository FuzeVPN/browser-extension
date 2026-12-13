// SPDX-License-Identifier: MPL-2.0

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertInsideProject,
  inventorySha256,
  sha256,
} from "../../../scripts/validation-common.mjs";

// The runner and the parent use the same inventory of expected suites.
export const chromiumSuites = [
  {
    name: "diagnostics",
    script: "browser-diagnostics-check.mjs",
    output: "DIAGNOSTICS_OUTPUT",
    report: "report.json",
    scope: "Built diagnostics page; synthetic runtime, seventy locales and JSON download",
  },
  {
    name: "diagnostics-integration",
    script: "browser-diagnostics-integration-check.mjs",
    output: "DIAGNOSTICS_INTEGRATION_OUTPUT",
    report: "report.json",
    scope: "Built worker and diagnostics tab; intercepted synthetic API only",
  },
  {
    name: "security",
    script: "browser-security-check.mjs",
    report: "report.json",
    scope: "Built worker plus source network fixtures",
  },
  {
    name: "proxy-auth",
    script: "browser-proxy-auth-check.mjs",
    output: "PROXY_AUTH_OUTPUT",
    report: "browser-corrected.json",
    scope: "Built worker; synthetic API and local TLS proxy",
  },
  {
    name: "ipv4-transport",
    script: "browser-ipv4-transport-check.mjs",
    output: "IPV4_TRANSPORT_OUTPUT",
    report: "report.json",
    scope: "Built worker and popup; real authenticated TLS proxy and IPv4 provider failover",
  },
  {
    name: "device-identity",
    script: "browser-device-identity-check.mjs",
    stdoutReport: true,
    scope: "Source identity module in an isolated extension",
  },
  {
    name: "site-exclusions-network",
    script: "browser-site-exclusions-network-check.mjs",
    output: "SITE_EXCLUSIONS_NETWORK_OUTPUT",
    report: "report.json",
    scope: "Built worker; synthetic API and local network fixtures",
  },
  {
    name: "network-fixes",
    script: "browser-network-fixes-check.mjs",
    output: "NETWORK_FIXES_OUTPUT",
    report: "browser-network-fixes-report.json",
    scope: "Source controller/network modules with synthetic dependencies",
  },
  {
    name: "popup-regressions",
    script: "browser-popup-regressions.mjs",
    output: "POPUP_REGRESSION_OUTPUT",
    report: "browser-popup-regressions.json",
    scope: "Built worker and popup; synthetic API",
  },
  {
    name: "popup-audit-fixes",
    script: "browser-popup-audit-fixes-check.mjs",
    output: "POPUP_AUDIT_FIXES_OUTPUT",
    report: "browser-popup-audit-fixes.json",
    scope: "Built popup and synthetic runtime",
  },
  {
    name: "web-login-ui",
    script: "browser-web-login-ui-check.mjs",
    output: "WEB_LOGIN_UI_OUTPUT",
    report: "report.json",
    scope:
      "Built popup; centralized web login, explicit protection release, seventy locales and synthetic runtime",
  },
  {
    name: "web-auth-integration",
    script: "browser-web-auth-integration-check.mjs",
    output: "WEB_AUTH_INTEGRATION_OUTPUT",
    report: "report.json",
    scope: "Built extension; browser identity web flow and synthetic authorization API only",
  },
  {
    name: "legacy-worker",
    script: "browser-legacy-worker-check.mjs",
    output: "LEGACY_WORKER_OUTPUT",
    report: "report.json",
    scope: "Built popup and synthetic historical worker",
  },
  {
    name: "site-exclusions-ui",
    script: "browser-site-exclusions-ui-check.mjs",
    output: "SITE_EXCLUSIONS_UI_OUTPUT",
    report: "report.json",
    scope: "Built popup and synthetic runtime",
  },
  {
    name: "experience",
    script: "browser-experience-check.mjs",
    output: "EXPERIENCE_OUTPUT",
    report: "browser-experience-check.json",
    scope: "Built worker and popup; synthetic API and ipify",
  },
  {
    name: "logout-contracts",
    script: "browser-logout-contracts-check.mjs",
    output: "LOGOUT_CONTRACTS_OUTPUT",
    report: "report.json",
    scope: "Built worker and popup; synthetic API",
  },
  {
    name: "session-renewal",
    script: "browser-session-renewal-check.mjs",
    output: "SESSION_RENEWAL_OUTPUT",
    report: "report.json",
    scope: "Built worker and popup; synthetic API with renewable account sessions",
  },
  {
    name: "capacity-ui",
    script: "browser-capacity-ui-check.mjs",
    output: "CAPACITY_UI_OUTPUT",
    report: "report.json",
    scope: "Built popup; synthetic runtime, catalog capacity states and RTL locales",
  },
  {
    name: "capacity-integration",
    script: "browser-capacity-integration-check.mjs",
    output: "CAPACITY_INTEGRATION_OUTPUT",
    report: "report.json",
    scope: "Built worker; intercepted synthetic API capacity refusals and catalog refresh",
  },
  {
    name: "proxy-conflict",
    script: "browser-proxy-conflict-check.mjs",
    output: "PROXY_CONFLICT_OUTPUT",
    report: "report.json",
    scope:
      "Built worker and popup beside a second extension which takes, then gives back, the proxy; intercepted synthetic API",
  },
  {
    name: "ad-blocker",
    script: "browser-ad-blocker-check.mjs",
    output: "AD_BLOCKER_OUTPUT",
    report: "report.json",
    scope:
      "Built worker and popup; intercepted synthetic API which records the ad blocker choice of the account",
  },
  {
    name: "location-hierarchy",
    script: "browser-location-hierarchy-check.mjs",
    output: "LOCATION_HIERARCHY_OUTPUT",
    report: "report.json",
    scope:
      "Built popup; country and city selection, disclosure, keyboard, refresh and seventy locales",
  },
];

export function inputPin(inputs) {
  return {
    sourcesSha256: inventorySha256(inputs.sources),
    distSha256: inventorySha256(inputs.dist),
    manifestSha256: inputs.dist["manifest.json"],
    workerSha256: inputs.dist["background/service-worker.js"],
  };
}

export function inspectReport(report, suite, browserVersion) {
  // Only device identity reports a count on stdout instead of individual checks.
  const rows = Array.isArray(report?.checks) ? report.checks : [];
  const checks = suite.stdoutReport ? report?.checks : rows.length;
  const failedChecks = rows.filter(
    (check) => check?.passed !== true || typeof check.name !== "string" || !check.name.trim(),
  ).length;
  const valid =
    Number.isSafeInteger(checks) &&
    checks > 0 &&
    failedChecks === 0 &&
    new Set(rows.map((check) => check.name)).size === rows.length &&
    (report.chromium === undefined || report.chromium === browserVersion) &&
    report.passed !== false &&
    report.success !== false &&
    report.completed !== false &&
    (report.result === undefined || report.result === "PASS") &&
    !report.failure &&
    (report.pageErrors === undefined ||
      (Array.isArray(report.pageErrors) && report.pageErrors.length === 0));
  return { checks: Number.isSafeInteger(checks) ? checks : 0, failedChecks, valid };
}

// Each qualification starts in its own new directory. Never use a previous
// successful run or combine the results of several filtered runs.
export function verifyChromiumQualification(evidence, target, candidate) {
  if (!["chrome", "edge"].includes(target)) throw new Error("Unknown Chromium target");
  const root = assertInsideProject(join(evidence, `browser-${target}`));
  const runs = readdirSync(root).filter((entry) => entry.endsWith("-run"));
  if (runs.length !== 1) throw new Error(`Expected one ${target} run, found ${runs.length}`);
  const read = (file) => readFileSync(assertInsideProject(join(root, runs[0], file)));
  const json = (file) => JSON.parse(read(file).toString("utf8"));
  const summary = json("summary.json");
  const inputs = json("inputs.json");
  const pin = inputPin(inputs);
  if (
    summary.version !== candidate.version ||
    summary.inputInventory !== "inputs.json" ||
    pin.sourcesSha256 !== candidate.sourceSha256 ||
    pin.distSha256 !== candidate.distSha256 ||
    !pin.manifestSha256 ||
    !pin.workerSha256 ||
    !isDeepStrictEqual(summary.pin, pin)
  )
    throw new Error(`Mismatched ${target} qualification inputs`);

  const browserVersion = json("toolchain.json").chromium?.version;
  if (
    typeof browserVersion !== "string" ||
    !browserVersion.trim() ||
    summary.toolchain !== "toolchain.json" ||
    summary.success !== true ||
    summary.completeMatrix !== true ||
    summary.inputFilesStable !== true ||
    !Array.isArray(summary.suites) ||
    summary.suites.length !== chromiumSuites.length
  )
    throw new Error(`Incomplete ${target} qualification matrix`);

  const counts = {};
  for (const suite of chromiumSuites) {
    const entry = summary.suites.find((row) => row.suite === suite.name);
    const reportFile = `${suite.name}/${suite.report ?? "report.json"}`;
    const scriptSha256 = inputs.sources[`tests/browser/chromium/${suite.script}`];
    if (
      !entry ||
      entry.passed !== true ||
      entry.inputFilesStable !== true ||
      entry.exitCode !== 0 ||
      entry.timedOut !== false ||
      entry.failedChecks !== 0 ||
      entry.reportError !== null ||
      entry.report !== reportFile ||
      entry.script !== suite.script ||
      !scriptSha256 ||
      entry.scriptSha256 !== scriptSha256 ||
      !isDeepStrictEqual(entry.before, pin) ||
      !isDeepStrictEqual(entry.after, pin) ||
      !isDeepStrictEqual(json(`${suite.name}/execution.json`), entry)
    )
      throw new Error(`Incomplete or mismatched ${target} suite: ${suite.name}`);

    const bytes = read(reportFile);
    const report = JSON.parse(bytes.toString("utf8"));
    const { valid, checks } = inspectReport(report, suite, browserVersion);
    if (
      !valid ||
      checks !== entry.checks ||
      entry.chromium !== (report.chromium ?? null) ||
      entry.reportSha256 !== sha256(bytes)
    )
      throw new Error(`Invalid ${target} report: ${suite.name}`);
    counts[suite.name] = checks;
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (summary.passedChecks !== total || summary.totalChecks !== total)
    throw new Error(`Mismatched ${target} check totals`);
  return counts;
}
