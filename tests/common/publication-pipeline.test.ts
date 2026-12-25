// SPDX-License-Identifier: MPL-2.0

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { SOURCE_DIRECTORIES, SOURCE_ROOT_FILES } from "../../scripts/public-inputs.mjs";
import { createZip, readZip } from "../../scripts/zip.mjs";

const root = resolve(import.meta.dirname, "../..");
const cache = join(root, "audit/local/fixes-2026-10-19/build_supply_chain/pipeline-tests");
// Each case packages several times: a busy disk makes that minutes long. Nothing depends on it.
const PIPELINE_TIMEOUT = 600_000;
let fixture: string;
let project: string;
function git(...args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  execFileSync("git", args, { cwd: project, env, windowsHide: true, stdio: "pipe" });
}
let releaseHashes = new Map<string, string>();
function run(script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  let inherited = process.env;
  if (process.platform === "win32") {
    // Vitest uppercases npm_execpath on Windows. Remove aliases before spawning
    // so the real npm CLI cannot take precedence over the simulated installer.
    const overrides = new Set(Object.keys(env).map((name) => name.toUpperCase()));
    inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !overrides.has(name.toUpperCase())),
    );
  }
  const result = spawnSync(process.execPath, [join(project, script), ...args], {
    cwd: project,
    env: { ...inherited, ...env },
    windowsHide: true,
    encoding: "utf8",
    timeout: PIPELINE_TIMEOUT,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}
async function archives() {
  return (await readdir(join(project, "releases")).catch(() => [])).filter((name) =>
    name.endsWith(".zip"),
  );
}
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

async function ensureBatch() {
  if ((await archives()).length === 0) {
    const result = run("scripts/package.mjs", ["--all"]);
    expect(result.status, result.output).toBe(0);
  }
  expect(await archives()).toHaveLength(5);
}

// Keep only one existing ZIP and checksum in the synthetic release directory.
async function withSingleArchive(suffix: string, check: (archive: string) => Promise<void>) {
  await ensureBatch();
  const name = (await archives()).find((file) => file.endsWith(suffix));
  if (!name) throw new Error(`Missing fixture archive: ${suffix}`);
  const directory = join(project, "releases");
  const saved = join(fixture, "saved-releases");
  await rename(directory, saved);
  await mkdir(directory);
  try {
    for (const file of [name, name.replace(/\.zip$/, ".sha256")])
      await cp(join(saved, file), join(directory, file));
    await check(join(directory, name));
  } finally {
    await rename(directory, join(fixture, `tested-${name}`));
    await rename(saved, directory);
  }
}

beforeAll(async () => {
  await mkdir(cache, { recursive: true });
  fixture = await mkdtemp(join(cache, "case-"));
  project = join(fixture, "project");
  await mkdir(project);
  for (const name of SOURCE_ROOT_FILES) await cp(join(root, name), join(project, name));
  for (const directory of SOURCE_DIRECTORIES) await mkdir(join(project, directory));
  for (const directory of ["assets", "manifests", "scripts"])
    await cp(join(root, directory), join(project, directory), { recursive: true });
  const files: Record<string, string> = {
    "src/core/background/service-worker.ts": 'console.log("Synthetic worker");\n',
    "src/core/shared/vendor/public-suffix-rules.json": "[]\n",
    "src/ui/popup/popup.html": '<script type="module" src="./popup.ts"></script>\n',
    "src/ui/popup/popup.ts": 'document.title = "Synthetic popup";\n',
    "src/ui/diagnostics-page/diagnostics.html":
      '<script type="module" src="./diagnostics.ts"></script>\n',
    "src/ui/diagnostics-page/diagnostics.ts": 'document.title = "Synthetic diagnostics";\n',
    "src/ui/privacy-page/privacy.html": '<script type="module" src="./privacy.ts"></script>\n',
    "src/ui/privacy-page/privacy.ts": 'document.title = "Synthetic privacy notice";\n',
    "docs/README.md": "Synthetic source documentation.\n",
    "tests/synthetic.test.ts": "// Synthetic source archive fixture.\n",
  };
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(dirname(join(project, name)), { recursive: true });
    await writeFile(join(project, name), contents);
  }
  await mkdir(join(project, "tests/reconstruction"));
  await cp(
    join(root, "tests/reconstruction/verify-source-rebuild.mjs"),
    join(project, "tests/reconstruction/verify-source-rebuild.mjs"),
  );
  // Generate the fixture's reviewed inventory, then keep the project Git-free
  // for every build, reconstruction and repackaging assertion below.
  git("init", "--initial-branch=main");
  git("add", ".");
  const generated = run("scripts/release-inputs.mjs", ["--write"]);
  expect(generated.status, generated.output).toBe(0);
  expect(run("scripts/release-inputs.mjs", ["--check"]).status).toBe(0);
  await rename(join(project, ".git"), join(fixture, "saved-git"));
  const result = run("scripts/build.mjs");
  if (result.status !== 0) throw new Error(`Synthetic fixture build failed: ${result.output}`);
  const { version } = JSON.parse(await readFile(join(project, "package.json"), "utf8")) as {
    version: string;
  };
  expect(result.output).toContain(`Built firefox ${version}`);
  expect(result.status).toBe(0);
}, PIPELINE_TIMEOUT);

afterAll(async () => {
  if (!fixture.startsWith(cache + sep)) throw new Error("Invalid pipeline fixture cleanup");
  await rm(fixture, { recursive: true, force: true });
}, PIPELINE_TIMEOUT);

describe("exact publication pipeline rejects unsafe inputs before writing artifacts", () => {
  it.each([
    ["chrome", "edge", 1],
    ["edge", "chrome", 2],
  ] as const)(
    "OK PK111 checks parity for individual Chromium packaging of %s with an absent or stale peer",
    async (target, peer, count) => {
      const peerDirectory = join(project, "dist", peer);
      const saved = join(fixture, `saved-${peer}`);
      const releases = join(project, "releases");
      const config = join(project, "vite.config.ts");
      const original = await readFile(config, "utf8");
      await rename(peerDirectory, saved);
      await mkdir(releases, { recursive: true });
      try {
        // Change just the output path of the missing peer. Skipping the
        // comparison altogether would incorrectly publish this distribution.
        await writeFile(
          config,
          original.replace(
            '"background/service-worker.js"',
            `(target === "${peer}" ? "different.js" : "background/service-worker.js")`,
          ),
        );
        const different = run("scripts/package.mjs", [target]);
        expect(different.status, different.output).toBe(1);
        expect(different.output).toContain("Chrome/Edge differ outside manifest.json");
        expect(await readdir(releases)).toEqual([]);
        await writeFile(config, original);
        const packaged = run("scripts/package.mjs", [target]);
        expect(packaged.status, packaged.output).toBe(0);
        expect(await archives()).toHaveLength(count);
        expect((await archives()).every((name) => name.startsWith(`fuzevpn-${target}-`))).toBe(
          true,
        );
        await expect(lstat(peerDirectory)).rejects.toMatchObject({ code: "ENOENT" });

        await rename(releases, join(fixture, `individual-${target}`));
        await mkdir(releases);
        await mkdir(peerDirectory);
        await writeFile(join(peerDirectory, "stale.txt"), "stale peer");
        const stale = run("scripts/package.mjs", [target]);
        expect(stale.status, stale.output).toBe(1);
        expect(stale.output).toContain("Chrome/Edge differ outside manifest.json");
        expect(await readdir(releases)).toEqual([]);
      } finally {
        await writeFile(config, original);
        if ((await readdir(join(project, "dist"))).includes(peer))
          await rename(peerDirectory, join(fixture, `stale-${peer}`));
        await rename(saved, peerDirectory);
        await rename(releases, join(fixture, `tested-individual-${target}`));
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "recovers an interrupted ZIP only after proving the exact bytes of a complete rebuild",
    async () => {
      const releases = join(project, "releases");
      await mkdir(releases, { recursive: true });
      try {
        // Stop the synthetic child just after linking its first ZIP. No catch
        // or finally runs, so the resulting pair really is incomplete.
        const stop = `
          import fs from "node:fs/promises";
          import { syncBuiltinESMExports } from "node:module";
          const link = fs.link;
          fs.link = async (file, destination) => {
            await link(file, destination);
            if (destination.endsWith(".zip")) process.exit(74);
          };
          syncBuiltinESMExports();
        `;
        const interrupted = run("scripts/package.mjs", ["--all"], {
          NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(stop).toString("base64")}`,
        });
        expect(interrupted.status, interrupted.output).toBe(74);
        const [name] = await archives();
        if (!name) throw new Error("Missing interrupted fixture ZIP");
        const zip = join(releases, name);
        const checksum = zip.replace(/\.zip$/, ".sha256");
        const original = await readFile(zip);
        const originalStat = await lstat(zip);
        expect(await readdir(releases)).toEqual([name]);
        expect(run("scripts/package.mjs", ["--all"]).output).toContain(
          "Incomplete existing release",
        );
        const recover = () => run("scripts/package.mjs", ["--all", "--recover"]);

        // A different ZIP can have exactly the same inventory. Change the
        // timestamp of the first entry in both headers, leaving its data intact.
        const different = Buffer.from(original);
        different.writeUInt16LE(1, 10);
        different.writeUInt16LE(1, different.readUInt32LE(different.length - 6) + 12);
        const saved = join(fixture, "original-interrupted.zip");
        await rename(zip, saved);
        await writeFile(zip, different, { flag: "wx" });
        const refused = recover();
        expect(refused.status, refused.output).toBe(1);
        expect(refused.output).toContain("Interrupted ZIP differs from deterministic rebuild");
        expect(await readdir(releases)).toEqual([name]);
        expect(hash(await readFile(zip))).toBe(hash(different));
        await rename(zip, join(fixture, "different-interrupted.zip"));
        await rename(saved, zip);

        const result = recover();
        expect(result.status, result.output).toBe(0);
        expect(result.output).toContain('"recoveredChecksum":true');
        expect(await readdir(releases)).toHaveLength(10);
        expect((await lstat(zip)).ino).toBe(originalStat.ino);
        expect(hash(await readFile(zip))).toBe(hash(original));
        expect(await readFile(checksum, "utf8")).toBe(`${hash(original).toUpperCase()}  ${name}\n`);

        await rename(zip, saved);
        const orphan = recover();
        expect(orphan.status, orphan.output).toBe(1);
        expect(orphan.output).toContain("Missing ZIP");
        await expect(lstat(zip)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(checksum, "utf8")).toBe(`${hash(original).toUpperCase()}  ${name}\n`);
      } finally {
        await rename(releases, join(fixture, "tested-recovery"));
      }
    },
    PIPELINE_TIMEOUT,
  );

  it.each(["assets/Thumbs.db", "docs/notes-personnelles.txt"])(
    "rejects ignored or unreviewed local file %s in both package types",
    async (name) => {
      const path = join(project, name);
      await writeFile(path, "Synthetic local file");
      try {
        for (const script of ["scripts/package.mjs", "scripts/package-source.mjs"]) {
          const result = run(script);
          expect(result.status).toBe(1);
          expect(result.output).toContain(name);
        }
        expect(await archives()).toEqual([]);
      } finally {
        await unlink(path);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "checks source correspondence before native tooling even at the same version",
    async () => {
      const clean = run("scripts/validate-browser.mjs", ["--verify-only"]);
      expect(clean.status, clean.output).toBe(0);
      const path = join(project, "src/core/background/service-worker.ts");
      const original = await readFile(path);
      try {
        await writeFile(path, 'console.log("Changed synthetic worker");\n');
        for (const target of ["chrome", "edge", "firefox"]) {
          const result = run("scripts/validate-browser.mjs", [target]);
          expect(result.status).toBe(1);
          expect(result.output).toContain(`Stale or unexpected ${target} files`);
        }
      } finally {
        await writeFile(path, original);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "rejects private assets before build, dist audit and the first installable ZIP",
    async () => {
      const name = ".env.production";
      const secret = "FUZE_ACCOUNT=synthetic@example.invalid\nFUZE_PASSWORD=SYNTHETIC-ONLY\n";
      const manifest = await readFile(join(project, "dist/chrome/manifest.json"));
      await writeFile(join(project, "assets", name), secret);
      try {
        const build = run("scripts/build.mjs");
        expect(build.status).toBe(1);
        expect(build.output).toContain(name);
        expect(await readFile(join(project, "dist/chrome/manifest.json"))).toEqual(manifest);
        await writeFile(join(project, "dist/chrome", name), secret);
        for (const script of [
          "scripts/audit-dist.mjs",
          "scripts/package.mjs",
          "scripts/package-source.mjs",
        ]) {
          const result = run(script);
          expect(result.status).toBe(1);
          expect(result.output).toContain(name);
        }
        expect(await archives()).toEqual([]);
      } finally {
        await unlink(join(project, "assets", name));
        await unlink(join(project, "dist/chrome", name));
      }
    },
    PIPELINE_TIMEOUT,
  );

  it.each(["assets", "docs"])(
    "rejects a linked %s input root",
    async (name) => {
      const original = join(project, name);
      const saved = join(project, `${name}-saved`);
      const target = join(fixture, `outside-${name}`);
      await mkdir(target);
      await writeFile(join(target, "account.txt"), "Synthetic private source\n");
      await rename(original, saved);
      await symlink(target, original, "junction");
      try {
        for (const script of [
          "scripts/build.mjs",
          "scripts/package.mjs",
          "scripts/package-source.mjs",
        ]) {
          const result = run(script);
          expect(result.status).toBe(1);
          expect(result.output).toContain("path is a link");
        }
        expect(await archives()).toEqual([]);
      } finally {
        await unlink(original);
        await rename(saved, original);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "refuses a linked root file before loading the build configuration",
    async ({ skip }) => {
      const file = join(project, "vite.config.ts");
      const saved = join(project, "vite.config.saved.ts");
      await rename(file, saved);
      try {
        try {
          await symlink(saved, file, "file");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EPERM") skip();
          throw error;
        }
        expect((await lstat(file)).isSymbolicLink()).toBe(true);
        const result = run("scripts/build.mjs");
        expect(result.status).toBe(1);
        expect(result.output).toContain("path is a link");
      } finally {
        await unlink(file).catch(() => {});
        await rename(saved, file);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "refuses a linked dist target before Vite can empty its destination",
    async () => {
      const output = join(project, "dist/chrome");
      const saved = join(project, "dist/chrome-saved");
      const target = join(project, "internal-data");
      await mkdir(target);
      await writeFile(join(target, "must-survive.txt"), "Synthetic protected data\n");
      await rename(output, saved);
      await symlink(target, output, "junction");
      try {
        const result = run("scripts/build.mjs");
        expect(result.status).toBe(1);
        expect(result.output).toContain("path is a link");
        expect(await readdir(target)).toEqual(["must-survive.txt"]);
      } finally {
        await unlink(output);
        await rename(saved, output);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "publishes nothing when the final browser has a stale worker at the same version",
    async () => {
      const path = join(project, "dist/firefox/background/service-worker.js");
      const original = await readFile(path);
      const directory = join(project, "releases");
      await mkdir(directory, { recursive: true });
      const previous = await readdir(directory);
      try {
        await writeFile(path, "\n// stale\n", { flag: "a" });
        const result = run("scripts/package.mjs");
        expect(result.status).toBe(1);
        expect(result.output).toContain("Stale or unexpected firefox files");
        expect(await readdir(directory)).toEqual(previous);
      } finally {
        await writeFile(path, original);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it.each(["--all", "chrome"])(
    "checks incomplete source artifacts before publishing %s",
    async (selection) => {
      const directory = join(project, "releases");
      await mkdir(directory, { recursive: true });
      const { version } = JSON.parse(await readFile(join(project, "package.json"), "utf8")) as {
        version: string;
      };
      const incomplete = join(directory, `fuzevpn-extensions-v${version}-sources.sha256`);
      await writeFile(incomplete, "preserve", { flag: "wx" });
      try {
        const previous = await readdir(directory);
        const result = run("scripts/package.mjs", [selection]);
        expect(result.status).toBe(1);
        expect(result.output).toContain("Incomplete existing release");
        expect(await readdir(directory)).toEqual(previous);
        expect(await readFile(incomplete, "utf8")).toBe("preserve");
      } finally {
        await unlink(incomplete);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "blocks both packaging commands while a publisher is alive and recovers after abrupt exit",
    async () => {
      const holder = spawn(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import { withPackageLock } from "./scripts/package.mjs";
           await withPackageLock(async () => {
             process.send("locked");
             await new Promise(resolve => process.once("disconnect", resolve));
           });`,
        ],
        { cwd: project, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      const closed = once(holder, "close");
      try {
        const ready: unknown[] = await Promise.race([once(holder, "message"), closed]);
        expect(ready[0]).toBe("locked");
        for (const script of ["scripts/package.mjs", "scripts/package-source.mjs"]) {
          const result = run(script);
          expect(result.status).toBe(1);
          expect(result.output).toContain("Packaging is already running");
        }
      } finally {
        holder.kill("SIGKILL");
        await closed;
      }
      const retry = run("scripts/package.mjs", ["--all"]);
      expect(retry.status, retry.output).toBe(0);
      expect(await archives()).toHaveLength(5);
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "confines source extraction before following an output junction",
    async () => {
      const sourcePackage = run("scripts/package-source.mjs");
      expect(sourcePackage.status, sourcePackage.output).toBe(0);
      const target = join(fixture, "outside-reconstruction");
      await mkdir(target);
      await writeFile(join(target, "must-survive.txt"), "Synthetic protected data\n");
      await mkdir(join(project, "audit/local"), { recursive: true });
      const output = join(project, "audit/local/source-rebuild");
      await symlink(target, output, "junction");
      try {
        const result = run("tests/reconstruction/verify-source-rebuild.mjs");
        // This fixture uses the exact reconstruction script alongside synthetic tests.
        expect(result.status).toBe(1);
        expect(result.output).toContain("path is a link");
        expect(await readdir(target)).toEqual(["must-survive.txt"]);
      } finally {
        await unlink(output);
      }
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "packages ordinary sources for all three browsers",
    async () => {
      const audited = run("scripts/audit-dist.mjs");
      expect(audited.status, audited.output).toBe(0);
      const packaged = run("scripts/package.mjs");
      expect(packaged.status, packaged.output).toBe(0);
      releaseHashes = new Map(
        await Promise.all(
          (await archives()).map(
            async (name) => [name, hash(await readFile(join(project, "releases", name)))] as const,
          ),
        ),
      );
      expect(releaseHashes.size).toBe(5);
      // The Edge store archive differs from the Edge archive only by its manifest key.
      const edge = [...releaseHashes.keys()].find((name) =>
        /^fuzevpn-edge-v[\d.]+\.zip$/.test(name),
      );
      const store = [...releaseHashes.keys()].find((name) => name.endsWith("-store.zip"));
      expect(store).toBe(edge?.replace(/\.zip$/, "-store.zip"));
      const files = (name: string) =>
        readFile(join(project, "releases", name)).then((bytes) => new Map(readZip(bytes)));
      const [edgeFiles, storeFiles] = await Promise.all([files(edge ?? ""), files(store ?? "")]);
      expect([...storeFiles.keys()]).toEqual([...edgeFiles.keys()]);
      for (const [name, contents] of edgeFiles)
        if (name !== "manifest.json")
          expect(hash(storeFiles.get(name) ?? new Uint8Array())).toBe(hash(contents));
      const { key, ...edgeManifest } = JSON.parse(String(edgeFiles.get("manifest.json"))) as {
        key?: string;
      };
      expect(typeof key).toBe("string");
      expect(JSON.parse(String(storeFiles.get("manifest.json")))).toEqual(edgeManifest);
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "preserves existing same-version installable and source archives",
    async () => {
      expect(releaseHashes.size).toBe(5);
      expect(run("scripts/package.mjs", ["chrome"]).status).toBe(0);
      expect(run("scripts/package-source.mjs").status).toBe(0);
      for (const [name, checksum] of releaseHashes)
        expect(hash(await readFile(join(project, "releases", name)))).toBe(checksum);
    },
    PIPELINE_TIMEOUT,
  );

  it(
    "checks a same-version Edge store archive before adding sources or another browser",
    async () => {
      await withSingleArchive("-store.zip", async (archive) => {
        const name = basename(archive);
        const checksum = archive.replace(/\.zip$/, ".sha256");
        const original = await readFile(archive);
        const files = readZip(original);
        files.set("background/service-worker.js", Buffer.from('console.log("Previous worker");\n'));
        const previous = createZip(files);
        const replacePair = async (bytes: Buffer) => {
          await writeFile(archive, bytes);
          await writeFile(checksum, `${hash(bytes).toUpperCase()}  ${name}\n`);
        };
        await replacePair(previous);
        for (const result of [
          run("scripts/package-source.mjs"),
          run("scripts/package.mjs", ["chrome"]),
        ]) {
          expect(result.status, result.output).toBe(1);
          expect(result.output).toContain("ZIP inventory differs from distribution");
        }
        expect(await archives()).toEqual([name]);
        expect(hash(await readFile(archive))).toBe(hash(previous));
        await replacePair(original);
        const added = run("scripts/package-source.mjs");
        expect(added.status, added.output).toBe(0);
        expect((await archives()).sort()).toEqual([name, expect.stringMatching(/-sources\.zip$/)]);
      });
    },
    PIPELINE_TIMEOUT * 4,
  );

  it(
    "detects a changed guide before reconstruction or adding an installable to existing sources",
    async () => {
      await withSingleArchive("-sources.zip", async (archive) => {
        const original = hash(await readFile(archive));
        const guide = join(project, "docs/README.md");
        const text = await readFile(guide);
        try {
          await writeFile(guide, "Revised instructions.\n");
          const rebuild = run("tests/reconstruction/verify-source-rebuild.mjs");
          expect(rebuild.status, rebuild.output).toBe(1);
          expect(rebuild.output).toContain("Source archive differs at docs/README.md");
          const refused = run("scripts/package.mjs", ["chrome"]);
          expect(refused.status, refused.output).toBe(1);
          expect(refused.output).toContain("ZIP inventory differs from distribution");
          expect(await archives()).toHaveLength(1);
          expect(hash(await readFile(archive))).toBe(original);
        } finally {
          await writeFile(guide, text);
        }
        const added = run("scripts/package.mjs", ["chrome"]);
        expect(added.status, added.output).toBe(0);
        expect((await archives()).sort()).toEqual([
          expect.stringMatching(/-chrome-/),
          expect.stringMatching(/-sources\.zip$/),
        ]);
      });
    },
    PIPELINE_TIMEOUT * 3,
  );

  it.each([
    ["omitted", "Missing local development dependency"],
    ["outdated", "Lockfile version mismatch"],
  ])(
    "refuses a successful npm ci with %s development dependencies before building",
    async (mode, message) => {
      await ensureBatch();
      const npm = join(fixture, "simulate-install.cjs");
      await writeFile(
        npm,
        `
        const assert = require("node:assert/strict");
        const fs = require("node:fs");
        assert.equal(process.argv[2], "ci");
        assert(process.argv.includes("--include=dev"));
        if (process.env.INSTALL_MODE === "outdated") {
          const name = Object.keys(JSON.parse(fs.readFileSync("package.json")).devDependencies)[0];
          const directory = "node_modules/" + name;
          fs.mkdirSync(directory, { recursive: true });
          fs.writeFileSync(directory + "/package.json", JSON.stringify({ name, version: "0.0.0" }));
        }
      `,
      );
      const result = run("tests/reconstruction/verify-source-rebuild.mjs", [], {
        npm_execpath: npm,
        npm_config_omit: "dev",
        npm_config_offline: "true",
        INSTALL_MODE: mode,
        EXTENSIONS_VALIDATION_OUTPUT: `audit/local/empty-cache-${mode}`,
      });
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(message);
      expect(result.output).not.toContain("Building the three targets");
      const output = join(project, "audit/local/source-rebuild");
      for (const attempt of await readdir(output))
        expect(await readdir(join(output, attempt))).not.toContain("report.json");
    },
    PIPELINE_TIMEOUT * 2,
  );
});
