// SPDX-License-Identifier: MPL-2.0

import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import {
  fileHashes,
  formatJsonTree,
  guardPath,
  projectRoot,
  runDirectory,
  assertInsideProject,
  scopedEnvironment,
  sha256,
  sourceHashes,
  writeJson,
} from "../../../scripts/validation-common.mjs";
import { existingToolchain } from "../../../scripts/validation-toolchain.mjs";
import { chromiumSuites as suites, inputPin, inspectReport } from "./qualification.mjs";

const target = process.env.EXTENSION_TARGET || "chrome";
if (!["chrome", "edge"].includes(target)) throw new Error("Chromium target must be chrome or edge");
const targetDist = assertInsideProject(join(projectRoot, "dist", target));

const args = process.argv.slice(2);
if (
  args.some((value) => value !== "--preflight" && !suites.some((suite) => suite.name === value))
) {
  throw new Error(
    `Usage: node run-browser.mjs [--preflight | ${suites.map((suite) => suite.name).join(" | ")}]`,
  );
}
const environment = scopedEnvironment();
const toolchain = await existingToolchain(environment);
Object.assign(process.env, environment, toolchain.environment);
await import(pathToFileURL(guardPath).href);
process.chdir(projectRoot);
const output = runDirectory(
  `browser-${target}`,
  args.includes("--preflight") ? "preflight" : "run",
);
await writeJson(join(output, "toolchain.json"), toolchain.evidence);
process.stdout.write(`Validation evidence: ${output}\n`);
if (args.includes("--preflight")) {
  process.stdout.write(`${JSON.stringify(toolchain.evidence, null, 2)}\n`);
} else {
  const selected = args.length ? suites.filter((suite) => args.includes(suite.name)) : suites;
  const inputs = captureInputs();
  await writeJson(join(output, "inputs.json"), inputs);
  const manifest = JSON.parse(readFileSync(join(targetDist, "manifest.json")));
  const packageInfo = JSON.parse(readFileSync(join(projectRoot, "package.json")));
  if (manifest.version !== packageInfo.version)
    throw new Error("Rebuild first: package and dist versions differ.");
  const summary = {
    startedAt: new Date().toISOString(),
    version: manifest.version,
    completeMatrix: selected.length === suites.length,
    toolchain: "toolchain.json",
    inputInventory: "inputs.json",
    pin: inputPin(inputs),
    suites: [],
    scope:
      "Existing Chromium suites; synthetic accounts/API/ipify and loopback fixtures. No production validation.",
    limitations: [
      "Source fixtures and mocked popup suites are identified separately from tests of the packaged worker.",
      "Node writes outside ExtensionsV2 are rejected. Native browser/Python output confinement uses scoped environment and isolated profile arguments, not an OS sandbox.",
      "Chrome 116, production infrastructure and exhaustive DNS/IPv6/WebRTC leak absence are not validated.",
    ],
  };
  const profileRoot = assertInsideProject(join(projectRoot, "node_modules/.cache/validation"));
  mkdirSync(profileRoot, { recursive: true });
  const profileRun = mkdtempSync(join(profileRoot, "b-"));
  for (const suite of selected) {
    const suiteDirectory = join(output, suite.name);
    mkdirSync(suiteDirectory, { recursive: true });
    // Keep native profile paths short enough for Chromium's Windows IndexedDB backend.
    const temporary = assertInsideProject(join(profileRun, String(selected.indexOf(suite))));
    mkdirSync(temporary, { recursive: true });
    const before = inputPin(captureInputs());
    process.stdout.write(`Running ${suite.name}...\n`);
    const startedAt = new Date().toISOString();
    const result = await runChild(join(import.meta.dirname, suite.script), suiteDirectory, {
      ...environment,
      ...toolchain.environment,
      TMP: temporary,
      TEMP: temporary,
      TMPDIR: temporary,
      CHROME_EXTENSION_DIR: targetDist,
      EXTENSION_PATH: targetDist,
      ...(suite.output ? { [suite.output]: suiteDirectory } : {}),
    });
    let report;
    let reportPath;
    let originalReportPath;
    let reportError;
    try {
      if (suite.stdoutReport) {
        report = result.stdout
          .split(/\r?\n/)
          .filter((line) => line.startsWith("{"))
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .findLast((value) => value && typeof value.checks === "number");
        if (!report) throw new Error("No identity summary in stdout");
        reportPath = join(suiteDirectory, "report.json");
        await writeJson(reportPath, report);
      } else {
        originalReportPath =
          findReport(suiteDirectory, suite.report) || findReport(temporary, suite.report);
        if (!originalReportPath) throw new Error(`Missing report ${suite.report}`);
        report = JSON.parse(readFileSync(originalReportPath, "utf8"));
        // Keep the machine-readable proof outside disposable browser profiles and caches.
        reportPath = join(suiteDirectory, suite.report);
        await writeJson(reportPath, report);
      }
    } catch (error) {
      reportError = String(error.message || error);
    }
    try {
      await formatJsonTree(suiteDirectory);
    } catch (error) {
      // A suite cut off leaves truncated files: its failure is recorded all the same.
      reportError ??= String(error.message || error);
    }
    if (reportPath) await writeJson(reportPath, report);
    const after = inputPin(captureInputs());
    const stable =
      JSON.stringify(before) === JSON.stringify(after) &&
      JSON.stringify(before) === JSON.stringify(summary.pin);
    const { checks, failedChecks, valid } = inspectReport(
      report,
      suite,
      toolchain.evidence.chromium.version,
    );
    const passed = result.exitCode === 0 && !result.timedOut && !reportError && valid && stable;
    const entry = {
      suite: suite.name,
      script: suite.script,
      scriptSha256: sha256(readFileSync(join(import.meta.dirname, suite.script))),
      scope: suite.scope,
      startedAt,
      completedAt: new Date().toISOString(),
      passed,
      checks,
      failedChecks,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      temporaryDirectory: relative(projectRoot, temporary).replaceAll("\\", "/"),
      chromium: report?.chromium || null,
      inputFilesStable: stable,
      before,
      after,
      report: reportPath ? relative(output, reportPath).replaceAll("\\", "/") : null,
      originalReport: originalReportPath
        ? relative(projectRoot, originalReportPath).replaceAll("\\", "/")
        : null,
      reportSha256: reportPath ? sha256(readFileSync(reportPath)) : null,
      reportError: reportError || null,
    };
    summary.suites.push(entry);
    await writeJson(join(suiteDirectory, "execution.json"), entry);
    await writeJson(join(output, "summary.json"), summary);
    process.stdout.write(
      `${passed ? "PASS" : "FAIL"} ${suite.name}: ${checks} checks; inputs ${stable ? "stable" : "changed"}\n`,
    );
  }
  summary.completedAt = new Date().toISOString();
  summary.success = summary.suites.every((suite) => suite.passed);
  summary.passedChecks = summary.suites
    .filter((suite) => suite.passed)
    .reduce((sum, suite) => sum + suite.checks, 0);
  summary.totalChecks = summary.suites.reduce((sum, suite) => sum + suite.checks, 0);
  summary.inputFilesStable =
    JSON.stringify(summary.pin) === JSON.stringify(inputPin(captureInputs()));
  summary.success &&= summary.inputFilesStable;
  await writeJson(join(output, "summary.json"), summary);
  if (!summary.success) process.exitCode = 1;
  process.stdout.write(
    `${summary.success ? "PASS" : "FAIL"}: ${summary.passedChecks}/${summary.totalChecks} checks; ${summary.suites.length} suites\n`,
  );
}

function captureInputs() {
  return { sources: sourceHashes(), dist: fileHashes(targetDist) };
}
function findReport(directory, filename) {
  const direct = join(directory, filename);
  if (existsSync(direct)) return direct;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      ["profile", "appdata", "local-appdata"].includes(entry.name)
    )
      continue;
    const found = findReport(join(directory, entry.name), filename);
    if (found) return found;
  }
  return null;
}
function runChild(script, outputDirectory, env) {
  return new Promise((done) => {
    const log = createWriteStream(join(outputDirectory, "run.log"));
    const preload = `--import=${JSON.stringify(pathToFileURL(guardPath).href)}`;
    const child = spawn(process.execPath, ["--import", pathToFileURL(guardPath).href, script], {
      cwd: projectRoot,
      env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS || ""} ${preload}`.trim() },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      log.write(chunk);
    });
    child.stderr.on("data", (chunk) => log.write(chunk));
    child.on("error", (error) => log.write(`${error.stack || error}\n`));
    const timeout = setTimeout(() => {
      timedOut = true;
      log.write(
        "Runner timeout after five minutes; terminating only this validation child tree.\n",
      );
      if (process.platform === "win32" && child.pid)
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      else child.kill("SIGTERM");
    }, 300000);
    child.on("close", (exitCode) => {
      clearTimeout(timeout);
      log.end(() => done({ exitCode, stdout, timedOut }));
    });
  });
}
