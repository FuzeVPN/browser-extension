// SPDX-License-Identifier: MPL-2.0

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { distributionDirectory, manifestFor } from "./targets.mjs";
import { checkDesktopReport, loadValidator } from "./firefox-validator.mjs";

const directory = distributionDirectory("firefox");
const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
if (!isDeepStrictEqual(manifest, await manifestFor("firefox")))
  throw new Error("Rebuild Firefox before validating the manifest");
const validator = loadValidator().createInstance({
  config: { _: [directory], logLevel: "fatal", output: "json" },
});
const report = await validator.run();
checkDesktopReport(report, manifest.browser_specific_settings);
if (report.warnings.length)
  console.error(
    "Firefox desktop 140 passed. The reported permission warning applies only to Android.",
  );
