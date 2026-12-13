// SPDX-License-Identifier: MPL-2.0

import { lstat, mkdir, mkdtemp, open, readFile, link, unlink, rmdir } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertInsideProject, projectRoot } from "./validation-common.mjs";
import { distributionDirectory, manifestBytes, selectTargets, TARGETS } from "./targets.mjs";
import { canonical, digest, inventory, verifyDist, verifyChromiumParity } from "./verify-dist.mjs";
import { createZip, readZip } from "./zip.mjs";
import { assertPublicEntry, readPublicFile, readReleaseSources } from "./public-inputs.mjs";
import { auditDist } from "./audit-dist.mjs";

export async function safeOutput(path) {
  return assertInsideProject(path);
}

const cache = resolve(projectRoot, "node_modules/.cache/package");

// Keep one OS-backed lock throughout validation and publication. There are no
// rows to commit. Closing the connection or exiting releases the lock, even on
// abrupt termination. Never unlink the shared file or guess which PID owns it.
export async function withPackageLock(action) {
  const { DatabaseSync } = await import("node:sqlite");
  await mkdir(await safeOutput(cache), { recursive: true });
  const path = await safeOutput(resolve(cache, "publication.sqlite"));
  if (await exists(path)) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid package lock file");
  }
  const lock = new DatabaseSync(path);
  try {
    try {
      // No data is stored, so a crash must not leave a rollback journal either.
      lock.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    } catch (error) {
      if (error.errcode === 5) throw new Error("Packaging is already running", { cause: error });
      throw error;
    }
    return await action();
  } finally {
    lock.close();
  }
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function verifyArchive(bytes, expected) {
  const files = Object.fromEntries(
    [...readZip(bytes)].map(([name, contents]) => [name, digest(contents)]),
  );
  if (canonical(files) !== canonical(expected))
    throw new Error("ZIP inventory differs from distribution");
}

async function archiveSlot(directory, name) {
  directory = await safeOutput(directory);
  if (!/^[a-z0-9][a-z0-9.-]*\.zip$/.test(name)) throw new Error("Invalid publication filename");
  const zipPath = await safeOutput(resolve(directory, name));
  const hashPath = await safeOutput(resolve(directory, name.replace(/\.zip$/, ".sha256")));
  const hasZip = await exists(zipPath);
  const hasHash = await exists(hashPath);
  if (hasZip !== hasHash)
    throw new Error("Incomplete existing release. Use a new version; nothing was overwritten.");
  return { name, zipPath, hashPath, hasZip };
}

async function prepareArchive({ name, zipPath, hashPath, hasZip }, entries, expected, pending) {
  entries = [...entries];
  for (const [entry, contents] of entries) assertPublicEntry(entry, contents);
  if (hasZip) {
    const bytes = await readFile(await safeOutput(zipPath));
    verifyArchive(bytes, expected);
    const checksum = `${digest(bytes).toUpperCase()}  ${name}\n`;
    if ((await readFile(await safeOutput(hashPath), "utf8")) !== checksum)
      throw new Error("Existing archive checksum differs");
    return { archive: name, sha256: digest(bytes), preserved: true };
  }
  // An unselected archive must agree if present, but must never be added here.
  if (!pending) return;
  const bytes = createZip(entries);
  verifyArchive(bytes, expected);
  const checksum = `${digest(bytes).toUpperCase()}  ${name}\n`;
  pending.push([zipPath, bytes], [hashPath, checksum]);
  return { archive: name, sha256: digest(bytes), preserved: false };
}

async function publishBatch(directory, pending) {
  if (pending.length === 0) return;
  const stage = await mkdtemp(await safeOutput(resolve(cache, "stage-")));
  const staged = [];
  const committed = [];
  try {
    for (const [destination, contents] of pending) {
      const file = await safeOutput(resolve(stage, basename(destination)));
      const handle = await open(file, "wx");
      staged.push([file, destination]);
      try {
        await handle.writeFile(contents);
      } finally {
        await handle.close();
      }
    }
    await mkdir(await safeOutput(directory), { recursive: true });
    for (const [file, destination] of staged) {
      // Link creation is atomic and never replaces an existing destination.
      await link(file, await safeOutput(destination));
      committed.push(destination);
    }
  } catch (error) {
    // Roll back only entries created by this invocation, never an old release.
    await Promise.all(committed.map((destination) => unlink(destination)));
    throw error;
  } finally {
    await Promise.all(staged.map(([file]) => unlink(file)));
    await rmdir(stage);
  }
}

export async function publishArchive(options) {
  return withPackageLock(async () => {
    const pending = [];
    const slot = await archiveSlot(options.directory, options.name);
    const result = await prepareArchive(slot, options.entries, options.expected, pending);
    await publishBatch(options.directory, pending);
    return result;
  });
}

/** Edge Add-ons rejects the manifest key that pins the identity of unpacked installs. */
export function edgeStoreManifest(contents) {
  const manifest = JSON.parse(Buffer.from(contents).toString("utf8"));
  if (typeof manifest.key !== "string") throw new Error("Edge manifest key missing");
  delete manifest.key;
  return Buffer.from(manifestBytes(manifest));
}

function hashes(entries) {
  return Object.fromEntries([...entries].map(([name, contents]) => [name, digest(contents)]));
}

async function prepareTarget({ target, version, files }, slots, pending) {
  const dist = distributionDirectory(target);
  const entries = Object.keys(files).map((name) => [
    name,
    readPublicFile(resolve(dist, name), name),
  ]);
  if (canonical(hashes(entries)) !== canonical(files))
    throw new Error(`Distribution changed during packaging: ${target}`);
  const result = await prepareArchive(slots.regular, entries, files, pending);
  const packaged = { target, version, ...result };
  if (target !== "edge") return packaged;
  const storeEntries = entries.map(([name, contents]) => [
    name,
    name === "manifest.json" ? edgeStoreManifest(contents) : contents,
  ]);
  const store = await prepareArchive(slots.store, storeEntries, hashes(storeEntries), pending);
  return { ...packaged, store };
}

export async function packageRelease(targets, includeSources = false) {
  return withPackageLock(async () => {
    const directory = await safeOutput(resolve(projectRoot, "releases"));
    const sources = readReleaseSources();
    const before = hashes(sources);
    const { version } = JSON.parse(sources.get("package.json").toString("utf8"));
    // A previous invocation may already have published part of this version.
    // Validate its ZIPs and checksums even when adding only a different target.
    const sourceSlot = await archiveSlot(directory, `fuzevpn-extensions-v${version}-sources.zip`);
    const slots = new Map();
    const required = new Set(includeSources ? TARGETS : targets);
    for (const target of TARGETS) {
      const regular = await archiveSlot(directory, `fuzevpn-${target}-v${version}.zip`);
      const store =
        target === "edge"
          ? await archiveSlot(directory, `fuzevpn-edge-v${version}-store.zip`)
          : undefined;
      slots.set(target, { regular, store });
      if (regular.hasZip || store?.hasZip) required.add(target);
    }
    const verified = [];
    // A source archive must rebuild every distribution, including when requested alone.
    for (const target of required) {
      await auditDist(target);
      const inputs = await verifyDist(target);
      if (inputs.version !== version) throw new Error("Version changed during packaging");
      if (verified.some((previous) => previous.sourceSha256 !== inputs.sourceSha256))
        throw new Error("Sources changed between targets");
      verified.push(inputs);
    }
    if (verified.some(({ target }) => target !== "firefox")) await verifyChromiumParity();

    // Do not publish even the first ZIP until the whole batch, including existing
    // releases and their checksums, has been checked and the inputs revalidated.
    const pending = [];
    const results = [];
    for (const inputs of verified) {
      const selected = targets.includes(inputs.target);
      const pair = slots.get(inputs.target);
      if (!selected && !pair.regular.hasZip && !pair.store?.hasZip) continue;
      const result = await prepareTarget(inputs, pair, selected ? pending : undefined);
      if (selected) results.push(result);
    }
    if (includeSources || sourceSlot.hasZip) {
      const result = await prepareArchive(
        sourceSlot,
        sources,
        before,
        includeSources ? pending : undefined,
      );
      if (includeSources) results.push({ ...result, files: sources.size });
    }
    for (const { target, files } of verified) {
      const after = await inventory(distributionDirectory(target));
      if (canonical(files) !== canonical(after))
        throw new Error(`Distribution changed during packaging: ${target}`);
    }
    if (canonical(before) !== canonical(hashes(readReleaseSources())))
      throw new Error("Sources changed during packaging");
    await publishBatch(directory, pending);
    return results;
  });
}

export async function packageTarget(target) {
  const [result] = await packageRelease([target]);
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const all = process.argv.length === 3 && process.argv[2] === "--all";
  const results = await packageRelease(all ? TARGETS : selectTargets(), all);
  for (const result of results) process.stdout.write(`${JSON.stringify(result)}\n`);
}
