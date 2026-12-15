// SPDX-License-Identifier: MPL-2.0

/** A catalogue entry must fit in the saved selection. Keep the opaque ID unchanged. */
export function isLocationId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}

export interface LocationPreferencesState {
  /** While storage is unavailable, the default mode is not a confirmed selection. */
  unavailable?: boolean;
  favoriteIds: string[];
  unavailableFavoriteIds?: string[];
  recentIds: string[];
  automatic: boolean;
  recommendedLocationId: string | null;
}

export const EMPTY_LOCATION_PREFERENCES: LocationPreferencesState = {
  favoriteIds: [],
  recentIds: [],
  automatic: false,
  recommendedLocationId: null,
};
