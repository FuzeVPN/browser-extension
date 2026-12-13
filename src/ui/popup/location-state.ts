// SPDX-License-Identifier: MPL-2.0

import type { AppSnapshot } from "../../core/shared/state";
import type { Location } from "../../core/api/types";
import { distinctDisplayNames } from "./distinct-display-names";

// Each immutable catalogue can supply a destination, every row and every favorite.
const displayNames = new WeakMap<
  readonly Location[],
  { locale: string; fallback: string; names: ReadonlyMap<string, string> }
>();

export function locationDisplayNames(
  locations: readonly Location[],
  locale: string,
  fallback: string,
): ReadonlyMap<string, string> {
  const cached = displayNames.get(locations);
  if (cached?.locale === locale && cached.fallback === fallback) return cached.names;
  const names = distinctDisplayNames(
    locations.map((location) => ({
      id: location.id,
      scope: location.countryCode.trim().toUpperCase(),
      names: [location.displayName.trim(), location.city.trim(), fallback],
    })),
    locale,
  );
  displayNames.set(locations, { locale, fallback, names });
  return names;
}

export function displayedLocation(snapshot: AppSnapshot): Location | null {
  if (!snapshot.protected && snapshot.locationPreferences.unavailable) return null;
  const selectedId = snapshot.protected
    ? snapshot.activeLocationId
    : snapshot.locationPreferences.automatic
      ? snapshot.locationPreferences.recommendedLocationId
      : snapshot.selectedLocationId;
  return (
    snapshot.locations.find(({ id }) => id === selectedId) ??
    (snapshot.protected && snapshot.activeLocation?.id === selectedId
      ? snapshot.activeLocation
      : null)
  );
}

export function missingLocationMessage(snapshot: AppSnapshot): string {
  if (!snapshot.protected && snapshot.locationPreferences.unavailable)
    return "error_storage_unavailable";
  if (snapshot.locationsStatus === "error") return "locationsRefreshError";
  if (snapshot.locations.length)
    return snapshot.protected ? "unavailableLocation" : "chooseLocation";
  return snapshot.locationsStatus === "ready" ? "noLocation" : "refreshingLocations";
}
