// SPDX-License-Identifier: MPL-2.0

import { EXPIRY_RECONNECT_DELAY_MS } from "../../shared/config";
import * as actions from "./actions";
import { ApiError } from "../../api/client";
import type { Location, ProxySession } from "../../api/types";
import { EMPTY_SNAPSHOT, type AppErrorCode, type AppSnapshot } from "../../shared/state";
import {
  EMPTY_PERSISTED_STATE,
  type PersistedState,
  type RetiredProxySession,
  type TransientState,
} from "../../storage/storage";
import type { ProxyControlLevel } from "../proxy-controller";
import {
  DEFAULT_SECURITY_STATE,
  type SecurityState,
  type SecurityStatus,
} from "../../shared/security";
import type { StopOrder } from "../../storage/security-storage";
import { SiteExclusionController } from "../site-exclusion-controller";
import { ProxyCleanupLedger } from "../proxy-cleanup-ledger";
import type { CommandResult } from "../../shared/messages";
import type {
  ControllerDependencies,
  RemoteResult,
  StorageRecovery,
  PendingProxyCreation,
  LocalDelay,
  KnownRemoteSession,
} from "./contracts";
import { outlivingSilence, reportingRefusals } from "./support";

/** One owner per worker for the mutable state and the mutation queue. */
export class AppController {
  snapshot: AppSnapshot = { ...EMPTY_SNAPSHOT };
  persisted: PersistedState = { ...EMPTY_PERSISTED_STATE };
  activeSession: ProxySession | null = null;
  readonly sessionActivatedAt = new WeakMap<ProxySession, number>();
  /** Both clocks when the dates of a session were last known to follow the first one. */
  readonly sessionClocks = new WeakMap<ProxySession, { wall: number; monotonic: number }>();
  /** Current native TLS refusals; a refused session can never be authorized again. */
  readonly sessionProxyRefusals = new WeakMap<ProxySession, AppErrorCode>();
  readonly sessionLocations = new WeakMap<ProxySession, Location>();
  readonly sessionRenewals = new WeakMap<
    ProxySession,
    Pick<TransientState, "refreshAttempts" | "refreshRetryAt">
  >();
  authorizedSessionId: string | null = null;
  initialization: Promise<void> | null = null;
  startupStorageLoaded = false;
  startupSecondaryStorageLoaded = false;
  startupGuardFailure: AppErrorCode | null = null;
  startupGeneration = 0;
  startupInProgress = false;
  /** That start-up was made again for a change which the previous one had missed. */
  repeatingStartup = false;
  /** Set by every guard which may leave a route, until that route is known to be gone. */
  routeMayStand = true;
  /** The operation of the connection attempt in progress. */
  connectionAttempt: number | null = null;
  resumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The restoration which the guard last refused, and when it ended: see ready(). */
  unsettledRestoration: { ended: Promise<void>; at: number } | null = null;
  /** What storage holds of the security state, as this worker last read or wrote it. */
  storedSecurityKey: string | null = null;
  /** The connection which a restoration found due, made once that restoration has ended. */
  startupConnection: (() => Promise<unknown>) | null = null;
  startupConnectionEnd: Promise<void> | null = null;
  readonly startupProxyFailures: {
    generation: number;
    error: AppErrorCode;
    host: string;
    port: number;
  }[] = [];
  startupProxyFailureOverflow = false;
  readonly startupRecoveryCommands = new Set<Promise<CommandResult>>();
  readonly localStops = new Set<Promise<CommandResult>>();
  readonly failureRecords = new Set<Promise<void>>();
  latestStop?: { id: number; local: Promise<CommandResult> };
  startupStopRequests = 0;
  /**
   * The stop which was asked for and has not ended. Undefined until storage was read, null
   * once nothing remains of it or once a connection was asked for since.
   */
  stopOrder: StopOrder | null | undefined = undefined;
  /** What storage holds of it: undefined while unread, or while a write is in doubt. */
  storedStopOrder: StopOrder | null | undefined = undefined;
  /** What an earlier worker left there is known, or was replaced by the same or more. */
  stopOrderRead = false;
  stopOrderWrites: Promise<void> = Promise.resolve();
  startupRotationWait: AbortController | null = null;
  // Permission/control events bump this on reaching the controller, before
  // awaiting startup: an authorization re-verifies control until none arrived
  // during its final check.
  proxyControlRevision = 0;
  permissionRevision = 0;
  /** What the last event about the proxy said: an earlier one may be handled after it. */
  announcedLevel: ProxyControlLevel | null = null;
  startupStorageRecovery: StorageRecovery = "none";
  // Temporary guard for unreadable stores or a disconnected exclusion edit.
  temporaryGuardMarker: boolean | null = null;
  operationId = 0;
  // The operation current when a status was last published (see ownsBusyStatus).
  statusOperation = 0;
  // Internal recovery operations may change operationId without replacing user intent.
  connectionIntentRevision = 0;
  // Bumped by each command which connects, stops or signs in, on reaching the controller:
  // a setting or an event received before it must not supersede it once done waiting.
  commandRevision = 0;
  // Bumped by each change of the security preferences: the latest is stored, whatever
  // command took over meanwhile.
  preferencesRevision = 0;
  // The change of location in progress, and the session which it is to replace, or null once
  // a recovery or a stop took the change over: whichever session then ends, it goes there.
  locationChange: {
    operation: number;
    previous: ProxySession | null;
    locationId: string;
    automatic: boolean;
  } | null = null;
  // Bumped by each accepted selection: an older connection attempt must not
  // replace it with another target.
  selectionRevision = 0;
  deviceQuotaRecovery: {
    intentRevision: number;
    accountGeneration: number;
    promise: Promise<CommandResult>;
  } | null = null;
  operationAbort: AbortController | null = null;
  webLoginAttempt: symbol | null = null;
  /** Gives up the sign-in window of the pending attempt, while it can still be given up. */
  webLoginCancel: (() => void) | null = null;
  accountAbort = new AbortController();
  /** A committed account whose first profile could not yet be loaded or stored. */
  pendingProfile: {
    reason: AppErrorCode;
    retryAt: number;
    automatic: boolean;
    running: Promise<void> | null;
  } | null = null;
  accountRevision = 0;
  committedAccountRevision = 0;
  locationsRevision = 0;
  locationsRequest: { revision: number; promise: Promise<Location[]> } | null = null;
  /** When the API last gave this account's profile, subscription and catalogue together. */
  accountRefreshedAt: number | null = null;
  /** The catalogue as the API last returned it, before any location was removed locally. */
  receivedCatalog: Location[] | null = null;
  deviceListRevision = 0;
  /** Requests about the ad blocker reach the service one after the other, in their order. */
  adBlockingRequests: Promise<unknown> = Promise.resolve();
  /** Counts the levels asked for: one which a newer one has replaced is not sent. */
  adBlockingLevelRank = 0;
  /** The account whose choice for the ad blocker the snapshot shows. */
  adBlockingUserId: string | null = null;
  deviceSessionRevision = 0;
  deviceQuotaError: "device_limit" | "device_revoked_limit" | null = null;
  deviceSlotAvailable = false;
  // The error a guard route takeover replaced, with the operation then current: a later
  // operation publishes its own outcome instead (see reverifyGuardRoute).
  takeoverDisplacedError: { operation: number; error: AppErrorCode | null } | null = null;
  // The reason of a failed connection which a failed account request replaced, with the
  // operation then current (see connectionErrorToKeep).
  displacedConnectionError: {
    operation: number;
    error: AppErrorCode | null;
    shown: AppErrorCode;
  } | null = null;
  // When the published retry delay was received: it runs from then, for every reader.
  retryAfterSince: number | null = null;
  verificationCooldownId = 0;
  /** A server delay is measured locally. Only native alarms and storage need wall time. */
  retryClock: {
    deadline: number;
    duration: number;
    monotonicDeadline: number;
    reconnectDeadline?: number | null;
  } | null = null;
  /** The delays which this extension chose, measured the same way. */
  readonly localDelays: { retry?: LocalDelay; creation?: LocalDelay } = {};
  /** One refusal can pass through creation, capacity handling and reconnection. */
  readonly creationDelay = new WeakMap<ApiError, number>();
  readonly deviceDeletions = new Map<string, Promise<void>>();
  readonly deviceDeletionCommands = new Map<string, Promise<CommandResult>>();
  readonly pendingSessions = new Map<ProxySession, string>();
  readonly proxyCreations = new Set<PendingProxyCreation>();
  readonly remoteSessions = new Map<string, Map<string, KnownRemoteSession>>();
  readonly uncertainCreationTokens = new Set<string>();
  /**
   * Tokens whose ambiguous creation still suspends automatic retries: until a creation
   * of that token commits or protection is released. uncertainCreationTokens remembers
   * them longer, for the cleanup a logout reports.
   */
  readonly retrySuspendingTokens = new Set<string>();
  readonly cleanupRequestedTokens = new Set<string>();
  readonly activeRemoteCleanups = new Map<string, number>();
  historicalCleanupUncertain = false;
  /**
   * When every session which that marker may stand for has expired: none is left to
   * revoke from then on. Null while the marker is not set.
   */
  historicalCleanupUntil: number | null = null;
  /** The same time for the creation sent last, which counts while one is in flight. */
  creationCleanupUntil = 0;
  creationSequence = 0;
  creationMarkerOwner = 0;
  /** The deadline of the marker which the creation owning it found: an earlier unknown's. */
  creationMarkerPrevious: {
    sequence: number;
    until: number | undefined;
    signedAt: number | undefined;
  } | null = null;
  /**
   * A failure since the last creation marker suspended automatic retries for a cause of
   * its own, not only for that marker: settling the creation must not resume them.
   */
  failureSuspendedRetries = false;
  /**
   * Why retries are suspended, when another extension or a policy holds a setting which
   * protection needs. Kept in memory only: it ends with that hold, which a later worker
   * checks by itself.
   */
  settingHeld: AppErrorCode | null = null;
  /** What the last privacy event found wrong, and the operation which recorded it. */
  privacyFailure: { operation: number; code: AppErrorCode } | null = null;
  /** The last failure, when neither its retry nor its suspension could be recorded. */
  unrecordedFailure: AppErrorCode | null = null;
  /** When a restoration which waits for the account session is tried again by itself. */
  restorationRetryAt: number | null = null;
  /** Whether the start-up leaves the account to the popup, see hydrateWaitingAccount(). */
  accountUnread: Promise<boolean> | null = null;
  /** The reading of the account which the popup asked for while a start-up is refused. */
  refusedAccountRead: Promise<void> | null = null;
  /** An expiry has just ended the session: its reconnection is to be made at once. */
  expiryReconnection = false;
  /** An expired session being replaced, by its alarm or by the reader which found it. */
  expiryRelief: Promise<void> | null = null;
  /** A reconnection which a reader or a page found due before its alarm. */
  reconnectionRelief: Promise<void> | null = null;
  /** The alarms which are making that reconnection themselves. */
  reconnectionAlarms = 0;
  /** When a request last had the reconnection looked at, on the monotonic clock. */
  requestCheckedAt = -Infinity;
  /** The deadline which a request last had looked at, and whether it had come. */
  requestRelief: { at: number; nextRetryAt: number; due: boolean } | null = null;
  /** The operation of the renewal in progress, which deals with the expiry of its session. */
  renewal: number | null = null;
  /** A session restored by a clock set back, whose real end only its renewal tells. */
  undatedSession: { session: ProxySession; readAt: number } | null = null;
  /** Its renewal, which a reader found late. */
  renewalRelief: Promise<void> | null = null;
  /** When that was last begun, on the monotonic clock. */
  renewalRelievedAt = -Infinity;
  logoutSequence = 0;
  logoutInProgress: Promise<CommandResult> | null = null;
  logoutLocalCleanupPending = false;
  logoutUnmigratedAccount: { token: string; userId: string } | null = null;
  // API tokens issued to authentications which have not published their account yet,
  // by operation.
  readonly unpublishedAuthentications = new Map<number, string>();
  // Revocations of issued API tokens which no account owns any more.
  readonly abandonedApiRevocations = new Set<Promise<RemoteResult>>();
  // Abandoned API tokens whose revocation failed, retried by the next logout.
  // Like revocations in flight, they are kept in memory only.
  readonly unconfirmedApiTokens = new Set<string>();
  accountGeneration = 0;
  diagnosticAccountChanging = false;
  diagnosticAccountGeneration = 0;
  logoutGeneration = -1;
  stateMutation: Promise<void> = Promise.resolve();
  retiredSessions: RetiredProxySession[] = [];
  security: SecurityState = { ...DEFAULT_SECURITY_STATE };
  safetyStatus: SecurityStatus = {
    trafficBlocked: false,
    webRtcProtected: false,
    filterActive: false,
  };
  // Startup authentication can read transient credentials without waiting on API restoration.
  credentialsAllowed = true;
  refusalCleanup?: { handle: string; done: Promise<void> };
  readonly exclusions: SiteExclusionController;
  exclusionsApplying = false;
  readonly cleanup: ProxyCleanupLedger;
  readonly dependencies: ControllerDependencies & {
    scheduleResume(nextRetryAt: number, wait: number): ReturnType<typeof setTimeout>;
  };

  constructor(dependencies: ControllerDependencies) {
    this.dependencies = {
      ...dependencies,
      alarms: outlivingSilence(dependencies.alarms),
      storage: reportingRefusals(dependencies.storage),
      identity: reportingRefusals(dependencies.identity),
      // A timer delivers a new command, just like a browser alarm. Recheck
      // eligibility and resolve the method on this worker only when it fires.
      scheduleResume: (nextRetryAt, wait) =>
        setTimeout(() => {
          if (
            this.security.nextRetryAt === nextRetryAt &&
            this.reconnectionDue(EXPIRY_RECONNECT_DELAY_MS) &&
            !this.ownsBusyStatus()
          )
            void this.retryConnection(true).catch(() => undefined);
        }, wait),
    };
    dependencies.accountSessions?.onRefused((handle) => {
      void this.accountRefused(handle).catch(() => undefined);
    });
    this.cleanup = new ProxyCleanupLedger(dependencies.cleanupStorage, () => dependencies.now());
    this.exclusions = new SiteExclusionController(
      dependencies.siteExclusionStorage,
      dependencies.proxy,
      dependencies.safety,
      async (allowed) => {
        this.dependencies.proxy.configureExclusions?.(allowed);
        await this.blockSafety(true);
      },
      () => this.prepareExclusionGuard(),
    );
  }
}

// Install the original functions once with ordinary class method descriptors.
// Preserving the receiver and avoiding async forwarding keeps state and timing intact.
for (const [name, value] of Object.entries(actions)) {
  if (typeof value !== "function" || name in AppController.prototype)
    throw new TypeError(`Invalid controller method: ${name}`);
  Object.defineProperty(AppController.prototype, name, {
    value,
    configurable: true,
    writable: true,
  });
}
