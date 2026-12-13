// SPDX-License-Identifier: MPL-2.0

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  chromiumSuites,
  inputPin,
  inspectReport,
  verifyChromiumQualification,
} from "../browser/chromium/qualification.mjs";

const root = resolve(import.meta.dirname, "../../audit/local/validation-runner");
const prefix = join(root, "chromium-");
const fixtures: string[] = [];
const digest = (data: string) => createHash("sha256").update(data).digest("hex");

afterEach(() => {
  for (const dir of fixtures.splice(0)) {
    if (!dir.startsWith(prefix)) throw new Error("Unexpected Chromium fixture path");
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(target: "chrome" | "edge" = "chrome") {
  mkdirSync(root, { recursive: true });
  const evidence = mkdtempSync(prefix);
  fixtures.push(evidence);
  const folder = join(evidence, "browser-" + target);
  const run = join(folder, "fresh-run");
  mkdirSync(run, { recursive: true });
  const write = (name: string, value: unknown) => {
    const data = JSON.stringify(value);
    writeFileSync(join(run, name), data);
    return digest(data);
  };
  const sources = Object.fromEntries(
    chromiumSuites.map(({ script }) => ["tests/browser/chromium/" + script, digest(script)]),
  );
  const dist = {
    "manifest.json": digest(target),
    "background/service-worker.js": digest("worker"),
  };
  const pin = inputPin({ sources, dist });
  const candidate = {
    version: "1.0.0",
    sourceSha256: pin.sourcesSha256,
    distSha256: pin.distSha256,
  };
  const browser = "123.4";
  write("inputs.json", { sources, dist });
  write("toolchain.json", { chromium: { version: browser } });
  const suites = chromiumSuites.map(({ name, script, report, stdoutReport }, index) => {
    const checks = index + 1;
    mkdirSync(join(run, name));
    const file = name + "/" + (report ?? "report.json");
    const reportSha256 = write(file, {
      chromium: browser,
      checks: stdoutReport
        ? checks
        : Array.from({ length: checks }, (_, n) => ({ name: String(n), passed: true })),
    });
    const entry = {
      suite: name,
      chromium: browser,
      script,
      scriptSha256: digest(script),
      report: file,
      reportSha256,
      before: pin,
      after: pin,
      passed: true,
      inputFilesStable: true,
      exitCode: 0,
      timedOut: false,
      checks,
      failedChecks: 0,
      reportError: null,
    };
    write(name + "/execution.json", entry);
    return entry;
  });
  const total = suites.reduce((sum, entry) => sum + entry.checks, 0);
  const summary = {
    version: candidate.version,
    pin,
    suites,
    inputInventory: "inputs.json",
    toolchain: "toolchain.json",
    inputFilesStable: true,
    completeMatrix: true,
    success: true,
    totalChecks: total,
    passedChecks: total,
  };
  write("summary.json", summary);
  const verify = () => verifyChromiumQualification(evidence, target, candidate);
  return { candidate, dist, folder, run, sources, summary, verify, write };
}

describe("Chromium candidate qualification", () => {
  it.each(["chrome", "edge"] as const)(
    "binds the complete %s run to the candidate even when both builds have the same version",
    (target) => {
      const { verify, candidate, summary } = fixture(target);
      expect(verify()).toEqual(Object.fromEntries(summary.suites.map((s) => [s.suite, s.checks])));
      candidate.distSha256 = digest("different distribution");
      expect(verify).toThrow(/qualification inputs/);
      candidate.distSha256 = summary.pin.distSha256;
      candidate.sourceSha256 = digest("different sources");
      expect(verify).toThrow(/qualification inputs/);
      candidate.sourceSha256 = summary.pin.sourcesSha256;
      candidate.version = "1.0.1";
      expect(verify).toThrow(/qualification inputs/);
    },
  );

  it("requires exactly one run from this qualification", () => {
    const { folder, run, verify } = fixture();
    mkdirSync(join(folder, "duplicate-run"));
    expect(verify).toThrow(/Expected one chrome run/);
    rmSync(join(folder, "duplicate-run"), { recursive: true });
    rmSync(run, { recursive: true });
    expect(verify).toThrow(/Expected one chrome run/);
  });

  it("recomputes inventories and checks manifest and worker pins", () => {
    const { sources, dist, summary, verify, write } = fixture();
    write("inputs.json", { sources: {}, dist });
    expect(verify).toThrow(/qualification inputs/);
    write("inputs.json", { sources, dist: { ...dist, "manifest.json": digest("wrong") } });
    expect(verify).toThrow(/qualification inputs/);
    write("inputs.json", { sources, dist });
    for (const key of ["manifestSha256", "workerSha256"]) {
      write("summary.json", { ...summary, pin: { ...summary.pin, [key]: digest("wrong") } });
      expect(verify).toThrow(/qualification inputs/);
    }
  });

  it("rejects a partial or duplicated suite, failed summary and inaccurate totals", () => {
    const { summary, verify, write } = fixture();
    const { suites } = summary;
    for (const change of [
      { success: false },
      { inputFilesStable: false },
      { completeMatrix: false },
      { suites: suites.slice(1) },
      { suites: [suites[1], ...suites.slice(1)] },
      { passedChecks: summary.passedChecks - 1 },
      { totalChecks: summary.totalChecks + 1 },
    ]) {
      write("summary.json", { ...summary, ...change });
      expect(verify).toThrow();
    }
  });

  it("checks the suite execution record even after a successful child exit", () => {
    const { summary, verify, write } = fixture();
    const first = summary.suites[0]!;
    const execution = first.suite + "/execution.json";
    write(execution, { ...first, passed: false });
    expect(verify).toThrow(/suite/);
    for (const change of [
      { passed: false },
      { inputFilesStable: false },
      { exitCode: 1 },
      { timedOut: true },
      { failedChecks: 1 },
      { before: { ...first.before, distSha256: digest("other") } },
      { after: { ...first.after, sourcesSha256: digest("changed") } },
      { scriptSha256: digest("other") },
      { report: "another/report.json" },
    ]) {
      summary.suites[0] = { ...first, ...change };
      write("summary.json", summary);
      write(execution, summary.suites[0]);
      expect(verify).toThrow(/suite/);
    }
  });

  it("rereads reports and refuses missing, changed or unsuccessful evidence", () => {
    const { run, summary, verify, write } = fixture();
    const first = summary.suites[0]!;
    rmSync(join(run, first.report));
    expect(verify).toThrow();
    write(first.report, { checks: [{ name: "changed", passed: true }] });
    expect(verify).toThrow(/report/);
    const ok = { name: "check", passed: true };
    for (const data of [
      { checks: 1 },
      { checks: [] },
      { checks: [{ ...ok, passed: false }] },
      { checks: [ok], pageErrors: ["failure"] },
      { checks: [ok], chromium: "unknown" },
      { checks: [ok], result: "FAIL" },
      { checks: [ok, { ...ok, name: "additional" }] },
    ]) {
      first.reportSha256 = write(first.report, { chromium: first.chromium, ...data });
      write(first.suite + "/execution.json", first);
      write("summary.json", summary);
      expect(verify).toThrow(/report/);
    }
  });

  it("only accepts named, distinct checks unless the suite emits a count", () => {
    const suite = chromiumSuites.find((s) => !s.stdoutReport)!;
    const stdout = chromiumSuites.find((s) => s.stdoutReport)!;
    const ok = { name: "check", passed: true };
    expect(inspectReport({ checks: 1 }, stdout, "123").valid).toBe(true);
    for (const checks of [0, -1, 1.5, "1", [ok]]) {
      expect(inspectReport({ checks }, stdout, "123").valid).toBe(false);
    }
    expect(inspectReport({ checks: [ok] }, suite, "123").valid).toBe(true);
    for (const checks of [1, [ok, ok], [{ ...ok, name: " " }], [null]]) {
      expect(inspectReport({ checks }, suite, "123").valid).toBe(false);
    }
  });
});
