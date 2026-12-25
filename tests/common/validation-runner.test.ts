// SPDX-License-Identifier: MPL-2.0

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const fixtureRoot = join(root, "audit/local/validation-runner");
const fixturePrefix = join(fixtureRoot, "fixture-");
const fixtures: string[] = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) {
    if (!directory.startsWith(fixturePrefix)) throw new Error("Invalid runner fixture path");
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("validation runner result", () => {
  it("isolates Chromium diagnostic profiles from deep temporary and report paths", () => {
    const fixture = createFixture();
    const suite = "tests/browser/chromium/browser-diagnostics-integration-check.mjs";
    mkdirSync(dirname(join(fixture, suite)), { recursive: true });
    for (const file of [
      suite,
      "tests/browser/chromium/synthetic-web-auth.mjs",
      "tests/browser/chromium/page-error-events.mjs",
      "tests/browser/account-context.mjs",
      "scripts/browser-wait.mjs",
    ])
      copyFileSync(join(root, file), join(fixture, file));

    // Capture the path passed to Playwright without starting a browser. The suite
    // records the sentinel in its normal failure report even on a direct launch.
    const playwright = join(fixture, "playwright.mjs");
    writeFileSync(
      playwright,
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export const chromium = {
  async launchPersistentContext(userDataDir) {
    writeFileSync(join(process.env.DIAGNOSTICS_INTEGRATION_OUTPUT, "profile.txt"), userDataDir);
    throw new Error("PROFILE_CAPTURED");
  }
};
`,
    );
    const temporary = join(fixture, "audit/local", "t".repeat(64), "tmp");
    const evidence = join(fixture, "audit/local/qualification", "r".repeat(32));
    mkdirSync(temporary, { recursive: true });
    const profiles = new Set<string>();
    for (const target of ["chrome", "edge"]) {
      const output = join(evidence, "browser-" + target, "diagnostics-integration");
      const result = spawnSync(process.execPath, [suite], {
        cwd: fixture,
        env: {
          ...process.env,
          EXTENSION_TARGET: target,
          PLAYWRIGHT_MODULE_PATH: playwright,
          CHROMIUM_EXECUTABLE: "unused",
          TMP: temporary,
          TEMP: temporary,
          TMPDIR: temporary,
          EXTENSIONS_VALIDATION_OUTPUT: evidence,
          DIAGNOSTICS_INTEGRATION_OUTPUT: output,
        },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      expect(result.status, result.stderr).toBe(1);
      const profile = readFileSync(join(output, "profile.txt"), "utf8");
      expect(JSON.parse(readFileSync(join(output, "report.json"), "utf8"))).toMatchObject({
        failure: { message: "PROFILE_CAPTURED" },
        profileDirectory: relative(fixture, profile).replaceAll("\\", "/"),
      });
      expect(dirname(profile)).toBe(join(fixture, "node_modules/.cache/validation"));
      expect(basename(profile)).toMatch(/^p-[a-zA-Z0-9]{6}$/u);
      expect(statSync(profile).isDirectory()).toBe(true);
      profiles.add(profile);
    }
    expect(profiles.size).toBe(2);
  });

  it("isolates Firefox selectors and requires a complete, matching set of runtime reports", () => {
    const fixture = createFixture();
    const directory = join(fixture, "tests/browser/firefox");
    mkdirSync(directory, { recursive: true });
    copyFileSync(
      join(root, "tests/browser/firefox/qualification.mjs"),
      join(directory, "qualification.mjs"),
    );
    writeFileSync(
      join(fixture, "probe.mjs"),
      `import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertFirefoxReport, firefoxSuiteEnvironment, verifyFirefoxQualification,
} from "./tests/browser/firefox/qualification.mjs";
const evidence = join(import.meta.dirname, "evidence");
const counts = { "web-auth-only": 18, "consent-only": 12, "proxy-conflict-only": 10, full: 72 };
const ids = ["open-page", "waking-request", "cached-location:/v1/locations",
  "cached-location:/v1/me", "cached-location:/v1/billing/subscription",
  "disconnected-browsing", "missing-selection", "location-retry"];
const base = { FIREFOX_EXECUTABLE: "firefox.exe", FIREFOX_LOCATION_AUDIT: "baseline-disconnected",
  firefox_location_audit: "baseline", FIREFOX_DESIGN_ONLY: "1", FIREFOX_LEGAL_ONLY: "1",
  FIREFOX_WEB_AUTH_ONLY: "1", FIREFOX_PROXY_CONFLICT_ONLY: "1", FIREFOX_CONSENT_ONLY: "1" };
function save(name, report) {
  const dir = join(evidence, "firefox", name + "-runtime");
  mkdirSync(dir, {recursive:true});
  writeFileSync(join(dir, "report.json"), JSON.stringify(report));
}
function delayed(delayedEndpoint, delayMs) {
  return {
    delayedEndpoint, delayMs, cacheAgeMs:86400000, startedAt:1000, elapsedMs:delayMs+600,
    apiRequests:[{path:delayedEndpoint,method:"GET",at:1100,heldAt:1110,
      releasedAt:1110+delayMs,status:200,delayMs}],
    samples:[{ms:500,readStartedAt:1400,mainVisible:true,locationVisible:true,
      location:"Paris",protectText:"Déconnecter",catalogOpen:true,locations:["France"]}],
  };
}
for (const [mode, length] of Object.entries(counts)) {
  const expected = { FIREFOX_EXECUTABLE: "firefox.exe" };
  if (mode === "web-auth-only") expected.FIREFOX_WEB_AUTH_ONLY = "1";
  if (mode === "consent-only") expected.FIREFOX_CONSENT_ONLY = "1";
  if (mode === "proxy-conflict-only") expected.FIREFOX_PROXY_CONFLICT_ONLY = "1";
  assert.deepEqual(firefoxSuiteEnvironment(base, mode), expected);
  const checks = Array.from({length}, (_,i) => ({name:"check "+i, passed:true,
    id:mode === "full" ? ids[i] : undefined}));
  const report = {mode, checks, distSha256:"current", success:true, distUnchanged:true};
  if (mode === "web-auth-only") {
    assert.throws(() => assertFirefoxReport(report, mode), /settings logout/);
    checks.at(-1).name = "Settings logout clears protection before and after the Firefox event page restarts";
  }
  if (mode === "full") {
    checks.find(c => c.id === "waking-request").details = {cacheAgeMs:1000,accountRequests:[]};
    report.locationRestoration = checks.filter(c => c.id?.startsWith("cached-location:"))
      .map(check => check.details = delayed(check.id.split(":")[1],4000));
    report.disconnectedRestoration = delayed("/v1/me",12000);
    checks.find(c => c.id === "disconnected-browsing").details = report.disconnectedRestoration;
  }
  assertFirefoxReport(report, mode);
  assert.throws(() => assertFirefoxReport({...report, checks: checks.slice(1)}, mode));
  assert.throws(() => assertFirefoxReport({...report, distUnchanged:false}, mode));
  if (mode === "full") {
    assert.throws(() => verifyFirefoxQualification(evidence, "current"), /Missing Firefox suite/);
    assert.throws(() => assertFirefoxReport({...report, mode:"location-audit"}, mode));
    for (const id of ids) {
      save(mode, {...report, checks:checks.map(c => c.id===id ? {...c, id:undefined} : c)});
      assert.throws(() => verifyFirefoxQualification(evidence,"current"), /restoration checks/);
    }
    for (const mutate of [
      d => { d.apiRequests = []; },
      d => { d.apiRequests[0].path = "/v1/locations"; },
      d => { d.apiRequests.push({path:"/v1/me",method:"GET",at:1200}); },
      d => { delete d.apiRequests[0].heldAt; },
      d => { delete d.apiRequests[0].releasedAt; },
      d => { d.apiRequests[0].releasedAt--; },
      d => { d.apiRequests[0].status = 503; },
      d => { d.cacheAgeMs = 100; },
      d => { d.samples[0].readStartedAt = 1050; },
      d => { d.samples[0].ms = 4200; },
      d => { d.samples[0].catalogOpen = false; },
      d => { d.samples[0].locationVisible = false; },
    ]) {
      const stale = structuredClone(report);
      mutate(stale.locationRestoration.find(d => d.delayedEndpoint === "/v1/me"));
      save(mode, stale);
      assert.throws(() => verifyFirefoxQualification(evidence,"current"));
    }
  }
  save(mode, report);
}
assert.deepEqual(verifyFirefoxQualification(evidence,"current"),counts);
assert.throws(() => verifyFirefoxQualification(evidence,"stale"),/mismatched/);
`,
    );
    const result = spawnSync(process.execPath, ["probe.mjs"], {
      cwd: fixture,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    { pass: true, mutate: false, unhandledErrors: 0, exitCode: 0, success: true },
    { pass: false, mutate: false, unhandledErrors: 0, exitCode: 0, success: false },
    { pass: true, mutate: true, unhandledErrors: 0, exitCode: 0, success: false },
    { pass: true, mutate: false, unhandledErrors: 1, exitCode: 0, success: false },
    { pass: true, mutate: false, unhandledErrors: 0, exitCode: 7, success: false },
  ])(
    "reports success=$success for passing=$pass, mutation=$mutate, errors=$unhandledErrors and exit=$exitCode",
    ({ pass, mutate, unhandledErrors, exitCode, success }) => {
      const fixture = createFixture();
      const result = spawnSync(process.execPath, [join(fixture, "scripts/validate-tests.mjs")], {
        cwd: fixture,
        env: {
          ...process.env,
          EXTENSIONS_VALIDATION_OUTPUT: "evidence",
          CHROME_VALIDATION_ROOT: fixture,
          RUNNER_FIXTURE_PASS: String(pass),
          RUNNER_FIXTURE_MUTATE: String(mutate),
          RUNNER_FIXTURE_UNHANDLED_ERRORS: String(unhandledErrors),
          RUNNER_FIXTURE_EXIT_CODE: String(exitCode),
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      const expectedExitCode = success ? 0 : exitCode || 1;
      expect(result.status, result.stderr).toBe(expectedExitCode);
      expect(readReport(fixture, "run.json")).toMatchObject({
        success,
        total: 1,
        passed: pass ? 1 : 0,
        acceptance: { total: 1, passed: pass ? 1 : 0 },
        failed: pass ? 0 : 1,
        inputFilesStable: !mutate,
        changedInputs: mutate ? ["src/fixture.ts"] : [],
        unhandledErrors,
        exitCode: expectedExitCode,
      });
    },
  );

  it.each([false, true])(
    "records the real Vitest outcome when an assertion passes and unhandled rejection=%s",
    (reject) => {
      const fixture = createFixture(true);
      writeFileSync(
        join(fixture, "tests/rejection.test.ts"),
        `it("OK UT1 passes its assertion", async () => {
  if (${String(reject)})
    setTimeout(() => { void Promise.reject(new Error("RUNNER_UNHANDLED_REJECTION")); }, 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(true).toBe(true);
});
`,
      );
      const result = spawnSync(process.execPath, [join(fixture, "scripts/validate-tests.mjs")], {
        cwd: fixture,
        env: {
          ...process.env,
          EXTENSIONS_VALIDATION_OUTPUT: "evidence",
          CHROME_VALIDATION_ROOT: fixture,
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      expect(result.status, result.stderr).toBe(reject ? 1 : 0);
      // Vitest's JSON reporter counts assertions, so its success alone cannot
      // establish that the test run had no unhandled asynchronous failures.
      expect(readReport(fixture, "tests.json")).toMatchObject({
        success: true,
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
      });
      expect(readReport(fixture, "run.json")).toMatchObject({
        success: !reject,
        total: 1,
        passed: 1,
        failed: 0,
        unhandledErrors: reject ? 1 : 0,
        exitCode: reject ? 1 : 0,
        inputFilesStable: true,
      });
      if (reject) expect(result.stderr).toContain("RUNNER_UNHANDLED_REJECTION");
    },
    20_000,
  );

  it("OK LIV6 native suites take their tools from documented variables, never from a personal folder", () => {
    const suites = ["scripts", "tests/browser/chromium", "tests/browser/firefox"].flatMap(
      (directory) =>
        readdirSync(join(root, directory))
          .filter((name) => name.endsWith(".mjs"))
          .map((name) => `${directory}/${name}`),
    );
    expect(suites).toContain("tests/browser/firefox/toolchain.mjs");
    expect(
      suites.filter((file) =>
        /homedir\(|env\.(?:HOME|USERPROFILE)\b/.test(readFileSync(join(root, file), "utf8")),
      ),
    ).toEqual([]);

    const fixture = createFixture();
    const probe = join(fixture, "tool.mjs");
    writeFileSync(
      probe,
      `import { nativeTool } from "./scripts/validation-common.mjs";
process.stdout.write(nativeTool(process.argv[2]));
`,
    );
    const locate = (variable: string, value?: string) =>
      spawnSync(process.execPath, [probe, variable], {
        cwd: fixture,
        env: { ...process.env, [variable]: value },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
    const documentation = readFileSync(join(root, "BUILDING.md"), "utf8");
    for (const variable of ["PLAYWRIGHT_MODULE_PATH", "PYTHON_EXECUTABLE"]) {
      expect(documentation).toContain(variable);
      expect(locate(variable, probe).stdout).toBe(probe);
      expect(locate(variable, join(fixture, "absent")).stderr).toContain(
        `${variable} points to a missing file: ${join(fixture, "absent")}`,
      );
    }
    for (const value of [undefined, ""])
      expect(locate("PYTHON_EXECUTABLE", value).stderr).toContain(
        "PYTHON_EXECUTABLE is not set. Point it to an existing tool, as described in BUILDING.md",
      );
  });

  it("gives the suites a Playwright installed in the project as they import it", () => {
    const fixture = createFixture();
    // As in the published package, only the ESM entry exports chromium by name.
    const files = {
      "node_modules/playwright/package.json":
        '{"exports":{".":{"import":"./index.mjs","require":"./index.js"}}}',
      "node_modules/playwright/index.mjs": 'export const chromium = "PROJECT_CHROMIUM";',
      "node_modules/playwright/index.js":
        'const playwright = { chromium: "PROJECT_CHROMIUM" }; module.exports = playwright;',
      "suite.mjs": `import { pathToFileURL } from "node:url";
import { nativeTool } from "./scripts/validation-common.mjs";
const { chromium } = await import(pathToFileURL(nativeTool("PLAYWRIGHT_MODULE_PATH")).href);
process.stdout.write(String(chromium));
`,
    };
    mkdirSync(join(fixture, "node_modules/playwright"));
    for (const [file, content] of Object.entries(files))
      writeFileSync(join(fixture, file), content);
    const result = spawnSync(process.execPath, ["suite.mjs"], {
      cwd: fixture,
      env: { ...process.env, PLAYWRIGHT_MODULE_PATH: undefined },
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("PROJECT_CHROMIUM");
  });

  it("OK LIV3 refuses writes outside the project from the tests of every Vitest project", () => {
    const fixture = createFixture(true);
    copyFileSync(join(root, "vitest.config.ts"), join(fixture, "vitest.config.ts"));
    const outside = fixture + "-outside.txt";
    const probes = {
      "tests/common/scope.test.ts": "OK UT1 passes its assertion",
      "tests/adapters/chromium/scope.test.ts": "writes from the Chromium project",
    };
    for (const [file, title] of Object.entries(probes)) {
      mkdirSync(dirname(join(fixture, file)), { recursive: true });
      writeFileSync(
        join(fixture, file),
        `import fs, { writeFileSync } from "node:fs";
import promises from "node:fs/promises";
const outside = ${JSON.stringify(outside)};
it(${JSON.stringify(title)}, async () => {
  expect(() => writeFileSync(outside, "x")).toThrow(/Blocked write outside/);
  expect(() => fs.appendFileSync(outside, "x")).toThrow(/Blocked write outside/);
  await expect((async () => promises.writeFile(outside, "x"))()).rejects.toThrow(/Blocked write outside/);
  writeFileSync("inside.txt", "x");
});
`,
      );
    }
    try {
      const result = spawnSync(process.execPath, [join(fixture, "scripts/validate-tests.mjs")], {
        cwd: fixture,
        env: {
          ...process.env,
          EXTENSIONS_VALIDATION_OUTPUT: "evidence",
          CHROME_VALIDATION_ROOT: fixture,
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      });
      expect(existsSync(outside)).toBe(false);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readReport(fixture, "run.json")).toMatchObject({ success: true, total: 2, passed: 2 });
    } finally {
      rmSync(outside, { force: true });
    }
  }, 20_000);
});

function readReport(fixture: string, filename: string): unknown {
  const runs = readdirSync(join(fixture, "evidence/unit-tests"));
  expect(runs).toHaveLength(1);
  return JSON.parse(
    readFileSync(join(fixture, "evidence/unit-tests", runs[0]!, filename), "utf8"),
  ) as unknown;
}

function createFixture(realVitest = false): string {
  mkdirSync(fixtureRoot, { recursive: true });
  const fixture = mkdtempSync(fixturePrefix);
  fixtures.push(fixture);
  for (const directory of ["scripts", "src", "assets", "manifests", "tests", "node_modules"])
    mkdirSync(join(fixture, directory), { recursive: true });
  for (const file of [
    "validate-tests.mjs",
    "validation-common.mjs",
    "validation-scope-guard.mjs",
    "stability.mjs",
  ])
    copyFileSync(join(root, "scripts", file), join(fixture, "scripts", file));
  writeFileSync(
    join(fixture, "scripts/stability.json"),
    JSON.stringify([
      {
        baseline: "1.0.0",
        id: "UT1",
        group: 1,
        priority: "P1",
        status: "corrected",
        tests: ["OK UT1 passes its assertion"],
      },
    ]),
  );
  copyFileSync(join(root, ".prettierrc.json"), join(fixture, ".prettierrc.json"));
  writeFileSync(join(fixture, "package.json"), '{"type":"module"}');
  for (const file of ["package-lock.json", "tsconfig.json", "vite.config.ts", "eslint.config.mjs"])
    writeFileSync(join(fixture, file), "{}");
  writeFileSync(join(fixture, "src/fixture.ts"), "export const value = 1;");
  if (realVitest) {
    symlinkSync(
      join(root, "node_modules/vitest"),
      join(fixture, "node_modules/vitest"),
      "junction",
    );
    return fixture;
  }
  mkdirSync(join(fixture, "node_modules/vitest"));
  writeFileSync(
    join(fixture, "node_modules/vitest/package.json"),
    JSON.stringify({ type: "module", version: "fixture", exports: { "./node": "./node.mjs" } }),
  );
  // Only the test engine is synthetic. The unmodified runner and its actual
  // inventory/guard/report helpers execute in a separate process and fixture.
  writeFileSync(
    join(fixture, "node_modules/vitest/node.mjs"),
    `import {writeFileSync} from "node:fs";
export async function startVitest(_mode, _filters, options) {
  const success = process.env.RUNNER_FIXTURE_PASS === "true";
  writeFileSync(options.outputFile.json, JSON.stringify({success,
    testResults:[{assertionResults:[{title:"OK UT1 passes its assertion",status:success?"passed":"failed"}]}],
    numTotalTests: 1, numPassedTests: Number(success), numFailedTests: Number(!success)}));
  process.exitCode = Number(process.env.RUNNER_FIXTURE_EXIT_CODE || 0);
  return {state: {getUnhandledErrors() {
    return Array.from({length: Number(process.env.RUNNER_FIXTURE_UNHANDLED_ERRORS || 0)},
      () => new Error("Synthetic unhandled error"));
  }}, close() {
    if (process.env.RUNNER_FIXTURE_MUTATE === "true")
      writeFileSync("src/fixture.ts", "export const value = 2;");
  }};
}
`,
  );
  return fixture;
}
