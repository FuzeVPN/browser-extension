// SPDX-License-Identifier: MPL-2.0

import { isLocationId } from "../shared/location-preferences";

export interface AuthSession {
  accessToken: string;
  expiresAt: string;
}

/** A renewable account session: a short-lived access token and the right to renew it. */
export interface RenewableSession {
  accessToken: string;
  expiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
}

export interface ExtensionCodeExchange {
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

export interface Profile {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  countryCode: string;
}

export interface BillingSubscription {
  status: string;
  hasAccess: boolean;
  offerId: string | null;
  startedAt: string | null;
  expiresAt: string | null;
  renewsAutomatically: boolean;
}

export interface Location {
  id: string;
  city: string;
  countryCode: string;
  displayName: string;
  supportedProtocols: string[];
}

export interface ProxySession {
  id: string;
  locationId: string;
  scheme: "https";
  host: string;
  port: number;
  username: string;
  password: string;
  issuedAt: string;
  expiresAt: string;
  refreshAfterSeconds: number;
  /**
   * How far the clock of this device is behind these dates, or ahead of them when it is
   * negative. Absent when it is neither: see setClockLag().
   */
  clockLagMs?: number;
}

/** Storage refuses a session whose delay is none: the field then goes. */
export function setClockLag(session: ProxySession, lag: number): void {
  if (lag) session.clockLagMs = lag;
  else delete session.clockLagMs;
}

/**
 * The server dates a session by its own clock. On a device whose clock is behind, those
 * dates come too late: the session would end before its renewal, and be used after its
 * end. It is issued after it was asked for, so that time stands for the date of issue.
 *
 * Dates which come too early can as well be those of a slow answer: a clock is only taken
 * for ahead once the server has shown it, by refusing a proof for its date (`measured`).
 */
export function withClockLag(
  session: ProxySession,
  requestedAt: number,
  receivedAt: number,
  measured = false,
): ProxySession {
  const issuedAt = Date.parse(session.issuedAt);
  if (!measured && !(issuedAt > receivedAt)) return session;
  const dated = { ...session };
  setClockLag(dated, issuedAt - Math.min(requestedAt, receivedAt));
  return dated;
}

/** When the session was issued, on the clock of this device. */
export function localIssue(session: Pick<ProxySession, "issuedAt" | "clockLagMs">): number {
  return Date.parse(session.issuedAt) - (session.clockLagMs ?? 0);
}

/** When the session ends, on the clock of this device. */
export function localExpiry(session: Pick<ProxySession, "expiresAt" | "clockLagMs">): number {
  return Date.parse(session.expiresAt) - (session.clockLagMs ?? 0);
}

/** What the server says of a session which it created. It never returns its credentials. */
export interface ListedProxySession {
  id: string;
  deviceId: string | null;
  active: boolean;
  issuedAt: string;
}

export interface ProxySessionListing {
  sessions: ListedProxySession[];
  /** When the server answered, by its own clock. Null when it did not say. */
  serverTime: number | null;
}

export interface BrowserDeviceEnrollment {
  deviceId: string;
  name: string;
  kind: "browser_extension";
  createdAt: string;
}

export interface DeviceProfile {
  protocol: string;
  status: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface Device {
  deviceId: string;
  name: string;
  kind: string;
  profiles: DeviceProfile[];
  createdAt: string;
}

export interface DeviceList {
  limit: number;
  devices: Device[];
  /** Rows omitted from display can still identify a device. Null means its ID was unreadable. */
  omittedDeviceIds?: (string | null)[];
}

/** How much the ad blocker blocks, from the fewest domains to the most. */
export const AD_BLOCKING_LEVELS = ["light", "medium", "hard"] as const;
export type AdBlockingLevel = (typeof AD_BLOCKING_LEVELS)[number];

export function isAdBlockingLevel(value: unknown): value is AdBlockingLevel {
  return AD_BLOCKING_LEVELS.some((level) => level === value);
}

/** The ad blocker of an account: its own choice, and whether the service applies it. */
export interface AdBlockingChoice {
  enabled: boolean;
  /** Kept by the service while the blocker is off. */
  level: AdBlockingLevel;
  /** False while the service has turned the blocker off for every account. */
  available: boolean;
}

/** What the user changes of it at once: the switch, or the level. */
export type AdBlockingChange = Pick<AdBlockingChoice, "enabled"> | Pick<AdBlockingChoice, "level">;

export interface DeviceProof {
  deviceId: string;
  deviceTimestamp: number;
  deviceNonce: string;
  deviceSignature: string;
}

export interface ApiErrorPayload {
  error: string;
  retryAfterSeconds?: number;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function string(value: unknown): value is string {
  return typeof value === "string";
}

function nonEmptyString(value: unknown): value is string {
  return string(value) && value.trim().length > 0;
}

function nullableString(value: unknown): value is string | null {
  return value === null || string(value);
}

function dateString(value: unknown): value is string {
  return string(value) && Number.isFinite(Date.parse(value));
}

export function decodeAuthSession(value: unknown): AuthSession | null {
  const data = object(value);
  if (!data || !bearerToken(data.access_token) || !dateString(data.expires_at)) return null;
  return { accessToken: data.access_token, expiresAt: data.expires_at };
}

/** Opaque to the extension, but each token must fit an Authorization header. */
export function bearerToken(value: unknown): value is string {
  return string(value) && /^[\x21-\x7e]{1,512}$/.test(value);
}

export function decodeRenewableSession(value: unknown): RenewableSession | null {
  const data = object(value);
  if (
    !data ||
    !bearerToken(data.access_token) ||
    !dateString(data.expires_at) ||
    !bearerToken(data.refresh_token) ||
    !dateString(data.refresh_expires_at)
  )
    return null;
  return {
    accessToken: data.access_token,
    expiresAt: data.expires_at,
    refreshToken: data.refresh_token,
    refreshExpiresAt: data.refresh_expires_at,
  };
}

export function decodeProfile(value: unknown): Profile | null {
  const data = object(value);
  if (
    !data ||
    !nonEmptyString(data.user_id) ||
    !string(data.email) ||
    !string(data.first_name) ||
    !string(data.last_name) ||
    !string(data.country_code)
  )
    return null;
  return {
    userId: data.user_id,
    email: data.email,
    firstName: data.first_name,
    lastName: data.last_name,
    countryCode: data.country_code,
  };
}

export function decodeSubscription(value: unknown): BillingSubscription | null {
  const data = object(value);
  if (
    !data ||
    !string(data.status) ||
    typeof data.has_access !== "boolean" ||
    !nullableString(data.offer_id) ||
    !nullableString(data.started_at) ||
    !nullableString(data.expires_at) ||
    typeof data.renews_automatically !== "boolean"
  )
    return null;
  if (
    (data.started_at !== null && !dateString(data.started_at)) ||
    (data.expires_at !== null && !dateString(data.expires_at))
  )
    return null;
  return {
    status: data.status,
    hasAccess: data.has_access,
    offerId: data.offer_id,
    startedAt: data.started_at,
    expiresAt: data.expires_at,
    renewsAutomatically: data.renews_automatically,
  };
}

export function decodeLocations(value: unknown): Location[] | null {
  const root = object(value);
  if (!root || !Array.isArray(root.locations)) return null;
  const locations: Location[] = [];
  const identifiers = new Set<string>();
  for (const item of root.locations) {
    const data = object(item);
    // An entry which cannot be read is one location nobody can use: it is left out, and
    // the catalogue stands with the others.
    if (
      !data ||
      !isLocationId(data.id) ||
      !string(data.city) ||
      !string(data.country_code) ||
      !string(data.display_name) ||
      !Array.isArray(data.supported_protocols) ||
      !data.supported_protocols.every(string)
    )
      continue;
    // Two entries under one identifier: nothing says which the server means.
    if (identifiers.has(data.id)) return null;
    identifiers.add(data.id);
    locations.push({
      id: data.id,
      city: data.city,
      countryCode: data.country_code,
      displayName: data.display_name,
      supportedProtocols: data.supported_protocols,
    });
  }
  return locations.filter((location) => location.supportedProtocols.includes("browser_proxy"));
}

export function decodeProxySession(value: unknown): ProxySession | null {
  const data = object(value);
  if (
    !data ||
    !nonEmptyString(data.id) ||
    !nonEmptyString(data.location_id) ||
    data.scheme !== "https" ||
    !string(data.host) ||
    !Number.isInteger(data.port) ||
    (data.port as number) < 1 ||
    (data.port as number) > 65_535 ||
    !string(data.username) ||
    !string(data.password) ||
    !dateString(data.issued_at) ||
    !dateString(data.expires_at) ||
    !Number.isSafeInteger(data.refresh_after_seconds) ||
    (data.refresh_after_seconds as number) < 1
  )
    return null;
  return {
    id: data.id,
    locationId: data.location_id,
    scheme: "https",
    host: data.host.toLowerCase(),
    port: data.port as number,
    username: data.username,
    password: data.password,
    issuedAt: data.issued_at,
    expiresAt: data.expires_at,
    refreshAfterSeconds: data.refresh_after_seconds as number,
  };
}

export function decodeBrowserDeviceEnrollment(value: unknown): BrowserDeviceEnrollment | null {
  const data = object(value);
  if (
    !data ||
    !nonEmptyString(data.device_id) ||
    !string(data.name) ||
    data.kind !== "browser_extension" ||
    !dateString(data.created_at)
  )
    return null;
  return {
    deviceId: data.device_id,
    name: data.name,
    kind: "browser_extension",
    createdAt: data.created_at,
  };
}

export function decodeAdBlocking(value: unknown): AdBlockingChoice | null {
  const root = object(value);
  if (
    !root ||
    typeof root.ad_blocking !== "boolean" ||
    typeof root.available !== "boolean" ||
    !isAdBlockingLevel(root.level)
  )
    return null;
  return { enabled: root.ad_blocking, level: root.level, available: root.available };
}

function decodeDeviceProfiles(items: readonly unknown[]): DeviceProfile[] {
  const profiles: DeviceProfile[] = [];
  for (const profileItem of items) {
    const profile = object(profileItem);
    if (
      !profile ||
      !string(profile.protocol) ||
      !string(profile.status) ||
      !dateString(profile.created_at) ||
      (profile.expires_at !== undefined &&
        profile.expires_at !== null &&
        !dateString(profile.expires_at))
    )
      continue;
    profiles.push({
      protocol: profile.protocol,
      status: profile.status,
      createdAt: profile.created_at,
      expiresAt: typeof profile.expires_at === "string" ? profile.expires_at : null,
    });
  }
  return profiles;
}

export function decodeDeviceList(value: unknown): DeviceList | null {
  const root = object(value);
  if (!root || !Number.isSafeInteger(root.limit) || (root.limit as number) < 1) return null;
  if (!Array.isArray(root.devices)) return null;
  const devices: Device[] = [];
  const omittedDeviceIds: (string | null)[] = [];
  const identifiers = new Set<string>();
  for (const item of root.devices) {
    const data = object(item);
    if (!data || !nonEmptyString(data.device_id)) {
      omittedDeviceIds.push(null);
      continue;
    }
    // Keep the remaining devices manageable even if one row cannot be displayed.
    if (
      !string(data.name) ||
      !string(data.kind) ||
      !dateString(data.created_at) ||
      !Array.isArray(data.profiles)
    ) {
      omittedDeviceIds.push(data.device_id);
      continue;
    }
    if (identifiers.has(data.device_id)) return null;
    identifiers.add(data.device_id);
    const profiles = decodeDeviceProfiles(data.profiles);
    devices.push({
      deviceId: data.device_id,
      name: data.name,
      kind: data.kind,
      profiles,
      createdAt: data.created_at,
    });
  }
  return {
    limit: root.limit as number,
    devices,
    ...(omittedDeviceIds.length ? { omittedDeviceIds } : {}),
  };
}

/** One row which cannot be read could be the one looked for: the list then says nothing. */
export function decodeProxySessionList(value: unknown): ListedProxySession[] | null {
  const root = object(value);
  if (!root || !Array.isArray(root.sessions)) return null;
  const sessions: ListedProxySession[] = [];
  for (const item of root.sessions) {
    const data = object(item);
    if (
      !data ||
      !nonEmptyString(data.id) ||
      !nonEmptyString(data.status) ||
      !dateString(data.issued_at)
    )
      return null;
    const device = data.device_id;
    if (device !== undefined && device !== null && !string(device)) return null;
    sessions.push({
      id: data.id,
      deviceId: nonEmptyString(device) ? device : null,
      active: data.status === "active",
      issuedAt: data.issued_at,
    });
  }
  return sessions;
}

export function decodeApiError(value: unknown): ApiErrorPayload | null {
  const data = object(value);
  if (!data || !string(data.error)) return null;
  const retry = data.retry_after_seconds;
  return {
    error: data.error,
    ...(typeof retry === "number" && Number.isFinite(retry) && retry >= 0
      ? { retryAfterSeconds: Math.ceil(retry) }
      : {}),
  };
}
