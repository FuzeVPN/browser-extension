// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readZip } from "../../scripts/zip.mjs";
import { inventory } from "../../scripts/verify-dist.mjs";
import {
  assertInsideProject,
  guardPath,
  projectRoot,
  scopedEnvironment,
  sha256,
} from "../../scripts/validation-common.mjs";
import { readReleaseSources } from "../../scripts/public-inputs.mjs";

const { version } = JSON.parse(
  await readFile(assertInsideProject(resolve(projectRoot, "package.json")), "utf8"),
);
const archive = resolve(projectRoot, "releases", `fuzevpn-extensions-v${version}-sources.zip`);
const bytes = await readFile(assertInsideProject(archive));
const sourceFiles = readZip(bytes);
const sourceArchiveSha256 = sha256(bytes);
const checksum = assertInsideProject(archive.replace(/\.zip$/, ".sha256"));

// The build hash deliberately omits documentation. Compare every source entry
// here, including the guides and notices, even when executable outputs match.
async function verifySourceInputs() {
  assert.equal(
    await readFile(assertInsideProject(checksum), "utf8"),
    `${sourceArchiveSha256.toUpperCase()}  ${basename(archive)}\n`,
    "Existing archive checksum differs",
  );
  const inputs = readReleaseSources();
  assert.equal(sourceFiles.size, inputs.size, "Source archive inventory differs");
  for (const [name, contents] of inputs) {
    assert(sourceFiles.get(name)?.equals(contents), `Source archive differs at ${name}`);
  }
}

await verifySourceInputs();
const output = assertInsideProject(
  resolve(projectRoot, "audit/local/source-rebuild", randomUUID()),
);
const extraction = assertInsideProject(resolve(output, "extracted"));
await mkdir(extraction, { recursive: true });
assert(
  !extraction.split(/[\\/]/).includes("node_modules"),
  "Rebuild must be outside node_modules so Vite reads tsconfig",
);
function within(directory, file) {
  const child = relative(directory, file);
  assert(
    child && !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`),
    "Unsafe extraction path",
  );
  return assertInsideProject(file);
}
for (const [name, contents] of sourceFiles) {
  const file = within(extraction, resolve(extraction, name));
  await mkdir(assertInsideProject(dirname(file)), { recursive: true });
  await writeFile(assertInsideProject(file), contents, { flag: "wx" });
}
const npmCli =
  process.env.npm_execpath ?? resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
assert(existsSync(npmCli), "Run through npm run verify:sources or provide an installed npm CLI");
const preload = `--import=${JSON.stringify(pathToFileURL(guardPath).href)}`;
const environment = {
  ...scopedEnvironment(),
  npm_config_update_notifier: "false",
  NODE_OPTIONS: preload,
};
delete environment.NODE_PATH;
async function run(args, name) {
  const chunks = [];
  const code = await new Promise((done, reject) => {
    const child = spawn(process.execPath, [npmCli, ...args], {
      cwd: extraction,
      env: environment,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.once("error", reject);
    child.once("close", done);
  });
  await writeFile(assertInsideProject(resolve(output, `${name}.log`)), Buffer.concat(chunks));
  assert.equal(code, 0, `${name} failed; inspect the ignored reconstruction log`);
}
process.stdout.write("Extracted clean source archive; installing the single lockfile.\n");
await run(["ci", "--include=dev", "--no-audit", "--no-fund"], "npm-ci");

// The extraction lives below the checkout. Node can otherwise silently use a
// package from the checkout when npm omits a development dependency.
const locked = JSON.parse(sourceFiles.get("package-lock.json").toString("utf8")).packages;
const { devDependencies } = JSON.parse(sourceFiles.get("package.json").toString("utf8"));
const modules = resolve(extraction, "node_modules");
const installed = {};
for (const name of Object.keys(devDependencies)) {
  const manifest = within(modules, resolve(modules, name, "package.json"));
  const expected = locked[`node_modules/${name}`]?.version;
  assert(expected, `Missing lockfile version for ${name}`);
  assert(existsSync(manifest), `Missing local development dependency: ${name}`);
  const actual = JSON.parse(await readFile(manifest, "utf8"));
  assert.equal(actual.name, name, `Unexpected local package for ${name}`);
  assert.equal(actual.version, expected, `Lockfile version mismatch for ${name}`);
  installed[name] = actual.version;
}
// Resolve the same ES module entry points as the extracted build scripts.
// require.resolve would select different exports for Vitest and Prettier.
const specifiers = ["vite", "vitest/config", "prettier"];
const entryPoints = JSON.parse(
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { fileURLToPath } from "node:url";
   const entries = process.argv.slice(1).map(name => fileURLToPath(import.meta.resolve(name)));
   process.stdout.write(JSON.stringify(entries));`,
      ...specifiers,
    ],
    { cwd: resolve(extraction, "scripts"), env: environment, windowsHide: true, encoding: "utf8" },
  ),
);
for (const [index, specifier] of specifiers.entries()) {
  const name = specifier.split("/")[0];
  const entry = within(resolve(modules, name), entryPoints[index]);
  assert(existsSync(entry), `Missing local build entry point: ${specifier}`);
}
process.stdout.write("Building the three targets from the clean extraction.\n");
await run(["run", "build"], "build");
const distributions = {};
for (const target of ["chrome", "edge", "firefox"]) {
  const expected = await inventory(resolve(projectRoot, "dist", target));
  const actual = await inventory(resolve(extraction, "dist", target));
  assert.deepEqual(actual, expected, `${target} reconstruction differs byte for byte`);
  distributions[target] = { files: Object.keys(actual).length, byteIdentical: true };
}
assert.equal(sha256(await readFile(assertInsideProject(archive))), sourceArchiveSha256);
await verifySourceInputs();
await writeFile(
  assertInsideProject(resolve(output, "report.json")),
  JSON.stringify(
    {
      version,
      node: process.version,
      sourceArchiveSha256,
      sourceFiles: sourceFiles.size,
      freshInstall: true,
      installed,
      distributions,
      success: true,
    },
    null,
    2,
  ) + "\n",
);
process.stdout.write(
  `${JSON.stringify({ success: true, sourceFiles: sourceFiles.size, distributions })}\n`,
);
