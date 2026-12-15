// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "vitest";
import { focusNeighbour, focusScrollOffset } from "../../src/ui/popup/list-focus";

describe("keeping a reordered favorite visible below the sticky heading", () => {
  const visible = { top: 96, bottom: 582 };
  const last = { top: 509, bottom: 567 };
  const first = { top: -1434, bottom: -1376 };

  it("OK PU104 brings a promoted favorite back into view and follows it down after removal", () => {
    expect(focusScrollOffset(last, first, visible)).toBe(first.top - visible.top);
    const below = { top: 2040, bottom: 2098 };
    expect(focusScrollOffset(last, below, visible)).toBe(below.bottom - visible.bottom);
    expect(focusScrollOffset(last, { top: 50, bottom: 108 }, visible)).toBe(-46);
  });

  it("keeps the scroll position for visible, stationary or viewport-spanning controls", () => {
    expect(focusScrollOffset(last, { top: 400, bottom: 458 }, visible)).toBe(0);
    expect(focusScrollOffset(first, first, visible)).toBe(0);
    expect(focusScrollOffset(last, { top: 50, bottom: 610 }, visible)).toBe(0);
  });
});

describe("the entry which takes the focus of one removed from a list", () => {
  it("is the one which followed it", () => {
    expect(focusNeighbour(["a", "b", "c"], "b", ["a", "c"])).toBe("c");
    expect(focusNeighbour(["a", "b", "c"], "a", ["b", "c"])).toBe("b");
  });

  it("is the one before it when it was the last", () => {
    expect(focusNeighbour(["a", "b", "c"], "c", ["a", "b"])).toBe("b");
  });

  it("is the nearest one still listed when its neighbours left with it", () => {
    expect(focusNeighbour(["a", "b", "c", "d"], "b", ["a", "d"])).toBe("d");
    expect(focusNeighbour(["a", "b", "c", "d"], "c", ["a"])).toBe("a");
  });

  it("is found by name, wherever the list now puts it", () => {
    expect(focusNeighbour(["a", "b", "c"], "b", ["c", "new", "a"])).toBe("c");
  });

  it("is none when the list is empty, holds only new entries, or never held the entry", () => {
    expect(focusNeighbour(["a"], "a", [])).toBeNull();
    expect(focusNeighbour(["a", "b"], "a", ["new"])).toBeNull();
    expect(focusNeighbour(["a", "b"], "other", ["a", "b"])).toBeNull();
  });
});
