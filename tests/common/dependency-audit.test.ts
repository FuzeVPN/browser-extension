// SPDX-License-Identifier: MPL-2.0

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  auditOutcome,
  auditProcessOutcome,
  readExceptions,
  reportedAdvisories,
} from "../../scripts/audit-dependencies.mjs";

const PICOMATCH = "GHSA-fc5q-39xc-vjpf";
const PARSE5 = "GHSA-wp8c-jm64-5g84";
const listedExceptions = (): unknown =>
  JSON.parse(
    readFileSync(
      new URL("../../scripts/dependency-audit-exceptions.json", import.meta.url),
      "utf8",
    ),
  );
const advisory = (name: string, id: string, severity: string) => ({
  source: 1,
  name,
  title: `${name} advisory`,
  url: `https://github.com/advisories/${id}`,
  severity,
  range: "*",
});
/** A report as `npm audit --json` gives it: dependents name the package they inherit from. */
const report = (...advisories: ReturnType<typeof advisory>[]) => {
  const vulnerabilities: Record<
    string,
    {
      name: string;
      severity: string;
      via: (string | ReturnType<typeof advisory>)[];
    }
  > = {};
  for (const entry of advisories) {
    const item = (vulnerabilities[entry.name] ??= {
      name: entry.name,
      severity: entry.severity,
      via: [],
    });
    item.via.push(entry);
    if (entry.severity === "critical") item.severity = entry.severity;
  }
  if (vulnerabilities.picomatch) {
    const { severity } = vulnerabilities.picomatch;
    vulnerabilities.vite = { name: "vite", severity, via: ["picomatch", "tinyglobby"] };
    vulnerabilities.tinyglobby = { name: "tinyglobby", severity, via: ["picomatch"] };
  }
  const items = Object.values(vulnerabilities);
  const counts = Object.fromEntries(
    ["info", "low", "moderate", "high", "critical"].map((level) => [
      level,
      items.filter((item) => item.severity === level).length,
    ]),
  );
  return {
    auditReportVersion: 2,
    vulnerabilities,
    metadata: { vulnerabilities: { ...counts, total: items.length } },
  };
};
const exception = {
  advisory: PICOMATCH,
  package: "picomatch",
  reason: "No released version fixes it, and it is a build tool only.",
  until: "2026-12-18",
};
const high = advisory("picomatch", PICOMATCH, "high");

describe("the dependency gate of the workflow", () => {
  it("audits the development lockfile even in production and refuses offline npm settings", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const scratch = join(root, "audit/local");
    await mkdir(scratch, { recursive: true });
    const fixture = await mkdtemp(join(scratch, "dependency-audit-"));
    const requests: unknown[] = [];
    const registry = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks);
        const payload = request.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
        requests.push(JSON.parse(payload.toString("utf8")));
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    try {
      for (const name of ["package.json", "package-lock.json"])
        await copyFile(join(root, name), join(fixture, name));
      await new Promise<void>((done, reject) => {
        registry.once("error", reject);
        registry.listen(0, "127.0.0.1", done);
      });
      const address = registry.address();
      if (!address || typeof address === "string") throw new Error("Missing registry address");
      const url = `http://127.0.0.1:${String(address.port)}/`;
      const inherited = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !/^npm_config_/i.test(name)),
      );
      const run = (extra: NodeJS.ProcessEnv) =>
        promisify(execFile)(process.execPath, [join(root, "scripts/audit-dependencies.mjs")], {
          cwd: fixture,
          env: {
            ...inherited,
            NO_PROXY: "127.0.0.1",
            npm_config_userconfig: join(fixture, "user.npmrc"),
            npm_config_globalconfig: join(fixture, "global.npmrc"),
            npm_config_cache: join(fixture, "cache"),
            npm_config_registry: url,
            npm_config_audit_registry: url,
            npm_config_update_notifier: "false",
            npm_config_fetch_retries: "0",
            ...extra,
          },
          windowsHide: true,
          timeout: 20_000,
        });
      for (const settings of [
        { NODE_ENV: "production" },
        { npm_config_omit: "dev", npm_config_audit: "false" },
      ]) {
        const result = await run(settings);
        // The outcome is the last line, after one line per exception.
        expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toMatchObject({
          passed: true,
        });
        expect(requests).toHaveLength(1);
        const packages = requests.pop();
        expect(packages).toHaveProperty("vite.0");
        expect(packages).toHaveProperty("vitest.0");
      }
      await expect(run({ npm_config_offline: "true" })).rejects.toThrow("offline");
      await writeFile(join(fixture, ".npmrc"), "offline=true\n");
      await expect(run({})).rejects.toThrow("offline");
      expect(requests).toEqual([]);
    } finally {
      registry.closeAllConnections();
      registry.close();
      await rm(fixture, { recursive: true, force: true });
    }
  }, 90_000);

  it("passes a lockfile with no advisory", () => {
    expect(auditOutcome(report(), [], "2026-11-18")).toEqual({
      blocking: [],
      accepted: [],
      unused: [],
    });
  });

  it("fails on an advisory of high or critical severity, as npm audit does", () => {
    for (const severity of ["high", "critical"]) {
      const outcome = auditOutcome(report(advisory("left-pad", PICOMATCH, severity)), [], "x");
      expect(outcome.blocking).toEqual([
        expect.objectContaining({ id: PICOMATCH, package: "left-pad", severity, expired: null }),
      ]);
    }
  });

  it("lets advisories of lower severity pass, as npm audit does at this level", () => {
    const lower = report(
      advisory("minimatch", "GHSA-g3hv-75wg-m249", "moderate"),
      advisory("other", "GHSA-aaaa-bbbb-cccc", "low"),
    );
    expect(auditOutcome(lower, [], "2026-11-18").blocking).toEqual([]);
  });

  it("counts an advisory once, however many packages inherit it", () => {
    expect(reportedAdvisories(report(high))).toEqual([
      { id: PICOMATCH, package: "picomatch", severity: "high", url: high.url },
    ]);
  });

  it("accepts the advisory which an exception names, through its last day", () => {
    for (const today of ["2026-11-18", "2026-12-18"]) {
      const outcome = auditOutcome(report(high), [exception], today);
      expect(outcome.blocking).toEqual([]);
      expect(outcome.accepted).toEqual([
        expect.objectContaining({ id: PICOMATCH, until: "2026-12-18" }),
      ]);
    }
  });

  it("fails again once the exception has ended, and says when it did", () => {
    const outcome = auditOutcome(report(high), [exception], "2026-12-19");
    expect(outcome.accepted).toEqual([]);
    expect(outcome.blocking).toEqual([
      expect.objectContaining({ id: PICOMATCH, expired: "2026-12-18" }),
    ]);
  });

  it("accepts nothing else: another advisory, or the same one in another package", () => {
    const others = report(
      high,
      advisory("picomatch-fork", PICOMATCH, "high"),
      advisory("picomatch", "GHSA-zzzz-yyyy-xxxx", "critical"),
    );
    // picomatch itself carries two advisories: the one excepted, and another.
    const outcome = auditOutcome(others, [exception], "2026-11-18");
    expect(outcome.accepted.map(({ id }) => id)).toEqual([PICOMATCH]);
    expect(outcome.blocking.map(({ id, package: name }) => [id, name]).sort()).toEqual([
      [PICOMATCH, "picomatch-fork"],
      ["GHSA-zzzz-yyyy-xxxx", "picomatch"],
    ]);
  });

  it("names an exception which no longer accepts anything", () => {
    const outcome = auditOutcome(report(), [exception], "2026-11-18");
    expect(outcome.unused).toEqual([expect.objectContaining({ advisory: PICOMATCH })]);
    expect(outcome.blocking).toEqual([]);
  });

  it.each([
    ["no advisory", { ...exception, advisory: "picomatch" }],
    ["no package", { ...exception, package: "" }],
    ["no reason", { ...exception, reason: "temporary" }],
    ["no end date", { ...exception, until: "later" }],
    ["an end date which is none", { ...exception, until: "2026-13-45" }],
  ])("refuses an exception with %s", (_name, entry) => {
    expect(() => readExceptions([entry])).toThrow();
  });

  it("refuses a report it cannot read rather than pass it", () => {
    expect(() => auditOutcome(null, [], "2026-11-18")).toThrow();
    expect(() => auditOutcome({ error: { code: "ENOTFOUND" } }, [], "2026-11-18")).toThrow();
  });

  it("rejects missing advisory details, cycles and inconsistent totals", () => {
    const data = report(advisory("dependency", PICOMATCH, "critical"));
    for (const vulnerabilities of [
      null,
      [],
      ...[[], ["dependency"], ["unknown"], [{}]].map((via) => ({
        dependency: { name: "dependency", severity: "critical", via },
      })),
    ])
      expect(() => auditOutcome({ ...data, vulnerabilities }, [], "x")).toThrow();
    expect(() => auditOutcome({ ...data, metadata: report().metadata }, [], "x")).toThrow();
    expect(() => auditOutcome({ ...data, auditReportVersion: 3 }, [], "x")).toThrow();
  });

  it("requires a successful audit process or a status explained by the reported advisories", () => {
    const clean = { status: 0, stdout: JSON.stringify(report()) };
    const flagged = { status: 1, stdout: JSON.stringify(report(high)) };
    expect(auditProcessOutcome(clean, [], "x").blocking).toEqual([]);
    expect(auditProcessOutcome(flagged, [exception], "2026-11-18").accepted).toHaveLength(1);
    for (const result of [
      { ...clean, status: 1 },
      { ...clean, status: 2 },
      { ...clean, status: null },
      { ...clean, signal: "SIGTERM" },
      { ...clean, error: new Error("spawn") },
      { ...flagged, status: 0 },
    ])
      expect(() => auditProcessOutcome(result, [], "x")).toThrow();
  });

  it.each([
    [
      "OK LIV4 accepts the parse5 advisory only while the validator's lockfile needs it",
      "parse5",
      [PARSE5],
      /^(?:7\.|8\.0\.|8\.1\.0$)/,
    ],
    [
      "accepts the domutils advisories only while the validator's lockfile needs them",
      "domutils",
      ["GHSA-42h4-gpjh-8xhf", "GHSA-67qx-9g9r-35qr"],
      /^(?:[23]\.|4\.0\.)/,
    ],
  ])("%s", (_title, name, advisories, versions) => {
    const { packages } = JSON.parse(
      readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"),
    ) as { packages: Record<string, { version: string; dev?: boolean }> };
    const affected = Object.entries(packages)
      .filter(([path]) => path.endsWith("node_modules/" + name))
      .map(([, entry]) => entry)
      .filter(({ version }) => versions.test(version));
    expect(affected.every(({ dev }) => dev)).toBe(true);
    const listed = readExceptions(listedExceptions());
    for (const id of advisories) {
      const outcome = auditOutcome(
        affected.length ? report(advisory(name, id, "high")) : report(),
        listed,
        "2026-12-23",
      );
      expect(outcome.blocking).toEqual([]);
      // Once the lockfile leaves the affected versions, the exception must go too.
      expect(outcome.unused.map(({ advisory: unused }) => unused)).not.toContain(id);
    }
  });

  it("keeps listed exceptions readable, each for one advisory and three months at most", () => {
    const listed = readExceptions(listedExceptions());
    expect(new Set(listed.map(({ advisory: id }) => id)).size).toBe(listed.length);
    for (const { until } of listed) {
      // Written on 23 December 2026: an exception is looked at again within three months.
      expect(Date.parse(until)).toBeLessThanOrEqual(Date.parse("2027-03-23"));
    }
  });

  it("keeps the HTML validator dependencies off the exception list", () => {
    const listed = readExceptions(listedExceptions());
    expect(listed.filter((entry) => ["domutils", "parse5"].includes(entry.package))).toEqual([]);
  });
});
