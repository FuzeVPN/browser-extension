// SPDX-License-Identifier: MPL-2.0

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig } from "vitest/config";

// scripts/validate-tests.mjs sets this root and promises to refuse writes outside it.
// Projects do not inherit execArgv, so each one must load the guard in its workers.
const execArgv = process.env.CHROME_VALIDATION_ROOT
  ? [
      "--import",
      pathToFileURL(resolve(import.meta.dirname, "scripts/validation-scope-guard.mjs")).href,
    ]
  : [];

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: { "@platform": resolve(import.meta.dirname, "src/platform/firefox") } },
        test: {
          name: "common-and-firefox",
          include: ["tests/common/**/*.test.ts", "tests/adapters/firefox/**/*.test.ts"],
          environment: "node",
          clearMocks: true,
          globals: true,
          execArgv,
        },
      },
      {
        resolve: { alias: { "@platform": resolve(import.meta.dirname, "src/platform/chromium") } },
        test: {
          name: "chromium",
          include: ["tests/adapters/chromium/**/*.test.ts"],
          environment: "node",
          clearMocks: true,
          globals: true,
          execArgv,
        },
      },
    ],
  },
});
