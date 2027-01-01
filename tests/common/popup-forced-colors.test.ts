// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../src/ui/popup/popup.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

interface Rule {
  selectors: string[];
  body: string;
  forced: boolean;
  order: number;
}

/** The rules of the style sheet, with those which only the forced colors of a system apply. */
function readRules(): Rule[] {
  const rules: Rule[] = [];
  const read = (text: string, forced: boolean) => {
    let at = 0;
    while (at < text.length) {
      const open = text.indexOf("{", at);
      if (open < 0) return;
      let depth = 1;
      let end = open + 1;
      while (depth > 0) {
        if (text[end] === "{") depth += 1;
        if (text[end] === "}") depth -= 1;
        end += 1;
      }
      const head = text.slice(at, open).trim();
      const body = text.slice(open + 1, end - 1);
      if (head.startsWith("@media")) read(body, forced || head.includes("forced-colors: active"));
      else if (!head.startsWith("@"))
        rules.push({
          selectors: head.split(",").map((selector) => selector.trim()),
          body,
          forced,
          order: rules.length,
        });
      at = end;
    }
  };
  read(css, false);
  return rules;
}

const rules = readRules();
const declared = (selector: string, forced: boolean) =>
  rules.filter((rule) => rule.forced === forced && rule.selectors.includes(selector));

describe("the popup in the colors which the system imposes", () => {
  it("OK IFD1 the chosen location and the automatic mode are underlined, as the filters are", () => {
    for (const selector of [
      '.location-filters button[aria-pressed="true"]',
      ".location-option.selected .option-title",
      '.automatic-location[aria-pressed="true"] .option-title',
    ])
      expect
        .soft(declared(selector, true).map(({ body }) => /text-decoration:\s*underline/.test(body)))
        .toEqual([true]);
  });

  it("OK IFG1 the logo keeps a white background of its own, whatever the theme", () => {
    for (const selector of [".logo", ':root[data-theme="dark"] .logo']) {
      const [rule, ...others] = declared(selector, true);
      expect(others).toEqual([]);
      expect(rule?.body).toMatch(/filter:\s*none/);
      expect(rule?.body).toMatch(/background:\s*#fff/);
      expect(rule?.body).toMatch(/forced-color-adjust:\s*none/);
      // At the same weight, the last rule applies.
      for (const usual of declared(selector, false))
        expect(rule!.order).toBeGreaterThan(usual.order);
    }
  });
});

it("styles every message which the popup announces as an alert", () => {
  const html = readFileSync(new URL("../../src/ui/popup/popup.html", import.meta.url), "utf8");
  const alerts = html.match(/<[^>]*\brole="alert"[^>]*>/g) ?? [];
  expect(alerts).not.toHaveLength(0);
  for (const alert of alerts) {
    const names = (/\bclass="([^"]*)"/.exec(alert)?.[1] ?? "").split(/\s+/);
    for (const name of names.filter((name) => name !== "hidden"))
      expect.soft(declared(`.${name}`, false), alert).not.toEqual([]);
  }
});
