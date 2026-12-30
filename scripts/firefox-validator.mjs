// SPDX-License-Identifier: MPL-2.0

import { createRequire } from "node:module";

// Cheerio 1.2's selectors still use the domhandler predicates re-exported by
// domutils 3. Supply them only while loading Cheerio in the validator process.
// Remove this bridge when Cheerio supports domutils 4 natively.
export function loadValidator() {
  const require = createRequire(import.meta.url);
  const fromValidator = createRequire(require.resolve("addons-linter"));
  const fromCheerio = createRequire(fromValidator.resolve("cheerio"));
  const utils = fromCheerio("domutils");
  const entry = fromCheerio.cache[fromCheerio.resolve("domutils")];
  const { hasChildren, isCDATA, isComment, isDocument, isTag, isText } = fromCheerio("domhandler");
  try {
    entry.exports = { ...utils, hasChildren, isCDATA, isComment, isDocument, isTag, isText };
    fromValidator("cheerio");
  } finally {
    entry.exports = utils;
  }
  return require("addons-linter");
}

// Firefox desktop 140 supports the permissions. Android support starts at 142.
// https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/
const androidDescription =
  '"strict_min_version" requires Firefox for Android 140, which was released before version 142 introduced support for "browser_specific_settings.gecko.data_collection_permissions".';

export function checkDesktopReport(report, settings) {
  const { errors, warnings, summary } = report;
  if (
    !Array.isArray(errors) ||
    !Array.isArray(warnings) ||
    summary.errors !== errors.length ||
    summary.warnings !== warnings.length
  )
    throw new Error("Inconsistent Mozilla validation report");
  if (errors.length || !settings?.gecko || Object.hasOwn(settings, "gecko_android"))
    throw new Error("Firefox desktop validation failed");
  if (!warnings.length) return;
  const [warning] = warnings;
  if (
    warnings.length !== 1 ||
    settings.gecko.strict_min_version !== "140.0" ||
    !settings.gecko.data_collection_permissions ||
    warning.file !== "manifest.json" ||
    warning.code !== "KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION" ||
    warning.description !== androidDescription
  )
    throw new Error("Unexpected Firefox validation warning");
}
