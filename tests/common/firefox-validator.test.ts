// SPDX-License-Identifier: MPL-2.0

import { createRequire } from "node:module";
import { checkDesktopReport, loadValidator } from "../../scripts/firefox-validator.mjs";
import firefox from "../../manifests/firefox.json";

const settings = firefox.browser_specific_settings;
const android = {
  file: "manifest.json",
  code: "KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION",
  description:
    '"strict_min_version" requires Firefox for Android 140, which was released before version 142 introduced support for "browser_specific_settings.gecko.data_collection_permissions".',
};
const report = (...warnings: unknown[]) => ({
  summary: { errors: 0, warnings: warnings.length },
  warnings,
  errors: [],
});

describe("Mozilla validator for desktop Firefox", () => {
  it("uses the validator's HTML parser and selectors and restores the original DOM exports", () => {
    const require = createRequire(import.meta.url);
    const fromValidator = createRequire(require.resolve("addons-linter"));
    const fromCheerio = createRequire(fromValidator.resolve("cheerio"));
    const original: unknown = fromCheerio("domutils");
    expect(loadValidator()).toHaveProperty("createInstance");
    expect(fromCheerio("domutils")).toBe(original);
    const parser = fromValidator("cheerio") as typeof import("cheerio");
    const page = parser.load(
      '<main><button>A &amp; B</button><script src="popup.js"></script></main>',
    );
    expect(page("main:has(button)").find("script[src]").attr("src")).toBe("popup.js");
    expect(page("button:first-child").text()).toBe("A & B");
    expect(page("main").html()).toContain("<button>A &amp; B</button>");
  }, 30_000);

  it("accepts a clean report and the exact Android-only notice for the desktop manifest", () => {
    expect(() => checkDesktopReport(report(), settings)).not.toThrow();
    expect(() => checkDesktopReport(report(android), settings)).not.toThrow();
  });

  it("rejects errors, inconsistent reports and any additional or changed warning", () => {
    for (const result of [
      { ...report(), errors: [{}], summary: { errors: 1, warnings: 0 } },
      { ...report(), warnings: [android] },
      report(android, android),
      report(android, { code: "OTHER" }),
      report({ ...android, code: "KEY_FIREFOX_UNSUPPORTED_BY_MIN_VERSION" }),
      report({ ...android, description: "Another key" }),
      report({ ...android, file: "popup.html" }),
    ])
      expect(() => checkDesktopReport(result, settings)).toThrow();
  });

  it("does not apply the desktop decision to other targets or permissions", () => {
    for (const target of [
      { ...settings, gecko_android: {} },
      { gecko: { ...settings.gecko, strict_min_version: "139.0" } },
      { gecko: { strict_min_version: "140.0" } },
    ])
      expect(() => checkDesktopReport(report(android), target)).toThrow();
    expect(() => checkDesktopReport(report(), { ...settings, gecko_android: {} })).toThrow();
  });
});
