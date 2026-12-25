// SPDX-License-Identifier: MPL-2.0

import type { Location } from "../api/types";
import { isLocationId, type LocationPreferencesState } from "../shared/location-preferences";
import type { NetworkObservation } from "../shared/network";
import { boundedCall } from "../shared/read-deadline";
import type { LocalCommit } from "../storage/storage";

const MAX_FAVORITES = 100;
const MAX_RECENT = 5;
const MEASUREMENT_TTL_MS = 10 * 60_000;

export class LocationPreferenceError extends Error {
  constructor(readonly code: "location_favorites_limit") {
    super(code);
    this.name = "LocationPreferenceError";
  }
}

interface StoredLocationPreferences {
  favoriteIds: string[];
  recentIds: string[];
  automatic: boolean;
  /** While changing a live connection, the previous mode remains authoritative. */
  previousAutomatic?: boolean;
  /** Names the reset which last emptied these preferences: it is not done a second time. */
  reset?: string;
}

interface LocationPreferencesOptions {
  storage: {
    read(): Promise<unknown>;
    write(value: StoredLocationPreferences, selection?: Record<string, unknown>): Promise<void>;
  };
  onChanged(): void;
  now?: () => number;
}

interface LocationMeasurement {
  latencyMs: number;
  checkedAt: number;
  expiresAt: number;
}

/** Profile-local preferences; network samples remain in memory and never include an IP. */
export class LocationPreferences {
  private state: StoredLocationPreferences = {
    favoriteIds: [],
    recentIds: [],
    automatic: false,
  };
  private initialization: Promise<void> | null = null;
  private loaded = false;
  private changes: Promise<void> = Promise.resolve();
  private stagedMode: symbol | null = null;
  private readonly measurements = new Map<string, LocationMeasurement>();
  private readonly now: () => number;

  constructor(private readonly options: LocationPreferencesOptions) {
    this.now = options.now ?? Date.now;
  }

  get available(): boolean {
    return this.loaded;
  }

  initialize(): Promise<void> {
    this.initialization ??= this.options.storage
      .read()
      .then((value) => {
        const next = sanitizePreferences(value);
        this.loaded = true;
        if (samePreferences(next, this.state)) return;
        this.state = next;
        this.options.onChanged();
      })
      .catch((error: unknown) => {
        // A failed read must not replace existing preferences with empty defaults.
        this.initialization = null;
        this.loaded = false;
        throw error;
      });
    return this.initialization;
  }

  getState(locations: Location[]): LocationPreferencesState {
    const activeIds = new Set(locations.map((location) => location.id));
    const favoriteIds = this.state.favoriteIds.filter((id) => activeIds.has(id));
    const unavailableFavoriteIds = this.state.favoriteIds.filter((id) => !activeIds.has(id));
    const recentIds = this.state.recentIds.filter((id) => activeIds.has(id));
    this.pruneMeasurements(this.now(), performance.now());
    let measuredLocationId: string | null = null;
    let bestLatency = Number.POSITIVE_INFINITY;
    for (const location of locations) {
      const sample = this.measurements.get(location.id);
      if (sample && sample.latencyMs < bestLatency) {
        measuredLocationId = location.id;
        bestLatency = sample.latencyMs;
      }
    }
    return {
      favoriteIds,
      ...(unavailableFavoriteIds.length ? { unavailableFavoriteIds } : {}),
      recentIds,
      automatic: this.state.automatic,
      recommendedLocationId: measuredLocationId ?? recentIds[0] ?? locations[0]?.id ?? null,
    };
  }

  setFavorite(locationId: string, favorite: boolean, stillCurrent = () => true): Promise<void> {
    return this.update((current) => {
      if (!stillCurrent()) throw new Error("location_selection_superseded");
      assertLocationId(locationId);
      if (typeof favorite !== "boolean") throw new Error("invalid_location_preference");
      if (current.favoriteIds.includes(locationId) === favorite) return current;
      if (favorite && current.favoriteIds.length >= MAX_FAVORITES)
        throw new LocationPreferenceError("location_favorites_limit");
      return {
        ...current,
        favoriteIds: favorite
          ? [...current.favoriteIds, locationId]
          : current.favoriteIds.filter((id) => id !== locationId),
      };
    });
  }

  setAutomatic(automatic: boolean, stillCurrent = () => true): Promise<void> {
    return this.update((current) => {
      if (!stillCurrent()) throw new Error("location_selection_superseded");
      if (typeof automatic !== "boolean") throw new Error("invalid_location_preference");
      return { ...current, automatic };
    });
  }

  /**
   * Prepare a mode change before requesting another session. A rejected write leaves
   * the live connection alone. A restart during the request reads the previous mode
   * until select() commits the new mode and target together.
   */
  async withStagedMode<T>(
    automatic: boolean,
    current: () => boolean,
    proceed: () => Promise<T>,
  ): Promise<T> {
    const marker = Symbol();
    const stage = this.changes.then(async () => {
      await this.initialize();
      if (!current()) throw new Error("location_selection_superseded");
      const previous = this.state;
      if (previous.automatic === automatic) return;
      try {
        await this.options.storage.write({
          ...previous,
          automatic,
          previousAutomatic: previous.automatic,
        });
      } catch {
        throw new Error("storage_unavailable");
      }
      this.stagedMode = marker;
      return previous;
    });
    this.changes = stage.then(
      () => undefined,
      () => undefined,
    );
    const previous = await stage;
    try {
      if (!current()) throw new Error("location_selection_superseded");
      return await proceed();
    } finally {
      // Never hold the preference queue during a network operation or an explicit
      // stop. A newer write, including a favourite or reset, owns its own record.
      if (previous && this.stagedMode === marker && this.state !== previous) {
        this.stagedMode = null;
      } else if (previous && this.stagedMode === marker) {
        this.changes = this.changes
          .then(async () => {
            if (this.stagedMode !== marker) return;
            this.stagedMode = null;
            if (this.state === previous) await this.options.storage.write(previous);
          })
          .catch(() => undefined);
        await this.changes;
      }
    }
  }

  /**
   * Serialize the selection with favourites, recents and account resets.
   * Even an unchanged mode can have a new target. The controller publishes the pair.
   */
  select(
    automatic: boolean,
    commit: (save: LocalCommit, restore: LocalCommit) => Promise<void>,
  ): Promise<void> {
    const pending = this.changes.then(async () => {
      await this.initialize();
      const previous = this.state;
      const next = { ...previous, automatic };
      await commit(
        (entries) => this.options.storage.write(next, entries),
        (entries) => this.options.storage.write(previous, entries),
      );
      this.state = next;
    });
    this.changes = pending.catch(() => undefined);
    return pending;
  }

  /**
   * Back to the defaults, for an account which did not set these preferences. The reset
   * is named: asked again after it was done, it leaves what was chosen since.
   */
  reset(token: string): Promise<void> {
    return this.update((current) => {
      if (!RESET_TOKEN.test(token)) throw new Error("invalid_location_preference");
      if (current.reset === token) return current;
      this.measurements.clear();
      return { favoriteIds: [], recentIds: [], automatic: false, reset: token };
    });
  }

  recordConnected(locationId: string): Promise<void> {
    // A change of location waits for this queue, and a stop for that change: a list kept
    // for convenience does not hold them.
    return this.update((current) => {
      assertLocationId(locationId);
      return {
        ...current,
        recentIds: [locationId, ...current.recentIds.filter((id) => id !== locationId)].slice(
          0,
          MAX_RECENT,
        ),
      };
    }, boundedCall);
  }

  recordObservation(observation: NetworkObservation): void {
    const { status, mode, locationId, latencyMs, checkedAt } = observation;
    const now = this.now();
    const elapsed = performance.now();
    this.pruneMeasurements(now, elapsed);
    if (
      status !== "ready" ||
      mode !== "vpn" ||
      !isLocationId(locationId) ||
      latencyMs === null ||
      !Number.isSafeInteger(latencyMs) ||
      latencyMs < 0 ||
      checkedAt === null ||
      !Number.isSafeInteger(checkedAt) ||
      checkedAt <= 0 ||
      checkedAt > now ||
      now - checkedAt >= MEASUREMENT_TTL_MS
    )
      return;
    const previous = this.measurements.get(locationId);
    if (previous && previous.checkedAt >= checkedAt) return;
    this.measurements.set(locationId, {
      latencyMs,
      checkedAt,
      expiresAt: elapsed + MEASUREMENT_TTL_MS - (now - checkedAt),
    });
    this.options.onChanged();
  }

  // Drop future samples permanently, including their duplicate guard. A small clock
  // correction which leaves a sample in the past cannot extend its elapsed lifetime.
  private pruneMeasurements(now: number, elapsed: number): void {
    for (const [id, sample] of this.measurements) {
      if (
        sample.checkedAt > now ||
        now - sample.checkedAt >= MEASUREMENT_TTL_MS ||
        elapsed >= sample.expiresAt
      )
        this.measurements.delete(id);
    }
  }

  private update(
    transform: (current: StoredLocationPreferences) => StoredLocationPreferences,
    wait: (write: Promise<void>) => Promise<void> = (write) => write,
  ): Promise<void> {
    const pending = this.changes.then(async () => {
      await this.initialize();
      const next = transform(this.state);
      if (samePreferences(next, this.state)) return;
      // Publish only after successful persistence; a rejected write leaves a retryable state.
      await wait(
        this.options.storage.write({
          favoriteIds: [...next.favoriteIds],
          recentIds: [...next.recentIds],
          automatic: next.automatic,
          ...(next.reset === undefined ? {} : { reset: next.reset }),
        }),
      );
      this.state = next;
      this.options.onChanged();
    });
    this.changes = pending.catch(() => undefined);
    return pending;
  }
}

const RESET_TOKEN = /^[0-9a-f-]{36}$/;

function sanitizePreferences(value: unknown): StoredLocationPreferences {
  const reset = ownValue(value, "reset");
  const previous = ownValue(value, "previousAutomatic");
  return {
    favoriteIds: sanitizeIds(ownValue(value, "favoriteIds"), MAX_FAVORITES),
    recentIds: sanitizeIds(ownValue(value, "recentIds"), MAX_RECENT),
    automatic: typeof previous === "boolean" ? previous : ownValue(value, "automatic") === true,
    ...(typeof reset === "string" && RESET_TOKEN.test(reset) ? { reset } : {}),
  };
}

function sanitizeIds(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const result = new Set<string>();
  for (let index = 0; index < value.length && result.size < limit; index += 1) {
    const id = ownValue(value, String(index));
    if (isLocationId(id)) result.add(id);
  }
  return [...result];
}

function ownValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  // Ignore inherited properties and accessor descriptors from malformed input.
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function assertLocationId(value: unknown): asserts value is string {
  if (!isLocationId(value)) throw new Error("invalid_location");
}

function samePreferences(a: StoredLocationPreferences, b: StoredLocationPreferences): boolean {
  return (
    a.automatic === b.automatic &&
    a.reset === b.reset &&
    JSON.stringify(a.favoriteIds) === JSON.stringify(b.favoriteIds) &&
    JSON.stringify(a.recentIds) === JSON.stringify(b.recentIds)
  );
}
