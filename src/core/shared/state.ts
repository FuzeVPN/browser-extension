// SPDX-License-Identifier: MPL-2.0

import type { AdBlockingLevel, BillingSubscription, Device, Location, Profile } from "../api/types";
import type { LanguageState } from "./language";
import { EMPTY_NETWORK_OBSERVATION, type NetworkObservation } from "./network-observation";
import { EMPTY_LOCATION_PREFERENCES, type LocationPreferencesState } from "./location-preferences";
import { EMPTY_SITE_EXCLUSIONS, type SiteExclusionsState } from "./site-exclusions";

export type MachineState =
  | "logged_out"
  | "disconnected"
  | "connecting"
  | "connected"
  | "refreshing"
  | "disconnecting"
  | "blocked"
  | "error";

export type AppErrorCode =
  | "invalid_credentials"
  | "login_requires_disconnect"
  | "web_login_cancelled"
  | "web_login_timeout"
  | "web_login_unavailable"
  | "web_login_invalid_callback"
  | "web_login_denied"
  | "web_login_busy"
  | "storage_unavailable"
  | "unauthorized"
  | "email_verification_required"
  | "verification_email_cooldown"
  | "subscription_required"
  | "device_limit"
  | "device_revoked_limit"
  | "device_identity_revoked"
  | "device_proof_invalid"
  | "device_proof_replayed"
  | "invalid_device"
  | "device_exists"
  | "not_found"
  | "invalid_location"
  | "location_favorites_limit"
  | "server_full"
  | "capacity_unavailable"
  | "rate_limited"
  | "proxy_unavailable"
  | "proxy_creation_uncertain"
  | "api_token_expired"
  | "network_error"
  | "request_timeout"
  | "invalid_response"
  | "proxy_certificate_invalid"
  | "proxy_controlled_by_extension"
  | "proxy_controlled_by_policy"
  | "private_browsing_required"
  | "host_permissions_required"
  | "proxy_authentication_failed"
  | "session_expired"
  | "traffic_guard_failed"
  | "webrtc_control_unavailable"
  | "email_delivery_unavailable"
  | "unknown_error";

/** The ad blocker of the account, as the service last gave it. */
export interface AdBlockingState {
  /** The choice of the account; null until it has been read. */
  enabled: boolean | null;
  /** How much it blocks, on or off; null until it has been read. */
  level: AdBlockingLevel | null;
  /** False while the service has turned the blocker off for every account. */
  available: boolean;
}

export const EMPTY_AD_BLOCKING: AdBlockingState = { enabled: null, level: null, available: true };

export interface LogoutOutcome {
  apiSession: "pending" | "confirmed" | "unconfirmed";
  proxySessions: "pending" | "confirmed" | "unconfirmed";
}

export interface AppSnapshot extends LanguageState {
  /** The first profile is missing. The duration is relative to the snapshot, in milliseconds. */
  profileRetry?: { reason: AppErrorCode; remainingMs: number; automatic: boolean };
  /** One due read by a visible popup can finish loading the signed-in profile. */
  profileRetryAt?: number;
  webLoginPending?: boolean;
  /** The window has returned. The pending sign-in can no longer be cancelled. */
  webLoginFinalizing?: boolean;
  snapshotVersion?: { workerId: string; revision: number };
  /** Preferences can publish before the worker has restored the account view. */
  accountRestoring?: boolean;
  /** Opaque account-view identifier. Stable across ordinary publications and renewals. */
  accountContext?: string;
  logoutOutcome?: LogoutOutcome | null;
  adBlocking?: AdBlockingState;
  siteExclusions: SiteExclusionsState;
  blockingScope?: "none" | "all" | "except_excluded" | "unverified";
  network: NetworkObservation;
  locationPreferences: LocationPreferencesState;
  status: MachineState;
  protected: boolean;
  profile: Profile | null;
  subscription: BillingSubscription | null;
  locations: Location[];
  locationsStatus?: "idle" | "loading" | "ready" | "error";
  locationsError?: AppErrorCode | null;
  devices: Device[];
  deviceLimit: number | null;
  /** One or more rows could not be displayed, so the visible count is not the quota used. */
  deviceListIncomplete: boolean;
  currentDeviceId: string | null;
  selectedLocationId: string | null;
  /** The idle catalogue suggests a location which the user has not saved. */
  selectedLocationProvisional?: boolean;
  activeLocationId: string | null;
  activeLocation?: Location | null;
  autoConnect: boolean;
  error: AppErrorCode | null;
  /** The unanswered creation was for another location, not for the renewal of this one. */
  previousLocationKept?: boolean;
  retryAfterSeconds: number | null;
  /** Distinguish two verification refusals with the same advertised duration. */
  verificationCooldownId?: number;
  securityPreferences: { killSwitchEnabled: boolean; webRtcProtectionEnabled: boolean };
  /** The saved choices could not be read: those above are the safe defaults applied meanwhile. */
  securityPreferencesUnread?: boolean;
  protectionRequested: boolean;
  trafficBlocked: boolean;
  webRtcProtected: boolean;
  nextRetryAt: number | null;
}

export const EMPTY_SNAPSHOT: AppSnapshot = {
  webLoginPending: false,
  webLoginFinalizing: false,
  logoutOutcome: null,
  adBlocking: EMPTY_AD_BLOCKING,
  siteExclusions: structuredClone(EMPTY_SITE_EXCLUSIONS),
  blockingScope: "none",
  network: { ...EMPTY_NETWORK_OBSERVATION },
  locationPreferences: { ...EMPTY_LOCATION_PREFERENCES },
  languagePreference: "auto",
  effectiveLanguage: "en",
  status: "logged_out",
  protected: false,
  profile: null,
  subscription: null,
  locations: [],
  locationsStatus: "idle",
  locationsError: null,
  devices: [],
  deviceLimit: null,
  deviceListIncomplete: false,
  currentDeviceId: null,
  selectedLocationId: null,
  activeLocationId: null,
  activeLocation: null,
  autoConnect: false,
  error: null,
  previousLocationKept: false,
  retryAfterSeconds: null,
  securityPreferences: { killSwitchEnabled: true, webRtcProtectionEnabled: true },
  protectionRequested: false,
  trafficBlocked: false,
  webRtcProtected: false,
  nextRetryAt: null,
};
