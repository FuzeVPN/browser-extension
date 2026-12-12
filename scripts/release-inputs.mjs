// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  OPTIONAL_NOTICES,
  RELEASE_INPUTS,
  SOURCE_DIRECTORIES,
  SOURCE_ROOT_FILES,
  readPublicSources,
  readReleaseSources,
} from "./public-inputs.mjs";
import { projectRoot, writeJson } from "./validation-common.mjs";

const mode = process.argv[2];
if (process.argv.length !== 3 || !["--check", "--write"].includes(mode))
  throw new Error("Usage: node scripts/release-inputs.mjs --check | --write");
const tracked = execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "-z",
    "--",
    ...SOURCE_DIRECTORIES,
    ...SOURCE_ROOT_FILES,
    ...OPTIONAL_NOTICES,
  ],
  { cwd: projectRoot, encoding: "utf8", windowsHide: true },
)
  .split("\0")
  .filter(Boolean)
  .sort();
if (
  tracked.length !== new Set(tracked).size ||
  !tracked.includes(RELEASE_INPUTS) ||
  !SOURCE_ROOT_FILES.every((name) => tracked.includes(name))
)
  throw new Error("Incomplete or unmerged Git index");
const packaged = [...readPublicSources().keys()].sort();
if (JSON.stringify(tracked) !== JSON.stringify(packaged))
  throw new Error("Git index differs from files on disk. Check untracked and ignored inputs.");
if (mode === "--write") await writeJson(resolve(projectRoot, RELEASE_INPUTS), tracked);
readReleaseSources();
process.stdout.write(`Verified ${tracked.length} release inputs.\n`);
