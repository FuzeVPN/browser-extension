// SPDX-License-Identifier: MPL-2.0

import { extensionApi, configureTrustedStorage } from "@platform/bridge";
import { bearerToken } from "../api/types";
import type {
  AuthSession,
  BillingSubscription,
  Location,
  Profile,
  ProxySession,
} from "../api/types";
import { normalizeSubscription } from "../shared/subscription";
import { isLocationId } from "../shared/location-preferences";
import { boundedCall, boundedRead, type WaitForRead } from "../shared/read-deadline";

const LOCAL_KEY = "fuzevpnState";
const SESSION_KEY = "fuzevpnProxySession";
const MAX_RETIRED_SESSION_RECORDS = 256;
const MAX_CLEANUP_SESSION_ID_LENGTH = 1_024;
const MAX_CLEANUP_EXPIRY_LENGTH = 64;

export interface PersistedState {
  auth: AuthSession | null;
  profile: Profile | null;
  subscription: BillingSubscription | null;
  selectedLocationId: string | null;
  autoConnect: boolean;
  /** Confirmed browser removal whose local identity still needs clearing. */
  pendingDeviceCleanup?: string;
}

export interface TransientState {
  proxySession: ProxySession | null;
  activeLocation?: Location | null;
  refreshAttempts: number;
  refreshRetryAt?: number;
  retiredSessions: RetiredProxySession[];
  cleanupUncertain?: boolean;
}

export interface RetiredProxySession {
  sessionId: string;
  expiresAt: string;
}

export const EMPTY_PERSISTED_STATE: PersistedState = {
  auth: null,
  profile: null,
  subscription: null,
  selectedLocationId: null,
  autoConnect: false,
};

export const EMPTY_TRANSIENT_STATE: TransientState = {
  proxySession: null,
  activeLocation: null,
  refreshAttempts: 0,
  retiredSessions: [],
};

/** A related local change can include these entries in its single storage.set call. */
export type LocalCommit = (entries: Record<string, unknown>) => Promise<void>;

export interface StorageService {
  configureTrustedContexts(): Promise<void>;
  /** Resolves once the disk has answered this worker. It tells no observer what it read. */
  opened?(): Promise<void>;
  readPersisted(wait?: WaitForRead, notify?: boolean): Promise<PersistedState>;
  writePersisted(state: PersistedState, commit?: LocalCommit): Promise<void>;
  clearPersisted(): Promise<void>;
  readTransient(): Promise<TransientState>;
  writeTransient(state: TransientState): Promise<void>;
  clearTransient(): Promise<void>;
}

export interface AccountStorageObserver {
  /** Completes before the account is read. */
  ready?(): Promise<void>;
  /** The account which storage holds, after each read and each successful write. */
  stored?(auth: AuthSession | null): void;
}

export class ExtensionStorageService implements StorageService {
  /** Whether the disk has answered this worker: nothing then waits for it to open. */
  private answered = false;

  constructor(private readonly observer: AccountStorageObserver = {}) {}

  configureTrustedContexts(): Promise<void> {
    return configureTrustedStorage();
  }

  async opened(): Promise<void> {
    if (this.answered) return;
    await extensionApi.storage.local.get(LOCAL_KEY);
    this.answered = true;
  }

  async readPersisted(wait: WaitForRead = boundedRead, notify = true): Promise<PersistedState> {
    if (this.observer.ready) await wait(this.observer.ready());
    const result = await wait(extensionApi.storage.local.get(LOCAL_KEY));
    this.answered = true;
    const state = sanitizePersisted(result[LOCAL_KEY]);
    if (notify) this.observer.stored?.(state.auth);
    return state;
  }

  async writePersisted(state: PersistedState, commit?: LocalCommit): Promise<void> {
    const entries = { [LOCAL_KEY]: state };
    if (commit) await commit(entries);
    else await extensionApi.storage.local.set(entries);
    this.observer.stored?.(state.auth);
  }

  async clearPersisted(): Promise<void> {
    await extensionApi.storage.local.remove(LOCAL_KEY);
    this.observer.stored?.(null);
  }

  async readTransient(): Promise<TransientState> {
    const result = await extensionApi.storage.session.get(SESSION_KEY);
    return sanitizeTransient(result[SESSION_KEY]);
  }

  /**
   * Bounded, like its removal: a stop waits for what holds the state meanwhile. A session
   * whose record is late is given up like one whose record is refused.
   */
  async writeTransient(state: TransientState): Promise<void> {
    await boundedCall(extensionApi.storage.session.set({ [SESSION_KEY]: state }));
  }

  async clearTransient(): Promise<void> {
    await boundedCall(extensionApi.storage.session.remove(SESSION_KEY));
  }
}

function sanitizePersisted(value: unknown): PersistedState {
  if (!isRecord(value)) return { ...EMPTY_PERSISTED_STATE };
  const auth = isAuth(value.auth) ? value.auth : null;
  const profile = isProfile(value.profile) ? value.profile : null;
  const pendingDeviceCleanup = value.pendingDeviceCleanup;
  return {
    auth,
    profile,
    ...(auth && profile && typeof pendingDeviceCleanup === "string" && pendingDeviceCleanup.trim()
      ? { pendingDeviceCleanup }
      : {}),
    subscription: normalizeSubscription(value.subscription),
    selectedLocationId: isLocationId(value.selectedLocationId) ? value.selectedLocationId : null,
    autoConnect: value.autoConnect === true,
  };
}

function sanitizeTransient(value: unknown): TransientState {
  if (!isRecord(value))
    return {
      ...EMPTY_TRANSIENT_STATE,
      ...(value !== undefined && value !== null ? { cleanupUncertain: true } : {}),
    };
  const proxySession = isProxySession(value.proxySession) ? value.proxySession : null;
  const cleanup = sanitizeCleanupMetadata(value, proxySession !== null);
  return {
    proxySession,
    activeLocation:
      proxySession &&
      isLocation(value.activeLocation) &&
      value.activeLocation.id === proxySession.locationId
        ? {
            id: value.activeLocation.id,
            city: value.activeLocation.city,
            countryCode: value.activeLocation.countryCode,
            displayName: value.activeLocation.displayName,
            supportedProtocols: [...value.activeLocation.supportedProtocols],
          }
        : null,
    refreshAttempts:
      typeof value.refreshAttempts === "number" && Number.isSafeInteger(value.refreshAttempts)
        ? Math.max(0, value.refreshAttempts)
        : 0,
    ...(typeof value.refreshRetryAt === "number" &&
    Number.isSafeInteger(value.refreshRetryAt) &&
    value.refreshRetryAt > 0
      ? { refreshRetryAt: value.refreshRetryAt }
      : {}),
    retiredSessions: cleanup.retiredSessions,
    ...(cleanup.cleanupUncertain ? { cleanupUncertain: true } : {}),
  };
}

function isLocation(value: unknown): value is Location {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.city === "string" &&
    typeof value.countryCode === "string" &&
    /^[A-Za-z]{2}$/.test(value.countryCode) &&
    typeof value.displayName === "string" &&
    Array.isArray(value.supportedProtocols) &&
    value.supportedProtocols.every((protocol) => typeof protocol === "string")
  );
}

function sanitizeCleanupMetadata(
  value: Record<string, unknown>,
  hasUsableSession: boolean,
): Pick<TransientState, "retiredSessions" | "cleanupUncertain"> {
  const retained = new Map<string, RetiredProxySession>();
  let cleanupUncertain = value.cleanupUncertain === true;
  const retain = (candidate: unknown, idKey: "id" | "sessionId") => {
    if (!isRecord(candidate)) {
      cleanupUncertain = true;
      return;
    }
    const sessionId = candidate[idKey];
    const expiresAt = candidate.expiresAt;
    if (
      typeof sessionId !== "string" ||
      sessionId.trim().length === 0 ||
      sessionId.length > MAX_CLEANUP_SESSION_ID_LENGTH ||
      /\p{Cc}/u.test(sessionId) ||
      typeof expiresAt !== "string" ||
      expiresAt.length > MAX_CLEANUP_EXPIRY_LENGTH ||
      !Number.isFinite(Date.parse(expiresAt))
    ) {
      cleanupUncertain = true;
      return;
    }
    const previous = retained.get(sessionId);
    if (!previous && retained.size >= MAX_RETIRED_SESSION_RECORDS) {
      cleanupUncertain = true;
      return;
    }
    if (!previous || Date.parse(expiresAt) > Date.parse(previous.expiresAt))
      retained.set(sessionId, { sessionId, expiresAt });
  };
  // Refusing credentials must not discard their only usable revocation metadata.
  // Expiration is evaluated later with the controller's clock, never with issuedAt.
  if (!hasUsableSession && value.proxySession !== null && value.proxySession !== undefined)
    retain(value.proxySession, "id");
  if (Array.isArray(value.retiredSessions)) {
    if (value.retiredSessions.length > MAX_RETIRED_SESSION_RECORDS) cleanupUncertain = true;
    for (const session of value.retiredSessions.slice(0, MAX_RETIRED_SESSION_RECORDS))
      retain(session, "sessionId");
  } else if (value.retiredSessions !== null && value.retiredSessions !== undefined)
    cleanupUncertain = true;
  return { retiredSessions: [...retained.values()], cleanupUncertain };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAuth(value: unknown): value is AuthSession {
  return (
    isRecord(value) &&
    bearerToken(value.accessToken) &&
    typeof value.expiresAt === "string" &&
    Number.isFinite(Date.parse(value.expiresAt))
  );
}

function isProfile(value: unknown): value is Profile {
  return (
    isRecord(value) &&
    typeof value.userId === "string" &&
    typeof value.email === "string" &&
    typeof value.firstName === "string" &&
    typeof value.lastName === "string" &&
    typeof value.countryCode === "string"
  );
}

function isProxySession(value: unknown): value is ProxySession {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    typeof value.locationId === "string" &&
    value.locationId.trim().length > 0 &&
    hasValidProxyEndpoint(value) &&
    typeof value.username === "string" &&
    value.username.length > 0 &&
    typeof value.password === "string" &&
    value.password.length > 0 &&
    hasValidProxyTiming(value)
  );
}

function hasValidProxyEndpoint(value: Record<string, unknown>): boolean {
  return (
    value.scheme === "https" &&
    typeof value.host === "string" &&
    value.host.trim().length > 0 &&
    typeof value.port === "number" &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65_535
  );
}

function hasValidProxyTiming(value: Record<string, unknown>): boolean {
  return (
    typeof value.issuedAt === "string" &&
    Number.isFinite(Date.parse(value.issuedAt)) &&
    typeof value.expiresAt === "string" &&
    Number.isFinite(Date.parse(value.expiresAt)) &&
    Date.parse(value.expiresAt) > Date.parse(value.issuedAt) &&
    typeof value.refreshAfterSeconds === "number" &&
    Number.isSafeInteger(value.refreshAfterSeconds) &&
    value.refreshAfterSeconds > 0 &&
    // Absent from a session stored by an earlier version.
    (value.clockLagMs === undefined ||
      (typeof value.clockLagMs === "number" &&
        Number.isSafeInteger(value.clockLagMs) &&
        // Negative on a clock which is ahead of the server.
        value.clockLagMs !== 0))
  );
}
