// SPDX-License-Identifier: MPL-2.0

import { isAdBlockingLevel } from "../../core/api/types";
import {
  EMPTY_SITE_EXCLUSIONS,
  validateSiteExclusionPolicy,
} from "../../core/shared/site-exclusions";
import {
  EMPTY_NETWORK_OBSERVATION,
  NETWORK_OBSERVATION_CACHE_MS,
  NETWORK_OBSERVATION_TIMEOUT_MS,
  type NetworkObservation,
} from "../../core/shared/network";
import {
  EMPTY_LOCATION_PREFERENCES,
  type LocationPreferencesState,
} from "../../core/shared/location-preferences";
import { isLanguagePreference } from "../../core/shared/language";
import { normalizeSubscription } from "../../core/shared/subscription";
import {
  EMPTY_AD_BLOCKING,
  type AdBlockingState,
  type AppSnapshot,
  type LogoutOutcome,
} from "../../core/shared/state";

export interface PopupSnapshot extends AppSnapshot {
  siteExclusionsAvailable: boolean;
  adBlocking: AdBlockingState;
}

/** A worker without levels still lets its switch be used: only the level is then unknown. */
function adBlocking(value: unknown): AdBlockingState {
  if (
    !isObject(value) ||
    (value.enabled !== null && typeof value.enabled !== "boolean") ||
    typeof value.available !== "boolean"
  )
    return { ...EMPTY_AD_BLOCKING };
  return {
    enabled: value.enabled,
    level: isAdBlockingLevel(value.level) ? value.level : null,
    available: value.available,
  };
}

interface SnapshotVersion {
  workerId: string;
  revision: number;
}

/** Runtime responses and broadcasts share one ordering, including worker restarts.
 * Legacy workers remain usable until the first versioned snapshot is observed. */
export class PopupSnapshotOrder {
  private current: SnapshotVersion | null = null;
  private readonly retiredWorkers = new Set<string>();
  private profileRetryDeadline = 0;
  private networkExpiry: ReturnType<typeof setTimeout> | undefined;

  /** Repeated transport failures must not prolong the lifetime of the last preview. */
  expireNetworkAfterFailure(
    observation: NetworkObservation,
    requestedAt: number,
    expire: () => void,
  ): void {
    if (this.networkExpiry !== undefined) return;
    const measuredAt = observation.status === "ready" ? observation.checkedAt : null;
    const lifetime =
      measuredAt === null ? NETWORK_OBSERVATION_TIMEOUT_MS : NETWORK_OBSERVATION_CACHE_MS;
    const age = Date.now() - (measuredAt ?? requestedAt);
    const remaining = age < 0 ? 0 : Math.max(0, lifetime - age);
    this.networkExpiry = setTimeout(() => {
      this.networkExpiry = undefined;
      expire();
    }, remaining);
  }

  cancelNetworkExpiry(): void {
    clearTimeout(this.networkExpiry);
    this.networkExpiry = undefined;
  }

  /** The worker's monotonic clock and this popup's have different origins. */
  profileRetryRemaining(): number {
    return Math.max(0, Math.ceil((this.profileRetryDeadline - performance.now()) / 1_000));
  }

  accept(snapshot: Pick<AppSnapshot, "snapshotVersion" | "profileRetry">): boolean {
    const version = snapshot.snapshotVersion;
    if (!version) {
      if (this.current) return false;
    } else if (this.current?.workerId === version.workerId) {
      if (version.revision < this.current.revision) return false;
    } else {
      if (this.retiredWorkers.has(version.workerId)) return false;
      if (this.current) this.retiredWorkers.add(this.current.workerId);
    }
    if (version) this.current = { ...version };
    this.profileRetryDeadline = snapshot.profileRetry
      ? performance.now() + snapshot.profileRetry.remainingMs
      : 0;
    return true;
  }
}

function assertRequiredState(value: unknown): asserts value is Record<string, unknown> {
  if (
    !isObject(value) ||
    !hasConnectionState(value) ||
    !hasAccountState(value) ||
    !hasValidLists(value) ||
    !hasErrorState(value) ||
    !hasPopupPreferences(value) ||
    !hasValidContext(value)
  ) {
    throw new Error("invalid_popup_snapshot");
  }
}

/** An already running worker can reply with the previous version's schema after
 * an unpacked update. Adapt optional additions at the popup boundary, without
 * changing the account or the worker's protection state. */
export function popupSnapshot(value: unknown): PopupSnapshot {
  assertRequiredState(value);
  const available = hasSiteExclusions(value);
  const source = value as unknown as Omit<AppSnapshot, "network" | "locationPreferences"> &
    Partial<Pick<AppSnapshot, "network" | "locationPreferences">>;
  return {
    ...source,
    // Invalid cached billing metadata must not hide account or protection controls.
    subscription: normalizeSubscription(source.subscription),
    locationsStatus:
      source.locationsStatus !== undefined &&
      ["idle", "loading", "ready", "error"].includes(source.locationsStatus)
        ? source.locationsStatus
        : source.locations.length
          ? "ready"
          : "idle",
    locationsError: typeof source.locationsError === "string" ? source.locationsError : null,
    activeLocation:
      source.protected &&
      isLocation(source.activeLocation) &&
      source.activeLocation?.id === source.activeLocationId
        ? structuredClone(source.activeLocation)
        : null,
    logoutOutcome: isLogoutOutcome(source.logoutOutcome) ? { ...source.logoutOutcome } : null,
    // A worker of an earlier version says nothing of it: the choice is then not known.
    adBlocking: adBlocking(source.adBlocking),
    deviceLimit:
      typeof source.deviceLimit === "number" &&
      Number.isSafeInteger(source.deviceLimit) &&
      source.deviceLimit > 0
        ? source.deviceLimit
        : null,
    deviceListIncomplete: value.deviceListIncomplete === true,
    network: structuredClone(
      isNetwork(source.network) ? source.network : EMPTY_NETWORK_OBSERVATION,
    ),
    locationPreferences: structuredClone(
      isLocationPreferences(source.locationPreferences)
        ? source.locationPreferences
        : EMPTY_LOCATION_PREFERENCES,
    ),
    siteExclusions: available
      ? structuredClone(source.siteExclusions)
      : structuredClone(EMPTY_SITE_EXCLUSIONS),
    siteExclusionsAvailable: available,
    blockingScope:
      source.blockingScope !== undefined &&
      ["none", "all", "except_excluded", "unverified"].includes(source.blockingScope)
        ? source.blockingScope
        : source.trafficBlocked
          ? "all"
          : "none",
  };
}

function hasConnectionState(value: Record<string, unknown>): boolean {
  return (
    typeof value.status === "string" &&
    [
      "logged_out",
      "disconnected",
      "connecting",
      "connected",
      "refreshing",
      "disconnecting",
      "blocked",
      "error",
    ].includes(value.status) &&
    typeof value.protected === "boolean" &&
    typeof value.trafficBlocked === "boolean" &&
    typeof value.protectionRequested === "boolean"
  );
}

function hasAccountState(value: Record<string, unknown>): boolean {
  if (value.profile !== null && !isProfile(value.profile)) return false;
  if (value.profileRetry === undefined) return true;
  return (
    value.profile === null &&
    isObject(value.profileRetry) &&
    typeof value.profileRetry.reason === "string" &&
    typeof value.profileRetry.automatic === "boolean" &&
    typeof value.profileRetry.remainingMs === "number" &&
    Number.isFinite(value.profileRetry.remainingMs) &&
    value.profileRetry.remainingMs >= 0
  );
}

function hasValidLists(value: Record<string, unknown>): boolean {
  return (
    isArrayOf(value.locations, isLocation) &&
    isArrayOf(value.devices, isDevice) &&
    isNullableString(value.currentDeviceId) &&
    isNullableString(value.selectedLocationId) &&
    isNullableString(value.activeLocationId)
  );
}

function hasErrorState(value: Record<string, unknown>): boolean {
  return (
    isNullableString(value.error) &&
    isNullableNumber(value.retryAfterSeconds) &&
    isNullableNumber(value.nextRetryAt)
  );
}

function hasPopupPreferences(value: Record<string, unknown>): boolean {
  return (
    typeof value.autoConnect === "boolean" &&
    typeof value.webRtcProtected === "boolean" &&
    isLanguagePreference(value.languagePreference) &&
    isLanguagePreference(value.effectiveLanguage) &&
    value.effectiveLanguage !== "auto" &&
    isObject(value.securityPreferences) &&
    typeof value.securityPreferences.killSwitchEnabled === "boolean" &&
    typeof value.securityPreferences.webRtcProtectionEnabled === "boolean"
  );
}

function hasValidContext(value: Record<string, unknown>): boolean {
  return (
    (value.accountContext === undefined ||
      (typeof value.accountContext === "string" &&
        value.accountContext.length > 0 &&
        value.accountContext.length <= 200)) &&
    (value.snapshotVersion === undefined || isSnapshotVersion(value.snapshotVersion))
  );
}

function hasSiteExclusions(value: Record<string, unknown>): boolean {
  const state = value.siteExclusions;
  return (
    value.siteExclusionsAvailable !== false &&
    isObject(state) &&
    validateSiteExclusionPolicy(state.saved) &&
    validateSiteExclusionPolicy(state.applied) &&
    typeof state.pending === "boolean" &&
    typeof state.error === "boolean"
  );
}

function isProfile(value: unknown): boolean {
  return (
    isObject(value) &&
    ["userId", "email", "firstName", "lastName", "countryCode"].every(
      (key) => typeof value[key] === "string",
    )
  );
}

function isLocation(value: unknown): boolean {
  return (
    isObject(value) &&
    ["id", "displayName", "city", "countryCode"].every((key) => typeof value[key] === "string") &&
    isStringArray(value.supportedProtocols)
  );
}

function isDevice(value: unknown): boolean {
  return (
    isObject(value) &&
    ["deviceId", "name", "kind"].every((key) => typeof value[key] === "string") &&
    isDate(value.createdAt) &&
    isArrayOf(
      value.profiles,
      (profile) =>
        isObject(profile) &&
        typeof profile.protocol === "string" &&
        typeof profile.status === "string" &&
        isDate(profile.createdAt) &&
        isNullableDate(profile.expiresAt),
    )
  );
}

function isNetwork(value: unknown): value is NetworkObservation {
  return (
    isObject(value) &&
    typeof value.status === "string" &&
    ["idle", "checking", "ready", "unavailable"].includes(value.status) &&
    (value.mode === null || value.mode === "direct" || value.mode === "vpn") &&
    isNullableString(value.ip) &&
    isNullableString(value.locationId) &&
    isNullableNumber(value.checkedAt) &&
    isNullableNumber(value.latencyMs)
  );
}

function isLocationPreferences(value: unknown): value is LocationPreferencesState {
  return (
    isObject(value) &&
    isStringArray(value.favoriteIds) &&
    isStringArray(value.recentIds) &&
    (value.unavailableFavoriteIds === undefined || isStringArray(value.unavailableFavoriteIds)) &&
    typeof value.automatic === "boolean" &&
    isNullableString(value.recommendedLocationId)
  );
}

function isArrayOf(value: unknown, check: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}

function isStringArray(value: unknown): boolean {
  return isArrayOf(value, (entry) => typeof entry === "string");
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function isDate(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isNullableDate(value: unknown): boolean {
  return value === null || isDate(value);
}

function isLogoutOutcome(value: unknown): value is LogoutOutcome {
  const states = ["pending", "confirmed", "unconfirmed"];
  return (
    isObject(value) &&
    typeof value.apiSession === "string" &&
    states.includes(value.apiSession) &&
    typeof value.proxySessions === "string" &&
    states.includes(value.proxySessions)
  );
}

function isSnapshotVersion(value: unknown): value is SnapshotVersion {
  return (
    isObject(value) &&
    typeof value.workerId === "string" &&
    value.workerId.length > 0 &&
    value.workerId.length <= 200 &&
    Number.isSafeInteger(value.revision) &&
    (value.revision as number) >= 0
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
