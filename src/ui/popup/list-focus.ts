// SPDX-License-Identifier: MPL-2.0

/**
 * The entry which takes the keyboard focus of one which left a list: the nearest one
 * which followed it and is still listed, else the nearest one before it.
 *
 * `before` and `after` name the entries of the list, in order, before and after the
 * change. Returns `null` when no entry of the previous list remains.
 */
export function focusNeighbour(
  before: readonly string[],
  left: string,
  after: readonly string[],
): string | null {
  const index = before.indexOf(left);
  if (index < 0) return null;
  const remaining = new Set(after);
  const following = before.slice(index + 1).find((key) => remaining.has(key));
  if (following !== undefined) return following;
  return (
    before
      .slice(0, index)
      .reverse()
      .find((key) => remaining.has(key)) ?? null
  );
}

type VerticalBounds = Pick<DOMRect, "top" | "bottom">;

/** Scroll to the nearest visible edge only if a list change moved the focused row.
 * A refresh must not undo the user's own scrolling when the row stayed in place. */
export function focusScrollOffset(
  before: VerticalBounds,
  after: VerticalBounds,
  visible: VerticalBounds,
): number {
  if (before.top === after.top && before.bottom === after.bottom) return 0;
  if (after.top < visible.top && after.bottom < visible.bottom) return after.top - visible.top;
  if (after.bottom > visible.bottom && after.top > visible.top)
    return after.bottom - visible.bottom;
  return 0;
}
