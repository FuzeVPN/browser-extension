// SPDX-License-Identifier: MPL-2.0

import { focusNeighbour, focusScrollOffset } from "./list-focus";
import { elements } from "./elements";

/**
 * Replaces the rows of a list and keeps the keyboard focus which one of its buttons had.
 * When that button is gone, `neighbours` gives the focus to the nearest row which
 * remains; otherwise, and when none remains, `fallbackFocus` takes it.
 */
export function replaceListChildren(
  list: HTMLElement,
  children: HTMLElement[],
  fallbackFocus: HTMLElement,
  neighbours = false,
): void {
  const active = document.activeElement;
  const focusKey =
    active instanceof HTMLButtonElement && list.contains(active) ? active.dataset.focusKey : null;
  const focusKeys = (): string[] =>
    Array.from(list.querySelectorAll<HTMLButtonElement>("button[data-focus-key]")).map(
      (button) => button.dataset.focusKey ?? "",
    );
  const previousKeys = neighbours && focusKey ? focusKeys() : [];
  const cityKey =
    active instanceof HTMLElement
      ? active.closest<HTMLElement>(".location-city-group")?.dataset.cityKey
      : null;
  const countryCode =
    active instanceof HTMLElement
      ? active.closest<HTMLElement>(".location-country-group")?.dataset.countryCode
      : null;
  const previousBounds =
    focusKey && list === elements.locationList ? active?.getBoundingClientRect() : undefined;
  list.replaceChildren(...children);
  if (focusKey !== null && focusKey !== undefined) restoreListFocus(focusKey);

  function restoreListFocus(previousKey: string): void {
    const visibleButtons = Array.from(list.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => !button.disabled && button.getClientRects().length > 0,
    );
    const replacement = [
      previousKey,
      cityKey ? `city:${cityKey}` : null,
      countryCode ? `country:${countryCode}` : null,
      neighbours ? focusNeighbour(previousKeys, previousKey, focusKeys()) : null,
    ]
      .map((key) => visibleButtons.find((button) => button.dataset.focusKey === key))
      .find(Boolean);
    const target = replacement ?? fallbackFocus;
    target.focus({ preventScroll: true });
    if (previousBounds && document.activeElement === target) {
      // The dialog scrolls, not its grid. Allow room for the sticky heading and focus ring.
      const dialog = elements.locationDialog;
      const bounds = dialog.getBoundingClientRect();
      const header = dialog.querySelector(".dialog-head")?.getBoundingClientRect();
      const offset = focusScrollOffset(previousBounds, target.getBoundingClientRect(), {
        top: (header?.bottom ?? bounds.top) + 6,
        bottom: bounds.bottom - 6,
      });
      if (offset) dialog.scrollTop += offset;
    }
  }
}
