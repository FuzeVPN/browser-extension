// SPDX-License-Identifier: MPL-2.0

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { nativeTool, projectRoot, sha256 } from "./validation-common.mjs";

function versionAtLeast(actual, minimum) {
  const current = actual.split(".").map(Number);
  const required = minimum.split(".").map(Number);
  for (const [index, part] of required.entries()) {
    const value = current[index] ?? 0;
    if (value !== part) return value > part;
  }
  return true;
}

export async function existingToolchain(environment) {
  const target = environment.EXTENSION_TARGET || process.env.EXTENSION_TARGET;
  const expected = JSON.parse(
    readFileSync(
      join(
        projectRoot,
        target === "edge"
          ? "scripts/browser-toolchain-edge.json"
          : "scripts/browser-toolchain.json",
      ),
      "utf8",
    ),
  );
  const playwrightModule = nativeTool("PLAYWRIGHT_MODULE_PATH");
  // Resolve the already installed browser before applying the isolated LOCALAPPDATA.
  const { chromium } = await import(pathToFileURL(playwrightModule).href);
  const chromiumExecutable = resolve(
    target === "edge"
      ? process.env.EDGE_EXECUTABLE ||
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
      : process.env.CHROMIUM_EXECUTABLE || chromium.executablePath(),
  );
  if (!existsSync(chromiumExecutable))
    throw new Error(
      "Existing Chromium binary missing. Set CHROMIUM_EXECUTABLE; this runner never downloads a browser.",
    );
  const pythonExecutable = nativeTool("PYTHON_EXECUTABLE");
  const python = spawnSync(
    pythonExecutable,
    [
      "-B",
      "-c",
      "import json,sys,cryptography; print(json.dumps({'python':sys.version.split()[0],'cryptography':cryptography.__version__}))",
    ],
    {
      cwd: projectRoot,
      env: environment,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    },
  );
  if (python.status !== 0)
    throw new Error(
      `Existing Python/cryptography preflight failed: ${python.stderr || python.error || python.status}`,
    );
  const pythonVersions = JSON.parse(python.stdout.trim());
  const playwrightPackage = JSON.parse(
    readFileSync(join(dirname(playwrightModule), "package.json"), "utf8"),
  );
  const versionProbe =
    process.platform === "win32"
      ? spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `(Get-Item -LiteralPath '${chromiumExecutable.replaceAll("'", "''")}').VersionInfo.ProductVersion`,
          ],
          {
            cwd: projectRoot,
            env: environment,
            encoding: "utf8",
            windowsHide: true,
            timeout: 30000,
          },
        )
      : spawnSync(chromiumExecutable, ["--version"], {
          cwd: projectRoot,
          env: environment,
          encoding: "utf8",
          timeout: 30000,
        });
  const chromiumVersion = versionProbe.stdout?.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0];
  if (versionProbe.status !== 0 || !chromiumVersion)
    throw new Error("Cannot verify the existing Chromium executable version.");
  const actual = {
    node: process.versions.node,
    playwright: playwrightPackage.version,
    chromium: chromiumVersion,
    ...pythonVersions,
  };
  // Windows updates the installed Edge by itself: its pin is the oldest qualified
  // version, and the evidence records the exact one used.
  const minimumVersions = target === "edge" ? ["chromium"] : [];
  for (const [tool, version] of Object.entries(expected)) {
    const minimum = minimumVersions.includes(tool);
    if (minimum ? !versionAtLeast(actual[tool], version) : actual[tool] !== version)
      throw new Error(
        `Unsupported validation toolchain: ${tool} ${actual[tool]} instead of pinned ${version}${minimum ? " or newer" : ""}. Select the documented existing runtime; changing the pin requires a new complete validation.`,
      );
  }
  return {
    environment: {
      PLAYWRIGHT_MODULE_PATH: playwrightModule,
      CHROMIUM_EXECUTABLE: chromiumExecutable,
      PYTHON_EXECUTABLE: pythonExecutable,
    },
    evidence: {
      node: { version: process.version, executable: process.execPath },
      playwright: { version: playwrightPackage.version, module: playwrightModule },
      chromium: {
        executable: chromiumExecutable,
        executableSha256: sha256(readFileSync(chromiumExecutable)),
        version: chromiumVersion,
      },
      python: { executable: pythonExecutable, ...pythonVersions },
      installedAnything: false,
      expectedVersions: expected,
      minimumVersions,
      toolAccess:
        "Existing executables and libraries may be read outside ExtensionsV2; output profiles, temporary files and caches are scoped inside ExtensionsV2.",
    },
  };
}
