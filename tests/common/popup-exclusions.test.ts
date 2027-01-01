// SPDX-License-Identifier: MPL-2.0

import type { SiteExclusion } from "../../src/core/shared/site-exclusions";
import type { AppSnapshot } from "../../src/core/shared/state";
import { setup, signedIn } from "./popup-communication-fixture";

function excluding(revision: number, ...domains: string[]): AppSnapshot {
  const entries: SiteExclusion[] = domains.map((domain) => ({ domain, includeSubdomains: true }));
  const policy = { revision, enabled: true, entries };
  const next = signedIn(revision);
  return { ...next, siteExclusions: { ...next.siteExclusions, saved: policy, applied: policy } };
}

it("builds the list of excluded sites when its dialog opens", () => {
  const { subject, elements } = setup();
  const lists: unknown[][] = [];
  Object.assign(subject, {
    replaceListChildren: (list: unknown, rows: unknown[]) => {
      expect(list).toBe(elements.exclusionsList);
      lists.push(rows);
    },
  });
  subject.render(excluding(1, "example.com", "example.org"), true);
  expect(lists).toHaveLength(0);
  // What the settings say of the closed dialog is there all the same.
  expect(elements.exclusionsSummary!.textContent).toBe("siteExclusionsSummary[2]");

  elements.manageExclusionsButton!.click();
  expect(elements.exclusionsDialog!.open).toBe(true);
  expect(lists.map((rows) => rows.length)).toEqual([2]);
  expect(elements.exclusionInput!.focus).toHaveBeenCalledTimes(1);

  // An open list follows the state; a closed one waits for the next opening.
  subject.render(excluding(2, "example.com"), true);
  expect(lists.map((rows) => rows.length)).toEqual([2, 1]);
  elements.exclusionsDialog!.close();
  subject.render(excluding(3, "example.com", "example.net", "example.org"), true);
  expect(lists).toHaveLength(2);
  elements.manageExclusionsButton!.click();
  expect(lists.map((rows) => rows.length)).toEqual([2, 1, 3]);
});
