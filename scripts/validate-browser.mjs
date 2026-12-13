// SPDX-License-Identifier: MPL-2.0

import { execFileSync, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertTarget, TARGETS } from "./targets.mjs";
import {
  canonical,
  inventorySha256,
  projectRoot,
  guardPath,
  runDirectory,
  scopedEnvironment,
  writeJson,
} from "./validation-common.mjs";
import { existingToolchain } from "./validation-toolchain.mjs";
import { verifyDist } from "./verify-dist.mjs";
import { readReleaseSources } from "./public-inputs.mjs";

import { assertNoBlockers, readStabilityRegister } from "./stability.mjs";

const [selected, ...filters] = process.argv.slice(2);
const qualify = selected === "--qualify";
const verifyOnly = selected === "--verify-only";
const targets = selected && !qualify && !verifyOnly ? [assertTarget(selected)] : TARGETS;
const preflight = filters.includes("--preflight");
if (
  (targets.length > 1 && filters.length) ||
  (preflight && filters.length !== 1) ||
  (selected === "firefox" && filters.length && !preflight)
)
  throw new Error(
    "Choose a single Chromium target for suite filters, or use one mode without filters.",
  );

function cleanCommit() {
  const git = (...args) =>
    execFileSync("git", args, { cwd: projectRoot, encoding: "utf8", windowsHide: true }).trim();
  if (git("rev-parse", "--show-prefix") || git("status", "--porcelain"))
    throw new Error("Release qualification requires a clean repository at its root");
  return git("rev-parse", "--verify", "HEAD");
}

const commit = qualify ? cleanCommit() : null;
const evidence = qualify ? runDirectory("qualification", commit.slice(0, 8)) : undefined;
if (qualify) {
  assertNoBlockers(readStabilityRegister());
  readReleaseSources();
  execFileSync(process.execPath, ["scripts/release-inputs.mjs", "--check"], {
    cwd: projectRoot,
    windowsHide: true,
  });
}
const environment = scopedEnvironment();
if (qualify) environment.EXTENSIONS_VALIDATION_OUTPUT = evidence;
const verified = {};
// Native suites run successively so they cannot contend for TLS ports or browser profiles.
for (const target of targets) {
  if (!preflight) {
    const { version, sourceSha256, files } = await verifyDist(target);
    verified[target] = { version, sourceSha256, distSha256: inventorySha256(files) };
    process.stdout.write(`Verified ${target} ${version} against sources\n`);
    if (verifyOnly) process.stdout.write(`${JSON.stringify({ target, ...verified[target] })}\n`);
  }
  if (verifyOnly) continue;
  // Locate the existing browser before the child receives an isolated LOCALAPPDATA.
  const toolchain =
    target === "firefox"
      ? undefined
      : await existingToolchain({ ...environment, EXTENSION_TARGET: target });
  const script =
    target === "firefox"
      ? "tests/browser/firefox/validate-browser.mjs"
      : "tests/browser/chromium/validate-browser.mjs";
  const status = await new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(guardPath).href, resolve(projectRoot, script), ...filters],
      {
        cwd: projectRoot,
        env: { ...environment, ...toolchain?.environment, EXTENSION_TARGET: target },
        stdio: "inherit",
        windowsHide: true,
      },
    );
    child.once("error", reject);
    child.once("close", done);
  });
  if (status !== 0) {
    process.exitCode = 1;
    break;
  }
}
if (qualify && !process.exitCode) {
  const { verifyChromiumQualification } =
    await import("../tests/browser/chromium/qualification.mjs");
  const { verifyFirefoxQualification } = await import("../tests/browser/firefox/qualification.mjs");
  const chromiumSuites = Object.fromEntries(
    ["chrome", "edge"].map((target) => [
      target,
      verifyChromiumQualification(evidence, target, verified[target]),
    ]),
  );
  const firefoxSuites = verifyFirefoxQualification(evidence, verified.firefox.distSha256);
  for (const target of targets) {
    const { version, sourceSha256, files } = await verifyDist(target);
    if (
      canonical(verified[target]) !==
      canonical({ version, sourceSha256, distSha256: inventorySha256(files) })
    )
      throw new Error(`Qualification inputs changed for ${target}`);
  }
  if (cleanCommit() !== commit) throw new Error("Commit changed during qualification");
  await writeJson(join(evidence, "qualification.json"), {
    commit,
    completedAt: new Date().toISOString(),
    targets: verified,
    chromiumSuites,
    firefoxSuites,
    success: true,
  });
  process.stdout.write(`Native qualification: ${evidence}\n`);
}
