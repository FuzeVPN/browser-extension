// SPDX-License-Identifier: MPL-2.0

import type { ApiError, ApiService } from "../../api/client";
import type { AuthSession, Location, ProxySession } from "../../api/types";
import type { WebAuthService } from "../../auth/web-auth";
import type { AppErrorCode, AppSnapshot } from "../../shared/state";
import type { LocalCommit, PersistedState, StorageService } from "../../storage/storage";
import type { DeviceIdentityService } from "../../device/device-identity";
import type { ProxyService } from "../proxy-controller";
import type { AlarmService } from "../session-refresh";
import type { SecurityStorage } from "../../storage/security-storage";
import type { NetworkSafetyService } from "../network-safety";
import type { SiteExclusionStorage } from "../../storage/site-exclusion-storage";
import type { ProxyCleanupStorage } from "../../storage/proxy-cleanup-storage";
import type { AccountCache, AccountCacheStorage } from "../../storage/account-cache-storage";
import type { AccountSessions } from "../account-sessions";
import type { ConnectionTrace } from "../connection-journal";

export interface ControllerDependencies {
  webAuth?: WebAuthService;
  api: ApiService;
  storage: StorageService;
  identity: DeviceIdentityService;
  proxy: ProxyService;
  alarms: AlarmService;
  securityStorage: SecurityStorage;
  safety: NetworkSafetyService;
  siteExclusionStorage?: SiteExclusionStorage;
  preferences?: {
    matches(userId: string): Promise<boolean>;
    invalidate(): void;
    ready(userId: string): boolean;
    selectLocation?(
      automatic: boolean,
      commit: (save: LocalCommit, restore: LocalCommit) => Promise<void>,
    ): Promise<void>;
    adopt(
      userId: string,
      state: AppSnapshot["siteExclusions"],
      reset: (revision: number) => Promise<void>,
      /** Runs before preferences recorded for another account change hands. */
      transferring?: () => Promise<void>,
    ): Promise<void>;
  };
  cleanupStorage?: ProxyCleanupStorage;
  /** What the last account refresh received; without it every worker reads the API. */
  accountCache?: AccountCacheStorage;
  now(): number;
  /** Elapsed time in this worker, independent of changes to the system clock. */
  monotonicNow?(): number;
  onStateChanged(snapshot: AppSnapshot): void;
  onConnectionEvent?(event: ConnectionTrace): void;
  /** Capture the journal generation before asynchronous work starts. */
  captureConnectionEvents?(): (event: ConnectionTrace) => void;
  /** Optional observer; diagnostic failures must never affect account/VPN operations. */
  onDiagnosticAccountChanged?(): void;
  /** Per-stage network deadline; production uses the API request deadline. */
  remoteCleanupTimeoutMs?: number;
  /** Between 0 and 1, to spread the retry delays; production draws it at random. */
  random?(): number;
  /**
   * A restoration left a connection to be made, which has just begun: the promise ends
   * with it. Its outcome is an event of its own, after the restoration's.
   */
  onStartupConnection?(ended: Promise<void>): void;
  /** Deadline of the read-only checks before start-up; production uses its constant. */
  startupPreflightTimeoutMs?: number;
  /** Renewable sessions distinguish a refusal from an unresolved rotation. */
  accountSessions?: Pick<
    AccountSessions,
    "status" | "onRefused" | "touch" | "hasten" | "takeConversionCheck"
  >;
  /** Undefined preserves a manual selection; null means Auto has no available target. */
  resolveAutomaticLocation?(
    locations: Location[],
    requestedMode?: boolean,
  ): string | null | undefined | Promise<string | null | undefined>;
}

export type RemoteResult = "confirmed" | "unconfirmed";
export type ConnectionRecorder = (event: ConnectionTrace) => void;

export type StorageRecovery = "none" | "temporary_guard" | "preserve_guard";

/** State private to one restoration. A late disk read may trigger another attempt. */
export interface StartupAttempt {
  readonly generation: number;
  readonly repairingGuardFailure: AppErrorCode | null;
  readonly scheduledRetryAt: number | null;
  readonly observer?: ConnectionRecorder;
  recoveringUnreadStorage: StorageRecovery;
  lateDisk?: Promise<void>;
  restoringStoredSession: ProxySession | null;
  /** A kept allowance may be withdrawn before or after rechecking the native guard. */
  allowance: "withdrawn" | "kept" | "verified";
  guardFailure?: Error;
  readonly noteGuardFailure: (error: unknown) => void;
}

export interface ConnectionFailure {
  error: unknown;
  cause: AppErrorCode;
  reported: AppErrorCode;
  guardRefused: boolean;
  retry: boolean;
  immediate: boolean;
  scheduled: number | null;
}

/** Local restoration never waits for the account API, including Firefox's request guard. */
export type StartupRefresh = "background" | "waiting" | undefined;

export interface StartupAccount {
  readonly operationId: number;
  readonly cachedAccount: AccountCache | null;
  readonly accountFresh: boolean;
}

export interface PendingProxyCreation {
  token: string;
  sequence: number;
  settled: Promise<void>;
  outcome: "pending" | "rejected" | "created" | "uncertain";
}

export interface ThrottledCreation {
  sequence: number;
  userId: string;
  account: AbortSignal;
  error: ApiError;
  code: "rate_limited" | "server_full" | "capacity_unavailable";
  locationId: string;
  trace: ConnectionRecorder;
  selectionRevision?: number;
}

export interface LocalDelay {
  deadline: number;
  duration: number;
  monotonicDeadline: number;
}

/** What a creation whose attempt was superseded ended with; no failure is one to repair. */
export type AbandonedCreation =
  { session: ProxySession } | { throttled: ThrottledCreation } | { failure: unknown };

export interface KnownRemoteSession {
  expiresAt: string;
  sequence: number;
  userId?: string;
  revocation?: Promise<RemoteResult>;
  revocationSettled?: boolean;
  expiredBy?: number;
}

/** What one call which creates a session knows of the clock of the server. */
export interface ServerClock {
  /** How far this device is behind it, or ahead when negative. Zero until it is measured. */
  lag: number;
  /** A refusal of this call measured it: the next one is final. */
  corrected: boolean;
}

/** What a committed credential replaced, until its own account is published. */
export interface ReplacedAccount {
  auth: AuthSession;
  persisted: PersistedState;
  snapshot: AppSnapshot;
  logoutSequence: number;
}
