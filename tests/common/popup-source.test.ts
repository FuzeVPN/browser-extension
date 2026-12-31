// SPDX-License-Identifier: MPL-2.0

import { runPopup } from "./popup-source";

it("refuses to run a suite for a popup function which no longer exists", () => {
  expect(() => runPopup({}, ["isBusy", "renamedSinceThen"])).toThrow(
    "missing_popup_function renamedSinceThen",
  );
});

it("replaces a stand-in only when the suite names the production function", () => {
  const standIn = () => "stand-in";
  const kept: { isBusy: (status: string) => unknown } = { isBusy: standIn };
  runPopup(kept);
  expect(kept.isBusy).toBe(standIn);

  const replaced = { isBusy: standIn as (status: string) => unknown };
  runPopup(replaced, ["isBusy"]);
  expect(replaced.isBusy("connecting")).toBe(true);
  expect(replaced.isBusy("connected")).toBe(false);
});
