// SPDX-License-Identifier: MPL-2.0

import { isRecord } from "../../src/core/shared/is-record";

it("takes an object for a record, not an array, null or a primitive", () => {
  expect([{}, { id: 1 }].map(isRecord)).toEqual([true, true]);
  expect([[], [{}], null, undefined, "x", 1].map(isRecord)).toEqual(Array(6).fill(false));
});
