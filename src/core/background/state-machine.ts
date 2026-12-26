// SPDX-License-Identifier: MPL-2.0

import {
  ApiError,
  NetworkError,
  ProxyCreationUncertainError,
  isDefinitiveProxyCreationRejection,
  type ApiService,
} from "../api/client";
import {
  localExpiry,
  localIssue,
  setClockLag,
  withClockLag,
  type AdBlockingChange,
  type AuthSession,
  type DeviceList,
  type Location,
  type ProxySession,
} from "../api/types";
import { WebAuthError, type WebAuthorization, type WebAuthService } from "../auth/web-auth";
import {
  ALARM_EXPIRY,
  ALARM_REFRESH,
  ACCOUNT_REFRESH_INTERVAL_MS,
  ALARM_RECONNECT,
  API_TIMEOUT_MS,
  CLOCK_TOLERANCE_MS,
  CREATION_CHECK_MS,
  EXPIRY_RECONNECT_DELAY_MS,
  MAX_REFRESH_ATTEMPTS,
  PROOF_CLOCK_GAP_MS,
  PROOF_VALIDITY_MS,
  PROXY_CREATION_UNCERTAINTY_MS,
  PROXY_EXPIRY_MARGIN_MS,
  REFRESH_RETRY_MS,
  REQUEST_CHECK_MS,
  RESTORATION_RETRY_MS,
  RETRY_SPREAD,
  SECONDARY_CALL_TIMEOUT_MS,
  STABLE_CONNECTION_MS,
  STARTUP_PREFLIGHT_TIMEOUT_MS,
} from "../shared/config";
import {
  EMPTY_AD_BLOCKING,
  EMPTY_SNAPSHOT,
  type AppErrorCode,
  type AppSnapshot,
  type LogoutOutcome,
} from "../shared/state";
import {
  EMPTY_PERSISTED_STATE,
  type LocalCommit,
  type PersistedState,
  type RetiredProxySession,
  type StorageService,
  type TransientState,
} from "../storage/storage";
import type { DeviceIdentityService } from "../device/device-identity";
import { type ProxyControlLevel, ProxyControlError, type ProxyService } from "./proxy-controller";
import {
  AlarmNotScheduledError,
  computeRefreshAt,
  renewalDate,
  type AlarmService,
} from "./session-refresh";
import {
  DEFAULT_SECURITY_STATE,
  isLimitedRetryCause,
  isLocalCause,
  isRetryCause,
  isSuspensionCause,
  MAX_LIMITED_RETRIES,
  withCreationUncertainty,
  withSuspensionCause,
  type SecurityState,
  type SecurityStatus,
} from "../shared/security";
import {
  securityFromLegacy,
  type SecurityStorage,
  type StopOrder,
} from "../storage/security-storage";
import { SafetyError, type NetworkSafetyService } from "./network-safety";
import {
  boundedCall,
  boundedRead,
  CallTimeoutError,
  diskRead,
  hurryNativeReads,
  NativeTimeoutError,
  withReadDeadline,
  type WaitForRead,
} from "../shared/read-deadline";
import type { SiteExclusion } from "../shared/site-exclusions";
import type { SiteExclusionStorage } from "../storage/site-exclusion-storage";
import { SiteExclusionController } from "./site-exclusion-controller";
import { ProxyCleanupLedger } from "./proxy-cleanup-ledger";
import type { ProxyCleanupStorage } from "../storage/proxy-cleanup-storage";
import type { AccountCache, AccountCacheStorage } from "../storage/account-cache-storage";
import type { AccountSessions } from "./account-sessions";
import type { CommandResult } from "../shared/messages";
import type { ConnectionTrace } from "./connection-journal";
import { LocationPreferenceError } from "./location-preferences";
import type { ProxyErrorProvenance } from "../../platform/contracts/extension-api";
import { assertGuarded, assertWebRtcProtected } from "../../platform/contracts/network-safety";

import { browserDeviceName, detectBrowserEnvironment } from "../shared/browser-environment";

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

type RemoteResult = "confirmed" | "unconfirmed";
type ConnectionRecorder = (event: ConnectionTrace) => void;

interface PendingProxyCreation {
  token: string;
  sequence: number;
  settled: Promise<void>;
  outcome: "pending" | "rejected" | "created" | "uncertain";
}

interface ThrottledCreation {
  sequence: number;
  userId: string;
  account: AbortSignal;
  error: ApiError;
  code: "rate_limited" | "server_full" | "capacity_unavailable";
  locationId: string;
  trace: ConnectionRecorder;
  selectionRevision?: number;
}

interface LocalDelay {
  deadline: number;
  duration: number;
  monotonicDeadline: number;
}

/** What a creation whose attempt was superseded ended with; no failure is one to repair. */
type AbandonedCreation =
  { session: ProxySession } | { throttled: ThrottledCreation } | { failure: unknown };

interface KnownRemoteSession {
  expiresAt: string;
  sequence: number;
  userId?: string;
  revocation?: Promise<RemoteResult>;
  revocationSettled?: boolean;
  expiredBy?: number;
}

/** What one call which creates a session knows of the clock of the server. */
interface ServerClock {
  /** How far this device is behind it, or ahead when negative. Zero until it is measured. */
  lag: number;
  /** A refusal of this call measured it: the next one is final. */
  corrected: boolean;
}

/** What a committed credential replaced, until its own account is published. */
interface ReplacedAccount {
  auth: AuthSession;
  persisted: PersistedState;
  snapshot: AppSnapshot;
  logoutSequence: number;
}

export class AppController {
  private snapshot: AppSnapshot = { ...EMPTY_SNAPSHOT };
  private persisted: PersistedState = { ...EMPTY_PERSISTED_STATE };
  private activeSession: ProxySession | null = null;
  private readonly sessionActivatedAt = new WeakMap<ProxySession, number>();
  /** Both clocks when the dates of a session were last known to follow the first one. */
  private readonly sessionClocks = new WeakMap<ProxySession, { wall: number; monotonic: number }>();
  /** Current native TLS refusals; a refused session can never be authorized again. */
  private readonly sessionProxyRefusals = new WeakMap<ProxySession, AppErrorCode>();
  private readonly sessionLocations = new WeakMap<ProxySession, Location>();
  private readonly sessionRenewals = new WeakMap<
    ProxySession,
    Pick<TransientState, "refreshAttempts" | "refreshRetryAt">
  >();
  private authorizedSessionId: string | null = null;
  private initialization: Promise<void> | null = null;
  private startupStorageLoaded = false;
  private startupSecondaryStorageLoaded = false;
  private startupGuardFailure: AppErrorCode | null = null;
  private startupGeneration = 0;
  private startupInProgress = false;
  /** That start-up was made again for a change which the previous one had missed. */
  private repeatingStartup = false;
  /** Set by every guard which may leave a route, until that route is known to be gone. */
  private routeMayStand = true;
  /** The operation of the connection attempt in progress. */
  private connectionAttempt: number | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The restoration which the guard last refused, and when it ended: see ready(). */
  private unsettledRestoration: { ended: Promise<void>; at: number } | null = null;
  /** What storage holds of the security state, as this worker last read or wrote it. */
  private storedSecurityKey: string | null = null;
  /** The connection which a restoration found due, made once that restoration has ended. */
  private startupConnection: (() => Promise<unknown>) | null = null;
  private startupConnectionEnd: Promise<void> | null = null;
  private readonly startupProxyFailures: {
    generation: number;
    error: AppErrorCode;
    host: string;
    port: number;
  }[] = [];
  private startupProxyFailureOverflow = false;
  private readonly startupRecoveryCommands = new Set<Promise<CommandResult>>();
  private readonly localStops = new Set<Promise<CommandResult>>();
  private readonly failureRecords = new Set<Promise<void>>();
  private latestStop?: { id: number; local: Promise<CommandResult> };
  private startupStopRequests = 0;
  /**
   * The stop which was asked for and has not ended. Undefined until storage was read, null
   * once nothing remains of it or once a connection was asked for since.
   */
  private stopOrder: StopOrder | null | undefined = undefined;
  /** What storage holds of it: undefined while unread, or while a write is in doubt. */
  private storedStopOrder: StopOrder | null | undefined = undefined;
  /** What an earlier worker left there is known, or was replaced by the same or more. */
  private stopOrderRead = false;
  private stopOrderWrites: Promise<void> = Promise.resolve();
  private startupRotationWait: AbortController | null = null;
  // Permission/control events bump this on reaching the controller, before
  // awaiting startup: an authorization re-verifies control until none arrived
  // during its final check.
  private proxyControlRevision = 0;
  private permissionRevision = 0;
  /** What the last event about the proxy said: an earlier one may be handled after it. */
  private announcedLevel: ProxyControlLevel | null = null;
  private startupStorageRecovery: "none" | "temporary_guard" | "preserve_guard" = "none";
  // Temporary guard for unreadable stores or a disconnected exclusion edit.
  private temporaryGuardMarker: boolean | null = null;
  private operationId = 0;
  // The operation current when a status was last published (see ownsBusyStatus).
  private statusOperation = 0;
  // Internal recovery operations may change operationId without replacing user intent.
  private connectionIntentRevision = 0;
  // Bumped by each command which connects, stops or signs in, on reaching the controller:
  // a setting or an event received before it must not supersede it once done waiting.
  private commandRevision = 0;
  // Bumped by each change of the security preferences: the latest is stored, whatever
  // command took over meanwhile.
  private preferencesRevision = 0;
  // The change of location in progress, and the session which it is to replace, or null once
  // a recovery or a stop took the change over: whichever session then ends, it goes there.
  private locationChange: {
    operation: number;
    previous: ProxySession | null;
    locationId: string;
    automatic: boolean;
  } | null = null;
  // Bumped by each accepted selection: an older connection attempt must not
  // replace it with another target.
  private selectionRevision = 0;
  private deviceQuotaRecovery: {
    intentRevision: number;
    accountGeneration: number;
    promise: Promise<CommandResult>;
  } | null = null;
  private operationAbort: AbortController | null = null;
  private webLoginAttempt: symbol | null = null;
  /** Gives up the sign-in window of the pending attempt, while it can still be given up. */
  private webLoginCancel: (() => void) | null = null;
  private accountAbort = new AbortController();
  /** A committed account whose first profile could not yet be loaded or stored. */
  private pendingProfile: {
    reason: AppErrorCode;
    retryAt: number;
    automatic: boolean;
    running: Promise<void> | null;
  } | null = null;
  private accountRevision = 0;
  private committedAccountRevision = 0;
  private locationsRevision = 0;
  private locationsRequest: { revision: number; promise: Promise<Location[]> } | null = null;
  /** When the API last gave this account's profile, subscription and catalogue together. */
  private accountRefreshedAt: number | null = null;
  /** The catalogue as the API last returned it, before any location was removed locally. */
  private receivedCatalog: Location[] | null = null;
  private deviceListRevision = 0;
  /** Requests about the ad blocker reach the service one after the other, in their order. */
  private adBlockingRequests: Promise<unknown> = Promise.resolve();
  /** Counts the levels asked for: one which a newer one has replaced is not sent. */
  private adBlockingLevelRank = 0;
  /** The account whose choice for the ad blocker the snapshot shows. */
  private adBlockingUserId: string | null = null;
  private deviceSessionRevision = 0;
  private deviceQuotaError: "device_limit" | "device_revoked_limit" | null = null;
  private deviceSlotAvailable = false;
  // The error a guard route takeover replaced, with the operation then current: a later
  // operation publishes its own outcome instead (see reverifyGuardRoute).
  private takeoverDisplacedError: { operation: number; error: AppErrorCode | null } | null = null;
  // The reason of a failed connection which a failed account request replaced, with the
  // operation then current (see connectionErrorToKeep).
  private displacedConnectionError: {
    operation: number;
    error: AppErrorCode | null;
    shown: AppErrorCode;
  } | null = null;
  // When the published retry delay was received: it runs from then, for every reader.
  private retryAfterSince: number | null = null;
  private verificationCooldownId = 0;
  /** A server delay is measured locally. Only native alarms and storage need wall time. */
  private retryClock: {
    deadline: number;
    duration: number;
    monotonicDeadline: number;
    reconnectDeadline?: number | null;
  } | null = null;
  /** The delays which this extension chose, measured the same way. */
  private readonly localDelays: { retry?: LocalDelay; creation?: LocalDelay } = {};
  /** One refusal can pass through creation, capacity handling and reconnection. */
  private readonly creationDelay = new WeakMap<ApiError, number>();
  private readonly deviceDeletions = new Map<string, Promise<void>>();
  private readonly deviceDeletionCommands = new Map<string, Promise<CommandResult>>();
  private readonly pendingSessions = new Map<ProxySession, string>();
  private readonly proxyCreations = new Set<PendingProxyCreation>();
  private readonly remoteSessions = new Map<string, Map<string, KnownRemoteSession>>();
  private readonly uncertainCreationTokens = new Set<string>();
  /**
   * Tokens whose ambiguous creation still suspends automatic retries: until a creation
   * of that token commits or protection is released. uncertainCreationTokens remembers
   * them longer, for the cleanup a logout reports.
   */
  private readonly retrySuspendingTokens = new Set<string>();
  private readonly cleanupRequestedTokens = new Set<string>();
  private readonly activeRemoteCleanups = new Map<string, number>();
  private historicalCleanupUncertain = false;
  /**
   * When every session which that marker may stand for has expired: none is left to
   * revoke from then on. Null while the marker is not set.
   */
  private historicalCleanupUntil: number | null = null;
  /** The same time for the creation sent last, which counts while one is in flight. */
  private creationCleanupUntil = 0;
  private creationSequence = 0;
  private creationMarkerOwner = 0;
  /** The deadline of the marker which the creation owning it found: an earlier unknown's. */
  private creationMarkerPrevious: {
    sequence: number;
    until: number | undefined;
    signedAt: number | undefined;
  } | null = null;
  /**
   * A failure since the last creation marker suspended automatic retries for a cause of
   * its own, not only for that marker: settling the creation must not resume them.
   */
  private failureSuspendedRetries = false;
  /**
   * Why retries are suspended, when another extension or a policy holds a setting which
   * protection needs. Kept in memory only: it ends with that hold, which a later worker
   * checks by itself.
   */
  private settingHeld: AppErrorCode | null = null;
  /** What the last privacy event found wrong, and the operation which recorded it. */
  private privacyFailure: { operation: number; code: AppErrorCode } | null = null;
  /** The last failure, when neither its retry nor its suspension could be recorded. */
  private unrecordedFailure: AppErrorCode | null = null;
  /** When a restoration which waits for the account session is tried again by itself. */
  private restorationRetryAt: number | null = null;
  /** Whether the start-up leaves the account to the popup, see hydrateWaitingAccount(). */
  private accountUnread: Promise<boolean> | null = null;
  /** The reading of the account which the popup asked for while a start-up is refused. */
  private refusedAccountRead: Promise<void> | null = null;
  /** An expiry has just ended the session: its reconnection is to be made at once. */
  private expiryReconnection = false;
  /** An expired session being replaced, by its alarm or by the reader which found it. */
  private expiryRelief: Promise<void> | null = null;
  /** A reconnection which a reader or a page found due before its alarm. */
  private reconnectionRelief: Promise<void> | null = null;
  /** The alarms which are making that reconnection themselves. */
  private reconnectionAlarms = 0;
  /** When a request last had the reconnection looked at, on the monotonic clock. */
  private requestCheckedAt = -Infinity;
  /** The deadline which a request last had looked at, and whether it had come. */
  private requestRelief: { at: number; nextRetryAt: number; due: boolean } | null = null;
  /** The operation of the renewal in progress, which deals with the expiry of its session. */
  private renewal: number | null = null;
  /** A session restored by a clock set back, whose real end only its renewal tells. */
  private undatedSession: { session: ProxySession; readAt: number } | null = null;
  /** Its renewal, which a reader found late. */
  private renewalRelief: Promise<void> | null = null;
  /** When that was last begun, on the monotonic clock. */
  private renewalRelievedAt = -Infinity;
  private logoutSequence = 0;
  private logoutInProgress: Promise<CommandResult> | null = null;
  private logoutLocalCleanupPending = false;
  private logoutUnmigratedAccount: { token: string; userId: string } | null = null;
  // API tokens issued to authentications which have not published their account yet,
  // by operation.
  private readonly unpublishedAuthentications = new Map<number, string>();
  // Revocations of issued API tokens which no account owns any more.
  private readonly abandonedApiRevocations = new Set<Promise<RemoteResult>>();
  // Abandoned API tokens whose revocation failed, retried by the next logout.
  // Like revocations in flight, they are kept in memory only.
  private readonly unconfirmedApiTokens = new Set<string>();
  private accountGeneration = 0;
  private diagnosticAccountChanging = false;
  private diagnosticAccountGeneration = 0;
  private logoutGeneration = -1;
  private stateMutation: Promise<void> = Promise.resolve();
  private retiredSessions: RetiredProxySession[] = [];
  private security: SecurityState = { ...DEFAULT_SECURITY_STATE };
  private safetyStatus: SecurityStatus = {
    trafficBlocked: false,
    webRtcProtected: false,
    filterActive: false,
  };
  // Startup authentication can read transient credentials without waiting on API restoration.
  private credentialsAllowed = true;
  private refusalCleanup?: { handle: string; done: Promise<void> };
  private readonly exclusions: SiteExclusionController;
  private exclusionsApplying = false;
  private readonly cleanup: ProxyCleanupLedger;
  private readonly dependencies: ControllerDependencies;

  constructor(dependencies: ControllerDependencies) {
    this.dependencies = {
      ...dependencies,
      alarms: outlivingSilence(dependencies.alarms),
      storage: reportingRefusals(dependencies.storage),
      identity: reportingRefusals(dependencies.identity),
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

  /** Called during restoration or under the mutation lock, before exposing a profile.
   * Never re-enter initialize() or authorize a session from a preference reset. */
  private async preparePreferences(
    userId: string,
    transferring?: () => Promise<void>,
  ): Promise<void> {
    const owner = this.dependencies.preferences;
    if (!owner || owner.ready(userId)) return;
    try {
      // Another account takes over a list whose storage holds nothing of the previous one.
      if (
        this.security.withdrawnExclusions !== undefined &&
        !(await boundedRead(owner.matches(userId)).catch(() => false))
      )
        await this.exclusions.writeSettled();
      await owner.adopt(
        userId,
        this.exclusions.getState(),
        async (revision) => {
          if (await this.withdrawUnrequestedExclusions(revision, false, [])) return;
          await this.assertExclusionControl();
          await this.exclusions.stage(revision, false, []);
          await this.exclusions.apply();
          if (!this.security.protectionRequested) await this.releaseExclusionGuard();
        },
        transferring,
      );
      if (owner.ready(userId)) return;
    } catch {
      // The durable reset journal will be retried on the next restoration.
    }
    this.dependencies.proxy.configureExclusions?.([]);
    this.dependencies.safety.configureExclusions?.([]);
    // An interrupted change, or a list to withdraw while protection is requested, waits
    // for the proxy or for the WebRTC setting, not for storage: say so.
    if (this.exclusions.pending || this.security.protectionRequested) {
      const { proxy, safety } = this.dependencies;
      await proxy
        .assertControllable()
        .then(() => safety.assertExclusionControl?.())
        .catch((error: unknown) => {
          if (error instanceof ProxyControlError || error instanceof SafetyError) throw error;
        });
    }
    throw new LocalError("storage_unavailable");
  }

  /**
   * For an explicit stop which only storage refused. What it withdraws is recorded with it,
   * or with the command which overtakes it: no later worker completes that change.
   */
  private async withdrawUnwrittenExclusions(refusal: unknown): Promise<boolean> {
    if (!(await this.exclusions.settleUnwritten(refusal))) return false;
    const { revision } = this.exclusions.getState().saved;
    this.security = { ...this.security, withdrawnExclusions: revision };
    return true;
  }

  private preferencesReady(): boolean {
    const userId = this.persisted.profile?.userId;
    return !userId || !this.dependencies.preferences || this.dependencies.preferences.ready(userId);
  }

  /** A silent browser read must release the mutation lock before any journal is staged. */
  private assertExclusionControl(): Promise<void> {
    const { proxy, safety } = this.dependencies;
    return withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, async (wait) => {
      await wait(proxy.assertControllable());
      if (safety.assertExclusionControl) await wait(safety.assertExclusionControl());
    });
  }

  private assertExclusionOwner(expectedUserId?: string | null): void {
    if (this.dependencies.preferences && this.persisted.auth && !this.persisted.profile)
      throw new LocalError("storage_unavailable");
    if (expectedUserId !== undefined && expectedUserId !== (this.persisted.profile?.userId ?? null))
      throw new Error("site_exclusion_revision_conflict");
    if (!this.preferencesReady()) throw new LocalError("storage_unavailable");
  }

  async updateSiteExclusions(
    expectedRevision: number,
    enabled: boolean,
    entries: SiteExclusion[],
    expectedUserId?: string | null,
  ): Promise<void> {
    await this.initialize();
    if (!this.startupSecondaryStorageLoaded) throw new LocalError("storage_unavailable");
    delete this.security.limitedRetries;
    const lost = await this.beforeStartupRepair(async () => {
      this.assertExclusionOwner(expectedUserId);
      let withdrawn: boolean;
      try {
        withdrawn = await this.withdrawUnrequestedExclusions(expectedRevision, enabled, entries);
        if (!withdrawn) {
          // The transaction arms a blocking route before it changes anything. Where that
          // route cannot be written (a permission Firefox has not granted, a proxy another
          // extension or a policy holds), it would end with the browser blocked and its
          // journal pending. The change is refused first, with its cause: nothing is armed.
          await this.assertExclusionControl();
          await this.exclusions.stage(expectedRevision, enabled, entries);
        }
      } catch (error) {
        if (this.exclusions.pending) {
          await this.retainExclusionGuard(error);
          await this.inspectSafety();
        }
        this.publish({});
        throw error;
      }
      if (!withdrawn) return this.applySiteExclusions();
      await this.inspectSafety();
      this.publish({});
      return null;
    });
    if (lost) await this.enterFailure(lost.error, lost.operationId);
  }

  /**
   * A change which leaves no exclusion in force, while nothing is requested, has nothing
   * to confine: it is written as it is, once whatever this extension still had in place
   * is released, and needs none of what its transaction arms. Whatever that transaction could
   * not obtain (a route, the WebRTC policy) then stands in the way of nothing. Without
   * this, the exclusions which another account left could not be withdrawn from the
   * account which signs in where the transaction cannot finish: it would stop with the
   * browser blocked, and that list would route the first connection after its release.
   * True when the change was committed; false leaves it to the transaction.
   */
  private async withdrawUnrequestedExclusions(
    expectedRevision: number,
    enabled: boolean,
    entries: SiteExclusion[],
  ): Promise<boolean> {
    if (
      this.security.protectionRequested ||
      // A guard which a start-up could not close is repaired by that start-up alone.
      this.startupGuardFailure !== null ||
      !this.exclusions.canWithdraw(expectedRevision, enabled, entries)
    )
      return false;
    try {
      // What a transaction which nothing requested ends with. Each of these releases
      // what is left of this extension, verifies that nothing remains, or throws.
      await this.releaseExclusionGuard();
    } catch {
      // Something of this extension may still route or filter: its transaction decides.
      return false;
    }
    return this.exclusions.withdraw(expectedRevision, enabled, entries);
  }

  private async prepareExclusionGuard(): Promise<void> {
    if (this.security.protectionRequested || (await this.temporaryGuardRecorded())) return;
    // A worker can stop after the policy commit, before the guard is released.
    // Confirm that the next worker can distinguish this guard from a connection.
    await this.recordTemporaryGuard();
    if (!this.temporaryGuardMarker) throw new LocalError("storage_unavailable");
  }

  private async releaseExclusionGuard(): Promise<void> {
    await this.dependencies.proxy.clear();
    await this.dependencies.safety.setWebRtc(false);
    await this.dependencies.safety.release();
    await this.forgetTemporaryGuard();
  }

  async retrySiteExclusions(expectedUserId?: string | null): Promise<void> {
    await this.initialize();
    if (!this.startupSecondaryStorageLoaded) throw new LocalError("storage_unavailable");
    delete this.security.limitedRetries;
    await this.finishSiteExclusions(expectedUserId);
  }

  /**
   * The browser stays blocked, and the session in place waits: whatever finishes that
   * change authorizes it again. No one else can meanwhile, nor has to give it up for that.
   */
  private exclusionsInterrupted(): boolean {
    return this.exclusions.pending || this.exclusions.getState().error;
  }

  /** For whoever has no connection to make: see resumeSiteExclusions() otherwise. */
  private async finishSiteExclusions(expectedUserId?: string | null): Promise<void> {
    const lost = await this.beforeStartupRepair(async () => {
      this.assertExclusionOwner(expectedUserId);
      // A settled policy has nothing to resume: applying it again would arm the guard of
      // a transaction for nothing, and leave it armed where its route cannot be written.
      if (!this.exclusions.pending && !this.exclusions.getState().error) {
        await this.inspectSafety();
        this.publish({});
        return null;
      }
      return this.applySiteExclusions();
    });
    if (lost) await this.enterFailure(lost.error, lost.operationId);
  }

  /** The change is unfinished: the browser stays confined until it is made again. */
  private async retainExclusionGuard(error: unknown, scheduled = true): Promise<void> {
    await this.exclusions.retainGuard().catch(() => undefined);
    if (scheduled && isLocalFault(error)) await this.scheduleRestoration(this.reconnectDueAt());
  }

  /**
   * Caller holds stateMutation. A connection which fails once the list is in force is
   * returned: it is a failure of its own, to record without this lock, not one of the list.
   * What stops the list is tried again by an alarm, unless the caller records the failure
   * of a connection: the retry of that one makes this change first, and is counted once.
   */
  private async applySiteExclusions(
    scheduled = true,
  ): Promise<{ error: unknown; operationId: number } | null> {
    const operationId = this.operationId;
    let applied = false;
    const previousStatus = this.snapshot.status;
    const previouslyProtected = this.snapshot.protected;
    this.exclusionsApplying = true;
    this.publish({ protected: false });
    try {
      if (!this.security.protectionRequested && this.startupGuardFailure === null)
        await this.exclusions.applyPendingBeforeRelease();
      else await this.exclusions.apply();
      if (this.security.protectionRequested) {
        await this.blockSafety(this.security.killSwitchEnabled);
        if (
          this.isCurrent(operationId) &&
          this.credentialsAllowed &&
          this.activeSession &&
          !this.isProxyExpired(this.activeSession)
        ) {
          applied = true;
          const session = this.activeSession;
          await persistently(() => this.authorizeSession(session, operationId));
          this.exclusionsApplying = false;
          this.publish({
            status: previouslyProtected ? previousStatus : "connected",
            protected: true,
            error: null,
          });
        }
      } else {
        // The guard of this change is its own: a newer command does not take it over.
        await this.releaseExclusionGuard();
      }
      await this.inspectSafety();
      this.exclusionsApplying = false;
      this.publish({});
      return null;
    } catch (error) {
      // A newer operation withdraws the allowance which this one was verifying, for instance.
      const superseded =
        !this.isCurrent(operationId) &&
        (applied || (error instanceof DOMException && error.name === "AbortError"));
      if (
        (superseded || (applied && !(error instanceof SafetyError))) &&
        !this.exclusions.pending &&
        !this.exclusions.getState().error
      ) {
        // The policy is complete. The newer network operation now owns the
        // traffic guard; its cancellation must not become a policy failure.
        await this.inspectSafety();
        this.exclusionsApplying = false;
        this.publish({ protected: false });
        return superseded ? null : { error, operationId };
      }
      await this.retainExclusionGuard(error, scheduled);
      await this.inspectSafety();
      this.exclusionsApplying = false;
      this.publish({ protected: false });
      throw error;
    }
  }

  initialize(observer?: ConnectionRecorder): Promise<void> {
    // An explicit logout disabled credentials, but its only legacy cleanup
    // metadata is not yet durable. Only the local-stop retry may consume it.
    if (this.logoutUnmigratedAccount && this.logoutLocalCleanupPending) return Promise.resolve();
    if (this.startupRecoveryCommands.size) {
      // Native change events and popup reads can arrive while an explicit stop repairs unread
      // stores, or while the exclusions change. Finish that intent before startup can restore one.
      return Promise.allSettled([...this.startupRecoveryCommands]).then(() =>
        this.initialize(observer),
      );
    }
    if (!this.initialization) {
      // Commands and events that capture a connection observer pass it, so a
      // restoration they retry records into the history they started in; a caller
      // joining a restoration in progress keeps that restoration's binding. Startup
      // and passive reads bind each trace late: the first publication establishes
      // the account boundary that purges restored history.
      const pending = this.doInitialize(observer).then(async () => {
        await this.settleStartupRoute();
        this.beginStartupConnection();
      });
      this.initialization = pending;
      const resetUnreadInitialization = () => {
        if (this.initialization !== pending) return;
        if (!this.startupSecondaryStorageLoaded || this.startupGuardFailure !== null) {
          this.initialization = null;
          // Stores which could not be read are read again by every caller: they are
          // what a start-up cannot do without. A refused guard waits for its cause.
          this.unsettledRestoration = this.startupSecondaryStorageLoaded
            ? { ended: pending.catch(() => undefined), at: performance.now() }
            : null;
        } else this.unsettledRestoration = null;
      };
      void pending.then(resetUnreadInitialization, resetUnreadInitialization);
    }
    return this.initialization;
  }

  /**
   * A mutation which arms or releases a guard of its own after a start-up which was refused,
   * or which could not read its stores. The events of its writes would try that start-up again
   * in the middle of it, which would take that guard for the one of a requested connection:
   * they wait for its end.
   */
  private beforeStartupRepair<T>(mutation: () => Promise<T>): Promise<T> {
    const change = this.withStateMutation(mutation);
    if (this.startupGuardFailure !== null || !this.initialization) {
      const ended = change.then(() => ({ ok: true }), failedCommand);
      this.startupRecoveryCommands.add(ended);
      void ended.then(() => this.startupRecoveryCommands.delete(ended));
    }
    return change;
  }

  /**
   * A setting or a permission changed. A start-up in progress may have read it before, and
   * be refused for what has just been given back: no other event would say so. It is made
   * again once: its own writes are reported too, and must not have it made without end.
   */
  private async initializeAfterChange(observer?: ConnectionRecorder): Promise<void> {
    const joined = this.initialization !== null && !this.repeatingStartup;
    await this.initialize(observer);
    if (!joined || !(await this.refusalLifted())) return;
    this.repeatingStartup = true;
    try {
      await this.initialize(observer);
    } finally {
      this.repeatingStartup = false;
    }
  }

  /** Whether the setting or the permission which refused the start-up is there now. */
  private async refusalLifted(): Promise<boolean> {
    const refusal = this.startupGuardFailure;
    if (
      !isPermissionError(refusal) &&
      !isProxyControlError(refusal) &&
      refusal !== "webrtc_control_unavailable"
    )
      return false;
    return this.assertExclusionControl().then(
      () => true,
      () => false,
    );
  }

  /**
   * For those who only read the state: a popup which polls, a request which Firefox
   * holds, a proxy challenge. A restoration which the guard refused is tried again by
   * whoever asks for something, and by the events which report a change. Those who only
   * read do not each run it again: they are given the one which ended, and a new one
   * every RESTORATION_RETRY_MS at most.
   */
  ready(options?: { retryProfile: boolean }): Promise<void> {
    // The popup has no account controls if the initial read failed before the
    // profile was published. Its storage retry can finish this explicit logout.
    // Passive reads (including request handlers) must never launch a cleanup.
    if (
      options?.retryProfile &&
      this.logoutLocalCleanupPending &&
      this.logoutUnmigratedAccount &&
      !this.persisted.auth &&
      !this.snapshot.profile &&
      this.snapshot.error === "storage_unavailable"
    )
      return this.logout().then(() => undefined);
    const unsettled = this.unsettledRestoration;
    if (
      unsettled &&
      !this.initialization &&
      this.startupRecoveryCommands.size === 0 &&
      performance.now() - unsettled.at < RESTORATION_RETRY_MS
    ) {
      if (options?.retryProfile) this.readRefusedAccount();
      return unsettled.ended;
    }
    const initialized = this.initialize().then(() => this.relieveLateAlarms());
    if (!options?.retryProfile) return initialized;
    return initialized.then(() => {
      void this.accountUnread?.then((unread) => {
        if (unread && this.persisted.auth) return this.hydrateAccountBestEffort();
      });
      this.accountUnread = null;
      this.readRefusedAccount();
      return this.retryPendingProfile();
    });
  }

  /**
   * A refused start-up ends before it reads the account: the popup would show no location,
   * and offer none, for as long as the refusal lasts. The user asks for it, by opening the
   * popup or trying again, and nobody waits for it. Nothing of the refusal is touched.
   */
  private readRefusedAccount(): void {
    if (
      this.startupGuardFailure === null ||
      !this.startupSecondaryStorageLoaded ||
      !this.persisted.auth ||
      !this.persisted.profile ||
      this.startupStopRequests > 0 ||
      this.localStops.size > 0 ||
      this.logoutInProgress ||
      this.logoutLocalCleanupPending ||
      this.webLoginAttempt ||
      this.refusedAccountRead
    )
      return;
    if (!this.hasValidApiSession() || this.accountRefusalPending()) {
      // Only the restoration to come may settle what became of this account.
      if (this.snapshot.locations.length === 0)
        this.publish({ locationsStatus: "error", locationsError: "network_error" });
      return;
    }
    this.refusedAccountRead = this.hydrateAccountBestEffort()
      .catch(() => undefined)
      .finally(() => {
        this.refusedAccountRead = null;
      });
  }

  /**
   * On some systems the timers of Firefox do not count a sleep, and Chrome delivers no
   * alarm before the time it was set for, however far the clock is set back. A worker may
   * then go on living on the requests and the popup reads it answers while its alarms are
   * late by as much: a reader has done what the alarm would, and waits for none of it.
   *
   * A renewal leaves its alarm the time to come, unless the alarms are known to be `silent`.
   */
  private relieveLateAlarms(silent = false): void {
    const session = this.activeSession;
    if (!session) {
      this.relieveReconnection();
      return;
    }
    if (!this.alarmsRelievable()) return;
    const moved = this.followSessionClock(session);
    if (this.isProxyExpired(session)) {
      if (!this.expiryRelief) void this.replaceExpiredSession().catch(() => undefined);
    } else if (this.renewalOverdue(session, silent ? 0 : REFRESH_RETRY_MS)) {
      // Its alarm may be one which Chrome keeps silent. A renewal which has to wait only sets
      // it again.
      this.renewalRelief ??= this.actOnAlarm(ALARM_REFRESH, undefined, false)
        .catch(() => undefined)
        .finally(() => {
          this.renewalRelief = null;
        });
    } else if (moved) void this.rescheduleSession(session).catch(() => undefined);
  }

  /**
   * Whether the alarm of a renewal is late by that much. Readers call this often: a renewal
   * which leaves its date as it was is not begun twice within the same time.
   */
  private renewalOverdue(session: ProxySession, patience: number): boolean {
    const at = this.monotonicNow();
    const undated = this.undatedSession?.session === session ? this.undatedSession : null;
    if (undated) {
      if (at - undated.readAt < patience) return false;
      undated.readAt = at;
      return true;
    }
    const now = this.dependencies.now();
    const due = this.renewalDueAt(session, now);
    if (due === null || now - due < patience || at - this.renewalRelievedAt < patience)
      return false;
    this.renewalRelievedAt = at;
    return true;
  }

  /** The time which scheduleRetainedSession() sets an alarm for. Null when nothing is due. */
  private renewalDueAt(session: ProxySession, now: number): number | null {
    const renewal = this.sessionRenewals.get(session) ?? { refreshAttempts: 0 };
    const resumeAt = this.refreshResumeAt(session, renewal);
    return resumeAt === null ? null : Math.max(renewalDate(session, now), resumeAt);
  }

  /** Whether a session counts on its alarms: see SilentAlarmWatch. */
  isSessionInUse(): boolean {
    return this.activeSession !== null;
  }

  /** For a worker which knows that the browser delivers no alarm: it acts in their place. */
  relieveSilentAlarms(): Promise<void> {
    return this.initialize().then(() => this.relieveLateAlarms(true));
  }

  /** Protection is requested, and nothing in progress already does what its alarms would. */
  private alarmsRelievable(): boolean {
    return (
      this.security.protectionRequested &&
      !this.startupInProgress &&
      !this.startupGuardFailure &&
      this.startupStopRequests === 0 &&
      this.localStops.size === 0 &&
      this.renewal !== this.operationId &&
      (!this.ownsBusyStatus() || this.snapshot.status === "refreshing")
    );
  }

  /** The part of relieveLateAlarms() without a session. Returns whether it began anything. */
  private relieveReconnection(): boolean {
    const { nextRetryAt, retrySuspended, proxyCreationUncertain } = this.security;
    const due = this.reconnectDueAt();
    if (
      this.activeSession ||
      !this.alarmsRelievable() ||
      this.reconnectionRelief ||
      this.reconnectionAlarms > 0 ||
      !nextRetryAt ||
      !due ||
      this.security.capacityBlockedLocationId ||
      (retrySuspended && !proxyCreationUncertain) ||
      this.proxyCreations.size > 0 ||
      // Neither due, nor postponed by a clock set back: its alarm then has to be set again.
      (due > this.dependencies.now() && nextRetryAt - due <= CLOCK_TOLERANCE_MS)
    )
      return false;
    this.reconnectionRelief = this.actOnAlarm(ALARM_RECONNECT, undefined, false)
      .catch(() => undefined)
      .finally(() => {
        this.reconnectionRelief = null;
      });
    return true;
  }

  /**
   * A page asks for something, be it blocked. Once the clock was set back, Chrome can keep
   * silent even an alarm which is set again: with no window open, only the requests then
   * remain to make a reconnection which is due. Returns whether one of them began it.
   *
   * Pages ask all the time. A connection in use is left alone, whatever the clock says of
   * its end, a worker which is starting too, and no deadline is looked at twice in a row.
   */
  noteRequest(): boolean {
    const at = this.monotonicNow();
    if (at - this.requestCheckedAt < REQUEST_CHECK_MS) return false;
    this.requestCheckedAt = at;
    const { nextRetryAt } = this.security;
    if (
      this.activeSession ||
      !nextRetryAt ||
      // Never begins a start-up: while storage cannot be read, each page would.
      !this.initialization ||
      !this.startupSecondaryStorageLoaded ||
      this.startupConnection
    )
      return false;
    const due = (this.reconnectDueAt() ?? Infinity) <= this.dependencies.now();
    const last = this.requestRelief;
    if (
      last?.nextRetryAt === nextRetryAt &&
      last.due === due &&
      at - last.at < RESTORATION_RETRY_MS
    )
      return false;
    if (!this.relieveReconnection()) return false;
    this.requestRelief = { at, nextRetryAt, due };
    return true;
  }

  private replaceExpiredSession(observer?: ConnectionRecorder): Promise<void> {
    return (this.expiryRelief ??= (async () => {
      try {
        await this.expireSession();
        await this.reconnectAfterExpiry(observer);
      } finally {
        this.expiryRelief = null;
      }
    })());
  }

  /** Only popup reads retry the profile. A route check must never wait for the account API. */
  private retryPendingProfile(): Promise<void> | void {
    const pending = this.pendingProfile;
    if (
      !pending ||
      this.persisted.profile ||
      !this.persisted.auth ||
      !this.startupSecondaryStorageLoaded ||
      this.startupGuardFailure ||
      this.startupStopRequests ||
      this.logoutInProgress ||
      this.logoutLocalCleanupPending ||
      this.webLoginAttempt ||
      this.accountRefusalPending()
    )
      return;
    if (pending.running) return pending.running;
    if (this.monotonicNow() < pending.retryAt) return;
    // One automatic attempt per failure. Further retries require another popup read.
    pending.automatic = false;
    pending.running = this.hydrateAccountBestEffort().finally(() => {
      pending.running = null;
    });
    return pending.running;
  }

  /**
   * A restoration which finds protection requested and no session to restore leaves
   * the connection to be made here, once it has ended: nothing which awaits the
   * restoration, a Disconnect least of all, then waits for the network behind it. The
   * connection is started before any of them goes on, and publishes that it is in
   * progress: a command of theirs supersedes it as it does any other.
   */
  private beginStartupConnection(): void {
    const connect = this.startupConnection;
    this.startupConnection = null;
    // An explicit stop which awaits this restoration must find no connection begun.
    if (!connect || this.startupStopRequests > 0) return;
    const ended = connect().then(
      () => undefined,
      // What the restoration itself did with a failure it could not report otherwise.
      // An aborted one was superseded while it recorded its failure: the newer command,
      // a stop for instance, owns the state.
      (error: unknown) =>
        error instanceof DOMException && error.name === "AbortError"
          ? undefined
          : this.enterFailure(error, this.operationId, isLocalFault(error)).catch(() => undefined),
    );
    this.startupConnectionEnd = ended;
    void ended.then(() => {
      if (this.startupConnectionEnd === ended) this.startupConnectionEnd = null;
    });
    try {
      this.dependencies.onStartupConnection?.(ended);
    } catch {
      // An observer of the connection cannot prevent it.
    }
  }

  /** Resolves once the connection which a restoration left to make has ended, if any. */
  startupConnectionSettled(): Promise<void> {
    return this.startupConnectionEnd ?? Promise.resolve();
  }

  getSnapshot(): AppSnapshot {
    const snapshot = structuredClone(this.snapshot);
    if (snapshot.nextRetryAt !== null && snapshot.nextRetryAt === this.security.nextRetryAt)
      snapshot.nextRetryAt = this.reconnectDueAt();
    // Account storage may already be read while its profile and cache have yet
    // to reach the snapshot. An error, unlike this empty view, is actionable.
    if (
      this.startupInProgress &&
      !this.startupSecondaryStorageLoaded &&
      !snapshot.profile &&
      !snapshot.error
    )
      snapshot.accountRestoring = true;
    else if (!this.startupStorageLoaded) snapshot.securityPreferencesUnread = true;
    // A read can wake the worker before either alarm is delivered. Never report
    // protection past the same deadline used to refuse the session's credentials.
    if (!this.activeSession || this.isProxyExpired(this.activeSession)) {
      snapshot.protected = false;
      if (this.activeSession && snapshot.status === "connected") {
        snapshot.status = "error";
        snapshot.error ??= "session_expired";
        snapshot.activeLocation = null;
        snapshot.activeLocationId = null;
      }
    }
    // A catalogue fallback is a suggestion until the user explicitly saves it.
    if (
      !snapshot.protected &&
      snapshot.selectedLocationId !== null &&
      snapshot.selectedLocationId !==
        (this.security.selectedLocationId ?? this.persisted.selectedLocationId)
    )
      snapshot.selectedLocationProvisional = true;
    // An expired account may still edit the outage guard. A new credential
    // awaiting its profile must not inherit that list while it authenticates.
    if (this.dependencies.preferences && this.persisted.auth && !this.persisted.profile) {
      snapshot.siteExclusions = {
        ...structuredClone(EMPTY_SNAPSHOT.siteExclusions),
        pending: true,
      };
    }
    // A background renewal can be refused during restoration or another mutation.
    // No reader should see this account while its guarded removal is pending.
    if (this.accountRefusalPending()) {
      return {
        ...structuredClone(EMPTY_SNAPSHOT),
        status: snapshot.trafficBlocked ? "blocked" : "logged_out",
        error: "unauthorized",
        trafficBlocked: snapshot.trafficBlocked,
        blockingScope: snapshot.blockingScope,
        protectionRequested: snapshot.protectionRequested,
        autoConnect: snapshot.autoConnect,
        securityPreferences: snapshot.securityPreferences,
      };
    }
    // "blocked" describes the guard as last published. It never replaces the stored
    // status, which a later publication without a status must find again once the
    // guard is released.
    if (
      snapshot.trafficBlocked &&
      !snapshot.protected &&
      snapshot.status !== "connecting" &&
      snapshot.status !== "refreshing" &&
      snapshot.status !== "disconnecting"
    )
      snapshot.status = "blocked";
    // Nor does the failure of a setting or of a stop interrupt a protection which nothing
    // requests, once nothing is known to be blocked. The error still tells of it.
    if (
      snapshot.status === "error" &&
      snapshot.profile &&
      !snapshot.protectionRequested &&
      snapshot.blockingScope === "none" &&
      !snapshot.trafficBlocked &&
      this.startupGuardFailure === null
    )
      snapshot.status = "disconnected";
    // A delay the server asked for runs from when it was received: a popup opened later
    // is given what remains of it, not the whole delay again.
    if (snapshot.retryAfterSeconds !== null && this.retryAfterSince !== null) {
      const elapsed = Math.floor((this.monotonicNow() - this.retryAfterSince) / 1_000);
      snapshot.retryAfterSeconds = Math.max(0, snapshot.retryAfterSeconds - Math.max(0, elapsed));
      if (snapshot.error === "verification_email_cooldown")
        snapshot.verificationCooldownId = this.verificationCooldownId;
    }
    if (
      snapshot.error === "rate_limited" &&
      this.security.retryNotBefore &&
      this.security.protectionRequested &&
      !this.activeSession
    )
      snapshot.retryAfterSeconds = Math.max(
        0,
        Math.ceil((this.retryAllowedAt() - this.dependencies.now()) / 1_000),
      );
    // A settings command may clear its own error without resolving this account's delay.
    const pending = this.pendingProfile;
    if (pending && this.persisted.auth && !this.persisted.profile) {
      const remainingMs = Math.max(0, Math.ceil(pending.retryAt - this.monotonicNow()));
      const { automatic, reason } = pending;
      snapshot.profileRetry = { reason, remainingMs, automatic };
      if (automatic) snapshot.profileRetryAt = this.dependencies.now() + remainingMs;
      snapshot.error ??= reason;
      if (snapshot.error === reason && reason === "rate_limited")
        snapshot.retryAfterSeconds = Math.ceil(remainingMs / 1_000);
    }
    if (snapshot.error === "storage_unavailable" && !snapshot.profile && !this.accountReadDue())
      snapshot.error = "unknown_error";
    return snapshot;
  }

  /**
   * Without a profile, storage_unavailable means an account which could not be read: the
   * popup then offers to read it again, and no sign-in. Where no such read is due, a store
   * which refused must not take the sign-in away.
   */
  private accountReadDue(): boolean {
    return (
      !this.startupSecondaryStorageLoaded ||
      (this.pendingProfile !== null && this.persisted.auth !== null) ||
      (this.logoutUnmigratedAccount !== null && this.logoutLocalCleanupPending)
    );
  }

  hasRestoredAccount(): boolean {
    return this.startupStorageLoaded;
  }

  /** Storage was read, and nobody is signed in or signing in: a refused account is none. */
  isSignedOut(): boolean {
    return (
      this.startupStorageLoaded &&
      this.webLoginAttempt === null &&
      (!this.persisted.auth || this.accountRefusalPending())
    );
  }

  isSessionCurrentForProxyAuth(session: ProxySession): boolean {
    if (!this.canUseCredentials() || this.isProxyExpired(session)) return false;
    // A transient session can service startup authentication before full account
    // restoration. Terminal transitions disable credentials synchronously.
    const active = this.activeSession;
    if (this.hasProxyRefusal(session) || (active && this.hasProxyRefusal(active))) return false;
    return (
      !active ||
      (!this.isProxyExpired(active) &&
        active.expiresAt === session.expiresAt &&
        active.id === session.id &&
        active.host.toLowerCase() === session.host.toLowerCase() &&
        active.port === session.port &&
        active.username === session.username &&
        active.password === session.password)
    );
  }

  /** Only a candidate, possibly refused since: callers guard it by isSessionCurrentForProxyAuth. */
  async getActiveSession(): Promise<ProxySession | null> {
    if (this.dependencies.preferences && (!this.persisted.profile || !this.preferencesReady()))
      await this.ready();
    const operationId = this.operationId;
    if (!this.canUseCredentials()) return null;
    if (
      this.activeSession &&
      !this.isProxyExpired(this.activeSession) &&
      !this.startupProxyErrorCode(this.activeSession)
    )
      return this.activeSession;
    const transient = await this.dependencies.storage.readTransient().catch(() => null);
    if (
      this.canUseCredentials() &&
      transient?.proxySession &&
      // Its record may not follow yet a clock by which the session in use is over.
      transient.proxySession.id !== this.activeSession?.id &&
      !this.startupProxyErrorCode(transient.proxySession) &&
      !this.isProxyExpired(transient.proxySession)
    ) {
      const owner = this.persisted.profile?.userId;
      if (owner && (await this.dependencies.identity.getRecovery(owner)).pending) return null;
      if (!this.canUseCredentials() || !this.isCurrent(operationId)) return null;
      return transient.proxySession;
    }
    await this.ready();
    // Credentials which the restoration left to be created are worth waiting for: the
    // request which asks for them is answered once they exist, within its own deadline.
    await this.startupConnectionSettled();
    return this.canUseCredentials() &&
      this.activeSession &&
      !this.isProxyExpired(this.activeSession)
      ? this.activeSession
      : null;
  }

  login(email: string, password: string): Promise<CommandResult> {
    return this.authenticateAccount((signal) =>
      this.dependencies.api.login(email.trim(), password, signal),
    );
  }

  async webLogin(disconnectFirst: boolean, locale?: string): Promise<CommandResult> {
    if (this.webLoginAttempt) return { ok: false, commandError: "web_login_busy" };
    const webAuth = this.dependencies.webAuth;
    if (!webAuth) return { ok: false, commandError: "web_login_unavailable" };
    const attempt = Symbol("web-login");
    this.webLoginAttempt = attempt;
    // The browsers offer no way to close or find the sign-in window again. The user may
    // give the attempt up from the popup: a later return of that window is discarded.
    const givenUp = new AbortController();
    this.webLoginCancel = () => givenUp.abort();
    // Read again wherever it matters: it changes while this command awaits.
    const isGivenUp = () => givenUp.signal.aborted;
    const waitingAccount = this.accountGeneration;
    try {
      await this.initialize();
      // Startup creates its own operation. The later authentication boundary checks
      // the current operation after initialization, before any account can be replaced.
      if (waitingAccount !== this.accountGeneration) return supersededCommand();
      if (!this.startupSecondaryStorageLoaded)
        return failedCommand(new LocalError("storage_unavailable"));
      // A stale logged-out popup cannot silently replace a now-signed-in account.
      if (this.persisted.profile) {
        this.publish({ error: "login_requires_disconnect" });
        return { ok: false, commandError: "login_requires_disconnect" };
      }
      const mustDisconnect =
        this.activeSession !== null ||
        this.security.protectionRequested ||
        this.safetyStatus.trafficBlocked;
      if (mustDisconnect && !disconnectFirst) {
        this.publish({ error: "login_requires_disconnect" });
        return { ok: false, commandError: "login_requires_disconnect" };
      }
      // Given up before anything was changed: protection is not released for a
      // sign-in which the user no longer wants.
      if (givenUp.signal.aborted) {
        this.publish({ error: "web_login_cancelled" });
        return { ok: false, commandError: "web_login_cancelled" };
      }
      if (disconnectFirst) {
        // Only the explicitly labelled UI action may release protection for web login.
        const requested = this.security.protectionRequested;
        const intent = this.connectionIntentRevision;
        this.orderStop("disconnect");
        const stopped = await this.runStop(() => this.disconnectInitialized());
        if (!stopped.ok) return stopped;
        // The settings which this release gives back may have started a restoration again.
        // Only a command of the user, logout or connect for instance, cancels the sign-in.
        await this.initialize();
        if (intent !== this.connectionIntentRevision || waitingAccount !== this.accountGeneration)
          return supersededCommand();
        if (this.security.protectionRequested || this.safetyStatus.trafficBlocked)
          return failedCommand(new LocalError("traffic_guard_failed"));
        // Given up while protection was being released for it. The release could not
        // be interrupted halfway; what it released for nothing is requested again, so
        // that the user is back where the sign-in found them.
        if (isGivenUp()) {
          if (requested) {
            try {
              await this.requestProtectionAgain();
            } catch (error) {
              // The guard could not be closed again: that is what the user must know.
              this.publish({ error: mapError(error) });
              return failedCommand(error);
            }
          }
          this.publish({ error: "web_login_cancelled" });
          return { ok: false, commandError: "web_login_cancelled" };
        }
      }
      return await this.authenticateAccount(async (signal) => {
        // The window ends with its operation, or when the user gives it up.
        const waiting = new AbortController();
        const stopWaiting = () => waiting.abort();
        signal.addEventListener("abort", stopWaiting, { once: true });
        givenUp.signal.addEventListener("abort", stopWaiting, { once: true });
        if (signal.aborted || givenUp.signal.aborted) stopWaiting();
        let authorization: WebAuthorization;
        try {
          authorization = await webAuth.authorize(waiting.signal, locale);
        } catch (error) {
          // Given up by the user, not superseded by another command: it ends like a
          // sign-in window which the user closed.
          if (givenUp.signal.aborted && !signal.aborted)
            throw new WebAuthError("web_login_cancelled");
          throw error;
        } finally {
          signal.removeEventListener("abort", stopWaiting);
          givenUp.signal.removeEventListener("abort", stopWaiting);
        }
        assertNotAborted(signal);
        // A window which returned although it was given up is discarded: its code is
        // never exchanged.
        if (givenUp.signal.aborted) throw new WebAuthError("web_login_cancelled");
        // The window has returned. Both the current popup and a reopened one must
        // stop offering cancellation before the exchange starts.
        this.webLoginCancel = null;
        this.emit();
        let auth: AuthSession;
        try {
          // A one-use code must never be retried automatically after a lost response.
          auth = await this.dependencies.api.exchangeExtensionCode(authorization, signal);
        } catch (error) {
          if (error instanceof ApiError && error.code === "extension_auth_invalid_grant")
            throw new WebAuthError("web_login_denied");
          if (error instanceof ApiError && error.code === "extension_auth_unavailable")
            throw new WebAuthError("web_login_unavailable");
          throw error;
        }
        // An issued token is never dropped: the authentication revokes it when
        // superseded, and a locally expired one may be clock skew, not dead.
        if (Date.parse(auth.expiresAt) <= this.dependencies.now()) {
          this.abandonApiSession(auth.accessToken);
          throw new NetworkError("invalid_response");
        }
        return auth;
      }, this.operationId);
    } catch (error) {
      return failedCommand(error);
    } finally {
      if (this.webLoginAttempt === attempt) {
        this.webLoginAttempt = null;
        this.webLoginCancel = null;
        this.emit();
      }
    }
  }

  /**
   * After a release which turned out to be for nothing: the protection is requested
   * again and the guard closed as the preferences ask, without an account to connect.
   */
  private async requestProtectionAgain(): Promise<void> {
    const operation = this.startOperation();
    this.setStopOrder(null);
    await this.stopOrderStored();
    await this.withStateMutation(async () => {
      this.assertCurrent(operation.id);
      const released = this.security;
      this.security = { ...released, protectionRequested: true };
      try {
        await this.blockSafety(this.security.killSwitchEnabled);
        this.assertCurrent(operation.id);
        await this.writeSecurity();
      } catch (error) {
        // Nothing is requested which is neither enforced nor stored.
        this.security = released;
        throw error;
      } finally {
        await this.inspectSafety();
      }
    });
  }

  /**
   * Gives up a sign-in which is waiting for its window. Once the window has returned
   * its code, or without a pending sign-in, there is nothing to give up.
   */
  cancelWebLogin(): CommandResult {
    this.webLoginCancel?.();
    return { ok: true };
  }

  private async authenticateAccount(
    authenticate: (signal: AbortSignal) => Promise<AuthSession>,
    expectedOperation?: number,
  ): Promise<CommandResult> {
    this.commandRevision += 1;
    await this.initialize();
    if (this.logoutUnmigratedAccount) {
      const cleanup = await this.retryLocalLogoutCleanup();
      if (!cleanup.ok) return cleanup;
      await this.initialize();
    }
    if (expectedOperation !== undefined && !this.isCurrent(expectedOperation))
      return supersededCommand();
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    // A stale extension page must not replace the owner of live or pending
    // proxy credentials. The ordinary UI already requires disconnection first.
    if (
      this.persisted.auth &&
      (this.activeSession || (this.persisted.profile && this.security.protectionRequested))
    ) {
      this.publish({ error: "login_requires_disconnect" });
      return { ok: false, commandError: "login_requires_disconnect" };
    }
    this.accountGeneration += 1;
    const diagnosticGeneration = this.beginDiagnosticAccountChange();
    const operation = this.startOperation();
    this.cancelAccountRefreshes();
    this.publish({
      status: "connecting",
      protected: false,
      error: null,
      retryAfterSeconds: null,
      logoutOutcome: null,
    });
    const commit: { replaced: ReplacedAccount | null } = { replaced: null };
    try {
      const auth = await authenticate(operation.signal);
      // This transaction owns the issued token until its account is published,
      // unless a logout claims it first. Neither may drop it without revocation.
      this.unpublishedAuthentications.set(operation.id, auth.accessToken);
      this.assertCurrent(operation.id);
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        // The account which was to be closed is replaced: this one must not be closed for it.
        // Whatever of its protection remains in place is still to be released.
        if (this.stopOrder === "logout") this.setStopOrder("disconnect");
        await this.stopOrderStored();
        this.assertCurrent(operation.id);
        const persisted = { ...EMPTY_PERSISTED_STATE, auth };
        try {
          await this.dependencies.storage.writePersisted(persisted);
          this.assertCurrent(operation.id);
        } catch (error) {
          // Still under the mutation lock: an abandoned credential must not be
          // restorable by a later worker or startup retry.
          await this.dependencies.storage.writePersisted(this.persisted).catch(() => undefined);
          throw error;
        }
        // A superseded authentication still owning the credential it committed
        // abandons it, so that credential is no account to restore.
        const abandoning = [...this.unpublishedAuthentications].some(
          ([id, token]) => id !== operation.id && token === this.persisted.auth?.accessToken,
        );
        commit.replaced = {
          auth,
          persisted: abandoning ? { ...EMPTY_PERSISTED_STATE } : this.persisted,
          snapshot: this.snapshot,
          logoutSequence: this.logoutSequence,
        };
        this.persisted = persisted;
        this.deviceQuotaError = null;
        this.deviceSlotAvailable = false;
        this.logoutLocalCleanupPending = false;
        // Once the account credential changes, no old account fields may be
        // published while hydration of the new account is pending or failing.
        this.snapshot = { ...EMPTY_SNAPSHOT, status: "connecting" };
        this.emit();
        // What suspended protection was refused to the account which this one replaces.
        this.settingHeld = null;
        this.unrecordedFailure = null;
        this.security = withSuspensionCause(
          { ...this.security, capacityBlockedLocationId: null },
          null,
        );
        await this.writeSecurity();
        this.assertCurrent(operation.id);
      });
      await this.hydrateAccount(
        operation.signal,
        operation.trace,
        commit.replaced?.persisted.profile?.userId,
      );
      // The published account owns the credential from here on, and an
      // unpublished credential it replaced is gone for good.
      if (commit.replaced) this.abandonReplacedCredential(commit.replaced);
      commit.replaced = null;
      this.unpublishedAuthentications.delete(operation.id);
      this.assertCurrent(operation.id);
      const listRevision = this.deviceListRevision;
      const currentDeviceId = await this.deviceIdForDisplay(this.requireUserId());
      this.assertCurrent(operation.id);
      this.publish({
        status: "disconnected",
        protected: false,
        // A newer device refresh or corrected profile now owns the marker.
        ...(listRevision === this.deviceListRevision ? { currentDeviceId } : {}),
        error: null,
      });
      if (this.security.protectionRequested)
        return await this.connectInitialized(this.security.selectedLocationId);
      return { ok: true };
    } catch (error) {
      if (commit.replaced) {
        // A cancelled authentication must not stay restorable once superseded.
        const restored =
          !this.isCurrent(operation.id) && (await this.restoreReplacedAccount(commit.replaced));
        // Otherwise the replaced credential is gone for good: a current failure
        // keeps the committed one, or another operation took over the account.
        if (!restored) this.abandonReplacedCredential(commit.replaced);
      }
      const abandoned = this.unpublishedAuthentications.get(operation.id);
      if (abandoned !== undefined) {
        this.unpublishedAuthentications.delete(operation.id);
        // A current failure keeps its committed credential, and another operation
        // may have published its account. Otherwise no account owns this token.
        if (this.persisted.auth?.accessToken !== abandoned) this.abandonApiSession(abandoned);
      }
      if (!this.isCurrent(operation.id)) return supersededCommand();
      if (error instanceof ApiError && error.code === "invalid_credentials")
        this.publish({ status: "error", protected: false, error: "invalid_credentials" });
      else await this.handleOperationError(error, false);
      return failedCommand(error);
    } finally {
      this.endDiagnosticAccountChange(diagnosticGeneration);
    }
  }

  /**
   * Rolls back a superseded authentication whose credential no account has
   * published, and tells whether the replaced account is current again. A
   * stale connection still hydrating that credential then fails as
   * unauthorized and keeps its guard: it never adopts a cancelled authentication.
   */
  private async restoreReplacedAccount(replaced: ReplacedAccount): Promise<boolean> {
    const { persisted, snapshot } = replaced;
    let restored = false;
    await this.withStateMutation(async () => {
      // Logout, an account reset or a newer login may already own the account,
      // and a newer operation may have published this credential's account.
      // Logout claims what it found even before its first mutation.
      if (
        this.persisted.auth !== replaced.auth ||
        this.persisted.profile ||
        this.logoutSequence !== replaced.logoutSequence
      )
        return;
      // Memory first: logout and account resets replace it outside this lock.
      this.persisted = persisted;
      restored = true;
      this.cancelAccountRefreshes();
      // Only an idle status depends on the account; a newer operation owns the others.
      const idle = this.snapshot.status === "disconnected" || this.snapshot.status === "logged_out";
      this.publish({
        status: !idle ? this.snapshot.status : persisted.auth ? "disconnected" : "logged_out",
        profile: snapshot.profile,
        subscription: snapshot.subscription,
        selectedLocationId: snapshot.selectedLocationId,
        currentDeviceId: snapshot.currentDeviceId,
        devices: snapshot.devices,
        deviceLimit: snapshot.deviceLimit,
        deviceListIncomplete: snapshot.deviceListIncomplete,
        locations: snapshot.locations,
        locationsStatus: snapshot.locationsStatus,
        locationsError: snapshot.locationsError,
      });
      // A failed write leaves only a credential which is being revoked.
      await this.dependencies.storage.writePersisted(persisted).catch(() => undefined);
    }).catch(() => undefined);
    return restored;
  }

  /** Revokes the unpublished credential which a committed one replaced for good. */
  private abandonReplacedCredential({ auth, persisted }: ReplacedAccount): void {
    const replaced = persisted.auth?.accessToken;
    // A published account's token may still own proxy cleanups; it keeps its lifecycle.
    if (replaced && !persisted.profile && replaced !== auth.accessToken)
      this.abandonApiSession(replaced);
  }

  async connect(
    locationId: string | null,
    observer = this.captureConnectionObserver(),
  ): Promise<CommandResult> {
    this.connectionIntentRevision += 1;
    this.commandRevision += 1;
    this.withdrawStop();
    await this.initialize(observer);
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    if (this.startupGuardFailure) return { ok: false, commandError: this.startupGuardFailure };
    if (
      this.activeSession?.id === this.authorizedSessionId &&
      !this.isProxyExpired(this.activeSession)
    ) {
      // A stop received since is newer, and a change of location would withdraw its order.
      if (this.stopOrder) return supersededCommand();
      return this.changeLocation(
        locationId ?? this.activeSession.locationId,
        observer,
        locationId === null,
      );
    }
    // Keep the mode confirmed in the popup throughout hydration. Only Auto may
    // replace its displayed recommendation with one from the refreshed catalog.
    const selection = this.dependencies.preferences?.selectLocation
      ? { automatic: locationId === null, save: false }
      : undefined;
    return this.connectInitialized(locationId, true, observer, selection);
  }

  private resolveLocationMode(requestedMode?: boolean) {
    const catalog = this.snapshot.locations;
    return requestedMode === undefined
      ? this.dependencies.resolveAutomaticLocation?.(catalog)
      : this.dependencies.resolveAutomaticLocation?.(catalog, requestedMode);
  }

  private async connectInitialized(
    requestedLocationId: string | null,
    manual = false,
    observer = this.captureConnectionObserver(),
    selection?: { automatic: boolean; save: boolean },
  ): Promise<CommandResult> {
    if (this.stopOrder) {
      // The user asked for a stop since. One which failed is carried out here, instead of
      // the connection which an event or an alarm would make again.
      if (manual || this.startupStopRequests > 0 || this.logoutInProgress)
        return supersededCommand();
      return this.runStop(() => this.disconnectInitialized());
    }
    if (manual && !this.persisted.auth) {
      // The account was closed meanwhile, for instance: no protection is requested, and
      // nothing blocked, for nobody. A sign-in in progress gives way all the same.
      if (this.ownsBusyStatus()) {
        this.startOperation(observer);
        this.publish({ status: "logged_out" });
      }
      return failedCommand(new LocalError("unauthorized"));
    }
    if (!this.preferencesReady()) return failedCommand(new LocalError("storage_unavailable"));
    const requestedMode = selection?.save ? selection.automatic : undefined;
    const requestedLocation = manual
      ? this.snapshot.locations.find((location) => location.id === requestedLocationId)
      : undefined;
    const waitingId = this.operationId;
    // A selection accepted while this attempt waits below also replaces its target.
    const selectionRevision = this.selectionRevision;
    const userId = this.persisted.profile?.userId;
    const deletingDevice = userId ? this.deviceDeletions.get(userId) : undefined;
    if (deletingDevice) {
      await deletingDevice;
      if (!this.isCurrent(waitingId)) return supersededCommand();
    }
    if (!manual && this.security.heldSince !== undefined && (await this.wouldDisplaceProxy())) {
      // Another VPN was started since the setting came back.
      await this.withStateMutation(async () => {
        if (!this.isCurrent(waitingId)) return;
        await this.waitForSetting(this.security.heldSince);
        this.publish({ error: null });
      });
      return { ok: true };
    }
    if (!this.isCurrent(waitingId)) return supersededCommand();
    const token = this.persisted.auth?.accessToken;
    if (!manual && this.security.capacityBlockedLocationId)
      return { ok: false, commandError: "server_full" };
    const scheduled = manual ? this.reconnectDueAt() : null;
    // A location which is off the list may be back for the next attempt: an attempt made by
    // itself counts, and a click never ends the one which waits for the same location.
    const again = manual
      ? scheduled !== null && this.security.selectedLocationId === requestedLocationId
      : this.security.reconnectAttempts < MAX_LIMITED_RETRIES;
    const operation = this.startOperation(observer);
    this.connectionAttempt = operation.id;
    this.publish({ status: "connecting", protected: false, error: null, retryAfterSeconds: null });
    let created: ProxySession | null = null;
    try {
      if (manual && !(await this.allowExplicitDeviceRecovery())) return supersededCommand();
      if (this.storedStopOrder !== null) {
        // An order left in storage would let the next worker release a requested protection.
        await this.stopOrderStored();
        this.assertCurrent(operation.id);
      }
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        this.assertSelectionOwner(selectionRevision, requestedLocationId);
        this.settingHeld = null;
        this.security = withSuspensionCause(
          {
            ...this.security,
            protectionRequested: true,
            retrySuspended: false,
            selectedLocationId: requestedLocationId ?? this.security.selectedLocationId,
            // An attempt of the user takes the place of the scheduled one: superseded by a
            // preference, it is made again at once and not at that earlier deadline.
            ...(manual ? { capacityBlockedLocationId: null, nextRetryAt: null } : {}),
          },
          null,
        );
        delete this.security.heldSince;
        if (manual) delete this.security.limitedRetries;
        // An earlier request still unanswered keeps its marker: only its answer settles
        // it, and resumes the retries which this attempt may leave deferred.
        if (
          ![...this.proxyCreations].some(
            (creation) => creation.sequence === this.creationMarkerOwner,
          )
        )
          this.creationMarkerOwner = 0;
        await this.blockSafety(this.security.killSwitchEnabled);
        this.assertCurrent(operation.id);
        await this.writeSecurity();
        this.assertCurrent(operation.id);
        await this.inspectSafety();
      });
      if (this.retryAllowedAt() > this.dependencies.now()) {
        await this.withStateMutation(async () => {
          this.assertCurrent(operation.id);
          await this.deferToServerDelay();
          this.publish({ status: "error", error: "rate_limited", protected: false });
        });
        return { ok: false, commandError: "rate_limited" };
      }
      await this.dependencies.proxy.assertControllable();
      this.assertCurrent(operation.id);
      this.hastenAccount();
      await this.hydrateAccount(operation.signal, operation.trace);
      this.assertCurrent(operation.id);
      const automatic = await this.resolveLocationMode(selection?.automatic);
      this.assertCurrent(operation.id);
      const locationId =
        automatic !== undefined
          ? automatic
          : (requestedLocationId ??
            this.security.selectedLocationId ??
            this.persisted.selectedLocationId);
      this.traceConnection(
        {
          event: "target",
          source:
            automatic !== undefined
              ? "automatic"
              : requestedLocationId !== null
                ? "requested"
                : this.security.selectedLocationId !== null
                  ? "security"
                  : "persisted",
          count: this.snapshot.locations.length,
          requestedPresent: this.snapshot.locations.some((location) => location.id === locationId),
        },
        operation.trace,
      );
      if (!locationId) {
        // An empty catalogue may last a moment, and a retry chose no location to correct.
        const code =
          automatic === null && !manual && this.snapshot.locations.length === 0
            ? "capacity_unavailable"
            : "invalid_location";
        this.traceConnection(
          {
            event: "failure",
            source: "local",
            reason: automatic === null ? "automatic_empty" : "no_target",
            error: code,
          },
          operation.trace,
        );
        throw new LocalError(code);
      }
      const retainedLocation = automatic === undefined ? requestedLocation : undefined;
      this.assertCanConnect(locationId, retainedLocation, operation.trace, again);
      await this.dependencies.proxy.assertControllable();
      created = await this.createSignedProxySession(
        locationId,
        operation.signal,
        retainedLocation,
        operation.trace,
        selectionRevision,
        requestedMode,
      );
      this.assertCurrent(operation.id);
      this.assertSessionLocation(created, locationId);
      const sessionToApply = created;
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        this.assertSelectionOwner(selectionRevision, locationId);
        await this.writeTransient({
          proxySession: sessionToApply,
          refreshAttempts: 0,
          retiredSessions: this.retiredSessions,
        });
        this.assertCurrent(operation.id);
        await this.commitCreationMarker(sessionToApply);
        this.assertCurrent(operation.id);
        this.activeSession = sessionToApply;
        this.sessionActivatedAt.set(sessionToApply, performance.now());
        this.credentialsAllowed = true;
        await this.dependencies.proxy.apply(sessionToApply);
        this.assertCurrent(operation.id);
        const mode = this.selectionRevision === selectionRevision ? requestedMode : undefined;
        if (mode === undefined) {
          this.persisted = { ...this.persisted, selectedLocationId: locationId, autoConnect: true };
          await this.dependencies.storage.writePersisted(this.persisted);
          this.assertCurrent(operation.id);
        }
        await this.scheduleSession(sessionToApply);
        this.assertCurrent(operation.id);
        await this.authorizeSession(sessionToApply, operation.id, mode);
        this.publish({
          status: "connected",
          protected: true,
          activeLocationId: locationId,
          selectedLocationId: locationId,
          autoConnect: true,
          error: null,
        });
      });
      return { ok: true };
    } catch (error) {
      if (!this.isCurrent(operation.id) || error instanceof SelectionSupersededError) {
        if (created) {
          await this.discardSupersededSession(created, token);
          await this.settleAbandonedCreation(token, { session: created });
        } else if (error instanceof SelectionSupersededError)
          await this.resumeSelection(operation.id);
        return supersededCommand();
      }
      this.traceConnection(
        {
          event: "failure",
          error: mapError(error),
          ...(error instanceof ApiError
            ? { source: "api", httpStatus: error.status }
            : error instanceof LocalError
              ? { source: "local" }
              : {}),
        },
        operation.trace,
      );
      if (created) {
        void this.safeRevoke(created.id, token);
        await this.settleFailedCreation(created);
      }
      if (isUnauthorized(error)) await this.handleOperationError(error, false);
      else await this.enterFailure(error, operation.id, true, false, scheduled);
      return failedCommand(error);
    } finally {
      if (this.connectionAttempt === operation.id) this.connectionAttempt = null;
      // An attempt which ended without a failure or a session leaves the route it found.
      if (this.isCurrent(operation.id) && this.routeIsIdle())
        await this.withStateMutation(() => undefined);
      if (created) this.pendingSessions.delete(created);
      if (token) this.forgetCompletedToken(token);
      // The refusal observer can supersede this attempt while it waits for
      // credentials. Its account is already hidden, but the reply must also
      // wait for removal from storage. This runs outside the mutation lock.
      if (token && this.refusalCleanup?.handle === token) await this.refusalCleanup.done;
    }
  }

  async selectLocation(
    locationId: string,
    observer = this.captureConnectionObserver(),
    automatic?: boolean,
  ): Promise<CommandResult> {
    this.connectionIntentRevision += 1;
    const owner = this.snapshot.profile?.userId;
    const request = this.accountAbort.signal;
    const trace = this.captureConnectionTrace(this.operationId, observer);
    const shown = this.snapshot.protected;
    await this.initialize(observer);
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    if (!this.snapshot.locations.some((location) => location.id === locationId)) {
      this.traceConnection(
        {
          event: "failure",
          source: "local",
          reason: "select_missing",
          error: "invalid_location",
          count: this.snapshot.locations.length,
          requestedPresent: false,
        },
        trace,
      );
      this.publish({ status: "error", error: "invalid_location" });
      return { ok: false, commandError: "invalid_location" };
    }
    const signal = this.accountAbort.signal;
    // Read before the lock: a repair which a setting or an event starts meanwhile forgets
    // that refusal until it ends, but restores nothing before this choice is stored.
    const refused = this.startupGuardRefused();
    // An exclusion, a setting or a renewal being applied hides the protection which stands:
    // what is chosen meanwhile changes the location of that session, like any choice made
    // under it. A change in progress which shows that protection only loses its target.
    const change = this.locationChange;
    const replacesTarget =
      shown && this.snapshot.protected && change?.operation === this.operationId;
    const requested = () => this.security.protectionRequested;
    if (requested() && this.activeSession && !replacesTarget) {
      // What is being applied ends first, a renewed session being authorized for instance.
      if (this.exclusionsApplying || !this.isRetainedSession(this.activeSession))
        await this.withStateMutation(() => undefined);
      assertNotAborted(signal);
      // Another location was asked for since: this older choice does not replace it.
      if (this.locationChange && this.locationChange !== change) return supersededCommand();
      if (requested() && this.isRetainedSession(this.activeSession))
        return this.changeLocation(locationId, observer, automatic ?? false);
    }
    await this.withStateMutation(async () => {
      assertNotAborted(signal);
      if (automatic !== undefined) {
        const preferences = this.dependencies.preferences;
        if (!preferences?.selectLocation) throw new LocalError("storage_unavailable");
        await preferences.selectLocation(automatic, async (save, restore) => {
          assertNotAborted(request);
          if (!owner || owner !== this.persisted.profile?.userId || !preferences.ready(owner))
            throw new LocalError("storage_unavailable");
          await this.commitLocationSelection(locationId, save, restore);
        });
      } else {
        await this.persistLocationTarget(locationId, signal);
      }
      assertNotAborted(signal);
      if ((refused || this.startupGuardRefused()) && !this.activeSession) {
        // The session which a refused restoration keeps for its repair leads elsewhere: that
        // repair connects to this choice instead of restoring it over the choice.
        const kept = (await boundedRead(this.dependencies.storage.readTransient())).proxySession;
        if (kept && kept.locationId !== locationId) {
          await this.clearTransientCredentials();
          void this.safeRevoke(kept.id);
        }
        assertNotAborted(signal);
      }
      // A pending connection attempt must not commit another target over this choice. An
      // older change of location, interrupted, is no longer where the user wants to go.
      this.selectionRevision += 1;
      this.locationChange = null;
      this.publish({
        status: this.activeSession ? "connected" : "disconnected",
        selectedLocationId: locationId,
        error: null,
      });
    });
    return { ok: true };
  }

  /**
   * Caller holds stateMutation. Only a verified session or a definitive server_full
   * refusal decides the new target and mode. A refusal retains the predecessor.
   */
  private async commitActiveSelection(
    locationId: string,
    automatic: boolean,
    id: number,
    session: ProxySession | null,
  ): Promise<void> {
    const preferences = this.dependencies.preferences;
    if (!preferences?.selectLocation) throw new LocalError("storage_unavailable");
    const owner = this.persisted.profile?.userId;
    const controlRevision = this.proxyControlRevision;
    const verify = () => {
      this.assertCurrent(id);
      if (!owner || owner !== this.persisted.profile?.userId || !preferences.ready(owner))
        throw new LocalError("storage_unavailable");
      if (session) {
        this.assertNoStartupStop();
        this.assertNoProxyRefusal(session);
        if (this.isProxyExpired(session)) throw new LocalError("session_expired");
      }
    };
    await preferences.selectLocation(automatic, async (save, restore) => {
      verify();
      await this.commitLocationSelection(locationId, save, restore, {
        verify,
        controlRevision,
        full: session === null,
      });
    });
    verify();
  }

  /** While holding both queues, save the target and its mode in a single local write. */
  private async commitLocationSelection(
    locationId: string,
    save: LocalCommit,
    restore: LocalCommit,
    active?: { verify(): void; controlRevision: number; full: boolean },
  ): Promise<void> {
    const previousAccount = this.persisted;
    const previousSecurity = this.security;
    const account = {
      ...previousAccount,
      selectedLocationId: locationId,
      ...(active && !active.full ? { autoConnect: true } : {}),
    };
    const select = (state: SecurityState) =>
      withoutLocationRefusal({
        ...state,
        selectedLocationId: locationId,
        capacityBlockedLocationId: active?.full ? locationId : null,
        ...(active?.full ? { retrySuspended: true, nextRetryAt: null } : {}),
      });
    const security = select(previousSecurity);
    const write = async (target: PersistedState, state: SecurityState, commit: LocalCommit) => {
      const stored = this.storedSecurity(state);
      this.storedSecurityKey = null;
      await this.dependencies.storage.writePersisted(target, (accountEntries) =>
        this.dependencies.securityStorage.write(stored, (securityEntries) =>
          commit({ ...accountEntries, ...securityEntries }),
        ),
      );
      this.storedSecurityKey = securityKey(stored);
    };
    const change = { written: false, verified: false };
    try {
      await write(account, security, async (entries) => {
        active?.verify();
        await save(entries);
        change.written = true;
      });
      change.verified = true;
      // The final control check also covers events that arrived during storage I/O.
      if (active && !active.full) {
        let revision = active.controlRevision;
        while (revision !== this.proxyControlRevision) {
          revision = this.proxyControlRevision;
          await this.dependencies.proxy.assertControllable();
          active.verify();
        }
      }
      active?.verify();
    } catch (error) {
      // Verification can fail after storage.set resolved. Undo the whole change before
      // another selection, favourite edit or account reset can run.
      if (change.written && this.persisted === previousAccount)
        await write(previousAccount, previousSecurity, restore).catch(() => undefined);
      if (change.verified) throw error;
      active?.verify();
      throw new LocalError("storage_unavailable");
    }
    // Logout can clear the account before acquiring this lock. The completion of an
    // older selection must not restore it or overwrite a newer protection decision.
    if (this.persisted === previousAccount) this.persisted = account;
    if (this.security === previousSecurity) this.security = security;
    // What replaced it without this lock, an alarm which corrects its deadline for instance,
    // decides of no location: the choice which this account has just stored stands.
    else if (this.persisted === account) this.security = select(this.security);
  }

  private async persistLocationTarget(locationId: string, signal: AbortSignal): Promise<void> {
    const previousAccount = this.persisted;
    const account = { ...previousAccount, selectedLocationId: locationId };
    this.persisted = account;
    try {
      await this.dependencies.storage.writePersisted(account);
    } catch (error) {
      if (this.persisted === account) this.persisted = previousAccount;
      throw error;
    }
    assertNotAborted(signal);
    const previousSecurity = this.security;
    const security = withoutLocationRefusal({
      ...previousSecurity,
      selectedLocationId: locationId,
      capacityBlockedLocationId: null,
    });
    this.security = security;
    try {
      await this.writeSecurity();
    } catch (error) {
      // The stored target is still the previous one: a selection which could not be
      // saved must not become the target of the next attempt either.
      if (this.security === security) this.security = previousSecurity;
      if (this.persisted === account) {
        this.persisted = previousAccount;
        await this.dependencies.storage.writePersisted(previousAccount).catch(() => undefined);
      }
      throw error;
    }
  }

  async changeLocation(
    locationId: string,
    observer = this.captureConnectionObserver(),
    automaticSelection = false,
  ): Promise<CommandResult> {
    this.connectionIntentRevision += 1;
    const intent = this.connectionIntentRevision;
    this.commandRevision += 1;
    this.withdrawStop();
    await this.initialize(observer);
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    if (
      this.security.protectionRequested &&
      this.exclusions.getState().error &&
      !this.startupGuardFailure
    ) {
      // Neither session could be used before that change is finished. Where it cannot be,
      // the session in place ends, and its reconnection follows this choice.
      const requested = {
        operation: this.operationId,
        previous: this.activeSession,
        locationId,
        automatic: automaticSelection,
      };
      this.locationChange = requested;
      const resumed = await this.resumeSiteExclusions(true);
      if (this.locationChange === requested) this.locationChange = null;
      if (resumed?.commandError) return resumed;
      // A command received since then may not have started its operation yet.
      if (intent !== this.connectionIntentRevision) return supersededCommand();
      if (resumed && !resumed.ok && this.exclusions.getState().error) return resumed;
    }
    const previous = this.activeSession;
    const requestedMode = this.dependencies.preferences?.selectLocation
      ? automaticSelection
      : undefined;
    if (previous?.id !== this.authorizedSessionId || this.isProxyExpired(previous)) {
      if (this.startupGuardFailure) return { ok: false, commandError: this.startupGuardFailure };
      return this.connectInitialized(
        automaticSelection ? null : locationId,
        true,
        observer,
        requestedMode === undefined ? undefined : { automatic: requestedMode, save: true },
      );
    }
    const requestedLocation = this.snapshot.locations.find(
      (location) => location.id === locationId,
    );
    const keepRequestedSession =
      previous.locationId === locationId && !this.dependencies.resolveAutomaticLocation;
    const token = this.persisted.auth?.accessToken;
    const deviceSessionRevision = this.deviceSessionRevision;
    const operation = this.startOperation(observer);
    const selectionRevision = this.selectionRevision;
    this.locationChange = {
      operation: operation.id,
      previous,
      locationId,
      automatic: automaticSelection,
    };
    if (!keepRequestedSession) {
      this.publish({
        status: "connecting",
        protected: !this.hasProxyRefusal(previous),
        error: null,
        retryAfterSeconds: null,
      });
    }
    let replacement: ProxySession | null = null;
    try {
      if (keepRequestedSession) {
        const renewalScheduled = await this.clearCapacityBlock(operation.id);
        await this.selectRetainedLocation(
          previous,
          operation.id,
          renewalScheduled,
          selectionRevision,
          requestedMode,
        );
        return { ok: true };
      }
      if (!(await this.allowExplicitDeviceRecovery())) return supersededCommand();
      const renewalScheduled = await this.clearCapacityBlock(operation.id);
      await this.dependencies.proxy.assertControllable();
      this.assertCurrent(operation.id);
      this.hastenAccount();
      await this.refreshEntitlement(operation.signal, operation.trace);
      this.assertCurrent(operation.id);
      const automatic = await this.resolveLocationMode(requestedMode);
      this.assertCurrent(operation.id);
      this.traceConnection(
        {
          event: "target",
          source: automatic !== undefined ? "automatic" : "requested",
          count: this.snapshot.locations.length,
          requestedPresent: this.snapshot.locations.some(
            (location) => location.id === (automatic !== undefined ? automatic : locationId),
          ),
        },
        operation.trace,
      );
      if (automatic === null) {
        this.traceConnection(
          {
            event: "failure",
            source: "local",
            reason: "automatic_empty",
            error: "invalid_location",
          },
          operation.trace,
        );
        throw new LocalError("invalid_location");
      }
      if (automatic !== undefined) locationId = automatic;
      if (previous.locationId === locationId) {
        await this.selectRetainedLocation(
          previous,
          operation.id,
          renewalScheduled,
          selectionRevision,
          requestedMode,
        );
        return { ok: true };
      }
      const retainedLocation = automatic === undefined ? requestedLocation : undefined;
      this.assertCanConnect(locationId, retainedLocation, operation.trace);
      await this.dependencies.proxy.assertControllable();
      replacement = await this.createSignedProxySession(
        locationId,
        operation.signal,
        retainedLocation,
        operation.trace,
        selectionRevision,
        requestedMode,
      );
      this.assertCurrent(operation.id);
      this.assertSessionLocation(replacement, locationId);
      const sessionToApply = replacement;
      let immediatelyRevoked: string[] = [];
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        this.assertSelectionOwner(selectionRevision, locationId);
        await this.writeTransient({
          proxySession: sessionToApply,
          refreshAttempts: 0,
          retiredSessions: this.retiredSessions,
        });
        this.assertCurrent(operation.id);
        await this.commitCreationMarker(sessionToApply);
        this.assertCurrent(operation.id);
        this.activeSession = sessionToApply;
        this.sessionActivatedAt.set(sessionToApply, performance.now());
        this.credentialsAllowed = true;
        await this.dependencies.proxy.apply(sessionToApply);
        this.assertCurrent(operation.id);
        const mode = this.selectionRevision === selectionRevision ? requestedMode : undefined;
        if (mode === undefined) {
          this.persisted = { ...this.persisted, selectedLocationId: locationId, autoConnect: true };
          await this.dependencies.storage.writePersisted(this.persisted);
          this.assertCurrent(operation.id);
        }
        await this.scheduleSession(sessionToApply);
        this.assertCurrent(operation.id);
        immediatelyRevoked = [previous.id, ...this.retiredSessionIds()];
        await this.writeTransient({
          proxySession: sessionToApply,
          refreshAttempts: 0,
          retiredSessions: [],
        });
        this.assertCurrent(operation.id);
        this.retiredSessions = [];
        await this.authorizeSession(sessionToApply, operation.id, mode);
        this.publish({
          status: "connected",
          protected: true,
          activeLocationId: locationId,
          selectedLocationId: locationId,
          error: null,
        });
      });
      void this.safeRevokeMany(immediatelyRevoked, token);
      return { ok: true };
    } catch (error) {
      // What this change met itself says nothing against the location which it leaves.
      const change = this.locationChangeOf(operation.id);
      if (change) this.locationChange = null;
      if (!this.isCurrent(operation.id) || error instanceof SelectionSupersededError) {
        if (replacement) {
          await this.discardSupersededSession(replacement, token);
          await this.settleAbandonedCreation(token, { session: replacement });
        } else if (error instanceof SelectionSupersededError)
          await this.resumeSelection(operation.id);
        // The answer names the location which stands: the requested one, once the failure
        // of the session being left has recorded it, or else the previous one. A stop is not
        // waited for: what it keeps of this change comes with the state which it publishes.
        await Promise.allSettled([...this.failureRecords]);
        return supersededCommand();
      }
      if (replacement) {
        if (!this.isRetainedAuthorizedSession(replacement, token))
          void this.safeRevoke(replacement.id, token);
        await this.settleFailedCreation(replacement);
      }
      this.traceConnection(
        {
          event: "failure",
          error: mapError(error),
          ...(error instanceof ApiError
            ? { source: "api", httpStatus: error.status }
            : error instanceof LocalError
              ? { source: "local" }
              : {}),
        },
        operation.trace,
      );
      if (isUnauthorized(error)) {
        await this.handleOperationError(error, false);
        return failedCommand(error);
      }
      const restored = await this.withStateMutation(async () => {
        if (!this.isCurrent(operation.id)) return false;
        if (this.deviceSessionRevision !== deviceSessionRevision) return false;
        if (replacement && replacement.id !== previous.id)
          this.retiredSessions = addRetiredSession(
            this.retiredSessions,
            replacement.id,
            replacement.expiresAt,
          );
        if (this.isProxyExpired(previous) || this.hasProxyRefusal(previous, replacement))
          return false;
        const renewal = this.sessionRenewals.get(previous);
        if (!renewal) return false;
        this.activeSession = previous;
        await this.writeTransient({
          proxySession: previous,
          ...renewal,
          retiredSessions: this.retiredSessions,
        });
        this.assertCurrent(operation.id);
        try {
          if (!(await this.dependencies.proxy.isActiveConfiguration(previous)))
            await this.dependencies.proxy.apply(previous);
          this.assertCurrent(operation.id);
          await this.scheduleRetainedSession(previous, operation.id);
          this.assertCurrent(operation.id);
          await this.authorizeSession(previous, operation.id);
          this.publish({
            status: "error",
            protected: true,
            activeLocationId: previous.locationId,
            error: mapError(error),
          });
          return true;
        } catch {
          // The fallback is no longer safe; normal fatal cleanup follows.
        }
        if (!this.isCurrent(operation.id)) return false;
        return false;
      }).catch(() => false);
      if (restored) return failedCommand(error);
      // Losing a permission or the proxy says nothing against the one asked for either.
      const cause = mapError(error);
      if (change && (isProxyControlError(cause) || isPermissionError(cause)))
        this.locationChange = { ...change, previous: null };
      if (this.isCurrent(operation.id)) await this.enterFailure(error, operation.id);
      return failedCommand(error);
    } finally {
      if (this.locationChangeOf(operation.id)) this.locationChange = null;
      if (replacement) this.pendingSessions.delete(replacement);
      if (token) this.forgetCompletedToken(token);
    }
  }

  /** The VPN result stays available while only the remote logout is pending. */
  private currentStop(): Promise<CommandResult> | undefined {
    return this.latestStop?.id === this.operationId ? this.latestStop.local : undefined;
  }

  /** Recorded at once, and never waited for: what stops the VPN goes on meanwhile. */
  private orderStop(order: StopOrder): void {
    // Closing the account includes stopping the VPN.
    this.setStopOrder(this.stopOrder === "logout" ? "logout" : order);
  }

  /**
   * A connection is asked for. None can be made without an account, nor with the one being
   * closed: that closure goes on whatever is asked for meanwhile, and its order stands. So
   * does the one which an earlier worker left, until this start-up has carried it out.
   */
  private withdrawStop(): void {
    const restoring = this.startupInProgress || !this.startupSecondaryStorageLoaded;
    if (this.stopOrder === "logout" && (!this.persisted.auth || this.logoutInProgress || restoring))
      return;
    if (this.stopOrder !== null) this.setStopOrder(null);
    // It runs until the connection starts, but a stop asked for next has to follow both.
    if (!this.logoutInProgress) this.latestStop = undefined;
  }

  private setStopOrder(order: StopOrder | null): void {
    this.stopOrder = order;
    void this.stopOrderStored().catch(() => undefined);
  }

  /** Resolves once storage holds the order as it now stands. */
  private async stopOrderStored(): Promise<void> {
    const write = this.stopOrderWrites.then(async () => {
      // Written first, any other order would erase a closure which was not read yet.
      if (!this.stopOrderRead && this.stopOrder !== "logout")
        await twice(() => boundedRead(this.readStopOrder()));
      // The latest one, whichever asked for this write: an older one never follows it.
      const order = this.stopOrder ?? null;
      if (order === this.storedStopOrder) return;
      this.stopOrderRead = true;
      this.storedStopOrder = undefined;
      await twice(async () => this.dependencies.securityStorage.writeStopOrder?.(order));
      this.storedStopOrder = order;
    });
    this.stopOrderWrites = write.catch(() => undefined);
    await fromStorage(write);
  }

  /** After its last write: nothing awaits this one, which a next connection would. */
  private stopCarriedOut(): void {
    // A closure ends with the account it removes, not with the VPN.
    if (this.stopOrder === "disconnect" || !this.persisted.auth) this.setStopOrder(null);
  }

  /**
   * What this worker was asked for is more recent, except for a closure still to be made:
   * neither a disconnection nor a connection takes its place.
   */
  private async readStopOrder(): Promise<void> {
    const stored = (await this.dependencies.securityStorage.readStopOrder?.()) ?? null;
    // The start-up and the first write both read it: this worker may have written since.
    if (this.stopOrderRead) return;
    this.stopOrderRead = true;
    this.storedStopOrder = stored;
    if (this.stopOrder === undefined || stored === "logout") this.stopOrder = stored;
  }

  /** The stop which a restoration has to carry out, no command waiting for it to do so. */
  private unfinishedStop(): StopOrder | null {
    if (this.stopOrder === "logout") return this.logoutInProgress ? null : "logout";
    return this.startupStopRequests > 0 ? null : (this.stopOrder ?? null);
  }

  async disconnect(): Promise<CommandResult> {
    this.connectionIntentRevision += 1;
    this.commandRevision += 1;
    // Logout already includes the VPN stop. Join its local result, even if it is
    // repairing unread stores, without waiting for a remote revocation.
    const stopping = this.currentStop();
    if (stopping) return stopping;
    // Refused from here on, that change may end before this stop starts its own operation.
    const change = this.locationChangeOf(this.operationId);
    const selection = this.selectionRevision;
    this.orderStop("disconnect");
    this.startupStopRequests += 1;
    const settled = hurryNativeReads();
    this.startupRotationWait?.abort();
    this.credentialsAllowed = false;
    try {
      await this.initialize();
    } finally {
      this.startupStopRequests -= 1;
      settled();
    }
    if (!this.startupStorageLoaded) return failedCommand(new LocalError("storage_unavailable"));
    return (
      this.currentStop() ??
      this.runStop(() =>
        // A choice accepted meanwhile is more recent than that change.
        this.disconnectInitialized(selection === this.selectionRevision ? change : null),
      )
    );
  }

  private async disconnectInitialized(
    interrupted: AppController["locationChange"] = null,
  ): Promise<CommandResult> {
    const operation = this.startRecovery(
      undefined,
      this.locationChangeOf(this.operationId) ?? interrupted,
    );
    const token = this.persisted.auth?.accessToken;
    const revoke = [
      ...(this.activeSession ? [this.activeSession.id] : []),
      ...this.retiredSessionIds(),
      ...[...this.pendingSessions]
        .filter(([, creatingToken]) => creatingToken === token)
        .map(([session]) => session.id),
      ...[...(token ? (this.remoteSessions.get(token)?.entries() ?? []) : [])]
        .filter(([, session]) => session.userId === this.persisted.profile?.userId)
        .map(([sessionId]) => sessionId),
    ];
    this.credentialsAllowed = false;
    this.activeSession = null;
    this.publish({
      status: "disconnecting",
      protected: false,
      error: null,
      retryAfterSeconds: null,
    });
    let result: CommandResult = { ok: true };
    const cleanupState = { preserveUnknownCredentials: false };
    try {
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        const cleanupDurable = await this.prepareCleanupBeforeStop(operation.id);
        cleanupState.preserveUnknownCredentials = !cleanupDurable;
        this.assertCurrent(operation.id);
        if (token)
          revoke.push(
            ...[...(this.remoteSessions.get(token)?.entries() ?? [])]
              .filter(([, session]) => session.userId === this.persisted.profile?.userId)
              .map(([sessionId]) => sessionId),
          );
        const refused = await this.releaseProtection(operation.id, cleanupDurable);
        // A stop can interrupt restoration after the refusal was recorded but before
        // its account was removed. Never write that hidden profile back as disconnected.
        if (cleanupDurable && this.accountRefusalPending()) {
          this.beginDiagnosticAccountChange();
          this.forgetInvalidAccount("unauthorized");
          await this.dependencies.storage.clearPersisted();
          this.assertCurrent(operation.id);
          if (!refused) this.stopCarriedOut();
          return;
        }
        this.persisted = { ...this.persisted, autoConnect: false };
        await twice(() => this.dependencies.storage.writePersisted(this.persisted));
        this.assertCurrent(operation.id);
        const change = this.locationChangeOf(operation.id);
        if (change) {
          await this.followRequestedLocation(change.locationId, change.automatic);
          this.assertCurrent(operation.id);
        }
        // Everything is released: what remains to be erased does not block the browser again.
        const left = cleanupDurable ? refused : new LocalError("storage_unavailable");
        if (left) result = failedCommand(left);
        else this.stopCarriedOut();
        this.publish({
          status: this.persisted.auth ? "disconnected" : "logged_out",
          protected: false,
          activeLocationId: null,
          autoConnect: false,
          error: left ? mapError(left) : null,
        });
      });
    } catch (error) {
      if (this.isCurrent(operation.id)) {
        if (cleanupState.preserveUnknownCredentials) {
          // Failure to record cleanup uncertainty must not erase the only
          // remaining legacy IDs through enterFailure's terminal cleanup.
          await this.inspectSafety();
          this.publish({ status: "error", protected: false, error: mapError(error) });
        } else await this.enterFailure(error, operation.id, false);
        result = failedCommand(error);
      } else result = supersededCommand();
    } finally {
      if (this.locationChangeOf(operation.id)) this.locationChange = null;
    }
    void this.safeRevokeMany(revoke, token);
    return result;
  }

  /**
   * Settings and permissions re-evaluate the state which an explicit stop or a failure
   * leaves. Superseding a failure midway would lose its cause and what blocks traffic.
   * A stop never waits here: it supersedes the failure, whose record then ends.
   * Callers check first that there is something to wait for: what they do next would
   * otherwise come after a command which was received later. Resolves to whether one was
   * received meanwhile. It goes on from that state itself, and is not to be superseded.
   */
  private async overtakenAfterOutcomes(command: number): Promise<boolean> {
    while (this.outcomePending())
      await Promise.allSettled([...this.localStops, ...this.failureRecords]);
    return command !== this.commandRevision;
  }

  private outcomePending(): boolean {
    return this.localStops.size > 0 || this.failureRecords.size > 0;
  }

  /**
   * Settings, permissions and account refusals re-evaluate the state left by an explicit stop.
   * They must not supersede it midway through local cleanup. Remote revocation, on
   * the other hand, should not delay them once the local state is settled.
   */
  private runStop(
    start: (localDone: (result: CommandResult) => void) => Promise<CommandResult>,
    repeated = false,
  ): Promise<CommandResult> {
    let release!: (result: CommandResult) => void;
    const local = new Promise<CommandResult>((resolve) => {
      release = resolve;
    });
    const command = start(release);
    // Both stops take their operation synchronously, before their first await.
    const id = this.operationId;
    this.latestStop = { id, local };
    this.localStops.add(local);
    const settled = hurryNativeReads();
    void local.then(() => {
      this.localStops.delete(local);
      settled();
    });
    if (!this.startupSecondaryStorageLoaded || this.startupGuardFailure !== null)
      this.startupRecoveryCommands.add(command);
    const finished = (result: CommandResult) => {
      release(result);
      if (this.latestStop?.local === local) this.latestStop = undefined;
      this.startupRecoveryCommands.delete(command);
      void local.then(() => {
        void this.confirmStopped(id);
        if (!repeated) void this.confirmRouteReleased(id);
      });
    };
    void command.then(finished, (error: unknown) => finished(failedCommand(error)));
    return command;
  }

  /** A stop cuts its reads short. What they left unverified is read again, holding nothing up. */
  private async confirmStopped(id: number): Promise<void> {
    const unverified = () =>
      this.isCurrent(id) &&
      !this.security.protectionRequested &&
      !this.exclusionsInterrupted() &&
      this.safetyStatus.blockingScope === "unverified";
    if (!unverified()) return;
    const status = await this.dependencies.safety.inspect().catch(() => null);
    if (!unverified() || status?.blockingScope !== "none" || status.trafficBlocked) return;
    this.safetyStatus = status;
    this.publish({});
  }

  /**
   * A browser which was silent at the end of a stop may have kept its route. Read once more,
   * without hurry, it is still ours: the stop is made again. Once, whatever comes of it.
   */
  private async confirmRouteReleased(id: number): Promise<void> {
    const command = this.commandRevision;
    const unconfirmed = () =>
      this.isCurrent(id) &&
      command === this.commandRevision &&
      !this.security.protectionRequested &&
      this.startupGuardFailure === null &&
      this.routeIsIdle();
    if (!unconfirmed()) return;
    const level = await this.dependencies.proxy.getControlLevel().catch(() => null);
    if (level !== "controlled_by_this_extension" || !unconfirmed()) return;
    this.orderStop("disconnect");
    void this.runStop(() => this.disconnectInitialized(), true);
  }

  logout(): Promise<CommandResult> {
    this.connectionIntentRevision += 1;
    this.commandRevision += 1;
    if (this.logoutInProgress && this.accountGeneration === this.logoutGeneration)
      return this.logoutInProgress;
    this.orderStop("logout");
    this.logoutGeneration = this.accountGeneration;
    const diagnosticGeneration = this.beginDiagnosticAccountChange();
    const logout = this.performLogout(diagnosticGeneration);
    this.logoutInProgress = logout;
    void logout
      .finally(() => {
        if (this.logoutInProgress === logout) this.logoutInProgress = null;
      })
      .catch(() => undefined);
    return logout;
  }

  private async performLogout(diagnosticGeneration: number): Promise<CommandResult> {
    const generation = this.accountGeneration;
    this.startupStopRequests += 1;
    const settled = hurryNativeReads();
    this.startupRotationWait?.abort();
    this.credentialsAllowed = false;
    try {
      await this.initialize();
    } finally {
      this.startupStopRequests -= 1;
      settled();
    }
    if (!this.startupStorageLoaded) {
      // No account could be read, so none was left: its diagnostics are not changing.
      this.endDiagnosticAccountChange(diagnosticGeneration);
      // That failure is reported and the account stays. Stopping the VPN needs no account.
      if (this.stopOrder === "logout") this.setStopOrder("disconnect");
      return failedCommand(new LocalError("storage_unavailable"));
    }
    // In the opposite order, finish the VPN stop before removing its account.
    while (this.localStops.size) await Promise.all(this.localStops);
    if (generation !== this.accountGeneration) {
      this.endDiagnosticAccountChange(diagnosticGeneration);
      return supersededCommand();
    }
    return this.runStop((localDone) => this.logoutInitialized(localDone));
  }

  private async logoutInitialized(
    localDone: (result: CommandResult) => void,
  ): Promise<CommandResult> {
    if (!this.persisted.auth && this.snapshot.logoutOutcome && this.logoutLocalCleanupPending)
      return this.retryLocalLogoutCleanup();
    if (!this.persisted.auth && this.snapshot.logoutOutcome) {
      if (this.security.protectionRequested || this.safetyStatus.trafficBlocked)
        return { ok: false, commandError: this.snapshot.error ?? "traffic_guard_failed" };
      this.stopCarriedOut();
      return { ok: true };
    }
    const operation = this.startOperation();
    this.cancelAccountRefreshes();
    this.credentialsAllowed = false;
    const accountSignal = this.accountAbort.signal;
    const logoutSequence = ++this.logoutSequence;
    const token = this.persisted.auth?.accessToken;
    let unreadStartupCleanup = !this.startupSecondaryStorageLoaded;
    const logoutAccount =
      token && this.persisted.profile ? { token, userId: this.persisted.profile.userId } : null;
    if (unreadStartupCleanup) {
      try {
        await this.withStateMutation(async () => {
          this.assertCurrent(operation.id);
          const transient = await boundedRead(this.dependencies.storage.readTransient());
          this.assertCurrent(operation.id);
          if (transient.cleanupUncertain) await this.recordCleanupUncertainty();
          await this.cleanup.initialize();
          this.assertCurrent(operation.id);
          const owner = this.persisted.profile?.userId;
          const sessions = [
            ...(transient.proxySession ? [transient.proxySession] : []),
            ...transient.retiredSessions.map((session) => ({
              id: session.sessionId,
              expiresAt: session.expiresAt,
            })),
          ];
          for (const session of sessions) {
            if (!token || !owner) throw new LocalError("storage_unavailable");
            await this.cleanup.add(owner, session);
            this.assertCurrent(operation.id);
            this.rememberRemoteSession(token, session, 0, owner);
          }
          this.restoreCleanupForAccount();
          unreadStartupCleanup = false;
        });
      } catch {
        // Explicit logout still removes local credentials, while reporting unknown cleanup.
      }
      if (!this.isCurrent(operation.id)) return supersededCommand();
    }
    // A superseded authentication may already hold an issued token which no
    // account published. From here on, this logout owns its revocation.
    const abandonedTokens = [...new Set(this.unpublishedAuthentications.values())].filter(
      (abandoned) => abandoned !== token,
    );
    this.unpublishedAuthentications.clear();
    this.lapseHistoricalCleanup();
    const creationCutoff = this.creationSequence;
    if (token)
      this.activeRemoteCleanups.set(token, (this.activeRemoteCleanups.get(token) ?? 0) + 1);
    const creations = [...this.proxyCreations].filter((creation) => creation.token === token);
    if (token) {
      if (this.activeSession) this.rememberRemoteSession(token, this.activeSession, 0);
      for (const session of this.retiredSessions)
        this.rememberRemoteSession(
          token,
          { id: session.sessionId, expiresAt: session.expiresAt },
          0,
        );
      const knownMarker =
        this.creationMarkerOwner > 0 &&
        [...(this.remoteSessions.get(token)?.values() ?? [])].some(
          (session) => session.sequence === this.creationMarkerOwner,
        );
      // A creation marker which a refusal keeps standing after its session has expired
      // has nothing left to report: the historical marker ended with that session.
      if (
        this.security.proxyCreationUncertain &&
        this.historicalCleanupUncertain &&
        creations.length === 0 &&
        !knownMarker
      )
        this.uncertainCreationTokens.add(token);
      if (this.historicalCleanupUncertain || unreadStartupCleanup)
        this.uncertainCreationTokens.add(token);
    }
    const logoutOutcome: LogoutOutcome = { apiSession: "pending", proxySessions: "pending" };
    this.credentialsAllowed = false;
    this.activeSession = null;
    this.persisted = { ...EMPTY_PERSISTED_STATE };
    this.logoutLocalCleanupPending = true;
    this.publish({ status: "disconnecting", protected: false, error: null, logoutOutcome });
    let releaseError: unknown = null;
    const cleanupState = { preserveUnknown: false };
    await this.withStateMutation(async () => {
      this.assertCurrent(operation.id);
      let cleanupDurable = !unreadStartupCleanup;
      if (unreadStartupCleanup) {
        this.raiseHistoricalCleanup();
        this.security = { ...this.security, proxyCleanupUncertain: true };
        try {
          // Unknown legacy credentials may be erased by the explicit local stop below.
          // Record their unresolved remote cleanup before removing the only local copy.
          await this.writeSecurity();
          cleanupDurable = true;
          // That durable unknown replaces a ledger record nobody can read, which would
          // otherwise refuse every later startup.
          await this.cleanup.resetInvalid().catch(() => undefined);
        } catch (error) {
          releaseError = error;
        }
        this.assertCurrent(operation.id);
      }
      cleanupState.preserveUnknown = !cleanupDurable;
      if (!cleanupDurable) this.logoutUnmigratedAccount = logoutAccount;
      try {
        const refused = await this.releaseProtection(operation.id, cleanupDurable);
        releaseError ??= refused;
      } catch (error) {
        releaseError ??= error;
      }
      if (cleanupDurable) await this.clearLocalLogout(operation.id, logoutOutcome);
      if (!releaseError) this.stopCarriedOut();
      // The account is gone, not all of its protection: closing it again goes on from there.
      else this.logoutLocalCleanupPending = true;
    }).catch((error: unknown) => {
      releaseError = error;
    });
    if (releaseError && this.isCurrent(operation.id) && !cleanupState.preserveUnknown)
      await this.enterFailure(releaseError, operation.id, false);
    else if (releaseError && this.isCurrent(operation.id)) {
      await this.inspectSafety();
      this.publish({
        status: "error",
        protected: false,
        error: this.snapshot.profile ? mapError(releaseError) : "storage_unavailable",
      });
    }
    localDone(releaseError ? failedCommand(releaseError) : { ok: true });
    // A pending POST must be allowed to return its ID before this token is
    // invalidated. These bounded waits never hold the state mutation lock.
    const timeoutMs = this.dependencies.remoteCleanupTimeoutMs ?? API_TIMEOUT_MS;
    const settled = await beforeDeadline(
      Promise.all(creations.map((creation) => creation.settled)),
      timeoutMs,
    );
    let proxySessions: RemoteResult =
      settled.completed &&
      !unreadStartupCleanup &&
      !this.historicalCleanupUncertain &&
      creations.every((creation) => creation.outcome !== "uncertain") &&
      (!token || !this.uncertainCreationTokens.has(token))
        ? "confirmed"
        : "unconfirmed";
    if (token) {
      const known = [...(this.remoteSessions.get(token) ?? [])]
        .filter(([, session]) => session.sequence <= creationCutoff)
        .map(([id]) => id);
      const revoked = await beforeDeadline(
        Promise.all(known.map((id) => this.revokeRemoteSession(token, id))),
        timeoutMs,
      );
      if (!revoked.completed || revoked.value.some((result) => result !== "confirmed"))
        proxySessions = "unconfirmed";
    }
    // Settled creations of this token have left proxyCreations: any remaining
    // POST, such as one an earlier logout timed out on, may still return an ID.
    if (this.cleanup.hasOutstanding() || this.proxyCreations.size > 0)
      proxySessions = "unconfirmed";
    this.publishLogoutOutcome(logoutSequence, accountSignal, { proxySessions });
    // Tokens abandoned until now are reported too: this logout awaits those
    // still being revoked, and retries those whose revocation failed.
    const unconfirmedTokens = [...this.unconfirmedApiTokens];
    this.unconfirmedApiTokens.clear();
    const apiTokens = new Set([
      ...(token ? [token] : []),
      ...abandonedTokens,
      ...unconfirmedTokens,
    ]);
    const apiResults = await Promise.all([
      ...[...apiTokens].map((apiToken) => this.revokeApiSession(apiToken)),
      ...this.abandonedApiRevocations,
    ]);
    // A token abandoned meanwhile cannot be confirmed revoked either.
    const apiSession: RemoteResult =
      apiResults.every((result) => result === "confirmed") && this.unconfirmedApiTokens.size === 0
        ? "confirmed"
        : "unconfirmed";
    this.publishLogoutOutcome(logoutSequence, accountSignal, { apiSession });
    if (!accountSignal.aborted && logoutSequence === this.logoutSequence) {
      // The command still waits for the lock, which a check of what it released may hold.
      const settled = hurryNativeReads();
      await this.withStateMutation(async () => {
        if (accountSignal.aborted || logoutSequence !== this.logoutSequence) return;
        // Known failed revocations remain in the ledger. Only missing IDs or
        // unresolved creations require the separate durable unknown marker.
        this.historicalCleanupUncertain ||=
          unreadStartupCleanup ||
          creations.some((creation) => creation.outcome === "uncertain") ||
          (!!token && this.uncertainCreationTokens.has(token));
        // Whatever raised it was dated then: only a marker left without a date gets one.
        if (this.historicalCleanupUncertain)
          this.historicalCleanupUntil ??= this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS;
        this.security = { ...this.security, proxyCleanupUncertain: this.cleanupUncertain() };
        await this.writeSecurity();
      })
        .catch(() => undefined)
        .finally(settled);
    }
    if (token) {
      this.activeRemoteCleanups.set(token, (this.activeRemoteCleanups.get(token) ?? 1) - 1);
      this.cleanupRequestedTokens.add(token);
      this.forgetCompletedToken(token);
    }
    if (accountSignal.aborted || logoutSequence !== this.logoutSequence) return supersededCommand();
    return releaseError ? failedCommand(releaseError) : { ok: true };
  }

  /** Caller holds stateMutation; a missing in-memory token never confirms durable removal. */
  private async clearLocalLogout(id: number, logoutOutcome: LogoutOutcome): Promise<void> {
    this.assertCurrent(id);
    try {
      await this.dependencies.storage.clearPersisted();
    } catch {
      throw new LocalError("storage_unavailable");
    }
    this.assertCurrent(id);
    this.logoutLocalCleanupPending = false;
    this.logoutUnmigratedAccount = null;
    this.snapshot = { ...EMPTY_SNAPSHOT, logoutOutcome };
    this.emit();
  }

  private async retryLocalLogoutCleanup(): Promise<CommandResult> {
    const outcome = this.snapshot.logoutOutcome;
    if (!outcome) return failedCommand(new LocalError("storage_unavailable"));
    const operation = this.startOperation();
    const generation = this.accountGeneration;
    this.cancelAccountRefreshes();
    let failure: unknown = null;
    const cleanupState = { preserveUnknown: false };
    await this.withStateMutation(async () => {
      this.assertCurrent(operation.id);
      try {
        const cleanupDurable = await this.prepareCleanupBeforeStop(operation.id);
        cleanupState.preserveUnknown = !cleanupDurable;
        failure = await this.releaseProtection(operation.id, cleanupDurable);
        if (!cleanupDurable) throw new LocalError("storage_unavailable");
      } catch (error) {
        failure = error;
      }
      if (!cleanupState.preserveUnknown) await this.clearLocalLogout(operation.id, outcome);
      if (!failure) this.stopCarriedOut();
      else this.logoutLocalCleanupPending = true;
    }).catch((error: unknown) => {
      failure = error;
    });
    if (!this.isCurrent(operation.id)) return supersededCommand();
    if (failure && !cleanupState.preserveUnknown)
      await this.enterFailure(failure, operation.id, false);
    if (generation !== this.accountGeneration) return supersededCommand();
    return failure ? failedCommand(failure) : { ok: true };
  }

  /** Bounded API logout; an unsent or unanswered revocation is never confirmed. */
  private async revokeApiSession(token: string): Promise<RemoteResult> {
    // An authenticator may reuse a token. Never invalidate a newer login
    // which is committing or currently using exactly this credential.
    if (this.isApiTokenInUse(token)) return "unconfirmed";
    const result = await beforeDeadline(
      this.dependencies.api.logout(token).then(
        () => "confirmed" as const,
        () => "unconfirmed" as const,
      ),
      this.dependencies.remoteCleanupTimeoutMs ?? API_TIMEOUT_MS,
    );
    return result.completed ? result.value : "unconfirmed";
  }

  private isApiTokenInUse(token: string): boolean {
    return (
      this.persisted.auth?.accessToken === token ||
      [...this.unpublishedAuthentications.values()].includes(token)
    );
  }

  /** Revokes a token no account owns without delaying its command; logout reports it. */
  private abandonApiSession(token: string): void {
    const revocation = this.revokeApiSession(token);
    const settle = (result: RemoteResult) => {
      this.abandonedApiRevocations.delete(revocation);
      // A reused token is revoked by its new owner.
      if (result === "confirmed" || this.isApiTokenInUse(token)) return;
      this.unconfirmedApiTokens.add(token);
      // A logout outcome already shown cannot have confirmed this token.
      const outcome = this.snapshot.logoutOutcome;
      if (outcome?.apiSession === "confirmed" && !this.persisted.auth)
        this.publish({ logoutOutcome: { ...outcome, apiSession: "unconfirmed" } });
    };
    this.abandonedApiRevocations.add(revocation);
    void revocation.then(settle, () => settle("unconfirmed"));
  }

  private publishLogoutOutcome(
    sequence: number,
    accountSignal: AbortSignal,
    result: Partial<LogoutOutcome>,
  ): void {
    if (sequence !== this.logoutSequence || accountSignal.aborted || this.persisted.auth) return;
    this.publish({
      logoutOutcome: {
        apiSession: "pending",
        proxySessions: "pending",
        ...this.snapshot.logoutOutcome,
        ...result,
      },
    });
  }

  async updateSecurityPreferences(
    killSwitchEnabled: boolean,
    webRtcProtectionEnabled: boolean,
    observer = this.captureConnectionObserver(),
    // Taken when the command arrives: only later preferences replace these.
    revision = ++this.preferencesRevision,
  ): Promise<CommandResult> {
    const command = this.commandRevision;
    await this.initialize(observer);
    const overtaken = this.outcomePending() && (await this.overtakenAfterOutcomes(command));
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    // A connection which waits for its turn has not recorded yet that protection is
    // requested: no one would make it again in its place.
    const connecting =
      this.connectionAttempt === this.operationId && !this.security.protectionRequested;
    if (overtaken || connecting)
      return this.leaveSecurityPreferences(killSwitchEnabled, webRtcProtectionEnabled, revision);
    const operation = this.startOperation(observer);
    if (this.startupGuardFailure) {
      // A refused startup guard owns a durable, still usable session. Persist
      // preferences and retry restoration instead of entering terminal cleanup.
      try {
        await this.withStateMutation(async () => {
          if (revision !== this.preferencesRevision) this.assertCurrent(operation.id);
          await this.writeSecurityPreferences(killSwitchEnabled, webRtcProtectionEnabled);
          this.assertCurrent(operation.id);
        });
        this.assertCurrent(operation.id);
        // A restoration which another event started during that write is never dropped:
        // two at once tear each other down. It ends first.
        const racing = this.initialization;
        if (racing) {
          await racing.catch(() => undefined);
          // It repaired the guard, possibly under the previous preferences: apply these
          // to its outcome like any other preference change.
          if (!this.startupGuardRefused() && command !== this.commandRevision)
            return await this.leaveSecurityPreferences(
              killSwitchEnabled,
              webRtcProtectionEnabled,
              revision,
            );
          if (!this.startupGuardRefused())
            return await this.updateSecurityPreferences(
              killSwitchEnabled,
              webRtcProtectionEnabled,
              observer,
              revision,
            );
        }
        // Only a settled restoration is replaced by the retry.
        if (this.initialization === racing) this.initialization = null;
        await this.initialize(observer);
        return this.startupRecoveryResult();
      } catch (error) {
        if (!this.isCurrent(operation.id)) return supersededCommand();
        this.publish({ protected: false, error: mapError(error) });
        return failedCommand(error);
      }
    }
    const lost: { failure: { error: unknown; operationId: number } | null } = { failure: null };
    try {
      await this.withStateMutation(async () => {
        if (revision !== this.preferencesRevision) this.assertCurrent(operation.id);
        // Commit before applying: a restart must retry the requested preference.
        await this.writeSecurityPreferences(killSwitchEnabled, webRtcProtectionEnabled);
        if (!this.isCurrent(operation.id)) lost.failure = await this.guardRetainedSession();
        this.assertCurrent(operation.id);
        if (this.security.protectionRequested) {
          await this.blockSafety(killSwitchEnabled);
          this.assertCurrent(operation.id);
          if (
            this.activeSession?.id === this.authorizedSessionId &&
            !this.isProxyExpired(this.activeSession) &&
            (await this.dependencies.proxy.isActiveConfiguration(this.activeSession))
          ) {
            this.assertCurrent(operation.id);
            if (!this.exclusionsInterrupted()) {
              await this.authorizeSession(this.activeSession, operation.id);
              await this.scheduleRetainedSession(this.activeSession, operation.id);
            }
          } else {
            this.activeSession = null;
            this.credentialsAllowed = false;
            if (!this.requiresBlockingGuard()) await this.dependencies.proxy.clear();
          }
        } else {
          if (this.exclusions.pending || this.exclusions.getState().error)
            await this.blockSafety(true);
          else {
            await this.dependencies.safety.setWebRtc(false);
            await this.dependencies.safety.release();
          }
        }
        this.assertCurrent(operation.id);
        await this.inspectSafety();
        this.assertCurrent(operation.id);
        // A TLS refusal received after authorization still forbids protection.
        if (this.activeSession) this.assertNoProxyRefusal(this.activeSession);
        this.publish({
          status: this.activeSession
            ? "connected"
            : this.persisted.auth
              ? "disconnected"
              : "logged_out",
          protected: !!this.activeSession,
          error: null,
        });
        // A setting which protection no longer needs is as good as given back.
        await this.resumeAfterHold(operation.id);
      });
      this.assertCurrent(operation.id);
      if (this.reconnectionDue() && this.hasValidApiSession())
        // The reconnection stays bound to the history this command started in.
        return await this.connectInitialized(this.security.selectedLocationId, false, observer);
      return { ok: true };
    } catch (error) {
      if (!this.isCurrent(operation.id)) {
        if (lost.failure) await this.enterFailure(lost.failure.error, lost.failure.operationId);
        return supersededCommand();
      }
      await this.enterFailure(error, operation.id);
      return failedCommand(error);
    }
  }

  /**
   * Preferences which a newer command overtook: they are stored, and applied to whatever
   * stands of the session or of the guard, without superseding that command.
   */
  private async leaveSecurityPreferences(
    killSwitchEnabled: boolean,
    webRtcProtectionEnabled: boolean,
    revision: number,
  ): Promise<CommandResult> {
    try {
      const lost = await this.withStateMutation(async () => {
        if (revision !== this.preferencesRevision) return null;
        await this.writeSecurityPreferences(killSwitchEnabled, webRtcProtectionEnabled);
        // The guard which that command closed, or found closed, has the previous ones. A
        // stop releases it, and waits for nothing here.
        if (!this.activeSession && this.security.protectionRequested && !this.outcomePending())
          return this.guardWithoutSession();
        return this.guardRetainedSession();
      });
      if (lost) await this.enterFailure(lost.error, lost.operationId);
      return supersededCommand();
    } catch (error) {
      return failedCommand(error);
    }
  }

  /** Caller holds stateMutation. */
  private async guardWithoutSession(): Promise<{ error: unknown; operationId: number } | null> {
    const operationId = this.operationId;
    try {
      await this.blockSafety(this.security.killSwitchEnabled);
      return null;
    } catch (error) {
      return this.isCurrent(operationId) ? { error, operationId } : null;
    } finally {
      await this.inspectSafety();
      this.publish({});
    }
  }

  /**
   * Caller holds stateMutation. The command which superseded new preferences finds them
   * stored, and closes a guard of its own with them. One which relies on the session in
   * place, a renewal for instance, does not: the guard of that session follows them here.
   */
  private async guardRetainedSession(): Promise<{ error: unknown; operationId: number } | null> {
    const operationId = this.operationId;
    const session = this.activeSession;
    this.publish({});
    if (
      !session ||
      !this.security.protectionRequested ||
      !this.isRetainedSession(session) ||
      this.exclusionsInterrupted()
    )
      return null;
    try {
      await this.blockSafety(this.security.killSwitchEnabled);
      await persistently(() => this.authorizeSession(session, operationId));
      return null;
    } catch (error) {
      return this.isCurrent(operationId) ? { error, operationId } : null;
    } finally {
      await this.inspectSafety();
      this.publish({});
    }
  }

  /** The missing permission alone suspended the retries: they resume once it is back. */
  private liftPermissionSuspension(): boolean {
    if (!this.security.retrySuspended || !isPermissionError(this.security.suspensionCause))
      return false;
    this.failureSuspendedRetries = false;
    this.security = withSuspensionCause(
      { ...this.security, retrySuspended: this.retriesSuspended() },
      null,
    );
    return true;
  }

  /** Read through a method: a restoration awaited meanwhile may have repaired it. */
  private startupGuardRefused(): boolean {
    return this.startupGuardFailure !== null;
  }

  private monotonicNow(): number {
    return this.dependencies.monotonicNow?.() ?? performance.now();
  }

  /** Never start a server delay over after a storage or catalog operation. */
  private serverDelayRemaining(error: unknown): number {
    if (!(error instanceof ApiError) || !error.retryAfterSeconds) return 0;
    const deadline = this.creationDelay.get(error);
    return deadline === undefined
      ? error.retryAfterSeconds * 1_000
      : Math.max(0, Math.ceil(deadline - this.monotonicNow()));
  }

  /** Keep the longer of an outstanding delay and a new one, using one clock origin. */
  private serverRetryDeadline(delayMs: number): number | null {
    const now = this.dependencies.now();
    const duration = Math.max(delayMs, this.retryAllowedAt() - now);
    if (duration <= 0) {
      this.retryClock = null;
      return null;
    }
    const deadline = now + duration;
    this.retryClock = { deadline, duration, monotonicDeadline: this.monotonicNow() + duration };
    return deadline;
  }

  private retryAllowedAt(): number {
    const deadline = this.security.retryNotBefore;
    if (!deadline) return 0;
    const clock = this.retryClock;
    if (clock?.deadline !== deadline) return deadline;
    const remaining = Math.ceil(clock.monotonicDeadline - this.monotonicNow());
    return remaining > 0 ? this.dependencies.now() + remaining : 0;
  }

  private reconnectDueAt(): number | null {
    const { nextRetryAt } = this.security;
    if (!nextRetryAt) return nextRetryAt;
    const clock = this.serverClockOf(nextRetryAt);
    if (!clock) return Math.max(this.localRetryDeadline(nextRetryAt), this.retryAllowedAt());
    const remaining =
      clock.monotonicDeadline + (nextRetryAt - clock.deadline) - this.monotonicNow();
    return this.dependencies.now() + Math.ceil(remaining);
  }

  /**
   * A longer backoff issued with a refusal of the server shares the origin of its delay.
   * A separate unanswered-creation deadline keeps its own date.
   */
  private serverClockOf(nextRetryAt: number) {
    const clock = this.retryClock;
    return clock?.deadline === this.security.retryNotBefore &&
      nextRetryAt !== this.security.proxyCreationUncertainUntil &&
      (nextRetryAt === clock.reconnectDeadline || nextRetryAt === clock.deadline)
      ? clock
      : null;
  }

  private localRetryDeadline(nextRetryAt: number): number {
    const shared = nextRetryAt === this.security.proxyCreationUncertainUntil;
    return this.localDeadline(shared ? "creation" : "retry", nextRetryAt);
  }

  /** The delay which ends at that time, measured from the first call which names it. */
  private localDelay(
    kind: "retry" | "creation",
    deadline: number,
    duration = Math.max(1, deadline - this.dependencies.now()),
  ): LocalDelay {
    const noted = this.localDelays[kind];
    if (noted?.deadline === deadline) return noted;
    const remaining = deadline - this.dependencies.now();
    return (this.localDelays[kind] = {
      deadline,
      duration,
      monotonicDeadline: this.monotonicNow() + remaining,
    });
  }

  /** Whichever clock ends it first: one of them may not count a sleep, the other be set back. */
  private localDeadline(kind: "retry" | "creation", deadline: number): number {
    const remaining = this.localDelay(kind, deadline).monotonicDeadline - this.monotonicNow();
    const due = this.dependencies.now() + Math.ceil(remaining);
    return deadline - due > CLOCK_TOLERANCE_MS ? due : deadline;
  }

  /**
   * A clock set back since would postpone the local deadlines by as much. What they end
   * is a delay: they go back with the clock, though never before a delay which the server
   * imposed. Storage follows the next write.
   */
  private followClock(): boolean {
    const { nextRetryAt, proxyCreationUncertainUntil: until } = this.security;
    const followed = { ...this.security };
    if (until) followed.proxyCreationUncertainUntil = this.localDeadline("creation", until);
    if (nextRetryAt && !this.serverClockOf(nextRetryAt)) {
      const due = this.localRetryDeadline(nextRetryAt);
      if (due < nextRetryAt)
        followed.nextRetryAt = Math.min(nextRetryAt, Math.max(due, this.retryAllowedAt()));
    }
    if (followed.nextRetryAt === nextRetryAt && followed.proxyCreationUncertainUntil === until)
      return false;
    this.security = followed;
    return true;
  }

  /**
   * The server ends a session after the time which passes. A clock set back since would
   * postpone its dates here by as much: they go back with it. Returns whether they did.
   */
  private followSessionClock(session: ProxySession): boolean {
    const noted = this.sessionClocks.get(session);
    const current = { wall: this.dependencies.now(), monotonic: this.monotonicNow() };
    const back = noted
      ? Math.round(current.monotonic - noted.monotonic - (current.wall - noted.wall))
      : 0;
    if (noted && back <= CLOCK_TOLERANCE_MS) return false;
    this.sessionClocks.set(session, current);
    if (!noted) return false;
    setClockLag(session, (session.clockLagMs ?? 0) + back);
    return true;
  }

  /**
   * The server has just given its time, by which it ends the session in use: whatever this
   * clock did before this worker is known at last. It only brings that end closer: a date
   * which is wrong must not have a session which is over taken for a protection.
   */
  private followServerClock(session: ProxySession, lag: number): void {
    if (lag - (session.clockLagMs ?? 0) <= CLOCK_TOLERANCE_MS) return;
    setClockLag(session, lag);
    this.sessionClocks.set(session, {
      wall: this.dependencies.now(),
      monotonic: this.monotonicNow(),
    });
  }

  /** Its alarms, and the record which the next worker reads, follow the dates of a session. */
  private rescheduleSession(session: ProxySession): Promise<void> {
    const id = this.operationId;
    return this.withStateMutation(async () => {
      if (!this.isCurrent(id) || this.activeSession !== session) return;
      const transient = await fromStorage(boundedRead(this.dependencies.storage.readTransient()));
      this.assertCurrent(id);
      if (transient.proxySession?.id === session.id)
        await this.writeTransient({ ...transient, proxySession: session });
      this.assertCurrent(id);
      await this.scheduleRetainedSession(session, id);
    });
  }

  /** A settings or permissions change can supersede an attempt whose alarm
   * already fired. Only a future deadline still owns that reconnection. */
  private reconnectionDue(tolerance = 0): boolean {
    return (
      this.security.protectionRequested &&
      !this.activeSession &&
      !this.startupStopRequests &&
      !this.localStops.size &&
      (this.reconnectDueAt() ?? 0) <= this.dependencies.now() + tolerance &&
      !this.retriesSuspended() &&
      !this.security.retrySuspended
    );
  }

  /**
   * Caller holds stateMutation. Preferences which could not be stored are neither in
   * force nor published: the next worker would read the previous ones.
   */
  private async writeSecurityPreferences(
    killSwitchEnabled: boolean,
    webRtcProtectionEnabled: boolean,
  ): Promise<void> {
    const previous = this.security;
    const changed = { ...previous, killSwitchEnabled, webRtcProtectionEnabled };
    this.security = changed;
    try {
      await this.writeSecurity();
    } catch (error) {
      if (this.security === changed) this.security = previous;
      throw error;
    }
  }

  async retryConnection(
    automatic = false,
    observer = this.captureConnectionObserver(),
  ): Promise<CommandResult> {
    if (!automatic) {
      this.connectionIntentRevision += 1;
      this.commandRevision += 1;
      this.withdrawStop();
    }
    const command = this.commandRevision;
    await this.initialize(observer);
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    if (this.startupGuardFailure) {
      if (!automatic) this.readRefusedAccount();
      return { ok: false, commandError: this.startupGuardFailure };
    }
    if (!automatic && this.expiryRelief) {
      // The reconnection which an expiry has just begun would supersede this click.
      const intent = this.connectionIntentRevision;
      await this.expiryRelief.catch(() => undefined);
      if (intent !== this.connectionIntentRevision) return supersededCommand();
      if (this.canUseCredentials() && this.activeSession?.id === this.authorizedSessionId)
        return { ok: true };
    }
    if (!this.security.protectionRequested)
      return automatic ? { ok: true } : this.retryWithoutConnection();
    if (automatic && this.security.capacityBlockedLocationId)
      return { ok: false, commandError: "server_full" };
    if (!automatic) await this.clearCapacityBlock();
    // A connection or a location asked for meanwhile, during a start-up for instance, would
    // be superseded by this older command.
    if (!automatic && command !== this.commandRevision) return supersededCommand();
    if (!this.hasValidApiSession()) {
      if (!automatic) this.hastenAccount();
      const rotation = this.retryPendingRotation();
      if (rotation === null) {
        await this.clearInvalidAccount("unauthorized");
        return { ok: false, commandError: "unauthorized" };
      }
      const operation = this.operationId;
      const intent = this.connectionIntentRevision;
      const account = this.accountAbort.signal;
      await beforeDeadline(rotation, API_TIMEOUT_MS);
      const current = this.isCurrent(operation) && this.connectionIntentRevision === intent;
      if (automatic) {
        const stillDue = () =>
          !account.aborted &&
          !this.accountRefusalPending() &&
          !(this.statusOperation === this.operationId && this.snapshot.status === "connecting") &&
          this.security.nextRetryAt !== null &&
          this.reconnectionDue();
        if (!stillDue()) return supersededCommand();
        if (!current || !this.hasValidApiSession()) return this.rearmRotationRetry(stillDue);
      } else {
        // A manual retry after a scheduling failure may itself finish the conversion.
        // The same click can then reconnect, unless a newer command superseded it.
        if (!current || account.aborted || this.startupStopRequests || this.localStops.size)
          return supersededCommand();
        if (!this.hasValidApiSession()) return { ok: false, commandError: "network_error" };
      }
    }
    const resumed = await this.resumeSiteExclusions(!automatic);
    if (resumed) return resumed;
    if (this.retryAllowedAt() > this.dependencies.now()) {
      if (this.security.proxyCreationUncertain) {
        this.publish({ error: "rate_limited" });
        return { ok: false, commandError: "rate_limited" };
      }
      await this.withStateMutation(async () => {
        this.settingHeld = null;
        this.security = withSuspensionCause({ ...this.security, retrySuspended: false }, null);
        if (!automatic) delete this.security.heldSince;
        await this.deferToServerDelay();
        this.publish({ error: "rate_limited" });
      });
      return { ok: false, commandError: "rate_limited" };
    }
    if (
      this.activeSession?.id === this.authorizedSessionId &&
      !this.isProxyExpired(this.activeSession)
    )
      return this.refreshProxySession(!automatic, observer);
    return await this.connectInitialized(this.security.selectedLocationId, !automatic, observer);
  }

  /**
   * Nothing is requested: what may still block, or not be known to, is the guard of an
   * interrupted change of the excluded sites, or the end of a stop which was not confirmed.
   */
  private async retryWithoutConnection(): Promise<CommandResult> {
    const interrupted = this.exclusionsInterrupted();
    if (!interrupted && this.snapshot.blockingScope !== "unverified") return { ok: true };
    const operation = this.operationId;
    const result = await fromStorage(this.retrySiteExclusions()).then(
      (): CommandResult => ({ ok: true }),
      failedCommand,
    );
    if (!this.isCurrent(operation)) return supersededCommand();
    // Storage is named for as long as it refuses. The list tells what else stops it.
    if (interrupted)
      this.publish({
        error: result.commandError === "storage_unavailable" ? result.commandError : null,
      });
    return result;
  }

  /**
   * No session can be used before an interrupted change of the excluded sites is finished:
   * one created first would only be given back. The session which that change suspended is
   * authorized again with it. Null when there is a connection to make.
   */
  private async resumeSiteExclusions(manual = false): Promise<CommandResult | null> {
    const interrupted = () => this.exclusions.pending || this.exclusions.getState().error;
    if (!interrupted()) return null;
    if (manual) delete this.security.limitedRetries;
    const operation = this.operationId;
    const intent = this.connectionIntentRevision;
    const current = () => this.isCurrent(operation) && intent === this.connectionIntentRevision;
    try {
      const lost = await fromStorage(
        this.withStateMutation(() =>
          current() && interrupted() ? this.applySiteExclusions(false) : null,
        ),
      );
      if (lost) throw lost.error;
    } catch (error) {
      if (!current()) {
        // What took over may make no connection. A stop, or a finished change, leaves
        // nothing to try again.
        await this.withStateMutation(async () => {
          if (interrupted() && isLocalFault(error))
            await this.scheduleRestoration(this.reconnectDueAt());
        });
        return supersededCommand();
      }
      // The connection ended when that change was interrupted. The retries made since then
      // are among those which this failure may still make.
      if (this.security.limitedRetries) delete this.security.connectedSince;
      await this.enterFailure(error, operation);
      return failedCommand(error);
    }
    if (!current()) return supersededCommand();
    return this.snapshot.protected ? { ok: true } : null;
  }

  /**
   * Caller holds stateMutation. A delay which the server imposed defers the connection
   * asked for: its date, its reason and its alarm go together. An earlier creation still
   * unanswered defers it too, or suspends it when nothing dates the end of its marker.
   */
  private async deferToServerDelay(): Promise<void> {
    const { proxyCreationUncertain, proxyCreationUncertainUntil: until } = this.security;
    const nextRetryAt =
      proxyCreationUncertain && until === undefined
        ? null
        : Math.max(
            this.security.retryNotBefore ?? 0,
            until === undefined ? 0 : this.creationRetryAt(until),
          );
    this.security = { ...this.security, nextRetryAt };
    if (nextRetryAt !== null) this.security.retryCause = "rate_limited";
    await persistently(async () => {
      await this.writeSecurity();
      const due = this.reconnectDueAt();
      if (due) await this.dependencies.alarms.scheduleReconnect(due);
    });
  }

  /** The alarms of a session replace the previous ones. */
  private scheduleSession(...args: Parameters<AlarmService["scheduleSession"]>): Promise<void> {
    return persistently(() => this.dependencies.alarms.scheduleSession(...args));
  }

  /** A pending conversion consumed the one-shot alarm. Publish a new deadline
   * only after both the durable write and the browser's confirmation succeeded. */
  private rearmRotationRetry(stillDue: () => boolean): Promise<CommandResult> {
    return this.withStateMutation(async () => {
      if (!stillDue()) return supersededCommand();
      const nextRetryAt = this.dependencies.now() + REFRESH_RETRY_MS;
      this.security = { ...this.security, nextRetryAt };
      const arm = async () => {
        await this.writeSecurity();
        await this.dependencies.alarms.scheduleReconnect(nextRetryAt);
      };
      try {
        // Both operations replace the same record or named alarm. A second
        // attempt repairs a transient refusal without creating another retry.
        await arm().catch(arm);
      } catch (error) {
        this.failureSuspendedRetries = true;
        this.security = { ...this.security, nextRetryAt: null, retrySuspended: true };
        delete this.security.retryCause;
        await Promise.allSettled([this.writeSecurity(), this.dependencies.alarms.clearReconnect()]);
        const refusal = schedulingFailure(error);
        this.unrecordedFailure = refusal;
        this.publish({ status: "error", error: refusal, retryAfterSeconds: null });
        return { ok: false, commandError: refusal };
      }
      this.publish({});
      return { ok: false, commandError: "network_error" };
    });
  }

  async handlePrivacyChange(): Promise<void> {
    await this.initializeAfterChange();
    if (!this.startupSecondaryStorageLoaded) return;
    if (this.startupGuardFailure) return;
    const id = this.operationId;
    const inspection: { failure: Error | null } = { failure: null };
    await this.withStateMutation(async () => {
      this.assertCurrent(id);
      await this.inspectSafety();
      this.assertCurrent(id);
      const guardRequired =
        this.security.protectionRequested ||
        this.exclusions.pending ||
        this.exclusions.getState().error;
      const webRtcRequired = this.requiresWebRtc();
      if (webRtcRequired && !this.safetyStatus.webRtcProtected) {
        // A temporary blocked route needs RTC confinement even when the user's
        // optional setting for an authorized session is disabled.
        await this.dependencies.safety.setWebRtc(true).catch(() => undefined);
        this.assertCurrent(id);
        await this.inspectSafety();
        this.assertCurrent(id);
      }
      if (guardRequired) {
        try {
          assertGuarded(this.safetyStatus, webRtcRequired);
        } catch (error) {
          inspection.failure = await this.clearestFailure(asError(error));
          this.assertCurrent(id);
        }
      }
      if (!inspection.failure) this.privacyFailure = null;
      if (inspection.failure)
        this.publish({ protected: false, error: mapError(inspection.failure) });
      // The setting is ours again.
      else if (this.snapshot.error === "webrtc_control_unavailable") {
        const error = await this.stillHeld();
        this.assertCurrent(id);
        this.publish({ error });
      } else this.publish({});
      if (!inspection.failure) await this.resumeAfterHold(id);
    });
    if (!this.isCurrent(id) || !this.security.protectionRequested) return;
    if (!inspection.failure) return;
    const code = mapError(inspection.failure);
    // Recording a failure closes the guard again, which writes the settings. Firefox reports
    // each write of the extension which holds a setting, even one which changes nothing: the
    // failure which already stands would be recorded again for its own events, without end.
    if (
      this.privacyFailure?.operation === id &&
      this.privacyFailure.code === code &&
      !this.credentialsAllowed &&
      this.standingFailure() !== null
    )
      return;
    const recording = this.enterFailure(inspection.failure, id);
    // Its own operation, which it starts at once: anything tried later has another one.
    this.privacyFailure = { operation: this.operationId, code };
    await recording;
  }

  async resendVerification(): Promise<CommandResult> {
    const generation = this.accountGeneration;
    await this.initialize();
    if (generation !== this.accountGeneration) return supersededCommand();
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    const operation = { id: this.operationId, signal: this.accountAbort.signal };
    try {
      await this.dependencies.api.resendVerification(this.requireToken(), operation.signal);
      if (generation !== this.accountGeneration) return supersededCommand();
      this.assertCurrent(operation.id);
      assertNotAborted(operation.signal);
      this.publish({
        status: this.snapshot.status,
        error: this.connectionErrorToKeep(),
        retryAfterSeconds: null,
      });
      return { ok: true };
    } catch (error) {
      if (!this.isCurrent(operation.id) || operation.signal.aborted) return supersededCommand();
      await this.handleOperationError(error, this.snapshot.protected);
      return failedCommand(error);
    }
  }

  async refreshAccount(): Promise<CommandResult> {
    const observer = this.captureConnectionObserver();
    const trace = this.captureConnectionTrace(this.operationId, observer);
    await this.initialize(observer);
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    const pending = this.pendingProfile;
    if (pending && !this.persisted.profile) {
      const remaining = pending.retryAt - this.monotonicNow();
      if (remaining > 0)
        return {
          ok: false,
          commandError: pending.reason,
          commandRetryAfterSeconds: Math.ceil(remaining / 1_000),
        };
    }
    const operation = { id: this.operationId, signal: this.accountAbort.signal };
    try {
      if (!(await this.hydrateAccount(operation.signal, trace))) return supersededCommand();
      this.assertCurrent(operation.id);
      const kept = this.connectionErrorToKeep();
      this.publish({
        status: this.snapshot.status,
        protected: this.snapshot.protected,
        error:
          this.deviceQuotaError ??
          (isCapacityErrorCode(this.snapshot.error) ? this.snapshot.error : kept),
      });
      return { ok: true };
    } catch (error) {
      if (!this.isCurrent(operation.id)) return supersededCommand();
      await this.handleOperationError(error, this.snapshot.protected, "read");
      return failedCommand(error);
    }
  }

  /** Refresh only the selectable catalog, without disturbing a connection error or intent. */
  async refreshLocations(): Promise<CommandResult> {
    const observer = this.captureConnectionObserver();
    const trace = this.captureConnectionTrace(this.operationId, observer);
    await this.initialize(observer);
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    const signal = this.accountAbort.signal;
    try {
      await this.loadLocations(false, undefined, trace);
      assertNotAborted(signal);
      return { ok: true };
    } catch (error) {
      if (signal.aborted) return supersededCommand();
      if (isUnauthorized(error)) await this.handleOperationError(error, this.snapshot.protected);
      // Catalog failures have their own UI state and do not change VPN protection.
      return failedCommand(error);
    }
  }

  async refreshDevices(): Promise<CommandResult> {
    const generation = this.accountGeneration;
    await this.initialize();
    if (generation !== this.accountGeneration) return supersededCommand();
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    const operation = { id: this.operationId, signal: this.accountAbort.signal };
    const revision = ++this.deviceListRevision;
    const intent = this.connectionIntentRevision;
    // Renewing the same connection does not replace the account's device list.
    const ownsRead = () =>
      !operation.signal.aborted &&
      generation === this.accountGeneration &&
      intent === this.connectionIntentRevision &&
      revision === this.deviceListRevision;
    try {
      const token = this.requireToken();
      const userId = this.requireUserId();
      const result = await this.dependencies.api.getDevices(token, operation.signal);
      if (!ownsRead()) return supersededCommand();
      const currentDeviceId = await this.findBrowserDevice(userId, token, operation.signal, result);
      if (!ownsRead()) return supersededCommand();
      const kept = this.isCurrent(operation.id)
        ? this.connectionErrorToKeep()
        : this.snapshot.error;
      this.publishDeviceList(
        result,
        this.deviceQuotaError ?? (isDeviceQuota(this.snapshot.error) ? this.snapshot.error : kept),
        currentDeviceId,
      );
      return { ok: true };
    } catch (error) {
      if (!ownsRead()) return supersededCommand();
      if (this.isCurrent(operation.id) || isUnauthorized(error))
        await this.handleOperationError(error, this.snapshot.protected, "read");
      return failedCommand(error);
    }
  }

  private publishDeviceList(
    result: DeviceList,
    error: AppErrorCode | null,
    currentDeviceId = this.snapshot.currentDeviceId,
  ): void {
    const incomplete = Boolean(result.omittedDeviceIds?.length);
    this.deviceSlotAvailable = !incomplete && result.devices.length < result.limit;
    this.publish({
      devices: result.devices,
      deviceLimit: result.limit,
      deviceListIncomplete: incomplete,
      currentDeviceId,
      error,
    });
  }

  /** Reads the choice of the account for the ad blocker. */
  refreshAdBlocking(): Promise<CommandResult> {
    return this.adBlockingRequest(null);
  }

  /**
   * Records the switch or the level of the ad blocker: the service applies it to all the
   * devices of the account. The service takes both together, so the other one is read just
   * before, as another device may have changed it since it was shown here. The arrow keys
   * pass through every level: those which a newer one follows are left out.
   */
  setAdBlocking(change: AdBlockingChange): Promise<CommandResult> {
    if (!("level" in change)) return this.adBlockingRequest(change);
    const rank = ++this.adBlockingLevelRank;
    return this.adBlockingRequest(change, () => rank !== this.adBlockingLevelRank);
  }

  /**
   * A read or a change of the ad blocker, which publishes the state the service answers.
   * They are sent in the order they were asked: a read which overtook a change would
   * show the choice it replaced.
   */
  private async adBlockingRequest(
    change: AdBlockingChange | null,
    replaced = () => false,
  ): Promise<CommandResult> {
    const generation = this.accountGeneration;
    await this.initialize();
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    const signal = this.accountAbort.signal;
    const run = async (): Promise<CommandResult> => {
      try {
        if (generation !== this.accountGeneration || replaced()) return supersededCommand();
        assertNotAborted(signal);
        const userId = this.requireUserId();
        const { api } = this.dependencies;
        let choice = await api.getAdBlocking(this.requireToken(), signal);
        assertNotAborted(signal);
        if (generation !== this.accountGeneration) return supersededCommand();
        if (change) {
          if (replaced()) return supersededCommand();
          const { enabled, level } = { ...choice, ...change };
          choice = await api.setAdBlocking(this.requireToken(), { enabled, level }, signal);
          assertNotAborted(signal);
          if (generation !== this.accountGeneration) return supersededCommand();
        }
        this.adBlockingUserId = userId;
        this.publish({
          adBlocking: {
            enabled: choice.enabled,
            level: choice.level,
            available: choice.available,
          },
        });
        return { ok: true };
      } catch (error) {
        if (signal.aborted || generation !== this.accountGeneration) return supersededCommand();
        // As for the catalogue: only a refused credential concerns the account. Any
        // other failure is the caller's to show, and changes nothing of the connection.
        if (isUnauthorized(error)) await this.handleOperationError(error, this.snapshot.protected);
        return failedCommand(error);
      }
    };
    const result = this.adBlockingRequests.then(run, run);
    this.adBlockingRequests = result.catch(() => undefined);
    return result;
  }

  async deleteDevice(
    deviceId: string,
    observer = this.captureConnectionObserver(),
  ): Promise<CommandResult> {
    const generation = this.accountGeneration;
    await this.initialize(observer);
    if (generation !== this.accountGeneration) return supersededCommand();
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    let key: string;
    try {
      key = JSON.stringify([this.requireUserId(), this.accountGeneration, deviceId]);
    } catch (error) {
      // Like every command, an account without a profile is a result, not a rejection.
      // Nothing else changes: this command neither clears that account nor replaces
      // what a logout in progress is publishing.
      return failedCommand(error);
    }
    const pending = this.deviceDeletionCommands.get(key);
    if (pending) return pending;
    const command = this.performDeleteDevice(deviceId, observer);
    this.deviceDeletionCommands.set(key, command);
    try {
      return await command;
    } finally {
      if (this.deviceDeletionCommands.get(key) === command) this.deviceDeletionCommands.delete(key);
    }
  }

  private async performDeleteDevice(
    deviceId: string,
    observer: ConnectionRecorder,
  ): Promise<CommandResult> {
    const accountSignal = this.accountAbort.signal;
    const accountGeneration = this.accountGeneration;
    let token: string;
    let userId: string;
    try {
      token = this.requireToken();
      userId = this.requireUserId();
    } catch (error) {
      return failedCommand(error);
    }
    const connected = this.activeSession !== null;
    const deviceSessionRevision = this.deviceSessionRevision;
    let intentRevision = this.connectionIntentRevision;
    const resumeAfterQuota =
      this.security.protectionRequested &&
      (this.deviceQuotaError !== null ||
        isDeviceQuota(this.snapshot.error) ||
        isDeviceQuota(this.standingFailure()));
    const cleanupOnly = this.persisted.pendingDeviceCleanup === deviceId;
    const ownsAccount = () =>
      !accountSignal.aborted &&
      this.accountGeneration === accountGeneration &&
      this.persisted.profile?.userId === userId &&
      this.persisted.auth?.accessToken === token;
    let currentDeviceId: string | null;
    try {
      currentDeviceId = await this.findBrowserDevice(userId, token, accountSignal);
    } catch (error) {
      if (!ownsAccount() || this.connectionIntentRevision !== intentRevision)
        return supersededCommand();
      await this.handleOperationError(error, this.snapshot.protected);
      return failedCommand(error);
    }
    if (!ownsAccount() || this.connectionIntentRevision !== intentRevision)
      return supersededCommand();
    if (cleanupOnly) {
      this.publish({ currentDeviceId, error: this.connectionErrorToKeep() });
      return { ok: true };
    }
    const deletingCurrent = currentDeviceId === deviceId;
    let finishDeletion: (() => void) | undefined;
    let deletion: Promise<void> | undefined;
    if (deletingCurrent) {
      const pending = this.deviceDeletions.get(userId);
      if (pending) {
        await pending;
        return supersededCommand();
      }
      deletion = new Promise<void>((resolve) => {
        finishDeletion = resolve;
      });
      this.deviceDeletions.set(userId, deletion);
    }
    try {
      if (deletingCurrent) {
        // An automatic renewal during the lookup above does not replace this command.
        const initialId = this.operationId;
        const disconnected = await this.disconnect();
        if (!disconnected.ok) return disconnected;
        if (await this.stopOvertaken(initialId, intentRevision)) return supersededCommand();
        if (!ownsAccount()) return supersededCommand();
        intentRevision = this.connectionIntentRevision;
      }
      const operation = { id: this.operationId, signal: accountSignal };
      // Automatic session renewals and a sibling deletion's pending recovery
      // advance the operation id without replacing this account or intent.
      const renewed = () =>
        connected &&
        !deletingCurrent &&
        !this.isCurrent(operation.id) &&
        this.deviceSessionRevision === deviceSessionRevision;
      const ownsDeletion = () =>
        this.connectionIntentRevision === intentRevision &&
        ownsAccount() &&
        (this.isCurrent(operation.id) ||
          renewed() ||
          (resumeAfterQuota && !this.activeSession && this.security.protectionRequested));
      ++this.deviceListRevision;
      try {
        await this.dependencies.api.deleteDevice(token, deviceId, operation.signal);
      } catch (error) {
        // An idempotent 404 confirms the absence like 204 and keeps its slot credit.
        if (!(error instanceof ApiError && error.status === 404 && error.code === "not_found")) {
          // Only an account rejection preempts a sibling's pending quota recovery;
          // a remote-device failure reports after it rather than overwriting it.
          let sibling: Promise<CommandResult> | null;
          while (
            !deletingCurrent &&
            !isUnauthorized(error) &&
            (sibling = this.siblingQuotaRecovery(intentRevision, accountGeneration)) !== null
          )
            await sibling;
          if (!ownsDeletion()) return supersededCommand();
          if (!renewed() || isUnauthorized(error))
            await this.handleOperationError(error, this.snapshot.protected);
          return failedCommand(error);
        }
      }
      const cleaned = await this.withStateMutation(async () => {
        if (ownsAccount()) {
          // A confirmed removal survives failure of either local cleanup or list refresh.
          ++this.deviceListRevision;
          this.publish({
            devices: this.snapshot.devices.filter((device) => device.deviceId !== deviceId),
            currentDeviceId:
              deletingCurrent && this.snapshot.currentDeviceId === deviceId
                ? null
                : this.snapshot.currentDeviceId,
          });
        }
        // A newer connection intent cannot undo an already confirmed deletion.
        return !deletingCurrent || this.clearDeletedDevice(userId, deviceId);
      });
      if (!ownsDeletion()) return supersededCommand();
      if (!cleaned) {
        this.publish({ error: "storage_unavailable" });
        return failedCommand(new LocalError("storage_unavailable"));
      }
      const revision = ++this.deviceListRevision;
      let presentationError: unknown = null;
      try {
        const result = await this.dependencies.api.getDevices(token, operation.signal);
        if (!ownsDeletion()) return supersededCommand();
        // Enrollment by a sibling can already have replaced the local marker.
        if (revision === this.deviceListRevision)
          this.publishDeviceList(result, this.isCurrent(operation.id) ? null : this.snapshot.error);
      } catch (error) {
        if (!ownsDeletion()) return supersededCommand();
        if (isUnauthorized(error)) {
          await this.handleOperationError(error, this.snapshot.protected);
          return failedCommand(error);
        }
        presentationError = error;
      }
      // The DELETE business action is confirmed. A presentation-only GET (or
      // its replacement by Refresh) cannot cancel using the freed device slot.
      if (
        ownsDeletion() &&
        resumeAfterQuota &&
        !deletingCurrent &&
        this.security.protectionRequested
      ) {
        // Every confirmed DELETE owns one newly freed slot. Serialize their
        // recoveries; a failed quota retry cannot invalidate another deletion.
        let sibling: Promise<CommandResult> | null;
        while ((sibling = this.siblingQuotaRecovery(intentRevision, accountGeneration)) !== null)
          await sibling;
        if (!ownsDeletion() || this.activeSession) return supersededCommand();
        const recovery = {
          intentRevision,
          accountGeneration,
          promise: this.connectInitialized(this.security.selectedLocationId, false, observer),
        };
        this.deviceQuotaRecovery = recovery;
        try {
          return await recovery.promise;
        } finally {
          if (this.deviceQuotaRecovery === recovery) this.deviceQuotaRecovery = null;
        }
      }
      if (presentationError && revision === this.deviceListRevision) {
        if (!renewed()) await this.handleOperationError(presentationError, this.snapshot.protected);
        return failedCommand(presentationError);
      }
      return { ok: true };
    } finally {
      if (deletion && this.deviceDeletions.get(userId) === deletion)
        this.deviceDeletions.delete(userId);
      finishDeletion?.();
    }
  }

  /**
   * The pending quota recovery of a sibling deletion within this intent and account.
   * Callers loop on it in their own frame: an async wait would yield between finding
   * none and their next step, letting a sibling start a concurrent recovery.
   */
  private siblingQuotaRecovery(
    intentRevision: number,
    accountGeneration: number,
  ): Promise<CommandResult> | null {
    const recovery = this.deviceQuotaRecovery;
    return recovery?.intentRevision === intentRevision &&
      recovery.accountGeneration === accountGeneration
      ? recovery.promise
      : null;
  }

  /**
   * After the stop which a command on this device made: whether a newer command took over.
   * A start-up which was refused is made again by that stop, and by the settings which it
   * gives back. It ends here, and its operations are no command.
   */
  private async stopOvertaken(operationId: number, intent: number): Promise<boolean> {
    if (this.isCurrent(operationId + 1)) return false;
    await this.initialize();
    return this.connectionIntentRevision !== intent + 1 || this.security.protectionRequested;
  }

  async resetDeviceIdentity(): Promise<CommandResult> {
    const generation = this.accountGeneration;
    await this.initialize();
    if (generation !== this.accountGeneration) return supersededCommand();
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    let userId: string;
    try {
      userId = this.requireUserId();
    } catch (error) {
      return failedCommand(error);
    }
    const initialId = this.operationId;
    const intent = this.connectionIntentRevision;
    const disconnected = await this.disconnect();
    if (!disconnected.ok) return disconnected;
    if (
      (await this.stopOvertaken(initialId, intent)) ||
      generation !== this.accountGeneration ||
      // A sign-out received during that stop has just begun, and is not to be superseded.
      this.persisted.profile?.userId !== userId
    )
      return supersededCommand();
    const operation = this.startOperation();
    await this.withStateMutation(async () => {
      this.assertCurrent(operation.id);
      await this.dependencies.identity.clear(userId);
      this.assertCurrent(operation.id);
      // A device-list refresh may have read the old identity while this reset was pending.
      ++this.deviceListRevision;
      this.publish({ currentDeviceId: null, error: null });
    });
    return { ok: true };
  }

  async handleAlarm(name: string, observer = this.captureConnectionObserver()): Promise<void> {
    if (name !== ALARM_RECONNECT) return this.actOnAlarm(name, observer);
    this.reconnectionAlarms += 1;
    try {
      await this.actOnAlarm(name, observer);
    } finally {
      this.reconnectionAlarms -= 1;
    }
  }

  /** What an alarm is for, delivered by the browser unless a reader or a page found it due. */
  private async actOnAlarm(
    name: string,
    observer = this.captureConnectionObserver(),
    delivered = true,
  ): Promise<void> {
    // On the clock which dates the activation of a session.
    const deliveredAt = performance.now();
    await this.initialize(observer);
    if (!this.startupSecondaryStorageLoaded) return;
    if (name === ALARM_RECONNECT) {
      // What a page began at the same moment ends first, and the deadline is then read:
      // neither attempt would see that the other is starting, and the last supersedes it.
      while (delivered && this.reconnectionRelief) await this.reconnectionRelief;
      if (this.followClock()) {
        this.publish({});
        await this.withStateMutation(() => this.persistSecurity()).catch(() => undefined);
      }
      if (this.security.proxyCreationUncertain) {
        const until = this.security.proxyCreationUncertainUntil;
        if (until === undefined || !this.security.protectionRequested) return;
        const early = until > this.dependencies.now();
        if (early) {
          const scheduled = this.reconnectDueAt() ?? 0;
          if (!this.creationVerifiable() || scheduled > this.dependencies.now()) {
            const due = this.creationVerifiable() ? scheduled : Math.max(until, scheduled);
            await persistently(() => this.dependencies.alarms.scheduleReconnect(due));
            return;
          }
          if (!(await this.settleUnansweredCreation())) return;
          const session = this.activeSession;
          if (session) {
            // Its renewal was suspended meanwhile. It is due when it is what got no answer:
            // after a change of location, it is only set again.
            const due = this.renewalDueAt(session, this.dependencies.now()) ?? 0;
            if (due > this.dependencies.now()) await this.rescheduleSession(session);
            else await this.actOnAlarm(ALARM_REFRESH, observer, false);
            return;
          }
        }
        const lapsed =
          early ||
          (await this.withStateMutation(() => this.lapseCreationUncertainty(!this.activeSession)));
        if (!lapsed) {
          // Storage refused the end of the suspension, or a request is still unanswered.
          // The alarm which fired was the last one set: without another, nothing would
          // end the suspension before the next worker starts.
          await this.dependencies.alarms
            .scheduleReconnect(this.dependencies.now() + REFRESH_RETRY_MS)
            .catch(() => undefined);
          return;
        }
      }
      // An attempt in progress publishes its own outcome and schedules its own retry:
      // the deadline of an earlier failure must not replace it. A "refreshing" status
      // may rest after a renewal which already ended: it defers nothing.
      const attempting = () =>
        this.statusOperation === this.operationId &&
        (this.snapshot.status === "connecting" || this.snapshot.status === "disconnecting");
      const retried =
        this.security.protectionRequested &&
        (this.reconnectDueAt() ?? Infinity) <= this.dependencies.now() &&
        this.hasValidApiSession() &&
        !attempting();
      // A start-up which failed has just tried them itself, and set the next alarm. So does
      // the connection which is due now: trying them twice would spend two of its retries.
      if (!this.startupGuardFailure && this.exclusions.getState().error && !retried)
        await this.finishSiteExclusions().catch(() => undefined);
      const due = this.reconnectDueAt();
      if (!this.security.protectionRequested || !due) return;
      if (due > this.dependencies.now()) {
        await persistently(() => this.dependencies.alarms.scheduleReconnect(due));
        return;
      }
      if (attempting()) return;
      await this.retryConnection(true, observer);
      return;
    }
    // A reader may have found the session over before its alarm.
    await this.expiryRelief?.catch(() => undefined);
    if (name === ALARM_EXPIRY) {
      const session = this.activeSession;
      if (!session || (this.sessionActivatedAt.get(session) ?? 0) > deliveredAt) return;
      this.followSessionClock(session);
      if (this.isProxyExpired(session)) await this.replaceExpiredSession(observer);
      // The clock went back: nothing else would end this session on time.
      else await this.rescheduleSession(session);
      return;
    }
    // Or this renewal late: its alarm then finds the session which it created.
    if (delivered && name === ALARM_REFRESH) await this.renewalRelief;
    if (name !== ALARM_REFRESH || !this.activeSession) return;
    // Delivered late, after a sleep for instance, to a worker whose restoration replaced
    // the expired session meanwhile: the alarm was set for that one. The session created
    // since has a renewal of its own, and renewing it now would only create a second one.
    if ((this.sessionActivatedAt.get(this.activeSession) ?? 0) > deliveredAt) return;
    if (this.snapshot.status === "disconnecting") return;
    if (this.snapshot.status === "connecting") {
      const session = this.activeSession;
      const id = this.operationId;
      try {
        await this.withStateMutation(async () => {
          if (!this.isCurrent(id)) return;
          await this.scheduleRetainedSession(
            session,
            id,
            Math.min(this.dependencies.now() + REFRESH_RETRY_MS, localExpiry(session) - 10_000),
          );
        });
      } catch (error) {
        if (this.isCurrent(id)) throw error;
      }
      return;
    }
    // A renewed session could not be used either before that change is finished.
    if (this.exclusions.getState().error) {
      const resumed = await this.resumeSiteExclusions();
      if (resumed?.commandError) return;
    }
    await this.refreshProxySession(false, observer);
    // A renewal which fires late, after a sleep for instance, finds its session expired.
    await this.reconnectAfterExpiry(observer);
  }

  async handleProxyControlLost(level: ProxyControlLevel): Promise<void> {
    this.proxyControlRevision += 1;
    this.announcedLevel = level;
    await this.initializeAfterChange();
    if (!this.startupSecondaryStorageLoaded) return;
    const id = this.operationId;
    const previous = this.activeSession;
    if (!previous) {
      await this.reverifyGuardRoute(id);
      return;
    }
    if (!this.security.protectionRequested) return;
    // Queue behind our own setting changes, then confirm the complete effective configuration.
    const valid = await this.withStateMutation(async () => {
      if (!this.isCurrent(id) || this.activeSession?.id !== previous.id) return true;
      const active = () =>
        this.dependencies.proxy.isActiveConfiguration(previous).catch(() => false);
      const givenBack = () =>
        this.announcedLevel === "controllable_by_this_extension" ||
        this.announcedLevel === "controlled_by_this_extension";
      if (
        givenBack() ||
        !this.security.killSwitchEnabled ||
        this.authorizedSessionId !== previous.id ||
        !this.isTrafficAllowed()
      )
        return active();
      // Pages already leave by the route of another: they are stopped before any answer,
      // which a busy browser takes seconds to give.
      const permissions = this.permissionRevision;
      const announced = this.proxyControlRevision;
      const suspended = this.dependencies.safety.suspend().catch(() => undefined);
      const standing = await active();
      await suspended;
      // A stop, or a change of permissions, closed the guard as well: it stays closed. So
      // it does for another takeover announced meanwhile, which that answer may precede.
      if (
        !standing ||
        !this.canUseCredentials() ||
        permissions !== this.permissionRevision ||
        (announced !== this.proxyControlRevision && !givenBack())
      )
        return false;
      return this.dependencies.safety.allow().then(
        () => true,
        () => false,
      );
    });
    if (valid || !this.isCurrent(id)) return;
    const confirmed = await this.dependencies.proxy.getControlLevel().catch(() => level);
    if (!this.isCurrent(id)) return;
    const operation = this.startRecovery();
    this.publish({ protected: false });
    try {
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        await this.blockSafety(this.security.killSwitchEnabled);
        this.assertCurrent(operation.id);
        if (
          confirmed !== "controllable_by_this_extension" &&
          confirmed !== "controlled_by_this_extension"
        )
          throw new ProxyControlError(confirmed);
        if (this.isProxyExpired(previous)) throw new LocalError("session_expired");
        await this.dependencies.proxy.apply(previous);
        this.assertCurrent(operation.id);
        await this.reauthorizeRetainedSession(previous, operation.id);
        this.publish({ status: "connected", protected: true, error: null });
      });
    } catch (error) {
      if (this.isCurrent(operation.id)) await this.enterFailure(error, operation.id);
    } finally {
      if (this.locationChangeOf(operation.id)) this.locationChange = null;
    }
  }

  /** Without a session to restore, a blocking claim still depends on our guard route. */
  private async reverifyGuardRoute(id: number): Promise<void> {
    // Startup repair already re-inspected every guard while initializing this event.
    if (this.startupGuardFailure) return;
    const inspection: { failure: Error | null } = { failure: null };
    await this.withStateMutation(async () => {
      if (!this.isCurrent(id) || this.activeSession) return;
      if (
        !this.requiresBlockingGuard(
          this.security.protectionRequested && this.security.killSwitchEnabled,
        )
      ) {
        // No route is due here: a takeover only explains why protection is suspended, and
        // for as long as it lasts. One which comes back before protection resumed does too.
        if (
          !this.security.protectionRequested ||
          (!this.security.retrySuspended && this.security.heldSince === undefined)
        )
          return;
        const held = await this.dependencies.proxy.assertControllable().then(() => null, mapError);
        if (!this.isCurrent(id)) return;
        if (held !== null) {
          const { error } = this.snapshot;
          if (
            !isProxyControlError(held) ||
            (error !== null &&
              !isProxyControlError(error) &&
              error !== "webrtc_control_unavailable") ||
            // An attempt in progress checks the control itself.
            this.ownsBusyStatus()
          )
            return;
          await this.holdAgain();
          if (!this.isCurrent(id)) return;
          this.settingHeld = held;
          this.publish({ status: "error", error: held });
          return;
        }
        if (isProxyControlError(this.settingHeld)) {
          this.settingHeld = null;
          const error = await this.stillHeld();
          if (!this.isCurrent(id)) return;
          this.publish(isProxyControlError(this.snapshot.error) ? { error } : {});
        }
        await this.resumeAfterHold(id);
        return;
      }
      if (!(await this.dependencies.proxy.isGuardedConfiguration().catch(() => false))) {
        // Restore our own route when control permits. Another extension's route
        // never counts as the fallback that confines the remaining traffic.
        await this.dependencies.proxy.ensureBlockingConfiguration().catch((error: unknown) => {
          inspection.failure =
            error instanceof Error ? error : new SafetyError("traffic_guard_failed");
        });
        if (!this.isCurrent(id)) return;
      }
      await this.inspectSafety();
      // A takeover only withdraws the confinement claim: the request and WebRTC guards
      // stay closed and a scheduled reconnect keeps its deadline. If control is still
      // missing then, that attempt fails and suspends the automatic retries itself. An
      // attempt in progress keeps its status for the same reason: it checks control again.
      const attempt = this.ownsBusyStatus();
      const displaced =
        this.takeoverDisplacedError?.operation === id ? this.takeoverDisplacedError : null;
      if (inspection.failure) {
        // Keep what the takeover displaced, also when it moves from an extension to a policy.
        if (!displaced || !isProxyControlError(this.snapshot.error))
          this.takeoverDisplacedError = { operation: id, error: this.snapshot.error };
        const error = mapError(inspection.failure);
        if (isProxyControlError(error) && !attempt) await this.holdAgain();
        if (!this.isCurrent(id)) return;
        if (this.security.retrySuspended && isProxyControlError(error)) this.settingHeld = error;
        this.publish({
          ...(attempt ? {} : { status: "error" as const }),
          protected: false,
          error,
        });
      } else if (isProxyControlError(this.snapshot.error)) {
        // Our route is effective again: the takeover no longer explains the blocking state.
        // The error it displaced comes back for an attempt in progress (its own error) and
        // for a block that neither a scheduled reconnect nor a capacity block explains, even
        // one recorded during the takeover, which deferred its report. Otherwise a device
        // quota is shown again, or emit() rebuilds a capacity or uncertain-creation block.
        // The WebRTC setting may have come back since: whether it did is read again.
        const own =
          displaced &&
          !isProxyControlError(displaced.error) &&
          (attempt || displaced.error !== "webrtc_control_unavailable")
            ? displaced.error
            : null;
        const restored = own ?? (attempt ? null : await this.stillHeld());
        if (!this.isCurrent(id)) return;
        this.takeoverDisplacedError = null;
        this.publish({
          error:
            attempt ||
            (restored !== null &&
              this.security.nextRetryAt === null &&
              !this.security.capacityBlockedLocationId)
              ? restored
              : this.deviceQuotaError,
        });
      } else this.publish({});
      if (!inspection.failure) await this.resumeAfterHold(id);
    });
  }

  /**
   * Caller holds stateMutation. One of the settings which protection needs came back:
   * the one which another extension still holds explains the same suspension from now on,
   * or the permission which is still missing.
   */
  private async stillHeld(): Promise<AppErrorCode | null> {
    if (!this.security.protectionRequested || this.activeSession) return null;
    const held = await this.missingControl();
    if (isPermissionError(held)) {
      // Granting it resumes the connection, as after a failure which it caused itself.
      const { retrySuspended, suspensionCause } = this.security;
      if (!retrySuspended || (suspensionCause && !isLocalCause(suspensionCause))) return null;
      this.security = withSuspensionCause(this.security, held);
      return held;
    }
    if (held !== "webrtc_control_unavailable" && !isProxyControlError(held)) return null;
    if (this.security.retrySuspended) this.settingHeld = held;
    return held;
  }

  /** The first of the settings and permissions which protection needs and does not have. */
  private async missingControl(): Promise<AppErrorCode | null> {
    const held = await this.dependencies.proxy.assertControllable().then(() => null, mapError);
    return !isProxyControlError(held) &&
      this.requiresWebRtc() &&
      !this.safetyStatus.webRtcProtected &&
      !this.safetyStatus.webRtcUnread
      ? "webrtc_control_unavailable"
      : held;
  }

  /**
   * Caller holds stateMutation. The setting which another extension held was the only reason
   * why protection stopped: once every one of them is given back, it connects again without
   * being asked. Extensions which contend for a setting get longer delays, then a click is
   * needed. A failure to record it leaves the suspension as it was.
   */
  private async resumeAfterHold(id: number): Promise<void> {
    const due = () => {
      const { heldSince, retrySuspended, nextRetryAt, suspensionCause } = this.security;
      return (
        this.isCurrent(id) &&
        heldSince !== undefined &&
        retrySuspended &&
        nextRetryAt === null &&
        suspensionCause === undefined &&
        this.security.protectionRequested &&
        !this.security.capacityBlockedLocationId &&
        !this.activeSession &&
        this.hasValidApiSession() &&
        !this.ownsBusyStatus() &&
        this.localStops.size === 0 &&
        this.startupStopRequests === 0 &&
        !this.stopOrder &&
        this.storedStopOrder === null
      );
    };
    if (!due() || (this.requiresWebRtc() && !this.safetyStatus.webRtcProtected)) return;
    if ((await this.missingControl()) !== null) return;
    if (!(await this.dependencies.proxy.isFree().catch(() => false)) || !due()) return;
    const previous = this.security;
    const suspended = this.failureSuspendedRetries;
    const lasted = this.dependencies.now() - (previous.heldSince ?? 0) >= STABLE_CONNECTION_MS;
    const used = lasted ? 0 : (previous.limitedRetries ?? 0);
    if (used >= MAX_LIMITED_RETRIES) {
      this.security = { ...previous };
      delete this.security.heldSince;
      await this.writeSecurity().catch(() => undefined);
      return;
    }
    this.failureSuspendedRetries = false;
    try {
      // The creation left without an answer keeps its own deadline, as after a permission.
      if (previous.proxyCreationUncertain && !(await this.lapseCreationUncertainty(true))) {
        await this.writeSecurity();
        await this.scheduleCreationDeadline();
      } else {
        this.security = { ...this.security, limitedRetries: used + 1 };
        await this.resumeReconnection(id, used === 0 ? 1_000 : this.retryDelay(used - 1));
      }
    } catch {
      this.failureSuspendedRetries = suspended;
      this.security = previous;
      await this.writeSecurity().catch(() => undefined);
      return;
    }
    if (!this.isCurrent(id)) return;
    this.settingHeld = null;
    this.publish({ status: "disconnected", protected: false, activeLocationId: null, error: null });
  }

  /**
   * Another VPN serves the pages: a connection which nobody asks for now would take its
   * place. While that extension also holds the setting, the attempt itself reports it.
   */
  private wouldDisplaceProxy(): Promise<boolean> {
    const { proxy } = this.dependencies;
    return proxy.assertControllable().then(
      () =>
        proxy.isFree().then(
          (free) => !free,
          () => true,
        ),
      () => false,
    );
  }

  /** Caller holds stateMutation. The setting is taken again before protection resumed. */
  private async holdAgain(): Promise<void> {
    if (this.security.heldSince !== undefined && this.security.nextRetryAt !== null)
      await this.waitForSetting();
  }

  /** Caller holds stateMutation. Protection waits for the end of the other VPN, or for a click. */
  private async waitForSetting(heldSince = this.dependencies.now()): Promise<void> {
    this.failureSuspendedRetries = true;
    this.security = { ...this.security, heldSince, nextRetryAt: null, retrySuspended: true };
    delete this.security.connectedSince;
    delete this.security.retryCause;
    await Promise.allSettled([this.writeSecurity(), this.dependencies.alarms.clearReconnect()]);
  }

  /**
   * A busy status published by the current operation belongs to a sign-in, connection,
   * renewal or stop still in progress, which publishes its own outcome.
   */
  private ownsBusyStatus(): boolean {
    return (
      this.statusOperation === this.operationId &&
      (this.snapshot.status === "connecting" ||
        this.snapshot.status === "refreshing" ||
        this.snapshot.status === "disconnecting")
    );
  }

  async handleProxyError(
    error: string,
    _fatal: boolean,
    provenance?: ProxyErrorProvenance,
  ): Promise<void> {
    const observedSession = this.activeSession;
    const observedOperation = this.operationId;
    if (observedSession && provenance && this.isHistoricalProxyError(observedSession, provenance))
      return;
    if (
      provenance &&
      observedSession &&
      (error === "proxy_tls_error" || isProxyCertificateError(error)) &&
      provenance.host.toLowerCase() === observedSession.host.toLowerCase() &&
      provenance.port === observedSession.port
    ) {
      // Refuse before any await: an operation installing or retaining this
      // session must neither authorize it nor publish protection after delivery.
      this.sessionProxyRefusals.set(
        observedSession,
        isProxyCertificateError(error) ? "proxy_certificate_invalid" : "proxy_unavailable",
      );
      // The refused session is active: stop displaying it as protected even if
      // its termination below waits for, or cannot obtain, route verification.
      if (this.snapshot.protected) this.publish({ protected: false });
    }
    // A session kept for the startup repairing a refusal is not active either: its endpoint's
    // failures wait for that startup too.
    if (
      provenance &&
      ((!observedSession && !this.startupSecondaryStorageLoaded) ||
        this.startupInProgress ||
        this.startupGuardFailure !== null) &&
      (error === "proxy_tls_error" || isProxyCertificateError(error))
    ) {
      const host = provenance.host.toLowerCase();
      if (
        !this.startupProxyFailures.some(
          (failure) => failure.host === host && failure.port === provenance.port,
        )
      ) {
        if (this.startupProxyFailures.length < 128)
          this.startupProxyFailures.push({
            generation: this.startupGeneration || 1,
            error: isProxyCertificateError(error)
              ? "proxy_certificate_invalid"
              : "proxy_unavailable",
            host,
            port: provenance.port,
          });
        else this.startupProxyFailureOverflow = true;
      }
    }
    await this.initialize();
    if (!this.startupSecondaryStorageLoaded) return;
    if (provenance) {
      if (error !== "proxy_tls_error" && !isProxyCertificateError(error)) return;
      if (
        !observedSession ||
        !this.isCurrent(observedOperation) ||
        this.activeSession !== observedSession ||
        this.isHistoricalProxyError(observedSession, provenance) ||
        provenance.host.toLowerCase() !== observedSession.host.toLowerCase() ||
        provenance.port !== observedSession.port
      )
        return;
      const current = await this.withStateMutation(async () => {
        if (
          !this.isCurrent(observedOperation) ||
          this.activeSession !== observedSession ||
          this.isHistoricalProxyError(observedSession, provenance)
        )
          return false;
        return this.dependencies.proxy.isActiveConfiguration(observedSession).catch(() => false);
      });
      if (
        !current ||
        !this.isCurrent(observedOperation) ||
        this.activeSession !== observedSession ||
        this.isHistoricalProxyError(observedSession, provenance)
      )
        return;
      await this.failActiveSession(
        isProxyCertificateError(error) ? "proxy_certificate_invalid" : "proxy_unavailable",
      );
      return;
    }
    if (this.activeSession && isProxyCertificateError(error))
      await this.failActiveSession("proxy_certificate_invalid");
    // A generic failed transaction is not evidence of a failed whole session.
  }

  async handleProxyPermissionsChanged(observer = this.captureConnectionObserver()): Promise<void> {
    this.proxyControlRevision += 1;
    this.permissionRevision += 1;
    const command = this.commandRevision;
    await this.initializeAfterChange(observer);
    // A newer command checks the permissions itself.
    if (this.outcomePending() && (await this.overtakenAfterOutcomes(command))) return;
    if (!this.startupSecondaryStorageLoaded) return;
    if (this.startupGuardFailure) return;
    if (!this.security.protectionRequested) return;
    const operation = this.startRecovery(observer);
    try {
      // Remove the session-wide allowance before checking permissions that can
      // otherwise make Firefox stop delivering blocking webRequest events.
      const withdrawn = await this.dependencies.safety.suspend().then(
        () => true,
        (error: unknown) => {
          if (isSilence(error)) throw error;
          return false;
        },
      );
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        // Whoever held the lock may have been giving the allowance back at that moment.
        if (!withdrawn) await this.dependencies.safety.suspend();
        this.assertCurrent(operation.id);
        await this.dependencies.proxy.assertControllable();
        this.assertCurrent(operation.id);
        if (
          this.activeSession?.id === this.authorizedSessionId &&
          !this.isProxyExpired(this.activeSession) &&
          (await this.dependencies.proxy.isActiveConfiguration(this.activeSession))
        ) {
          this.assertCurrent(operation.id);
          await this.reauthorizeRetainedSession(this.activeSession, operation.id);
          this.assertCurrent(operation.id);
          this.publish({ status: "connected", protected: true });
        } else {
          this.assertCurrent(operation.id);
          this.activeSession = null;
          this.credentialsAllowed = false;
          // Preferences which this event overtook are stored, and their guard left to it.
          await this.blockSafety(this.security.killSwitchEnabled);
          this.assertCurrent(operation.id);
          await this.inspectSafety();
          this.assertCurrent(operation.id);
          const change = this.locationChangeOf(operation.id);
          if (change) {
            await this.followRequestedLocation(change.locationId, change.automatic);
            this.assertCurrent(operation.id);
          }
          const lifted = this.liftPermissionSuspension();
          if (lifted && !(await this.lapseCreationUncertainty(true))) {
            await this.writeSecurity();
            await this.scheduleCreationDeadline();
          }
          this.assertCurrent(operation.id);
          this.publish({
            status: "disconnected",
            protected: false,
            activeLocationId: null,
            ...(lifted ? { error: null } : {}),
          });
        }
      });
      if (this.isCurrent(operation.id) && this.reconnectionDue() && this.hasValidApiSession())
        await this.connectInitialized(this.security.selectedLocationId, false, observer);
    } catch (error) {
      if (this.isCurrent(operation.id))
        await this.enterFailure(error, operation.id, isLocalFault(error));
    } finally {
      if (this.locationChangeOf(operation.id)) this.locationChange = null;
    }
  }

  async handleProxyAuthenticationFailure(session: ProxySession): Promise<void> {
    await this.initialize();
    if (!this.startupSecondaryStorageLoaded) return;
    const id = this.operationId;
    const active = this.activeSession;
    if (active?.id !== session.id || !this.isSessionCurrentForProxyAuth(session)) return;
    const configured = await this.withStateMutation(async () => {
      if (!this.isCurrent(id) || !this.isSessionCurrentForProxyAuth(session)) return false;
      return this.dependencies.proxy.isActiveConfiguration(session);
    });
    if (!configured || !this.isCurrent(id) || !this.isSessionCurrentForProxyAuth(session)) return;
    // A session which has lasted, or whose clock went back since, may be over for the
    // server alone: it is replaced once, like any session which ends. The next one has
    // not lasted when it is refused in its turn.
    const since = this.security.connectedSince;
    const now = this.dependencies.now();
    const elapsed = since === undefined ? 0 : now - since;
    if (
      elapsed >= STABLE_CONNECTION_MS ||
      elapsed < -CLOCK_TOLERANCE_MS ||
      // By less than this connection has lasted: nothing may have read that clock since.
      this.followSessionClock(active) ||
      isOverOnceClockIsRight(session, now)
    ) {
      await this.expireSession();
      await this.reconnectAfterExpiry();
      return;
    }
    const token = this.persisted.auth?.accessToken;
    // Repeated rejection invalidates this session. A deliberate Retry can
    // obtain fresh credentials; do not automatically loop on authentication failures.
    await this.enterFailure(new LocalError("proxy_authentication_failed"), id, false);
    void this.safeRevoke(session.id, token);
  }

  private async doInitialize(observer?: ConnectionRecorder): Promise<void> {
    const startupGeneration = ++this.startupGeneration;
    this.startupInProgress = true;
    for (const failure of this.startupProxyFailures) failure.generation = startupGeneration;
    let recoveringUnreadStorage = this.startupStorageRecovery;
    const repairingGuardFailure = this.startupGuardFailure;
    let restoringStoredSession: ProxySession | null = null;
    // Readability belongs to this restoration attempt, including guard-repair retries.
    this.startupSecondaryStorageLoaded = false;
    // Set again by the refusals below, which the compiler cannot follow.
    this.startupGuardFailure = null as AppErrorCode | null;
    const scheduledRetryAt = this.restorationRetryAt;
    this.restorationRetryAt = null;
    let stopSettled = undefined as (() => void) | undefined;
    let findingStop = true;
    /** A stop left to finish shortens the native reads from the first ones, the guard's included. */
    const hurryUnfinishedStop = () => {
      if (findingStop && this.unfinishedStop()) stopSettled ??= hurryNativeReads();
    };
    // The answer which the disk still owes to a start-up which gave it up.
    let lateDisk: Promise<void> | undefined;
    let guardFailure: Error | undefined;
    const noteGuardFailure = (error: unknown) => {
      this.credentialsAllowed = false;
      guardFailure ??= error instanceof Error ? error : new SafetyError("traffic_guard_failed");
    };
    // The allowance of a verified connection stayed in place while no worker ran.
    // Withdrawing it to grant it again a moment later protects nothing more, and fails
    // the requests which pages send meanwhile: it is kept while everything it relies
    // on is found exactly in place, and withdrawn at the first thing which is not.
    let keepAllowance = repairingGuardFailure === null && (await this.allowanceStandsAtStartup());
    // Whether the guard was found standing open in place of being closed and rewritten.
    // Assigned inside the mutation below, which the compiler cannot follow.
    let guardFoundOpen = false as boolean;
    /** A guard which refused: the stores stay readable, their credentials wait for a repair. */
    const refuseForGuard = async (failure: Error) => {
      // A refused guard does not make readable account/session stores unknown.
      // Keep their credentials durable, but never expose or renew them until repair.
      this.credentialsAllowed = false;
      this.activeSession = null;
      this.authorizedSessionId = null;
      this.startupGuardFailure = mapError(failure);
      await this.dependencies.alarms.clearAll().catch(() => undefined);
      // In its turn: written during a choice of location, it would store the previous one.
      if (isLocalFault(failure))
        await this.withStateMutation(() => this.scheduleRestoration(scheduledRetryAt));
      await this.inspectSafety();
      this.publish({
        protected: false,
        activeLocationId: null,
        status: "error",
        error: this.startupGuardFailure,
      });
    };
    /** Withdraws a kept allowance. True when the guard refused: the start-up ends there. */
    const forfeitAllowance = async (): Promise<boolean> => {
      if (!keepAllowance) return false;
      keepAllowance = false;
      if (!guardFoundOpen) {
        // As the first instruction of a start-up which keeps nothing: a refusal is
        // noted, and dealt with where that start-up deals with it.
        await this.dependencies.safety.suspend().catch(noteGuardFailure);
        return false;
      }
      // What that start-up has done by now: closed, rewritten, inspected, published.
      await this.withStateMutation(async () => {
        await this.blockSafety(this.security.killSwitchEnabled).catch(noteGuardFailure);
        if (guardFailure) return;
        await this.inspectSafety();
        this.publish({ protected: false });
      });
      if (!guardFailure) return false;
      // Refused here as it may be at the first instruction, and repaired the same way:
      // that start-up reports it before it looks at the account or the session.
      await refuseForGuard(guardFailure);
      return true;
    };
    try {
      if (!keepAllowance) {
        // Read again below, with the other stores: here, nothing depends on it.
        if (this.startupStorageLoaded) hurryUnfinishedStop();
        else void this.readStopOrder().then(hurryUnfinishedStop, () => undefined);
        await this.dependencies.safety.suspend().catch(noteGuardFailure);
      }
      if (!this.startupStorageLoaded) {
        // The one wait for a disk which takes seconds to open. Nothing is read, written or
        // decided before it: every deadline below is for a store which has opened.
        const { storage } = this.dependencies;
        const open = storage.opened?.bind(storage);
        if (open)
          await diskRead(open).catch((error: unknown) => {
            if (isSilence(error)) lateDisk = open();
            lateDisk?.catch(() => undefined);
            throw error;
          });
        await this.dependencies.storage.configureTrustedContexts();
        // The account observer must share the same deadline as its caller. A late
        // read must never reattach an account after logout.
        this.persisted = await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) =>
          wait(this.dependencies.storage.readPersisted(wait)),
        );
        const { autoConnect, selectedLocationId } = this.persisted;
        const [stored] = await boundedRead(
          Promise.all([
            this.dependencies.securityStorage.read(autoConnect, selectedLocationId, false),
            this.readStopOrder(),
          ]),
        );
        // Migration is a write. Start it only after the read succeeded, and await it
        // to completion before another command can change the stored intent.
        const restored = stored ?? securityFromLegacy(autoConnect, selectedLocationId);
        if (!stored) await this.dependencies.securityStorage.write(restored);
        this.security = restored;
        this.storedSecurityKey = securityKey(this.security);
        this.startupStorageLoaded = true;
        await this.restoreHistoricalCleanup();
      }
      const unfinishedStop = this.unfinishedStop();
      hurryUnfinishedStop();
      findingStop = false;
      if (unfinishedStop) {
        // Whatever the worker which received it left in place is released, never restored.
        recoveringUnreadStorage = "temporary_guard";
        this.security = { ...this.security, protectionRequested: false };
      } else if (stopSettled) {
        // A connection asked for since has withdrawn that order: its reads are patient again,
        // and so is the closing of the guard which that order had cut short.
        stopSettled();
        stopSettled = undefined;
        if (guardFailure && isSilence(guardFailure) && this.startupStopRequests === 0) {
          guardFailure = undefined;
          await this.dependencies.safety.suspend().catch(noteGuardFailure);
        }
      }
      // The session of a requested protection depends on that database, which opens apart.
      const restoring = () =>
        this.security.protectionRequested &&
        this.persisted.profile !== null &&
        this.startupStopRequests === 0;
      if (restoring()) {
        // An allowance found in place outlasts a busy moment, never that whole patience: one
        // second, then another if its route is still ours. A stop asked for ends both.
        const opened = () => this.deviceDatabaseOpened(STARTUP_PREFLIGHT_TIMEOUT_MS);
        if (keepAllowance && !(await opened()) && restoring()) {
          const held = await boundedRead(this.dependencies.proxy.assertControllable()).then(
            () => true,
            () => false,
          );
          if (!held || (!(await opened()) && restoring())) await forfeitAllowance();
        }
        if (restoring() && !(await this.deviceDatabaseOpened())) {
          lateDisk = this.dependencies.identity.opened?.();
          lateDisk?.catch(() => undefined);
        }
      }
      // Retry unread secondary stores without resurrecting account/preferences
      // that an explicit disconnect or logout has already changed in memory.
      await this.cleanup.initialize();
      this.restoreCleanupForAccount();
      await this.exclusions.initialize();
      if (this.security.withdrawnExclusions !== undefined) {
        this.exclusions.withdrawStored(this.security.withdrawnExclusions);
        await this.exclusions.writeSettled().catch(() => undefined);
      }
      // Finish restoring the saved intent before a pending exclusion journal can
      // release its temporary guard. A guard that preceded the failed read (or
      // could not be inspected) remains protection requested across that recovery.
      if (recoveringUnreadStorage === "preserve_guard" && !this.security.protectionRequested) {
        if (await this.temporaryGuardRecorded()) recoveringUnreadStorage = "temporary_guard";
        else {
          this.security = { ...this.security, protectionRequested: true };
          await this.writeSecurity();
        }
      }
      // The stores may have changed since they were found in place.
      if (this.exclusions.pending || !this.security.protectionRequested) await forfeitAllowance();
      const profile = this.persisted.profile;
      const preferences = this.dependencies.preferences;
      const unverified = !!(
        profile &&
        preferences &&
        (this.security.protectionRequested || this.exclusions.pending) &&
        !(await boundedRead(preferences.matches(profile.userId)).catch(() => false))
      );
      if (unverified) {
        preferences.invalidate();
        await forfeitAllowance();
        if (this.security.protectionRequested) {
          this.dependencies.proxy.configureExclusions?.([]);
          this.dependencies.safety.configureExclusions?.([]);
          await this.blockSafety(true).catch(noteGuardFailure);
        }
      }
      // A change which failed once committed, or before its journal was kept, left its guard.
      // The list read again says nothing of it, and no session is ever authorized under it.
      const guardLeft =
        this.security.protectionRequested &&
        !unverified &&
        this.dependencies.safety.hasExclusionGuard?.() === true;
      if (this.exclusions.pending || guardLeft) {
        // A pending journal created before the marker was introduced may need a
        // fresh guard during recovery, even when no connection was requested.
        await this.prepareExclusionGuard();
        await fromStorage(this.exclusions.apply(unverified)).catch(noteGuardFailure);
        if (!guardFailure && !this.security.protectionRequested) await this.releaseExclusionGuard();
      }
      await this.inspectSafety();
      // An interrupted first write or failed release may have left a durable guard.
      if (
        (this.safetyStatus.filterActive || this.safetyStatus.trafficBlocked) &&
        !this.security.protectionRequested &&
        recoveringUnreadStorage === "none" &&
        // An earlier worker marked the guard as temporary, including when a policy
        // edit already committed but the worker stopped before releasing its guard.
        (await this.temporaryGuardRecorded())
      )
        recoveringUnreadStorage = "temporary_guard";
      if (
        (this.safetyStatus.filterActive || this.safetyStatus.trafficBlocked) &&
        !this.security.protectionRequested &&
        recoveringUnreadStorage !== "temporary_guard"
      ) {
        this.security = { ...this.security, protectionRequested: true };
        await this.writeSecurity();
      }
      if (profile && preferences) {
        await this.preparePreferences(profile.userId).catch(noteGuardFailure);
        if (unverified && preferences.ready(profile.userId) && !guardFailure)
          await this.exclusions.initialize();
        if (guardFailure) await forfeitAllowance();
      }
      const operation = this.startOperation(observer);
      const currentDeviceId =
        this.persisted.profile && !this.persisted.pendingDeviceCleanup
          ? await this.deviceIdForDisplay(this.persisted.profile.userId)
          : null;
      const cachedAccount = await this.restoreAccountCache();
      // A recent refresh is not repeated by every worker: the popup asks for one when it
      // opens, and a connection reads the subscription and the catalogue itself.
      const cachedAge = cachedAccount ? this.dependencies.now() - cachedAccount.refreshedAt : -1;
      const accountFresh =
        cachedAccount !== null &&
        // An empty catalogue is more likely a passing answer than the offer: it is asked again.
        cachedAccount.locations.length > 0 &&
        this.persisted.subscription !== null &&
        cachedAge >= 0 &&
        cachedAge < ACCOUNT_REFRESH_INTERVAL_MS;
      const restoredSelection =
        this.security.selectedLocationId ?? this.persisted.selectedLocationId;
      // What was read since the refusal which this attempt repairs: a command which awaits
      // the attempt may choose one of these locations.
      const { profile: shown, locations, locationsStatus, locationsError } = this.snapshot;
      const kept =
        repairingGuardFailure !== null &&
        shown !== null &&
        shown.userId === this.persisted.profile?.userId &&
        (locations.length > 0 || locationsStatus !== "idle");
      this.snapshot = {
        ...EMPTY_SNAPSHOT,
        logoutOutcome: this.persisted.auth ? null : this.snapshot.logoutOutcome,
        profile: this.persisted.profile,
        subscription: this.persisted.subscription,
        // The kept catalogue stands for this worker's first one, with its idle default.
        selectedLocationId:
          accountFresh && !this.security.protectionRequested
            ? selectLocation(restoredSelection, cachedAccount.locations)
            : restoredSelection,
        currentDeviceId,
        // Kept rows are shown at once. Unless recent, they await the refresh below.
        ...(cachedAccount ? { locations: cachedAccount.locations } : {}),
        ...(accountFresh ? { locationsStatus: "ready" as const } : {}),
        ...(kept ? { locations, locationsStatus, locationsError } : {}),
      };
      if (this.security.protectionRequested) {
        await this.withStateMutation(async () => {
          await this.dependencies.proxy.assertControllable().catch(noteGuardFailure);
          if (keepAllowance) {
            await this.inspectSafety();
            if (
              guardFailure ||
              !this.isTrafficAllowed() ||
              (this.security.webRtcProtectionEnabled && !this.safetyStatus.webRtcProtected)
            )
              keepAllowance = false;
            // Nothing is published either: no state stands between sleep and restoration.
            else guardFoundOpen = true;
          }
          if (keepAllowance) return;
          await this.blockSafety(this.security.killSwitchEnabled).catch(noteGuardFailure);
          await this.inspectSafety();
          // A cause which is already known is never missing from what is shown meanwhile.
          this.publish({
            protected: false,
            ...(guardFailure ? { status: "error", error: mapError(guardFailure) } : {}),
          });
        });
      }
      const transient = await boundedRead(this.dependencies.storage.readTransient());
      if (transient.cleanupUncertain) await this.recordCleanupUncertainty();
      if (transient.proxySession)
        this.sessionRenewals.set(transient.proxySession, {
          refreshAttempts: transient.refreshAttempts,
          ...(transient.refreshRetryAt === undefined
            ? {}
            : { refreshRetryAt: transient.refreshRetryAt }),
        });
      // Migrate sessions created before the durable ledger was introduced.
      // Do this before clearing expired-account or browser-session credentials.
      const owner = this.persisted.profile?.userId;
      const deviceRecovery =
        owner && restoring()
          ? await boundedRead(this.dependencies.identity.getRecovery(owner))
          : null;
      if (
        !owner &&
        [
          ...(transient.proxySession ? [transient.proxySession] : []),
          ...transient.retiredSessions,
        ].some((session) => Date.parse(session.expiresAt) > this.dependencies.now())
      )
        // A sanitized account cannot supply ownership for surviving legacy IDs.
        // Preserve their unresolved cleanup without assigning them to a new login.
        await this.recordCleanupUncertainty();
      if (owner) {
        if (transient.proxySession) await this.cleanup.add(owner, transient.proxySession);
        for (const session of transient.retiredSessions)
          await this.cleanup.add(owner, { id: session.sessionId, expiresAt: session.expiresAt });
        this.restoreCleanupForAccount();
      }
      this.startupSecondaryStorageLoaded = true;
      this.startupStorageRecovery = "none";
      this.retiredSessions = transient.retiredSessions.filter(
        ({ expiresAt }) => Date.parse(expiresAt) > this.dependencies.now(),
      );
      // What refuses to guard the browser, such as another extension holding the proxy,
      // does not keep it from being released.
      if (guardFailure && !unfinishedStop) {
        const kept = transient.proxySession;
        // Without the kill switch, a route which refuses every page only waits for a
        // session which the repair restores.
        if ((!kept || this.isProxyExpired(kept)) && !this.requiresBlockingGuard())
          await this.dependencies.proxy.clear().catch(() => undefined);
        await refuseForGuard(guardFailure);
        return;
      }
      if (unfinishedStop === "logout" && this.persisted.auth) {
        this.beginDiagnosticAccountChange();
        void this.runStop((localDone) => this.logoutInitialized(localDone));
        // As for the command itself: the server is not waited for.
        await this.currentStop();
        return;
      }
      if (unfinishedStop) {
        const token = this.persisted.auth?.accessToken;
        const left = [
          ...(transient.proxySession ? [transient.proxySession.id] : []),
          ...this.retiredSessionIds(),
        ];
        try {
          const refused = await this.withStateMutation(() =>
            this.releaseProtection(this.operationId),
          );
          if (refused) throw asError(refused);
          this.stopCarriedOut();
        } catch (error) {
          await refuseForGuard(asError(error));
          return;
        }
        void this.safeRevokeMany(left, token);
        // From here on it is the start-up of a browser which is not connected.
        recoveringUnreadStorage = "none";
        transient.proxySession = null;
        transient.retiredSessions = [];
      }
      // An explicit stop may need these stores, but must never restore their
      // credentials or start a replacement connection while it awaits startup.
      if (this.startupStopRequests > 0) {
        await forfeitAllowance();
        return;
      }
      const restoredAuth = this.persisted.auth;
      const sessions = this.dependencies.accountSessions;
      if (restoredAuth && sessions?.status(restoredAuth).kind === "pending") {
        if (this.hasValidApiSession()) {
          // The previous right is still valid. Reconcile the stored request in parallel.
          sessions.touch(restoredAuth.accessToken);
        } else {
          // The previous deadline says nothing about a conversion or renewal whose
          // response was lost. Keep the guard closed while we recover that response.
          if (await forfeitAllowance()) return;
          this.assertNoStartupStop();
          this.credentialsAllowed = false;
          const wait = new AbortController();
          this.startupRotationWait = wait;
          try {
            await beforeDeadline(
              this.reconcileExpiredRotation(restoredAuth.accessToken, wait.signal).catch(
                () => undefined,
              ),
              API_TIMEOUT_MS,
            );
          } finally {
            this.startupRotationWait = null;
            wait.abort();
          }
          this.assertNoStartupStop();
          if (sessions.status(restoredAuth).kind === "pending" && !this.hasValidApiSession()) {
            // A timeout or backoff keeps the original durable request for a later
            // restoration. A stop may still clear it explicitly.
            await refuseForGuard(new NetworkError("network"));
            const retryAt = this.dependencies.now() + REFRESH_RETRY_MS;
            await this.dependencies.alarms.scheduleReconnect(retryAt).then(
              () => {
                // Not stored: a worker which starts before the alarm tries at once.
                if (this.security.protectionRequested) this.restorationRetryAt = retryAt;
                this.publish({});
              },
              () => undefined,
            );
            return;
          }
        }
      }
      if (!this.hasValidApiSession()) {
        if (await forfeitAllowance()) return;
        const logoutOutcome = this.persisted.auth ? null : this.snapshot.logoutOutcome;
        // Nobody is signed in and nothing is in place: there is no account to remove
        // and nothing to release, at this start-up as at most of those of such a profile.
        if (
          recoveringUnreadStorage === "none" &&
          repairingGuardFailure === null &&
          isEmptyAccount(this.persisted) &&
          (await this.nothingInPlace(transient))
        ) {
          this.forgetReleasedProtection();
          this.credentialsAllowed = false;
          this.activeSession = null;
          this.snapshot = { ...EMPTY_SNAPSHOT, error: null };
          this.emit();
        } else
          await this.clearInvalidAccount(
            this.accountRefusalPending()
              ? "unauthorized"
              : this.persisted.auth
                ? "api_token_expired"
                : null,
            "startup",
          );
        if (logoutOutcome) this.publish({ logoutOutcome });
        return;
      }
      await this.withStateMutation(() => this.lapseCreationUncertainty(false));
      // An unanswered creation suspends the retries for as long as its marker stands,
      // which a refusal with a cause of its own can make longer than any session lives.
      if (this.security.proxyCreationUncertain) this.retrySuspendingTokens.add(this.requireToken());
      // The session it may have left is cleanup to report, and that has a time of its
      // own: the historical marker, raised with every unanswered creation, ends once
      // that session has expired. It alone says what a logout must report.
      if (this.historicalCleanupUncertain) this.uncertainCreationTokens.add(this.requireToken());
      const restoredConfiguration =
        transient.proxySession &&
        (await this.dependencies.proxy.isActiveConfiguration(transient.proxySession));
      if (
        this.security.protectionRequested &&
        !deviceRecovery?.pending &&
        transient.proxySession &&
        !this.isProxyExpired(transient.proxySession) &&
        !restoredConfiguration
      )
        // Control lost since the initial guard also unconfigures this session. Refuse
        // before consuming TLS failures: like the guard's refusal, a control refusal keeps
        // the session, its budget and its endpoint's failures for the startup repairing it.
        // An inconclusive check proves no loss: the restoration below checks control again
        // with the session marked as restoring, which a repair then preserves.
        await this.dependencies.proxy.assertControllable().catch((error: unknown) => {
          if (error instanceof ProxyControlError) throw error;
        });
      const restoredSessionForFailure = transient.proxySession;
      const startupProxyFailure =
        (restoredConfiguration === true || repairingGuardFailure !== null) &&
        restoredSessionForFailure &&
        this.startupProxyFailures.find(
          (failure) =>
            failure.generation === startupGeneration &&
            failure.host === restoredSessionForFailure.host.toLowerCase() &&
            failure.port === restoredSessionForFailure.port,
        );
      // Consume only an endpoint actually restored in this startup generation or, when this
      // startup repairs a refusal, the saved one: that refusal kept the session with the
      // failures recorded since, including during this startup.
      // Never authorize credentials already known to have failed TLS.
      if (
        (startupProxyFailure || this.startupProxyFailureOverflow) &&
        this.security.protectionRequested
      ) {
        if (await forfeitAllowance()) return;
        this.startupProxyFailures.splice(0, this.startupProxyFailures.length);
        this.startupProxyFailureOverflow = false;
        await this.enterFailure(
          new LocalError(startupProxyFailure ? startupProxyFailure.error : "proxy_unavailable"),
          operation.id,
        );
        return;
      }
      this.startupProxyFailures.splice(0, this.startupProxyFailures.length);
      this.startupProxyFailureOverflow = false;
      if (
        this.security.protectionRequested &&
        !deviceRecovery?.pending &&
        transient.proxySession &&
        !this.isProxyExpired(transient.proxySession) &&
        (restoredConfiguration || (await this.dependencies.proxy.isGuardedConfiguration()))
      ) {
        const restoredSession = transient.proxySession;
        restoringStoredSession = restoredSession;
        // A configuration which must be written again is not one found in place.
        if (!restoredConfiguration && (await forfeitAllowance())) return;
        await this.withStateMutation(async () => {
          this.activeSession = restoredSession;
          this.snapshot.activeLocation = transient.activeLocation ?? null;
          this.credentialsAllowed = true;
          if (!restoredConfiguration) {
            await this.dependencies.proxy.apply(restoredSession);
            this.assertCurrent(operation.id);
          }
          if (transient.refreshAttempts > 0 && transient.refreshRetryAt === undefined) {
            transient.refreshRetryAt = this.dependencies.now() + REFRESH_RETRY_MS;
            await this.writeTransient(transient);
          }
          const now = this.dependencies.now();
          // A session issued later than now tells that the clock was set back, not for how
          // long it has already served: only a renewal gives it dates to rely on. Should
          // that fail, it ends no later than if it had been issued now.
          const setBack = now < localIssue(restoredSession) - CLOCK_TOLERANCE_MS;
          if (setBack) {
            setClockLag(restoredSession, Date.parse(restoredSession.issuedAt) - now);
            this.undatedSession = { session: restoredSession, readAt: this.monotonicNow() };
            // Set by the same clock. A delay of the server is kept apart from it.
            if (transient.refreshRetryAt !== undefined)
              transient.refreshRetryAt = Math.min(transient.refreshRetryAt, now + REFRESH_RETRY_MS);
            // Refused, the next worker finds the same dates and corrects them again.
            await this.writeTransient(transient).catch(() => undefined);
            this.assertCurrent(operation.id);
          }
          const resumeAt = this.refreshResumeAt(restoredSession, transient);
          const renewAt = setBack
            ? now + CLOCK_TOLERANCE_MS
            : computeRefreshAt(restoredSession, now);
          const refreshAt = resumeAt === null ? null : Math.max(renewAt, resumeAt);
          // A renewal asked for early which failed leaves the session its own time to be
          // renewed at. Until that time comes close, nothing is being refreshed.
          const refreshing =
            resumeAt !== null &&
            refreshAt !== null &&
            transient.refreshAttempts > 0 &&
            refreshAt <= Math.max(resumeAt, now + REFRESH_RETRY_MS);
          await this.dependencies.alarms.scheduleSession(restoredSession, refreshAt);
          await this.authorizeSession(restoredSession, operation.id);
          // A stop arriving as authorization resolves must neither see a protected
          // restore nor keep the traffic allowance just granted for it.
          if (this.startupStopRequests > 0) await this.blockSafety(this.security.killSwitchEnabled);
          this.assertNoStartupStop();
          this.publish({
            status: refreshing ? "refreshing" : "connected",
            protected: true,
            activeLocationId: restoredSession.locationId,
            selectedLocationId: this.security.selectedLocationId ?? restoredSession.locationId,
            error: this.security.proxyCreationUncertain
              ? "proxy_creation_uncertain"
              : this.security.capacityBlockedLocationId
                ? "server_full"
                : null,
          });
        });
        if (!accountFresh) void this.hydrateAccountBestEffort(observer);
        return;
      }
      // Nothing is restored: the allowance has nothing left to stand for.
      if (await forfeitAllowance()) return;
      // Refuse credentials before the control check below: both its outcomes withdraw them.
      this.credentialsAllowed = false;
      const unrestoredSession = transient.proxySession;
      if (
        this.security.protectionRequested &&
        !deviceRecovery?.pending &&
        unrestoredSession &&
        !this.isProxyExpired(unrestoredSession)
      )
        // Control lost after the early check also makes our guard route ineffective, which
        // the guarded test above reports only as an unguarded route. Refuse before clearing:
        // like the early check's refusal, this keeps the session and its budget for the
        // startup repairing it. An inconclusive check proves no loss: the clearing proceeds.
        // So does a TLS failure of its endpoint recorded after the earlier ones were consumed
        // or dropped, also during this check: the guarded restoration would have refused it.
        await this.dependencies.proxy.assertControllable().catch((error: unknown) => {
          if (error instanceof ProxyControlError && !this.hasProxyRefusal(unrestoredSession))
            throw error;
        });
      // A worker starts at the first request after each pause, most often with nothing
      // requested and nothing in place. Clearing and releasing all of it again changes
      // nothing then, at the cost of a dozen writes: it is done when something is found.
      const pristine =
        !this.security.protectionRequested &&
        recoveringUnreadStorage === "none" &&
        repairingGuardFailure === null &&
        (await this.nothingInPlace(transient));
      if (this.security.protectionRequested) {
        await this.clearTransientCredentials();
        await this.dependencies.alarms.clearAll();
        // The permission may have been granted while no worker ran.
        if (
          await this.dependencies.proxy.assertControllable().then(
            () => this.liftPermissionSuspension(),
            () => false,
          )
        )
          await this.writeSecurity();
        await this.withStateMutation(async () => {
          // Given back while no worker ran.
          await this.resumeAfterHold(operation.id);
          // An update of this extension may give it the setting under a VPN in service.
          if (
            (this.security.heldSince ?? this.security.connectedSince) !== undefined &&
            !this.security.retrySuspended &&
            (this.reconnectDueAt() ?? 0) <= this.dependencies.now() &&
            (await this.wouldDisplaceProxy())
          )
            await this.waitForSetting(this.security.heldSince);
        });
        if (this.security.retrySuspended || this.security.proxyCreationUncertain) {
          await this.scheduleCreationDeadline();
          this.publish({
            protected: false,
            status: "error",
            // A refusal only the user can resolve is still what suspends protection. A
            // cause which was not stored is not known: none is made up for it.
            error: this.suspendedFailure(),
          });
          if (!accountFresh) void this.hydrateWaitingAccount(cachedAccount, observer);
          return;
        }
        const due = this.reconnectDueAt();
        if (due && due > this.dependencies.now()) {
          await this.dependencies.alarms.scheduleReconnect(due);
          // Nothing failed: the setting which another extension held came back.
          const resuming = this.security.heldSince !== undefined && !this.security.retryCause;
          this.publish({
            protected: false,
            status: resuming ? "disconnected" : "error",
            error: resuming
              ? null
              : (this.security.retryCause ??
                // A delay which the server imposed is a reason of its own.
                (this.security.nextRetryAt === this.security.retryNotBefore
                  ? "rate_limited"
                  : "proxy_unavailable")),
          });
          if (!accountFresh) void this.hydrateWaitingAccount(cachedAccount, observer);
        } else
          this.startupConnection = () =>
            this.connectInitialized(this.security.selectedLocationId, false, observer);
        return;
      }
      if (pristine) this.forgetReleasedProtection();
      else {
        // The stored intent and the absence of an interrupted connection are
        // known. Release includes clearing alarms and transient storage. A failed
        // step needs another release, never a request to start a connection.
        try {
          const refused = await this.withStateMutation(() => this.releaseProtection(operation.id));
          if (refused) throw asError(refused);
        } catch (error) {
          if (!this.isCurrent(operation.id)) return;
          await refuseForGuard(asError(error));
          return;
        }
      }
      this.publish({
        status: this.persisted.auth ? "disconnected" : "logged_out",
        protected: false,
        activeLocationId: null,
      });
      // Local policy restoration must not wait for remote account reads: the
      // Firefox request guard also awaits initialization when VPN is disconnected.
      if (!accountFresh) void this.hydrateAccountBestEffort(observer);
    } catch (error) {
      if (keepAllowance) {
        // Every path below was written for a guard closed since the first instruction,
        // and for what a start-up which keeps nothing has done by the time it restores:
        // the rules rewritten, and WebRTC restricted while requests are blocked. Each
        // step is attempted whatever the others do; the error being handled stands.
        keepAllowance = false;
        await (
          guardFoundOpen
            ? this.blockSafety(this.security.killSwitchEnabled)
            : this.dependencies.safety.suspend()
        ).catch(() => undefined);
      }
      if (
        this.startupStopRequests > 0 &&
        error instanceof DOMException &&
        error.name === "AbortError"
      ) {
        this.credentialsAllowed = false;
        this.activeSession = null;
        this.authorizedSessionId = null;
        return;
      }
      let errorCode = mapError(error);
      if (
        restoringStoredSession &&
        this.security.protectionRequested &&
        (errorCode === "session_expired" ||
          (error instanceof AlarmNotScheduledError &&
            error.alarmName === ALARM_EXPIRY &&
            this.isProxyExpired(restoringStoredSession)))
      ) {
        // The expiry alarm can be consumed before its verification finishes and
        // its handler awaits this restoration. Retire the session here in either case.
        await this.expireSession();
        if (this.takeExpiryReconnection())
          this.startupConnection = () =>
            this.connectInitialized(this.security.selectedLocationId, false, observer);
        return;
      }
      // Lost control also unconfigures a restoring session, which its configuration
      // checks and proxy write report as unavailable. Unless TLS refused the session
      // itself, report the control refusal instead: it stays repairable.
      if (
        restoringStoredSession &&
        errorCode === "proxy_unavailable" &&
        !this.hasProxyRefusal(restoringStoredSession)
      ) {
        // Every exit below refuses credentials: never lend them during this check.
        this.credentialsAllowed = false;
        errorCode = await this.dependencies.proxy
          .assertControllable()
          .then(() => errorCode, mapError);
      }
      if (
        this.startupSecondaryStorageLoaded &&
        (this.startupGuardFailure ||
          (repairingGuardFailure &&
            restoringStoredSession &&
            this.security.protectionRequested &&
            !this.isProxyExpired(restoringStoredSession) &&
            !isUnauthorized(error) &&
            !this.hasProxyRefusal(restoringStoredSession)) ||
          errorCode === "host_permissions_required" ||
          errorCode === "private_browsing_required" ||
          errorCode === "proxy_controlled_by_extension" ||
          errorCode === "proxy_controlled_by_policy")
      ) {
        // Permissions or proxy control may disappear at any awaited restoration
        // boundary; such refusals stay repairable, like the initial guard's.
        // Secondary alarm failures cannot turn a repairable refusal into cleanup.
        this.credentialsAllowed = false;
        this.activeSession = null;
        this.authorizedSessionId = null;
        this.startupGuardFailure ??= errorCode;
        await this.dependencies.safety.suspend().catch(() => undefined);
        await this.dependencies.alarms.clearAll().catch(() => undefined);
        if (isLocalFault(error)) await this.scheduleRestoration(scheduledRetryAt);
        await this.inspectSafety();
        this.publish({
          protected: false,
          activeLocationId: null,
          status: "error",
          error: this.startupGuardFailure,
        });
        return;
      }
      if (!this.startupSecondaryStorageLoaded) {
        // Unknown account/security data is not an empty account. Preserve both
        // stores and transient credentials until a later read can recover them.
        const previousSafety =
          this.startupStorageRecovery === "none"
            ? await this.dependencies.safety.inspect().catch(() => null)
            : null;
        if (!this.startupStorageLoaded && lateDisk && (await this.answersNow(lateDisk))) {
          // It opened while the rules were read, often from the same disk: nothing has
          // been decided or written yet, and whoever waits is given the state itself.
          return await this.doInitialize(observer);
        }
        // Rules which did not answer tell no earlier guard from one added here, and a write
        // would wait with them. What is in place stays, for the next attempt to read.
        const unread = previousSafety?.filterUnread === true;
        if (this.startupStorageRecovery === "none" && !unread) {
          // Only a guard that we added to a verified unguarded browser may be
          // released after re-reading an explicit disconnected preference.
          // Existing or unverifiable guards still imply interrupted protection.
          this.startupStorageRecovery =
            previousSafety?.blockingScope === "none" &&
            !previousSafety.filterActive &&
            !previousSafety.trafficBlocked
              ? "temporary_guard"
              : "preserve_guard";
        }
        this.credentialsAllowed = false;
        if (!this.startupStorageLoaded)
          this.security = { ...this.security, protectionRequested: true };
        // Its record, under a key of its own, is started first but never awaited: this path
        // exists because storage misbehaves, and a slow write must not delay the guard it
        // describes. A worker stopped before the recovery then leaves the next one a guard
        // to release, not to connect for.
        if (this.startupStorageRecovery === "temporary_guard") void this.recordTemporaryGuard();
        let reported: AppErrorCode = "storage_unavailable";
        if (unread) this.safetyStatus = previousSafety;
        else {
          try {
            // A policy not yet read cannot permit exclusions in the recovery guard.
            this.dependencies.safety.configureExclusions?.([]);
            await this.blockSafety(true);
          } catch {
            reported = "traffic_guard_failed";
          }
          await this.inspectSafety();
        }
        this.publish({ protected: false, status: "error", error: reported });
        // Its answer is worth more than the alarm, which may wait for the same disk.
        void lateDisk
          ?.then(() => this.initialization?.catch(() => undefined))
          .then(() => (this.startupSecondaryStorageLoaded ? undefined : this.initialize()))
          .catch(() => undefined);
        // The alarm which started this worker may have been the last one set.
        await this.dependencies.alarms
          .scheduleReconnect(this.dependencies.now() + REFRESH_RETRY_MS)
          .catch(() => undefined);
        return;
      }
      // Even corrupt/unreadable account storage must not remove an existing persistent guard.
      this.security = { ...this.security, protectionRequested: true };
      // A proxy which refused the restored session, or a local refusal, ends no retry.
      const refused = !!restoringStoredSession && this.hasProxyRefusal(restoringStoredSession);
      await this.enterFailure(error, this.operationId, refused || isLocalFault(error));
    } finally {
      findingStop = false;
      stopSettled?.();
      this.startupInProgress = false;
      if (this.startupSecondaryStorageLoaded && !this.startupGuardFailure) {
        this.startupProxyFailures.splice(0, this.startupProxyFailures.length);
        this.startupProxyFailureOverflow = false;
      }
    }
  }

  /**
   * Awaited before the first use of the device in a worker, never under the state lock. A
   * database which does not open is reported by the read which follows.
   */
  private async deviceDatabaseOpened(within?: number): Promise<boolean> {
    const { identity } = this.dependencies;
    const open = identity.opened?.bind(identity);
    if (!open) return true;
    const answer = within ? withReadDeadline(within, (wait) => wait(open())) : diskRead(open);
    return answer.then(
      () => true,
      () => false,
    );
  }

  /** Whether it has answered, or does within a second when no stop waits for it. */
  private async answersNow(late: Promise<void>): Promise<boolean> {
    const patience = this.startupStopRequests > 0 ? 0 : STARTUP_PREFLIGHT_TIMEOUT_MS;
    return withReadDeadline(patience, (wait) => wait(late)).then(
      () => true,
      () => false,
    );
  }

  /**
   * A restoration which a browser call or a local store stopped, by a refusal or a silence,
   * is made again by an alarm, as often as a connection which they stop. The browser stays
   * blocked meanwhile. A reader which tried in between leaves that alarm its time.
   */
  private async scheduleRestoration(scheduledAt: number | null): Promise<void> {
    const used = this.security.limitedRetries ?? 0;
    const pending = scheduledAt !== null && scheduledAt > this.dependencies.now();
    if (!pending && used >= MAX_LIMITED_RETRIES) return;
    const retryAt = pending ? scheduledAt : this.dependencies.now() + this.retryDelay(used);
    if (!pending) this.security = { ...this.security, limitedRetries: used + 1 };
    try {
      await persistently(async () => {
        await this.writeRetryRecord();
        await this.dependencies.alarms.scheduleReconnect(retryAt);
      });
      this.restorationRetryAt = retryAt;
    } catch {
      // Without its record or its alarm, the next command or event tries again.
    }
  }

  /**
   * Before anything is touched, on the first restoration of a worker: whether the
   * protected connection which storage describes is still exactly in place. The account,
   * the unexpired session, the saved exclusions, the proxy configuration and the rules
   * are read; nothing is written. Any doubt, or a platform which cannot attest its
   * rules, answers no: the guard is then closed first, as it always was. So does a
   * read which has not answered within its deadline: what it would say is given up, and
   * the allowance does not stand unchecked meanwhile. Never throws.
   */
  private async allowanceStandsAtStartup(): Promise<boolean> {
    if (!this.dependencies.safety.verifyAllowance) return false;
    // An expired preflight must not start a later read of the policy once restoration
    // has handed it to user edits. Share the deadline across all three read stages.
    const found = await withReadDeadline(
      this.dependencies.startupPreflightTimeoutMs ?? STARTUP_PREFLIGHT_TIMEOUT_MS,
      (wait) => this.readStandingAllowance(wait),
    );
    return found && this.startupStopRequests === 0;
  }

  private async readStandingAllowance(wait: WaitForRead): Promise<boolean> {
    const safety = this.dependencies.safety;
    if (
      !safety.verifyAllowance ||
      this.startupStorageLoaded ||
      this.startupStorageRecovery !== "none" ||
      this.startupStopRequests > 0 ||
      this.startupProxyFailures.length > 0 ||
      this.startupProxyFailureOverflow
    )
      return false;
    try {
      const [persisted, transient] = await wait(
        Promise.all([
          this.dependencies.storage.readPersisted(wait, false),
          this.dependencies.storage.readTransient(),
        ]),
      );
      const session = transient.proxySession;
      if (
        !session ||
        this.isProxyExpired(session) ||
        !persisted.auth ||
        !persisted.profile ||
        this.apiSessionExpiry(persisted.auth) <= this.dependencies.now()
      )
        return false;
      // A stored session implies a stored security state: this read migrates nothing.
      const [security, ownsPreferences, stopOrder] = await wait(
        Promise.all([
          this.dependencies.securityStorage.read(
            persisted.autoConnect,
            persisted.selectedLocationId,
            false,
          ),
          this.dependencies.preferences?.matches(persisted.profile.userId) ?? true,
          this.dependencies.securityStorage.readStopOrder?.() ?? null,
          // Restoration joins any policy read already in flight if this stage expires.
          this.exclusions.initialize(),
        ]),
      );
      if (
        !ownsPreferences ||
        (stopOrder && this.stopOrder !== null) ||
        !security?.protectionRequested ||
        this.exclusions.pending ||
        this.exclusions.getState().error
      )
        return false;
      const [configured, attested] = await wait(
        Promise.all([
          this.dependencies.proxy.isActiveConfiguration(session),
          safety.verifyAllowance(security.killSwitchEnabled, security.webRtcProtectionEnabled),
        ]),
      );
      return configured && attested;
    } catch {
      return false;
    }
  }

  private async hydrateAccount(
    signal: AbortSignal,
    trace = this.captureConnectionTrace(),
    replacedOwner?: string,
  ): Promise<boolean> {
    const revision = ++this.accountRevision;
    try {
      assertNotAborted(signal);
      const token = this.requireToken();
      const [profile, subscription] = await withCatalogue(
        Promise.all([
          this.dependencies.api.getProfile(token, signal),
          this.dependencies.api.getSubscription(token, signal),
        ]),
        this.loadLocations(false, undefined, trace),
      );
      return await this.withStateMutation(async () => {
        assertNotAborted(signal);
        if (revision < this.committedAccountRevision) return false;
        // A superseded authentication may have rolled back the credential this
        // profile was fetched for. It must never be attached to another one.
        if (!this.persisted.auth) throw new LocalError("unauthorized");
        if (this.persisted.auth.accessToken !== token) return false;
        // A stored profile can be stale on first hydration. A live proxy session,
        // however, must never be reassigned to a different account.
        const ownerChanged =
          this.persisted.profile !== null && this.persisted.profile.userId !== profile.userId;
        if (this.activeSession && ownerChanged) throw new LocalError("unauthorized");
        let selectable = this.snapshot.selectedLocationId;
        if (this.dependencies.preferences && !this.dependencies.preferences.ready(profile.userId)) {
          // The last location outlives the sign-out of the account which chose it, not the
          // sign-in of another one: it is forgotten before that new owner is recorded.
          const known = this.persisted.profile?.userId === profile.userId;
          await this.preparePreferences(profile.userId, async () => {
            if (known) return;
            this.persisted = { ...this.persisted, selectedLocationId: null };
            this.security = { ...this.security, selectedLocationId: null };
            await this.writeSecurity();
            selectable = null;
          });
          // An earlier attempt which was refused emptied the list of the proxy and the guard.
          this.exclusions.configure();
          if (this.security.protectionRequested && !this.activeSession)
            await this.blockSafety(this.security.killSwitchEnabled);
          assertNotAborted(signal);
        }
        // A direct sign-in temporarily hides its predecessor. Use that owner for
        // this first hydration, just as a refresh uses the currently stored one.
        const delayOwner = this.persisted.profile?.userId ?? replacedOwner;
        if (this.security.retryNotBefore && delayOwner !== profile.userId) {
          this.forgetServerDelay();
          await this.writeSecurity();
          assertNotAborted(signal);
        }
        // Until the first profile of a sign-in, what is displayed is a default of the
        // catalogue: the location which this account chose before comes first.
        if (!this.persisted.profile && !this.activeSession) selectable = null;
        const selected =
          selectable ??
          selectLocation(
            this.security.selectedLocationId ?? this.persisted.selectedLocationId,
            this.snapshot.locations,
          );
        const persisted = {
          ...this.persisted,
          profile,
          subscription,
          selectedLocationId: selected,
        };
        if (ownerChanged) delete persisted.pendingDeviceCleanup;
        try {
          await this.dependencies.storage.writePersisted(persisted);
        } catch {
          throw new LocalError("storage_unavailable");
        }
        assertNotAborted(signal);
        this.committedAccountRevision = revision;
        this.persisted = persisted;
        this.restoreCleanupForAccount();
        this.accountRefreshedAt = this.dependencies.now();
        this.storeAccountCache();
        // A corrected profile can change the owner without changing the credential.
        // Invalidate reads already in flight before publishing the replacement.
        if (ownerChanged) {
          ++this.accountGeneration;
          ++this.deviceListRevision;
          this.deviceSlotAvailable = false;
        }
        const recovered =
          this.pendingProfile !== null &&
          (this.snapshot.error === this.pendingProfile.reason || this.snapshot.error === null) &&
          (this.snapshot.status === "error" || this.snapshot.status === "disconnected") &&
          !this.security.protectionRequested &&
          !this.activeSession;
        this.pendingProfile = null;
        this.publish({
          profile,
          subscription,
          selectedLocationId: selected,
          ...(recovered
            ? { status: "disconnected" as const, error: null, retryAfterSeconds: null }
            : {}),
          ...(ownerChanged
            ? { devices: [], deviceLimit: null, deviceListIncomplete: false, currentDeviceId: null }
            : {}),
        });
        return true;
      });
    } catch (error) {
      // Late failures from an old account must not invalidate the current account.
      assertNotAborted(signal);
      if (revision < this.committedAccountRevision) return false;
      // A rolled-back credential fails like a missing one, whichever request it aborted.
      if (!this.persisted.auth) throw new LocalError("unauthorized");
      if (!this.persisted.profile) {
        const reason = mapError(error);
        if (
          reason === "storage_unavailable" ||
          reason === "network_error" ||
          reason === "request_timeout" ||
          reason === "invalid_response" ||
          reason === "rate_limited" ||
          reason === "proxy_unavailable" ||
          // An interrupted exclusion change waits for the proxy, or for its permission.
          isProxyControlError(reason) ||
          reason === "webrtc_control_unavailable" ||
          // Also what Firefox answers while another extension keeps network prediction on.
          reason === "traffic_guard_failed" ||
          isPermissionError(reason)
        ) {
          const serverDelay = error instanceof ApiError ? (error.retryAfterSeconds ?? 0) : 0;
          const retryAt = this.monotonicNow() + Math.max(RESTORATION_RETRY_MS, serverDelay * 1_000);
          const pending = (this.pendingProfile ??= {
            reason,
            retryAt,
            automatic: true,
            running: null,
          });
          pending.reason = reason;
          pending.retryAt = Math.max(pending.retryAt, retryAt);
        } else {
          this.pendingProfile = null;
        }
      }
      throw error;
    }
  }

  /** What an earlier worker kept for the account in storage; never throws. */
  private async restoreAccountCache(): Promise<AccountCache | null> {
    const userId = this.persisted.profile?.userId;
    if (!userId || !this.persisted.auth) return null;
    // What this worker received itself is at least as recent as what it stored.
    if (this.accountRefreshedAt === null || !this.receivedCatalog) {
      const cache = this.dependencies.accountCache;
      if (!cache) return null;
      let cached: AccountCache | null = null;
      try {
        // Bound the entire lookup, including any wait for earlier cache operations.
        cached = await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) =>
          wait(cache.read(userId)),
        );
      } catch {
        /* An unreadable cache is no cache: the account is read from the API. */
      }
      if (!cached) return null;
      this.accountRefreshedAt = cached.refreshedAt;
      this.receivedCatalog = cached.locations;
    }
    return { locations: this.receivedCatalog, refreshedAt: this.accountRefreshedAt };
  }

  /** Keeps the last refresh for the workers which follow; a failure only costs them a read. */
  private storeAccountCache(): void {
    const userId = this.persisted.profile?.userId;
    const cache = this.dependencies.accountCache;
    if (!cache || !userId || this.accountRefreshedAt === null || !this.receivedCatalog) return;
    try {
      void cache
        .write(userId, { locations: this.receivedCatalog, refreshedAt: this.accountRefreshedAt })
        .catch(() => undefined);
    } catch {
      /* Local caching cannot affect account operations. */
    }
  }

  /** Nothing kept for an account outlives it, in this worker or the next. */
  private forgetAccountCache(): void {
    this.accountRefreshedAt = null;
    this.receivedCatalog = null;
    try {
      void this.dependencies.accountCache?.clear().catch(() => undefined);
    } catch {
      /* Local caching cannot affect account operations. */
    }
  }

  /**
   * Workers follow one another for as long as protection waits. Where the browser refuses
   * to keep what one of them read, each would ask the API again: only the popup does then.
   */
  private async hydrateWaitingAccount(
    kept: AccountCache | null,
    observer: ConnectionRecorder | undefined,
  ): Promise<void> {
    const userId = this.persisted.profile?.userId;
    const cache = this.dependencies.accountCache;
    if (cache && userId) {
      const refreshedAt = this.dependencies.now();
      const write = cache.write(userId, kept ?? { locations: [], refreshedAt });
      this.accountUnread = boundedCall(write).then(
        () => false,
        () => true,
      );
      if (await this.accountUnread) return;
    }
    await this.hydrateAccountBestEffort(observer);
  }

  private async hydrateAccountBestEffort(
    observer = this.captureConnectionObserver(),
  ): Promise<void> {
    const signal = this.accountAbort.signal;
    try {
      await this.hydrateAccount(signal, this.captureConnectionTrace(this.operationId, observer));
    } catch (error) {
      if (
        !signal.aborted &&
        !this.persisted.profile &&
        this.persisted.auth &&
        !isUnauthorized(error)
      ) {
        if (!this.security.protectionRequested && !this.activeSession)
          this.publish({
            status: "error",
            error: mapError(error),
            retryAfterSeconds: error instanceof ApiError ? (error.retryAfterSeconds ?? null) : null,
          });
      }
      if (!signal.aborted && isUnauthorized(error)) {
        // A foreground login or explicit stop can take over during this background purge.
        await this.clearInvalidAccount("unauthorized").catch((failure: unknown) => {
          if (!(failure instanceof DOMException && failure.name === "AbortError")) throw failure;
        });
      }
    }
  }

  private async refreshEntitlement(
    signal: AbortSignal,
    trace = this.captureConnectionTrace(),
  ): Promise<void> {
    const revision = ++this.accountRevision;
    try {
      assertNotAborted(signal);
      const token = this.requireToken();
      const subscription = await withCatalogue(
        this.dependencies.api.getSubscription(token, signal),
        this.loadLocations(false, undefined, trace),
      );
      await this.withStateMutation(async () => {
        assertNotAborted(signal);
        if (revision < this.committedAccountRevision) return;
        const persisted = { ...this.persisted, subscription };
        await this.dependencies.storage.writePersisted(persisted);
        assertNotAborted(signal);
        this.committedAccountRevision = revision;
        this.persisted = persisted;
        this.publish({ subscription });
      });
    } catch (error) {
      assertNotAborted(signal);
      if (revision < this.committedAccountRevision) return;
      throw error;
    }
  }

  private loadLocations(
    force = false,
    rejectedLocationId?: string,
    trace = this.captureConnectionTrace(),
  ): Promise<Location[]> {
    if (!force && this.locationsRequest?.revision === this.locationsRevision)
      return this.locationsRequest.promise;
    const token = this.requireToken();
    const revision = ++this.locationsRevision;
    const signal = this.accountAbort.signal;
    const previousSelection = this.snapshot.selectedLocationId;
    const initialCatalog = this.snapshot.locationsStatus === "idle";
    const assertOwner = () => {
      assertNotAborted(signal);
      if (this.persisted.auth?.accessToken !== token)
        throw new DOMException("Catalog owner changed", "AbortError");
    };
    const latestCatalog = async () => {
      // A refusal invalidates older GETs. Their callers must observe the replacement
      // catalog before choosing Auto, without publishing stale rows or stale errors.
      if (this.locationsRequest?.revision !== revision) await this.locationsRequest?.promise;
      assertOwner();
      return this.snapshot.locations;
    };
    const promise = (async () => {
      try {
        await this.withStateMutation(() => {
          assertOwner();
          if (revision === this.locationsRevision)
            this.publish({ locationsStatus: "loading", locationsError: null });
        });
        assertOwner();
        const received = await this.dependencies.api.getLocations(signal);
        const locations = rejectedLocationId
          ? received.filter((location) => location.id !== rejectedLocationId)
          : received;
        await this.withStateMutation(() => {
          assertOwner();
          if (revision !== this.locationsRevision) return;
          // The answer itself is kept, not what a refused location leaves of it.
          this.receivedCatalog = received;
          this.storeAccountCache();
          const mayChooseFallback =
            !this.activeSession &&
            !this.security.protectionRequested &&
            (initialCatalog || previousSelection === null) &&
            this.snapshot.selectedLocationId === previousSelection;
          this.publish({
            locations,
            locationsStatus: "ready",
            locationsError: null,
            // Publish idle defaults immediately, while preserving a live/retry target
            // or any selection the user changed during this request.
            ...(mayChooseFallback
              ? {
                  selectedLocationId: selectLocation(
                    this.snapshot.selectedLocationId ??
                      // An empty catalogue proposed nothing, and changed no choice. During a
                      // sign-in, whose choice is stored is not known yet.
                      (this.persisted.profile ? this.security.selectedLocationId : null),
                    locations,
                  ),
                }
              : {}),
          });
          this.traceConnection(
            {
              event: "catalog",
              count: locations.length,
              selectedPresent: locations.some(
                (location) => location.id === this.snapshot.selectedLocationId,
              ),
            },
            trace,
          );
        });
        assertOwner();
        return revision === this.locationsRevision ? locations : await latestCatalog();
      } catch (caught) {
        assertOwner();
        if (revision !== this.locationsRevision) return latestCatalog();
        // This request carries no credential: its refusal says nothing about the account.
        const error =
          caught instanceof ApiError && isUnauthorized(caught)
            ? new ApiError("server_error", 503)
            : caught;
        await this.withStateMutation(() => {
          assertOwner();
          if (revision === this.locationsRevision)
            // Previous rows stay visible; connection still requires fresh entitlement.
            this.publish({ locationsStatus: "error", locationsError: mapError(error) });
        });
        throw error;
      }
    })();
    this.locationsRequest = { revision, promise };
    void promise
      .finally(() => {
        if (this.locationsRequest?.revision === revision) this.locationsRequest = null;
      })
      .catch(() => undefined);
    return promise;
  }

  private async selectRetainedLocation(
    session: ProxySession,
    expectedId: number,
    renewalScheduled = false,
    selectionRevision?: number,
    requestedMode?: boolean,
  ): Promise<void> {
    await this.withStateMutation(async () => {
      this.assertCurrent(expectedId);
      // Reselecting the same session is not a repair: keep any current TLS refusal,
      // even once a newer selection supersedes the reselection.
      this.assertNoProxyRefusal(session);
      this.assertSelectionOwner(selectionRevision, session.locationId);
      if (
        this.activeSession?.id !== session.id ||
        this.authorizedSessionId !== session.id ||
        !this.security.protectionRequested ||
        this.isProxyExpired(session)
      )
        throw new LocalError("session_expired");
      const mode = this.selectionRevision === selectionRevision ? requestedMode : undefined;
      if (mode === undefined) {
        this.persisted = { ...this.persisted, selectedLocationId: session.locationId };
        await this.dependencies.storage.writePersisted(this.persisted);
        this.assertCurrent(expectedId);
        this.security = { ...this.security, selectedLocationId: session.locationId };
        await this.writeSecurity();
        this.assertCurrent(expectedId);
        if (this.isProxyExpired(session)) throw new LocalError("session_expired");
      }
      if (!renewalScheduled) await this.scheduleRetainedSession(session, expectedId);
      this.assertNoProxyRefusal(session);
      if (mode !== undefined)
        await this.commitActiveSelection(session.locationId, mode, expectedId, session);
      await this.inspectSafety();
      if (!(await this.guardMatchesPreferences())) {
        // A preference change which this selection superseded was stored, and may have
        // closed the guard: it is applied here, and the session authorized again.
        this.assertCurrent(expectedId);
        await this.blockSafety(this.security.killSwitchEnabled);
        await this.authorizeSession(session, expectedId);
      }
      this.assertCurrent(expectedId);
      this.publish({
        status: "connected",
        protected: true,
        selectedLocationId: session.locationId,
        activeLocationId: session.locationId,
        error: null,
        retryAfterSeconds: null,
      });
    });
  }

  /** Caller holds stateMutation: authorizes the active session again with its renewal. */
  private async reauthorizeRetainedSession(session: ProxySession, id: number): Promise<void> {
    // A location chosen meanwhile is not that of this session: its reconnection follows it.
    if (this.exclusionsInterrupted() && !this.locationChangeOf(id)) return this.inspectSafety();
    await persistently(() => this.authorizeSession(session, id));
    await this.scheduleRetainedSession(session, id);
    // A TLS refusal received after authorization still forbids protection.
    this.assertNoProxyRefusal(session);
  }

  /** Caller holds stateMutation; retaining credentials also retains their renewal budget. */
  private async scheduleRetainedSession(
    session: ProxySession,
    expectedId: number,
    deferUntil = 0,
  ): Promise<void> {
    this.assertCurrent(expectedId);
    if (
      this.activeSession !== session ||
      this.authorizedSessionId !== session.id ||
      !this.credentialsAllowed ||
      !this.security.protectionRequested ||
      this.isProxyExpired(session)
    )
      return;
    let transient = await fromStorage(boundedRead(this.dependencies.storage.readTransient()));
    this.assertCurrent(expectedId);
    if (this.activeSession !== session || !this.canUseCredentials() || this.isProxyExpired(session))
      return;
    if (transient.proxySession?.id !== session.id) {
      // The mutation queue has settled any superseded write. Commit the retained
      // session and its own budget before confirming selection or scheduling it.
      const renewal = this.sessionRenewals.get(session);
      if (!renewal) throw new SafetyError("traffic_guard_failed");
      transient = { proxySession: session, ...renewal, retiredSessions: this.retiredSessions };
      await this.writeTransient(transient);
      this.assertCurrent(expectedId);
    }
    const resumeAt = this.refreshResumeAt(session, transient);
    await this.scheduleSession(
      session,
      resumeAt === null
        ? null
        : Math.max(computeRefreshAt(session, this.dependencies.now()), resumeAt, deferUntil),
    );
    this.assertCurrent(expectedId);
  }

  private async clearCapacityBlock(expectedId = this.operationId): Promise<boolean> {
    return this.withStateMutation(async () => {
      this.assertCurrent(expectedId);
      if (!this.security.capacityBlockedLocationId) return false;
      const blockedLocationId = this.security.capacityBlockedLocationId;
      this.security = { ...this.security, capacityBlockedLocationId: null, retrySuspended: false };
      await this.writeSecurity();
      this.assertCurrent(expectedId);
      const session = this.activeSession;
      if (session?.locationId === blockedLocationId && !this.isProxyExpired(session)) {
        await this.writeTransient({
          proxySession: session,
          refreshAttempts: 0,
          retiredSessions: this.retiredSessions,
        });
        this.assertCurrent(expectedId);
        await this.scheduleSession(session);
        this.assertCurrent(expectedId);
        return true;
      }
      return false;
    });
  }

  /** Returns whether a newer selection superseded the refused target. */
  private async handleCapacityRejection(
    error: ApiError,
    locationId: string,
    expectedId: number,
    trace = this.captureConnectionTrace(expectedId),
    selectionRevision?: number,
    requestedMode?: boolean,
  ): Promise<boolean> {
    const replaced = await this.withStateMutation(async () => {
      this.assertCurrent(expectedId);
      // A refusal of a target replaced by a newer selection still updates the catalog, and
      // capacity_unavailable still records its Retry-After, but must not select, block or
      // report that target again. server_full never records a delay here: its block is per
      // location, which a replaced target does not receive. Only an unreplaced refusal then
      // fails its direct attempt, whose failure may record that Retry-After.
      const superseded = this.isSelectionSuperseded(selectionRevision, locationId);
      // Invalidate every earlier catalog response before publishing the immediate removal.
      this.locationsRevision += 1;
      this.locationsRequest = null;
      const activeLocation = this.locationMetadata(this.activeSession);
      if (error.code === "server_full" && !superseded) {
        if (requestedMode !== undefined && this.selectionRevision === selectionRevision) {
          await this.commitActiveSelection(locationId, requestedMode, expectedId, null);
        } else {
          this.security = {
            ...this.security,
            capacityBlockedLocationId: locationId,
            selectedLocationId: locationId,
            retrySuspended: true,
            nextRetryAt: null,
          };
          await this.writeSecurity();
          this.assertCurrent(expectedId);
          this.persisted = { ...this.persisted, selectedLocationId: locationId };
          await this.dependencies.storage.writePersisted(this.persisted);
          this.assertCurrent(expectedId);
        }
        await this.dependencies.alarms.clearReconnect();
        if (this.activeSession?.locationId === locationId)
          await this.dependencies.alarms.clearRefresh();
        this.assertCurrent(expectedId);
      } else if (error.code !== "server_full" && error.retryAfterSeconds) {
        this.security = {
          ...this.security,
          retryNotBefore: this.serverRetryDeadline(this.serverDelayRemaining(error)),
        };
        await this.writeSecurity();
        this.assertCurrent(expectedId);
      }
      this.publish({
        ...(error.code === "server_full"
          ? {
              locations: this.snapshot.locations.filter((location) => location.id !== locationId),
              ...(superseded ? {} : { selectedLocationId: locationId }),
            }
          : {}),
        activeLocation,
        // A takeover still in progress keeps explaining the unconfined route.
        ...(superseded || isProxyControlError(this.snapshot.error)
          ? {}
          : { error: mapError(error) }),
      });
      return superseded;
    });
    this.assertCurrent(expectedId);
    // A failed GET must leave the original refusal visible and the other locations usable.
    await this.loadLocations(
      false,
      error.code === "server_full" ? locationId : undefined,
      trace,
    ).catch(() => undefined);
    this.assertCurrent(expectedId);
    return replaced;
  }

  private async refreshProxySession(
    manual = false,
    observer = this.captureConnectionObserver(),
  ): Promise<CommandResult> {
    const previous = this.activeSession;
    const deviceSessionRevision = this.deviceSessionRevision;
    const token = this.persisted.auth?.accessToken;
    if (previous?.id !== this.authorizedSessionId || !this.credentialsAllowed)
      return supersededCommand();
    if (this.isProxyExpired(previous)) {
      await this.expireSession();
      return { ok: false, commandError: "session_expired" };
    }
    let operation: { id: number; signal?: AbortSignal; trace: ConnectionRecorder } = {
      id: this.operationId,
      trace: this.captureConnectionTrace(this.operationId, observer),
    };
    const retiredBefore = this.retiredSessions.filter(
      ({ expiresAt }) => Date.parse(expiresAt) > this.dependencies.now(),
    );
    let replacement: ProxySession | null = null;
    let attempts = manual ? 0 : (this.sessionRenewals.get(previous)?.refreshAttempts ?? 0);
    try {
      await this.dependencies.proxy.assertControllable();
      this.assertCurrent(operation.id);
      const transient = await fromStorage(boundedRead(this.dependencies.storage.readTransient()));
      attempts = manual ? 0 : transient.refreshAttempts;
      this.assertCurrent(operation.id);
      // An earlier renewal may have installed its session, with an alarm of its own.
      if (this.activeSession !== previous) return supersededCommand();
      const resumeAt = manual ? 0 : this.refreshResumeAt(previous, transient);
      if (resumeAt === null || resumeAt > this.dependencies.now()) {
        const deferred = await this.withStateMutation(async () => {
          this.assertCurrent(operation.id);
          // It may also have been installing it while this request waited.
          if (this.activeSession !== previous) return false;
          if (resumeAt === null) await this.dependencies.alarms.clearRefresh();
          else await this.dependencies.alarms.scheduleRetry(resumeAt);
          return true;
        });
        if (!deferred) return supersededCommand();
        return {
          ok: false,
          commandError: this.security.proxyCreationUncertain
            ? "proxy_creation_uncertain"
            : "rate_limited",
        };
      }
      // A deferred or exhausted retry only maintains its alarm. It must not
      // supersede an exclusion transaction that will restore this live session.
      operation = this.startOperation(observer);
      this.renewal = operation.id;
      this.publish({
        status: "refreshing",
        protected: !this.hasProxyRefusal(previous),
        error: null,
      });
      if (manual && !(await this.allowExplicitDeviceRecovery())) return supersededCommand();
      if (manual) await this.clearCapacityBlock(operation.id);
      const lastStart = manual ? null : localExpiry(previous) - 10_000;
      await this.assertServerReachable(lastStart, attempts, operation.signal);
      this.assertCurrent(operation.id);
      // What this session knows of the clock dates the first proof: left to a refusal, a
      // clock which stays wrong would spend a second request at each renewal.
      this.followSessionClock(previous);
      this.hastenAccount();
      replacement = await this.createSignedProxySession(
        previous.locationId,
        operation.signal,
        undefined,
        operation.trace,
        undefined,
        undefined,
        previous.clockLagMs,
      );
      this.assertCurrent(operation.id);
      this.assertSessionLocation(replacement, previous.locationId);
      const session = replacement;
      await this.withStateMutation(async () => {
        this.assertCurrent(operation.id);
        this.retiredSessions = addRetiredSession(retiredBefore, previous.id, previous.expiresAt);
        await this.writeTransient({
          proxySession: session,
          refreshAttempts: 0,
          retiredSessions: this.retiredSessions,
        });
        this.assertCurrent(operation.id);
        await this.commitCreationMarker(session);
        this.assertCurrent(operation.id);
        this.activeSession = session;
        this.sessionActivatedAt.set(session, performance.now());
        this.credentialsAllowed = true;
        await this.dependencies.proxy.apply(session);
        this.assertCurrent(operation.id);
        await this.scheduleSession(session);
        await this.authorizeSession(session, operation.id);
        this.publish({
          status: "connected",
          protected: true,
          activeLocationId: session.locationId,
          error: null,
        });
      });
      return { ok: true };
    } catch (error) {
      if (!this.isCurrent(operation.id)) {
        if (replacement) {
          await this.discardSupersededSession(replacement, token);
          await this.settleAbandonedCreation(token, { session: replacement });
        }
        return supersededCommand();
      }
      if (replacement) {
        void this.safeRevoke(replacement.id, token);
        // Before the fallback reads the marker to suspend the predecessor's renewal.
        await this.settleFailedCreation(replacement);
      }
      if (isUnauthorized(error)) {
        await this.handleOperationError(error, false);
        return failedCommand(error);
      }
      const fallback = { retained: false };
      const retain = () =>
        this.withStateMutation(async () => {
          this.assertCurrent(operation.id);
          // SEC-01: never resurrect credentials after expiry, or declare protection from intent alone.
          if (
            this.deviceSessionRevision !== deviceSessionRevision ||
            this.isProxyExpired(previous) ||
            // The clock may be what was refused: without the time of the server, it cannot
            // tell whether this session is over.
            isUndatedProofRefusal(error) ||
            !(await this.dependencies.proxy.isActiveConfiguration(previous)) ||
            // After the last await: a later refusal reaches the predecessor itself.
            this.hasProxyRefusal(previous, replacement) ||
            (!isRetryCause(mapError(error)) &&
              mapError(error) !== "server_full" &&
              !(error instanceof ProxyCreationUncertainError))
          )
            return;
          this.assertCurrent(operation.id);
          this.activeSession = previous;
          this.retiredSessions = retiredBefore;
          const remaining = this.serverDelayRemaining(error);
          const delay = Math.max(REFRESH_RETRY_MS, remaining);
          if (error instanceof ApiError && error.retryAfterSeconds)
            this.security = {
              ...this.security,
              retryNotBefore: this.serverRetryDeadline(remaining),
            };
          const retryAt = this.dependencies.now() + delay;
          const suspended =
            this.security.proxyCreationUncertain ||
            this.security.capacityBlockedLocationId === previous.locationId;
          const retained: TransientState = {
            proxySession: previous,
            refreshAttempts: suspended ? MAX_REFRESH_ATTEMPTS : attempts + 1,
            ...(suspended ? {} : { refreshRetryAt: retryAt }),
            retiredSessions: retiredBefore,
          };
          await this.writeTransient(retained);
          this.assertCurrent(operation.id);
          const resumeAt = this.refreshResumeAt(previous, retained);
          // Both alarms: its end may have followed the clock since they were set.
          await this.dependencies.alarms.scheduleSession(previous, resumeAt);
          await this.authorizeSession(previous, operation.id);
          this.publish({
            status: resumeAt === null ? "connected" : "refreshing",
            protected: true,
            error: mapError(error),
          });
          fallback.retained = true;
        });
      try {
        await persistently(retain);
      } catch {
        /* Any unverifiable fallback is handled by the persistent guard below. */
      }
      if (!fallback.retained && this.isCurrent(operation.id))
        await this.enterFailure(error, operation.id);
      return failedCommand(error);
    } finally {
      if (this.renewal === operation.id) this.renewal = null;
      if (replacement) this.pendingSessions.delete(replacement);
      if (token) this.forgetCompletedToken(token);
    }
  }

  private async expireSession(): Promise<void> {
    await this.enterFailure(
      new LocalError(this.security.capacityBlockedLocationId ? "server_full" : "session_expired"),
      this.operationId,
      true,
      true,
    );
    this.expiryReconnection = true;
  }

  /**
   * Makes at once the reconnection which an expiry left due. Its alarm stays set for a
   * worker which ends first. An unanswered creation, a capacity block, a server delay
   * or a cause of its own leave no reconnection due now: nothing is attempted.
   */
  private async reconnectAfterExpiry(observer?: ConnectionRecorder): Promise<void> {
    if (this.takeExpiryReconnection()) await this.retryConnection(true, observer);
  }

  private takeExpiryReconnection(): boolean {
    // Only the expiry which this event caused: a reconnection due for another reason
    // keeps its own time.
    if (!this.expiryReconnection) return false;
    this.expiryReconnection = false;
    const due = this.reconnectDueAt();
    return (
      due !== null &&
      due <= this.dependencies.now() + EXPIRY_RECONNECT_DELAY_MS &&
      this.security.protectionRequested &&
      !this.security.retrySuspended &&
      !this.security.proxyCreationUncertain &&
      !this.activeSession &&
      this.snapshot.status === "error"
    );
  }

  private refreshResumeAt(
    session: ProxySession,
    transient: Pick<TransientState, "refreshAttempts" | "refreshRetryAt">,
  ): number | null {
    if (this.security.proxyCreationUncertain) return null;
    if (this.security.capacityBlockedLocationId === session.locationId) return null;
    if (transient.refreshAttempts >= MAX_REFRESH_ATTEMPTS) return null;
    const scheduled = transient.refreshAttempts > 0 ? (transient.refreshRetryAt ?? 0) : 0;
    const resumeAt = Math.max(
      scheduled === this.security.retryNotBefore ? 0 : scheduled,
      this.retryAllowedAt(),
    );
    return resumeAt >= localExpiry(session) - 10_000 ? null : resumeAt;
  }

  private async failActiveSession(error: AppErrorCode): Promise<void> {
    await this.enterFailure(new LocalError(error), this.operationId);
  }

  private forgetInvalidAccount(error: AppErrorCode | null): void {
    this.cancelAccountRefreshes();
    this.forgetServerDelay();
    this.credentialsAllowed = false;
    this.activeSession = null;
    this.retiredSessions = [];
    this.persisted = { ...EMPTY_PERSISTED_STATE };
    // From this instant the account is no longer the one of this profile. Its removal
    // below takes several steps: a command which is answered meanwhile, one which this
    // removal superseded for instance, must already find the account gone.
    this.snapshot = { ...EMPTY_SNAPSHOT, error };
    this.emit();
  }

  private async clearInvalidAccount(
    error: AppErrorCode | null,
    source: "startup" | "runtime" = "runtime",
  ): Promise<void> {
    if (source === "runtime") {
      // A stale account read after logout finds no credential locally. It is
      // not a server refusal and must not replace the logout or its outcome.
      if (!this.persisted.auth && this.snapshot.logoutOutcome) return;
      // A real refusal during a VPN stop still removes that account, but only
      // after the stop has recorded the user's intent, and never a later login.
      const signal = this.accountAbort.signal;
      // Nor in the middle of a start-up: this removal forgets the marker of the temporary
      // guard, which that start-up would then take for the guard of a requested connection.
      while (this.localStops.size || this.startupInProgress)
        await Promise.all([...this.localStops, this.initialization?.catch(() => undefined)]);
      if (signal.aborted) return;
    }
    this.beginDiagnosticAccountChange();
    const operation = this.startOperation();
    this.forgetInvalidAccount(error);
    let failure: unknown = null;
    const remove = async () => {
      this.assertCurrent(operation.id);
      try {
        if (this.security.protectionRequested) {
          // Automatic account expiry is not an explicit request to stop protection.
          try {
            await this.blockSafety(this.security.killSwitchEnabled);
            this.assertCurrent(operation.id);
            if (!this.requiresBlockingGuard()) await this.dependencies.proxy.clear();
          } catch (caught) {
            // Its cause may end long before anyone signs in: why the account left is kept.
            this.assertCurrent(operation.id);
            failure = caught;
          }
          this.security = withSuspensionCause(
            {
              ...this.security,
              nextRetryAt: null,
              retrySuspended: true,
              capacityBlockedLocationId: null,
            },
            // A worker which finds the account already gone keeps the reason it left.
            error ?? this.security.suspensionCause,
          );
          delete this.security.heldSince;
          await this.writeSecurity();
        } else failure = await this.releaseProtection(operation.id);
      } catch (caught) {
        failure ??= caught;
      }
      const results = await Promise.allSettled([
        this.dependencies.storage.clearPersisted(),
        this.dependencies.storage.clearTransient(),
        this.dependencies.alarms.clearAll(),
      ]);
      for (const result of results)
        if (result.status === "rejected")
          failure ??=
            result.reason instanceof StorageRefusedError
              ? result.reason
              : new SafetyError("traffic_guard_failed");
      this.assertCurrent(operation.id);
      await this.inspectSafety();
      // A failed startup release must remain retryable even without a valid
      // account. Never turn its temporary guard into a connection request.
      if (failure && source === "startup" && !this.security.protectionRequested)
        this.startupGuardFailure = mapError(failure);
      else if (!failure && !this.security.protectionRequested) this.stopCarriedOut();
      this.snapshot = {
        ...EMPTY_SNAPSHOT,
        // The account is gone from this worker, whatever storage still holds of it: the
        // next one removes it again. Signing in is what is asked for meanwhile. A browser
        // which stays blocked keeps saying why the account left.
        error:
          failure && !(failure instanceof StorageRefusedError)
            ? mapError(failure)
            : (error ?? this.accountRemovalCause()),
      };
      this.emit();
    };
    await (source === "runtime"
      ? this.beforeStartupRepair(remove)
      : this.withStateMutation(remove));
  }

  /** Why an account which an earlier start-up already removed left the browser blocked. */
  private accountRemovalCause(): AppErrorCode | null {
    const { protectionRequested, suspensionCause: cause } = this.security;
    const removed = cause === "unauthorized" || cause === "api_token_expired";
    return protectionRequested && removed ? cause : null;
  }

  /**
   * Caller holds stateMutation. Explicit release restores Chrome's underlying settings.
   * The alarms and the stored session delay none of it: they serve nothing any more. What
   * they refused is returned, once all the rest is released and stored as such.
   */
  private async releaseProtection(id: number, clearStoredCredentials = true): Promise<unknown> {
    // A stop which the user asked for is not given up for a refusal which does not last.
    const step = async <T>(operation: () => Promise<T>): Promise<T> => {
      const result = await (this.stopOrder ? twice(operation) : operation());
      this.assertCurrent(id);
      return result;
    };
    const erasing = Promise.allSettled([
      step(() => this.dependencies.alarms.clearAll()),
      ...(clearStoredCredentials ? [step(() => this.dependencies.storage.clearTransient())] : []),
    ]);
    try {
      await step(() => this.dependencies.proxy.clear());
      if (this.exclusions.pending || this.exclusions.getState().error) {
        await step(() => this.exclusions.rollback()).catch(async (error: unknown) => {
          // A list which storage refuses to settle keeps nobody from stopping.
          if (!(await step(() => this.withdrawUnwrittenExclusions(error)))) throw error;
        });
        await step(() => this.dependencies.proxy.clear());
      }
      await step(() => this.dependencies.safety.setWebRtc(false));
      await step(() => this.dependencies.safety.release());
      // The guard is gone, whatever it had been armed for.
      await this.forgetTemporaryGuard();
      this.assertCurrent(id);
      this.security = this.releasedSecurity();
      this.retrySuspendingTokens.clear();
      this.creationMarkerOwner = 0;
      this.deviceQuotaError = null;
      this.unrecordedFailure = null;
      await step(() => this.writeSecurity());
    } finally {
      // Never outlives the lock: a late retry would erase the session of the next connection.
      await erasing;
    }
    this.assertCurrent(id);
    this.retiredSessions = [];
    await this.inspectSafety();
    this.startupStorageRecovery = "none";
    this.startupGuardFailure = null;
    this.startupProxyFailures.splice(0, this.startupProxyFailures.length);
    this.startupProxyFailureOverflow = false;
    const refused = (await erasing).find(
      (result) => result.status === "rejected" && !isSilence(result.reason),
    );
    return refused?.status === "rejected" ? refused.reason : null;
  }

  private forgetServerDelay(): void {
    this.retryClock = null;
    this.security = { ...this.security, retryNotBefore: null };
    delete this.security.retryAfterMs;
  }

  /** Releasing the proxy cancels every retry. A server deadline still applies to
   * the signed-in account if the user requests a new connection before it ends. */
  private releasedSecurity(): SecurityState {
    const keepDelay =
      this.persisted.auth &&
      this.persisted.profile &&
      !this.accountRefusalPending() &&
      this.retryAllowedAt() > this.dependencies.now();
    const released = withSuspensionCause(
      withCreationUncertainty(
        {
          ...this.security,
          protectionRequested: false,
          reconnectAttempts: 0,
          nextRetryAt: null,
          retrySuspended: false,
          retryNotBefore: keepDelay ? this.security.retryNotBefore : null,
          capacityBlockedLocationId: null,
        },
        false,
      ),
      null,
    );
    // A deliberate disconnection ends the history of the retries as well.
    delete released.retryCause;
    delete released.backoffLevel;
    delete released.limitedRetries;
    delete released.connectedSince;
    delete released.heldSince;
    if (!keepDelay) delete released.retryAfterMs;
    return released;
  }

  /**
   * At start-up, with no protection requested: whether a release would change nothing.
   * Storage holds the released state and no session, the proxy is not under this
   * extension's control, no guard of unreadable stores is recorded, and the platform
   * attests that none of its rules or settings is in place. Reads only; any doubt, or a
   * platform which attests nothing, answers no, and the release is made as it always was.
   */
  private async nothingInPlace(transient: TransientState): Promise<boolean> {
    const safety = this.dependencies.safety;
    if (
      !safety.verifyReleased ||
      this.security.protectionRequested ||
      this.exclusions.pending ||
      this.exclusions.getState().error ||
      transient.proxySession !== null ||
      transient.retiredSessions.length > 0 ||
      transient.refreshAttempts !== 0 ||
      transient.refreshRetryAt !== undefined ||
      transient.cleanupUncertain === true ||
      this.storedSecurityKey === null ||
      securityKey(this.storedSecurity(this.releasedSecurity())) !== this.storedSecurityKey
    )
      return false;
    try {
      const [recorded, level, released] = await boundedRead(
        Promise.all([
          this.temporaryGuardRecorded(),
          this.dependencies.proxy.getControlLevel(),
          safety.verifyReleased(),
        ]),
      );
      return !recorded && level !== "controlled_by_this_extension" && released;
    } catch {
      return false;
    }
  }

  /** What a release leaves in memory, when there was nothing else for it to do. */
  private forgetReleasedProtection(): void {
    this.security = this.releasedSecurity();
    this.retrySuspendingTokens.clear();
    this.creationMarkerOwner = 0;
    this.deviceQuotaError = null;
    this.retiredSessions = [];
    this.startupStorageRecovery = "none";
    this.startupGuardFailure = null;
    this.startupProxyFailures.splice(0, this.startupProxyFailures.length);
    this.startupProxyFailureOverflow = false;
  }

  /** Only called under stateMutation, after transient credentials have been installed. */
  private async authorizeSession(
    session: ProxySession,
    id: number,
    requestedMode?: boolean,
  ): Promise<void> {
    if (!this.preferencesReady()) throw new LocalError("storage_unavailable");
    this.assertCurrent(id);
    this.assertNoStartupStop();
    this.assertNoProxyRefusal(session);
    if (this.exclusions.pending || this.exclusions.getState().error)
      throw new SafetyError("traffic_guard_failed");
    this.requireToken();
    this.followSessionClock(session);
    if (!this.security.protectionRequested || this.isProxyExpired(session))
      throw new LocalError("session_expired");
    // Firefox permissions can be revoked while the event page sleeps.
    await this.dependencies.proxy.assertControllable();
    this.assertCurrent(id);
    if (!(await this.dependencies.proxy.isActiveConfiguration(session)))
      throw new LocalError("proxy_unavailable");
    this.assertCurrent(id);
    await this.inspectSafety();
    assertGuarded(this.safetyStatus, this.security.webRtcProtectionEnabled);
    this.security = withSuspensionCause(
      {
        ...this.security,
        reconnectAttempts: 0,
        nextRetryAt: null,
        // The delays start over once this connection has lasted, not for having begun.
        connectedSince: this.security.connectedSince ?? this.dependencies.now(),
        retrySuspended: this.retriesSuspended(),
        selectedLocationId:
          requestedMode !== undefined || this.security.capacityBlockedLocationId
            ? this.security.selectedLocationId
            : session.locationId,
      },
      null,
    );
    // Nothing new is allowed for a session which already was authorized: neither its
    // record, written again with the next change, nor its device identity can end it.
    const confirmed = requestedMode === undefined && session.id === this.authorizedSessionId;
    try {
      await this.writeSecurity();
    } catch (error) {
      if (!confirmed || !(error instanceof StorageRefusedError)) throw error;
    }
    this.assertCurrent(id);
    // A renewal of this session, or another choice, may have been left without an answer.
    if (this.creationVerifiable()) await this.scheduleCreationCheck();
    else await this.dependencies.alarms.clearReconnect();
    this.assertCurrent(id);
    await this.dependencies.proxy.assertControllable();
    this.assertCurrent(id);
    this.assertNoProxyRefusal(session);
    this.assertNoStartupStop();
    await this.dependencies.safety.allow();
    try {
      this.assertCurrent(id);
      this.assertNoStartupStop();
      this.requireToken();
      if (this.isProxyExpired(session)) throw new LocalError("session_expired");
      if (!(await this.dependencies.proxy.isActiveConfiguration(session)))
        throw new LocalError("proxy_unavailable");
      this.assertCurrent(id);
      await this.inspectSafety();
      assertGuarded(this.safetyStatus);
      if (!this.isTrafficAllowed()) throw new SafetyError("traffic_guard_failed");
      if (this.security.webRtcProtectionEnabled) assertWebRtcProtected(this.safetyStatus);
      this.assertCurrent(id);
      const userId = this.requireUserId();
      if (!confirmed) {
        const { identity } = this.dependencies;
        await persistently(async () => {
          const deviceId = await identity.getDeviceId(userId);
          this.assertCurrent(id);
          if (deviceId) await identity.completeRecovery(userId, deviceId);
        });
        this.assertCurrent(id);
      }
      await this.dependencies.safety.setWebRtc(this.security.webRtcProtectionEnabled);
      this.assertCurrent(id);
      await this.inspectSafety();
      if (this.security.webRtcProtectionEnabled) assertWebRtcProtected(this.safetyStatus);
      this.assertCurrent(id);
      // Control may be lost during the awaits above before its native event can
      // reach this controller. Re-verify it, again whenever a permission or
      // control event arrives during that check, before confirming the session.
      let controlRevision: number;
      do {
        controlRevision = this.proxyControlRevision;
        await this.dependencies.proxy.assertControllable();
        this.assertCurrent(id);
      } while (controlRevision !== this.proxyControlRevision);
      // An explicit stop received during the final awaits still forbids authorization.
      this.assertNoStartupStop();
      this.assertNoProxyRefusal(session);
      if (this.isProxyExpired(session)) throw new LocalError("session_expired");
      if (requestedMode !== undefined)
        await this.commitActiveSelection(session.locationId, requestedMode, id, session);
      this.authorizedSessionId = session.id;
      this.deviceQuotaError = null;
      this.unrecordedFailure = null;
    } catch (error) {
      await this.blockSafety(this.security.killSwitchEnabled);
      throw error;
    }
  }

  private async enterFailure(
    error: unknown,
    expectedId: number,
    retry = true,
    // An expiry is no failed attempt: its retry is due at once and counts for no backoff.
    immediate = false,
    // When the retry was due which an attempt of the user came before.
    scheduled: number | null = null,
  ): Promise<void> {
    if (!this.isCurrent(expectedId)) return;
    const abandoned = this.activeSession;
    // The session which a change of location was leaving ended before it.
    const change = this.locationChangeOf(expectedId);
    const requested = change?.previous === null || change?.previous === abandoned ? change : null;
    const operation = this.startOperation();
    const abandonedToken = this.persisted.auth?.accessToken;
    this.credentialsAllowed = false;
    this.activeSession = null;
    const connectionError = mapError(error);
    this.deviceQuotaError =
      connectionError === "device_limit" || connectionError === "device_revoked_limit"
        ? connectionError
        : null;
    if (this.deviceQuotaError) {
      // Only a list read after this refusal can suggest that a place opened up.
      ++this.deviceListRevision;
      this.deviceSlotAvailable = false;
    }
    this.publish({ protected: false, activeLocationId: null });
    const record = this.withStateMutation(async () => {
      if (!this.isCurrent(operation.id)) return;
      let reported = mapError(error);
      let guarded = true;
      // Closed again and verified by the retry: only what the guard refuses waits for its cause.
      let guardRefused = false;
      try {
        if (this.security.protectionRequested) {
          // Revoke the temporary allowance BEFORE credentials/alarms are cleared.
          await this.blockSafety(this.security.killSwitchEnabled);
          this.assertCurrent(operation.id);
          if (!this.requiresBlockingGuard()) await this.dependencies.proxy.clear();
        }
      } catch (caught) {
        reported = mapError(caught);
        guarded = false;
        guardRefused = !isLocalFault(caught);
      }
      this.assertCurrent(operation.id);
      const cause = reported;
      const cleanup = await Promise.allSettled([
        this.clearTransientCredentials(),
        this.dependencies.alarms.clearAll(),
      ]);
      for (const step of cleanup)
        if (step.status === "rejected")
          // A guard which failed is what matters, whatever storage refused as well.
          reported = guarded ? schedulingFailure(step.reason) : "traffic_guard_failed";
      this.assertCurrent(operation.id);
      if (requested) {
        await this.followRequestedLocation(requested.locationId, requested.automatic);
        this.assertCurrent(operation.id);
      }
      // The session is given up for good: the server need not hold it until it expires.
      // Each failure of a node which gives sessions would otherwise leave one behind.
      if (abandoned && !this.isProxyExpired(abandoned))
        void this.safeRevoke(abandoned.id, abandonedToken);
      this.followClock();
      const retryAfterMs = this.serverDelayRemaining(error);
      // A connection which lasted starts the delays over. One which failed at once
      // goes on with them, although it had succeeded: so does a state stored by a
      // version which only counted the attempts.
      const since = this.security.connectedSince;
      const lasted = since !== undefined && this.dependencies.now() - since >= STABLE_CONNECTION_MS;
      const level = lasted ? 0 : (this.security.backoffLevel ?? this.security.reconnectAttempts);
      // What the cleanup refused as well is tried again like any other local refusal, and
      // makes no definitive cause retryable.
      const limited = reported !== cause || isLimitedRetryCause(cause);
      const limitedRetries = lasted ? 0 : (this.security.limitedRetries ?? 0);
      const delay = immediate
        ? EXPIRY_RECONNECT_DELAY_MS
        : Math.max(this.retryDelay(level), retryAfterMs);
      const retryNotBefore = this.serverRetryDeadline(retryAfterMs);
      // That retry stays due, and only its own failure counts: asking again never delays it.
      const now = this.dependencies.now();
      const kept = scheduled !== null && scheduled > now && scheduled < now + delay;
      const retryAt = kept ? scheduled : now + delay;
      // Unlike retriesSuspended(), the creation marker only defers a retryable failure:
      // settling that creation resumes it (see settleAbandonedCreation).
      const retryable =
        retry &&
        !(error instanceof DeviceRecoveryExhaustedError) &&
        this.security.protectionRequested &&
        this.hasValidApiSession() &&
        !this.security.capacityBlockedLocationId &&
        isRetryCause(cause) &&
        (!limited || (!guardRefused && limitedRetries < MAX_LIMITED_RETRIES));
      const shouldRetry = retryable && !this.security.proxyCreationUncertain;
      // The unanswered creation is itself a failure which its deadline ends. Any other
      // cause which suspends the retries keeps them suspended once that deadline has
      // passed: the marker then loses its deadline and waits for its settlement.
      const deferredUntil =
        this.security.proxyCreationUncertain &&
        (retryable ||
          (retry &&
            cause === "proxy_creation_uncertain" &&
            this.security.protectionRequested &&
            this.hasValidApiSession() &&
            !this.security.capacityBlockedLocationId))
          ? (this.security.proxyCreationUncertainUntil ?? null)
          : null;
      this.failureSuspendedRetries = !retryable;
      // Every attempt forgets the last refusal first: a setting which is taken meanwhile
      // leaves it unresolved. A permission is checked again once the setting returns.
      const { suspensionCause, retrySuspended, heldSince } = this.security;
      const refused = isPermissionError(suspensionCause) ? null : suspensionCause;
      const held =
        !shouldRetry && (isProxyControlError(reported) || reported === "webrtc_control_unavailable")
          ? reported
          : null;
      // Whether nothing else suspended the retries: protection resumes once it is given back.
      const onlyHeld =
        held !== null &&
        !refused &&
        this.security.protectionRequested &&
        !this.security.capacityBlockedLocationId &&
        (!retrySuspended ||
          heldSince !== undefined ||
          isPermissionError(suspensionCause) ||
          // Any other cause would have ended the deadline of that marker.
          (this.security.proxyCreationUncertain &&
            this.security.proxyCreationUncertainUntil !== undefined));
      const failed = withSuspensionCause(
        {
          ...this.security,
          reconnectAttempts:
            shouldRetry && !immediate && !kept
              ? this.security.reconnectAttempts + 1
              : this.security.reconnectAttempts,
          nextRetryAt: shouldRetry
            ? Math.max(retryAt, retryNotBefore ?? 0)
            : deferredUntil !== null
              ? Math.max(
                  retryNotBefore ?? 0,
                  this.creationRetryAfter(
                    deferredUntil,
                    // The server is only asked what became of that creation.
                    this.creationVerifiable() && cause === "proxy_creation_uncertain" ? 0 : retryAt,
                  ),
                )
              : null,
          retrySuspended: !shouldRetry,
          retryNotBefore,
          backoffLevel: shouldRetry && !immediate && !kept ? level + 1 : level,
          limitedRetries: limitedRetries + (shouldRetry && limited ? 1 : 0),
        },
        // Kept for the next worker, which could not ask the server again by itself.
        shouldRetry || deferredUntil !== null ? null : held ? refused : cause,
      );
      delete failed.connectedSince;
      if (onlyHeld)
        failed.heldSince = (retrySuspended ? heldSince : undefined) ?? this.dependencies.now();
      else delete failed.heldSince;
      if (failed.backoffLevel === 0) delete failed.backoffLevel;
      if (failed.limitedRetries === 0) delete failed.limitedRetries;
      // A worker which starts before the retry reports this failure, not a generic one.
      if (failed.nextRetryAt !== null && isRetryCause(reported)) failed.retryCause = reported;
      else delete failed.retryCause;
      // What lifts the suspension, a permission or a setting given back, then needs the
      // deadline of the marker.
      if (deferredUntil === null && !isPermissionError(cause) && !onlyHeld) {
        delete failed.proxyCreationUncertainUntil;
        delete failed.proxyCreationSignedAt;
      }
      this.security = failed;
      this.settingHeld = held;
      this.unrecordedFailure = null;
      if (this.retryClock) this.retryClock.reconnectDeadline = failed.nextRetryAt;
      const arm = async () => {
        this.assertCurrent(operation.id);
        await this.writeRetryRecord();
        this.assertCurrent(operation.id);
        const due = this.reconnectDueAt();
        if (due) await this.dependencies.alarms.scheduleReconnect(due);
      };
      try {
        await persistently(arm);
      } catch (caught) {
        this.assertCurrent(operation.id);
        reported = guarded ? schedulingFailure(caught) : "traffic_guard_failed";
        this.failureSuspendedRetries = true;
        this.security = { ...this.security, nextRetryAt: null };
        this.unrecordedFailure = reported;
      }
      this.assertCurrent(operation.id);
      await this.inspectSafety();
      this.publish({
        status: "error",
        protected: false,
        activeLocationId: null,
        error: reported,
        retryAfterSeconds: Math.ceil(this.serverDelayRemaining(error) / 1_000) || null,
      });
    });
    this.failureRecords.add(record);
    try {
      await record;
    } finally {
      this.failureRecords.delete(record);
    }
    if (!this.isCurrent(operation.id) || this.security.heldSince === undefined) return;
    const missing = await this.missingControl();
    // Given back since that failure was met, the setting is not announced again. A slow browser
    // may also tell only now that the proxy is held along with WebRTC.
    if (
      missing === null ||
      (isProxyControlError(missing) && this.settingHeld === "webrtc_control_unavailable")
    )
      await this.reverifyGuardRoute(operation.id);
  }

  /**
   * Caller holds stateMutation, with the guard closed or the browser released. The next
   * connection goes where the user asked, in the mode asked for: neither the location being
   * left nor an automatic choice takes over again. A choice which cannot be stored leaves
   * the previous one. So does one whose turn does not come soon enough for a stop.
   */
  private async followRequestedLocation(locationId: string, automatic: boolean): Promise<void> {
    const preferences = this.dependencies.preferences;
    const owner = this.persisted.profile?.userId;
    const turn = { came: false, lapsed: false };
    try {
      if (preferences?.selectLocation) {
        if (!owner || !preferences.ready(owner)) return;
        const saved = preferences.selectLocation(automatic, async (save, restore) => {
          // Too late, it could replace a newer choice, or that of another account.
          if (turn.lapsed || owner !== this.persisted.profile?.userId)
            throw new LocalError("storage_unavailable");
          turn.came = true;
          await this.commitLocationSelection(locationId, save, restore);
        });
        if (this.localStops.size > 0) {
          // Only the wait for the other preferences is given up, never a write which began.
          await beforeDeadline(saved, SECONDARY_CALL_TIMEOUT_MS);
          turn.lapsed = true;
          if (!turn.came) return;
        }
        await saved;
      } else await this.persistLocationTarget(locationId, this.accountAbort.signal);
      this.publish({ selectedLocationId: locationId });
    } catch {
      // The reconnection or the stop which follows matters more than its location.
    }
  }

  /** The latest definitive refusal explains a suspension better than an older unanswered creation. */
  private suspendedFailure(): AppErrorCode | null {
    if (this.security.capacityBlockedLocationId) return "server_full";
    if (this.security.nextRetryAt === null && this.standingFailure()) return this.standingFailure();
    return this.security.proxyCreationUncertain ? "proxy_creation_uncertain" : null;
  }

  /**
   * The failure which keeps the requested protection down, as the security state holds
   * it: the cause of the retry which is scheduled, or of its suspension. It lasts as
   * long as that retry or suspension does, whatever was published in between.
   */
  private standingFailure(): AppErrorCode | null {
    if (!this.security.protectionRequested || this.activeSession) return null;
    if (this.security.nextRetryAt !== null) return this.security.retryCause ?? null;
    return (
      (this.security.retrySuspended
        ? (this.settingHeld ?? this.security.suspensionCause ?? null)
        : null) ?? this.unrecordedFailure
    );
  }

  /** How long the next retry waits after this many of them. */
  private retryDelay(level: number): number {
    return this.spread([30_000, 60_000, 120_000, 300_000][Math.min(level, 3)] ?? 300_000);
  }

  /** A delay moved by up to RETRY_SPREAD either way. */
  private spread(delay: number): number {
    const drawn = this.dependencies.random?.() ?? Math.random();
    const share = Math.min(1, Math.max(0, Number.isFinite(drawn) ? drawn : 0.5));
    return Math.round(delay * (1 - RETRY_SPREAD + 2 * RETRY_SPREAD * share));
  }

  private isTrafficAllowed(): boolean {
    return (
      this.safetyStatus.filterActive &&
      !this.safetyStatus.trafficBlocked &&
      this.safetyStatus.blockingScope !== "unverified" &&
      !this.exclusions.pending
    );
  }

  /** After inspectSafety: whether an authorization would change nothing of the guard. */
  private async guardMatchesPreferences(): Promise<boolean> {
    const { killSwitchEnabled, webRtcProtectionEnabled } = this.security;
    return (
      this.isTrafficAllowed() &&
      (this.safetyStatus.webRtcProtected === webRtcProtectionEnabled ||
        // Not required, and kept by another extension: there is nothing here to give back.
        this.safetyStatus.webRtcHeldElsewhere === true) &&
      // Where the platform can attest its rules, those of the kill switch are included.
      (await this.dependencies.safety.verifyAllowance?.(
        killSwitchEnabled,
        webRtcProtectionEnabled,
      )) !== false
    );
  }

  private async blockSafety(killSwitchEnabled: boolean): Promise<void> {
    const blocking = this.requiresBlockingGuard(killSwitchEnabled);
    this.routeMayStand = true;
    let failure: Error | undefined;
    const attempt = async (operation: () => Promise<void>) => {
      try {
        await operation();
      } catch (error) {
        // What refused explains the failure better than what did not answer.
        if (failure === undefined || (isLocalFault(failure) && !isLocalFault(error)))
          failure = asError(error);
      }
    };
    await attempt(() => this.dependencies.safety.suspend());
    await attempt(() =>
      this.dependencies.safety.setWebRtc(blocking || this.security.webRtcProtectionEnabled),
    );
    if (blocking) await attempt(() => this.dependencies.proxy.ensureBlockingConfiguration());
    // Every independent guard is attempted even if another mechanism is unavailable.
    await attempt(() => this.dependencies.safety.block(blocking));
    if (failure !== undefined) throw await this.clearestFailure(failure);
  }

  /**
   * A VPN extension takes the WebRTC setting along with the proxy. Only the failure of the
   * proxy says that another extension holds it, and what to do: it explains both. The loss
   * of protection is not told, nor dealt with, before: a silent browser is given up soon,
   * and what is already known of the proxy still stands.
   */
  private async clearestFailure(failure: Error): Promise<Error> {
    if (mapError(failure) !== "webrtc_control_unavailable") return failure;
    return boundedRead(this.dependencies.proxy.assertControllable()).then(
      () => failure,
      (error: unknown) => {
        if (isProxyControlError(mapError(error))) return asError(error);
        const known = this.settingHeld;
        return known && isProxyControlError(known) && isLocalFault(error)
          ? new LocalError(known)
          : failure;
      },
    );
  }

  private requiresBlockingGuard(killSwitchEnabled = this.security.killSwitchEnabled): boolean {
    return (
      killSwitchEnabled ||
      this.exclusions.pending ||
      this.exclusions.getState().error ||
      (this.security.protectionRequested && !this.preferencesReady())
    );
  }

  private requiresWebRtc(): boolean {
    return (
      (this.security.protectionRequested && this.security.webRtcProtectionEnabled) ||
      this.requiresTemporaryWebRtcProtection()
    );
  }

  private requiresTemporaryWebRtcProtection(): boolean {
    return (
      this.exclusions.pending ||
      this.exclusions.getState().error ||
      (this.security.protectionRequested &&
        this.security.killSwitchEnabled &&
        (this.activeSession?.id !== this.authorizedSessionId ||
          !this.credentialsAllowed ||
          !this.isTrafficAllowed()))
    );
  }

  /**
   * A startup failure of its endpoint or a current TLS refusal of the session itself
   * forbids reuse of a session. A refused successor at the same endpoint failed after
   * its predecessor's activation too.
   */
  private proxyRefusal(
    session: ProxySession,
    successor?: ProxySession | null,
  ): AppErrorCode | null {
    const refusal = this.startupProxyErrorCode(session) ?? this.sessionProxyRefusals.get(session);
    if (refusal) return refusal;
    return successor?.host.toLowerCase() === session.host.toLowerCase() &&
      successor.port === session.port
      ? (this.sessionProxyRefusals.get(successor) ?? null)
      : null;
  }

  private hasProxyRefusal(session: ProxySession, successor?: ProxySession | null): boolean {
    return this.proxyRefusal(session, successor) !== null;
  }

  private assertNoProxyRefusal(session: ProxySession): void {
    const refusal = this.proxyRefusal(session);
    if (refusal) throw new LocalError(refusal);
  }

  private startupRecoveryResult(): CommandResult {
    if (!this.startupSecondaryStorageLoaded)
      return failedCommand(new LocalError("storage_unavailable"));
    return this.startupGuardFailure
      ? { ok: false, commandError: this.startupGuardFailure }
      : { ok: true };
  }

  private startupProxyErrorCode(session: ProxySession): AppErrorCode | null {
    if (this.startupProxyFailureOverflow) return "proxy_unavailable";
    return (
      this.startupProxyFailures.find(
        (failure) =>
          failure.generation === (this.startupGeneration || 1) &&
          failure.host === session.host.toLowerCase() &&
          failure.port === session.port,
      )?.error ?? null
    );
  }

  private isHistoricalProxyError(session: ProxySession, provenance: ProxyErrorProvenance): boolean {
    const activatedAt = this.sessionActivatedAt.get(session);
    if (activatedAt === undefined) return false;
    // Wall-clock timestamps can move backwards. Only a request observed by the
    // current worker before activation proves that its failure is historical.
    const observedAt = provenance.requestObservedAt;
    return (
      typeof observedAt === "number" &&
      Number.isFinite(observedAt) &&
      observedAt >= 0 &&
      observedAt < activatedAt
    );
  }

  private async recordCleanupUncertainty(): Promise<void> {
    this.raiseHistoricalCleanup();
    this.security = { ...this.security, proxyCleanupUncertain: true };
    await this.writeSecurity();
  }

  /**
   * A session nobody can name may exist from now on. The server issues sessions which
   * last less than PROXY_CREATION_UNCERTAINTY_MS, sending included: past that time it
   * has expired, and the marker has nothing left to report.
   */
  private raiseHistoricalCleanup(): void {
    this.historicalCleanupUncertain = true;
    this.historicalCleanupUntil = Math.max(
      this.historicalCleanupUntil ?? 0,
      this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS,
    );
  }

  /** Ends the unknown cleanup whose sessions have all expired; storage follows the next write. */
  private lapseHistoricalCleanup(): boolean {
    const now = this.dependencies.now();
    if (
      !this.historicalCleanupUncertain ||
      this.historicalCleanupUntil === null ||
      this.historicalCleanupUntil > now ||
      // An unanswered creation which still suspends retries until a later time may
      // have left a session which lives until then.
      (this.security.proxyCreationUncertain &&
        (this.security.proxyCreationUncertainUntil ?? 0) > now)
    )
      return false;
    this.historicalCleanupUncertain = false;
    this.historicalCleanupUntil = null;
    // What these tokens left unknown has expired with the rest.
    this.uncertainCreationTokens.clear();
    this.security = { ...this.security, proxyCleanupUncertain: this.cleanupUncertain() };
    return true;
  }

  /**
   * The unknown cleanup an earlier worker recorded. A marker stored without its time,
   * by an earlier version, stands for sessions which existed before this worker: it
   * gets the time by which those have expired.
   */
  private async restoreHistoricalCleanup(): Promise<void> {
    let changed = false;
    const { retryNotBefore, retryAfterMs, nextRetryAt } = this.security;
    if (retryNotBefore && retryAfterMs) {
      const now = this.dependencies.now();
      const remaining = Math.min(retryAfterMs, retryNotBefore - now);
      const deadline = now + remaining;
      if (deadline < retryNotBefore) {
        // Save the corrected dates once so a further worker restart cannot
        // repeatedly grant another full delay after the same clock change.
        const tied =
          nextRetryAt !== null &&
          nextRetryAt >= retryNotBefore &&
          nextRetryAt !== this.security.proxyCreationUncertainUntil;
        this.security = {
          ...this.security,
          retryNotBefore: deadline,
          nextRetryAt: tied ? deadline + (nextRetryAt - retryNotBefore) : nextRetryAt,
        };
        changed = true;
      }
      this.retryClock = {
        deadline,
        duration: retryAfterMs,
        monotonicDeadline: this.monotonicNow() + remaining,
        reconnectDeadline: this.security.nextRetryAt,
      };
    }
    // Both deadlines were written as a time of the wall clock, one delay ahead of it. One
    // found further ahead than that was written by a clock which has been set back since:
    // it would suspend, or report, for as long as that clock was ahead. No session lives
    // longer than the delay, so it is brought back to one delay from now. A clock set
    // forward since cannot be told from time which passed: such a deadline ends early.
    const latest = this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS;
    const suspendedUntil = this.security.proxyCreationUncertainUntil;
    if (suspendedUntil !== undefined && suspendedUntil > latest) {
      this.security = {
        ...this.security,
        proxyCreationUncertainUntil: latest,
        // The retry which waits for that deadline, not one the server asked for.
        ...(this.security.nextRetryAt === suspendedUntil ? { nextRetryAt: latest } : {}),
      };
      changed = true;
    }
    const { nextRetryAt: retryAt, nextRetryAfterMs } = this.security;
    if (retryAt && nextRetryAfterMs) {
      const now = this.dependencies.now();
      // The clock was set back: how much of this delay has passed is not known, and the
      // alarm of another one may stay silent. The attempt is made at once, and this date
      // stored: once for each such change. What the server refused or left unanswered waits.
      const immediate =
        retryAt - now - nextRetryAfterMs > CLOCK_TOLERANCE_MS &&
        this.security.retryCause !== "rate_limited" &&
        !this.security.proxyCreationUncertain;
      const bounded = Math.min(
        retryAt,
        Math.max(immediate ? now : now + nextRetryAfterMs, this.security.retryNotBefore ?? 0),
      );
      if (bounded < retryAt) {
        this.security = { ...this.security, nextRetryAt: bounded };
        if (this.retryClock) this.retryClock.reconnectDeadline = bounded;
        changed = true;
      }
      this.localDelay("retry", bounded, nextRetryAfterMs);
    }
    this.historicalCleanupUncertain = this.security.proxyCleanupUncertain;
    this.historicalCleanupUntil = null;
    if (this.historicalCleanupUncertain) {
      const recorded = this.security.proxyCleanupUncertainUntil;
      this.historicalCleanupUntil = Math.min(recorded ?? latest, latest);
      changed =
        recorded === undefined || recorded > latest || this.lapseHistoricalCleanup() || changed;
    }
    if (!changed) return;
    // No change is needed to start: a failed write leaves it to the next worker.
    await this.persistSecurity().catch(() => undefined);
  }

  /**
   * The security state as stored: the cleanup marker goes with the time it ends at, and
   * the cause of a retry with that retry.
   */
  private storedSecurity(state: SecurityState = this.security): SecurityState {
    const stored = { ...state };
    if (this.retryClock?.deadline === stored.retryNotBefore)
      stored.retryAfterMs = this.retryClock.duration;
    else delete stored.retryAfterMs;
    const { nextRetryAt, proxyCreationUncertainUntil } = stored;
    if (proxyCreationUncertainUntil) this.localDelay("creation", proxyCreationUncertainUntil);
    if (nextRetryAt && nextRetryAt !== proxyCreationUncertainUntil)
      stored.nextRetryAfterMs = this.localDelay("retry", nextRetryAt).duration;
    else delete stored.nextRetryAfterMs;
    // The cause of a retry goes with that retry.
    if (nextRetryAt === null) delete stored.retryCause;
    delete stored.proxyCleanupUncertainUntil;
    if (!stored.proxyCleanupUncertain) return stored;
    const until = Math.max(
      this.historicalCleanupUncertain ? (this.historicalCleanupUntil ?? 0) : 0,
      this.proxyCreations.size > 0 ? this.creationCleanupUntil : 0,
    );
    if (until > 0) stored.proxyCleanupUncertainUntil = until;
    return stored;
  }

  /** Caller holds stateMutation. Preserve unknown legacy IDs unless uncertainty is durable. */
  private async prepareCleanupBeforeStop(id: number): Promise<boolean> {
    if (this.startupSecondaryStorageLoaded) return true;
    try {
      const transient = await boundedRead(this.dependencies.storage.readTransient());
      this.assertCurrent(id);
      await this.cleanup.initialize();
      this.assertCurrent(id);
      if (transient.cleanupUncertain) await this.recordCleanupUncertainty();
      const token = this.persisted.auth?.accessToken ?? this.logoutUnmigratedAccount?.token;
      const owner = this.persisted.profile?.userId ?? this.logoutUnmigratedAccount?.userId;
      const sessions = [
        ...(transient.proxySession ? [transient.proxySession] : []),
        ...transient.retiredSessions.map(({ sessionId, expiresAt }) => ({
          id: sessionId,
          expiresAt,
        })),
      ];
      for (const session of sessions) {
        if (!token || !owner) throw new LocalError("storage_unavailable");
        await this.cleanup.add(owner, session);
        this.assertCurrent(id);
        this.rememberRemoteSession(token, session, 0, owner);
      }
      this.restoreCleanupForAccount();
      return true;
    } catch {
      this.assertCurrent(id);
      try {
        await this.recordCleanupUncertainty();
        this.assertCurrent(id);
        // Now that the unknown cleanup is durable, a ledger record nobody can read is
        // replaced: it would otherwise refuse every later startup.
        await this.cleanup.resetInvalid().catch(() => undefined);
        this.assertCurrent(id);
        return true;
      } catch {
        this.assertCurrent(id);
        return false;
      }
    }
  }

  private async clearTransientCredentials(): Promise<void> {
    this.retiredSessions = this.retiredSessions.filter(
      ({ expiresAt }) => Date.parse(expiresAt) > this.dependencies.now(),
    );
    if (this.retiredSessions.length === 0) {
      await this.dependencies.storage.clearTransient();
      return;
    }
    // Keep only IDs for later cleanup, never usable proxy credentials.
    await this.writeTransient({
      proxySession: null,
      refreshAttempts: 0,
      retiredSessions: this.retiredSessions,
    });
  }

  private locationMetadata(session: ProxySession | null): Location | null {
    if (!session) return null;
    const location =
      this.snapshot.locations.find((location) => location.id === session.locationId) ??
      this.sessionLocations.get(session) ??
      (this.snapshot.activeLocation?.id === session.locationId
        ? this.snapshot.activeLocation
        : null);
    if (location) this.sessionLocations.set(session, location);
    return location;
  }

  private async writeTransient(state: TransientState): Promise<void> {
    await this.dependencies.storage.writeTransient({
      ...state,
      activeLocation: state.proxySession
        ? (state.activeLocation ?? this.locationMetadata(state.proxySession))
        : null,
    });
    if (state.proxySession)
      this.sessionRenewals.set(state.proxySession, {
        refreshAttempts: state.refreshAttempts,
        ...(state.refreshRetryAt === undefined ? {} : { refreshRetryAt: state.refreshRetryAt }),
      });
  }

  private isRetainedAuthorizedSession(session: ProxySession, token: string | undefined): boolean {
    return (
      this.persisted.auth?.accessToken === token &&
      this.security.protectionRequested &&
      this.isRetainedSession(session)
    );
  }

  /**
   * Revokes the session of an attempt superseded while installing it, unless it is the
   * authorized one. Neither a command which waits for the mutation lock nor a later
   * worker may then authorize it: it is forgotten at once, and its stored copy next.
   */
  private async discardSupersededSession(
    session: ProxySession,
    token: string | undefined,
  ): Promise<void> {
    if (this.isRetainedAuthorizedSession(session, token)) return;
    void this.safeRevoke(session.id, token);
    if (this.activeSession === session) this.activeSession = null;
    // The session in place instead stores its own copy with its next renewal deadline.
    if (this.activeSession) return;
    await this.withStateMutation(async () => {
      if (!this.activeSession) await this.clearTransientCredentials();
    }).catch(() => undefined);
  }

  /**
   * An operation ending without a replacement retains the live active session which
   * keeps its authorization, unless a current refusal forbids it (see assertNoRetainedRefusal).
   */
  private isRetainedSession(session: ProxySession | null): boolean {
    return (
      !!session &&
      this.activeSession === session &&
      this.authorizedSessionId === session.id &&
      this.credentialsAllowed &&
      !this.isProxyExpired(session) &&
      !this.hasProxyRefusal(session)
    );
  }

  /** Once an attempt ended, only an unsettled creation or a capacity block suspends retries. */
  private retriesSuspended(): boolean {
    return this.security.proxyCreationUncertain || !!this.security.capacityBlockedLocationId;
  }

  /**
   * Caller holds stateMutation and ends an operation without a replacement. Retaining is
   * not a repair: an authorized session refused since its authorization fails instead.
   */
  private assertNoRetainedRefusal(): void {
    const session = this.activeSession;
    if (session?.id === this.authorizedSessionId && this.credentialsAllowed)
      this.assertNoProxyRefusal(session);
  }

  /** A failed read leaves the origin unknown. Retry before inferring user intent. */
  private async temporaryGuardRecorded(): Promise<boolean> {
    if (this.temporaryGuardMarker !== null) return this.temporaryGuardMarker;
    const read = this.dependencies.securityStorage.readTemporaryGuard?.();
    const recorded = read ? await boundedRead(read) : false;
    this.temporaryGuardMarker ??= recorded;
    return this.temporaryGuardMarker;
  }

  private async recordTemporaryGuard(): Promise<void> {
    if (this.temporaryGuardMarker === true) return;
    const written = await this.dependencies.securityStorage.writeTemporaryGuard?.(true).then(
      () => true,
      () => false,
    );
    // An unrecorded guard stays unknown: the next worker reads it as before.
    this.temporaryGuardMarker = written ? true : null;
  }

  /** The guard was released, or protection now owns it: the record no longer applies. */
  private async forgetTemporaryGuard(): Promise<void> {
    if (!(await this.temporaryGuardRecorded().catch(() => false))) return;
    const cleared = await this.dependencies.securityStorage.writeTemporaryGuard?.(false).then(
      () => true,
      () => false,
    );
    // A clear may have reached disk even if its verification failed. Do not reuse
    // the old marker for a later disconnected transaction.
    this.temporaryGuardMarker = cleared ? false : null;
  }

  private async writeSecurity(): Promise<void> {
    // A guard which protection now owns is no longer temporary.
    if (this.security.protectionRequested) await this.forgetTemporaryGuard();
    await fromStorage(this.persistSecurity());
  }

  /** A record which is not read back in time was accepted: its retry needs an alarm all the same. */
  private async writeRetryRecord(): Promise<void> {
    await this.writeSecurity().catch((error: unknown) => {
      if (!isSilence(error)) throw error;
    });
  }

  /**
   * Writes the security state unless storage already holds exactly it. Most
   * authorizations change nothing of it, the one which confirms a restored session at
   * each start among them: each would otherwise cost a write and its verification.
   */
  private async persistSecurity(): Promise<void> {
    const stored = this.storedSecurity();
    const key = securityKey(stored);
    if (key === this.storedSecurityKey) return;
    // Unknown while the write is in doubt: the next one is made whatever it holds.
    this.storedSecurityKey = null;
    await this.dependencies.securityStorage.write(stored);
    this.storedSecurityKey = key;
  }

  private async inspectSafety(): Promise<void> {
    this.safetyStatus = await this.dependencies.safety
      .inspect()
      .catch(() => ({ trafficBlocked: false, webRtcProtected: false, filterActive: false }));
    if (
      this.safetyStatus.trafficBlocked &&
      (!this.safetyStatus.webRtcProtected ||
        !(await this.dependencies.proxy.isGuardedConfiguration().catch(() => false)))
    ) {
      this.safetyStatus.trafficBlocked = false;
      this.safetyStatus.blockingScope = "unverified";
    }
    if (
      this.safetyStatus.blockingScope === "except_excluded" &&
      (this.exclusions.pending ||
        this.exclusions.getState().error ||
        !(await this.dependencies.proxy.isExclusionConfiguration?.().catch(() => false)))
    ) {
      this.safetyStatus.blockingScope = "unverified";
    }
    // A verified block runs through our route. A WebRTC setting which is ours again, or
    // which nothing needs any more, holds nothing back either.
    if (
      this.settingHeld === "webrtc_control_unavailable"
        ? this.safetyStatus.webRtcProtected || !this.requiresWebRtc()
        : this.safetyStatus.trafficBlocked
    )
      this.settingHeld = null;
  }

  private async safeRevoke(
    sessionId: string,
    token = this.persisted.auth?.accessToken,
  ): Promise<void> {
    if (!token) return;
    await this.revokeRemoteSession(token, sessionId);
  }

  private rememberRemoteSession(
    token: string,
    session: Pick<ProxySession, "id" | "expiresAt">,
    sequence: number,
    userId = this.persisted.profile?.userId,
  ): void {
    let known = this.remoteSessions.get(token);
    if (!known) {
      known = new Map();
      this.remoteSessions.set(token, known);
    }
    const previous = known.get(session.id);
    if (!previous) known.set(session.id, { expiresAt: session.expiresAt, sequence, userId });
    else if (
      Number.isFinite(Date.parse(session.expiresAt)) &&
      (!Number.isFinite(Date.parse(previous.expiresAt)) ||
        Date.parse(session.expiresAt) > Date.parse(previous.expiresAt))
    ) {
      previous.expiresAt = session.expiresAt;
      if (previous.expiredBy !== undefined && Date.parse(session.expiresAt) > previous.expiredBy) {
        // A prior expiration shortcut does not revoke a newly extended lifetime.
        delete previous.revocation;
        delete previous.expiredBy;
      }
    }
  }

  private restoreCleanupForAccount(): void {
    const token = this.persisted.auth?.accessToken;
    const owner = this.persisted.profile?.userId;
    if (!token || !owner) return;
    for (const session of this.cleanup.forAccount(owner))
      this.rememberRemoteSession(
        token,
        { id: session.sessionId, expiresAt: session.expiresAt },
        0,
        owner,
      );
  }

  private revokeRemoteSession(token: string, sessionId: string): Promise<RemoteResult> {
    this.rememberRemoteSession(token, { id: sessionId, expiresAt: "" }, 0);
    const session = this.remoteSessions.get(token)?.get(sessionId);
    if (!session) return Promise.resolve("unconfirmed");
    if (session.revocation) return session.revocation;
    const revocation = Promise.resolve()
      .then(async () => {
        // As for a ledger record, a wall clock jump alone never proves that an ID
        // without one, such as a creation whose record failed, expired remotely.
        const expiredBy = this.cleanup.provenExpiry();
        if (Date.parse(session.expiresAt) <= expiredBy) {
          const completed = session.userId
            ? await this.cleanup.complete(session.userId, sessionId, expiredBy)
            : true;
          if (completed && Date.parse(session.expiresAt) <= expiredBy) {
            session.expiredBy = expiredBy;
            return;
          }
        }
        await this.dependencies.api.revokeProxySession(token, sessionId);
        delete session.expiredBy;
        if (session.userId) await this.cleanup.complete(session.userId, sessionId);
      })
      .then(
        () => "confirmed" as const,
        () => "unconfirmed" as const,
      );
    session.revocation = revocation;
    session.revocationSettled = false;
    void revocation.then((result) => {
      if (session.revocation !== revocation) return;
      session.revocationSettled = true;
      // Share in-flight calls and confirmed success. A subsequent explicit
      // cleanup may retry an earlier failure; concurrent calls never duplicate.
      if (result === "unconfirmed" && session.revocation === revocation) delete session.revocation;
      this.forgetCompletedToken(token);
    });
    return revocation;
  }

  private forgetCompletedToken(token: string): void {
    if (
      !this.cleanupRequestedTokens.has(token) ||
      this.persisted.auth?.accessToken === token ||
      (this.activeRemoteCleanups.get(token) ?? 0) > 0 ||
      [...this.proxyCreations].some((creation) => creation.token === token) ||
      [...this.pendingSessions.values()].includes(token) ||
      [...(this.remoteSessions.get(token)?.values() ?? [])].some(
        (session) => session.revocation && !session.revocationSettled,
      )
    )
      return;
    this.remoteSessions.delete(token);
    this.uncertainCreationTokens.delete(token);
    this.retrySuspendingTokens.delete(token);
    this.cleanupRequestedTokens.delete(token);
    this.activeRemoteCleanups.delete(token);
  }

  private async safeRevokeMany(
    sessionIds: string[],
    token = this.persisted.auth?.accessToken,
  ): Promise<void> {
    await Promise.allSettled(
      [...new Set(sessionIds)].map((sessionId) => this.safeRevoke(sessionId, token)),
    );
  }

  private retiredSessionIds(): string[] {
    return [
      ...new Set(
        this.retiredSessions
          .filter(({ expiresAt }) => Date.parse(expiresAt) > this.dependencies.now())
          .map(({ sessionId }) => sessionId),
      ),
    ];
  }

  private async createSignedProxySession(
    locationId: string,
    signal?: AbortSignal,
    retainedLocation?: Location,
    trace = this.captureConnectionTrace(),
    selectionRevision?: number,
    requestedMode?: boolean,
    knownLag = 0,
  ): Promise<ProxySession> {
    const token = this.requireToken();
    const userId = this.requireUserId();
    this.assertCreationDue();
    // The successful POST can itself fill the server and remove it from a concurrent GET.
    const location =
      this.snapshot.locations.find((candidate) => candidate.id === locationId) ??
      (retainedLocation?.id === locationId ? retainedLocation : null) ??
      (this.activeSession?.locationId === locationId
        ? this.locationMetadata(this.activeSession)
        : null);
    const id = this.operationId;
    const assertOwner = () => {
      this.assertCurrent(id);
      if (signal) assertNotAborted(signal);
      if (this.persisted.auth?.accessToken !== token || this.persisted.profile?.userId !== userId)
        throw new DOMException("Account request superseded", "AbortError");
    };
    // For this call only: the clock may be put right before the next one.
    const clock: ServerClock = { lag: significantLag(knownLag), corrected: false };
    let proofRetried = false;
    let rotated = false;
    // One turn for each of these three repairs, and one more to succeed.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { corrected } = clock;
      const recovery = await this.dependencies.identity.getRecovery(userId);
      assertOwner();
      if (recovery.exhausted) throw new DeviceRecoveryExhaustedError();
      let deviceId: string | null = null;
      try {
        deviceId = await this.ensureBrowserDevice(userId, token, signal);
        assertOwner();
        this.assertSelectionOwner(selectionRevision, locationId);
        const session = await this.createSignedProxySessionAttempt(
          locationId,
          deviceId,
          clock,
          signal,
          trace,
          selectionRevision,
        );
        if (location) this.sessionLocations.set(session, location);
        return session;
      } catch (error) {
        assertOwner();
        if (isCapacityApiError(error)) {
          if (
            await this.handleCapacityRejection(
              error,
              locationId,
              id,
              trace,
              selectionRevision,
              requestedMode,
            )
          )
            throw new SelectionSupersededError();
          throw error;
        }
        if (
          !(error instanceof ApiError) ||
          error.status < 400 ||
          error.status >= 500 ||
          error.status === 401
        )
          throw error;
        if (error.code === "device_limit") {
          const pending = await this.dependencies.identity.getRecovery(userId);
          assertOwner();
          throw pending.pending ? new LocalError("device_revoked_limit") : error;
        }
        if (error.code === "device_proof_replayed" && !proofRetried) {
          proofRetried = true;
          continue;
        }
        // That refusal gave the time by which the next proof is dated.
        if (clock.corrected !== corrected) continue;
        let rejectedIdentity =
          error.code === "device_identity_revoked" || error.code === "invalid_device";
        const listRevision = this.deviceListRevision;
        const displayedDevices = this.snapshot.devices;
        let confirmedList: DeviceList | undefined;
        if (error.code === "not_found" && deviceId) {
          const listing = await this.dependencies.api.getDevices(token, signal);
          assertOwner();
          // A display-only omission or an unreadable ID cannot prove removal.
          rejectedIdentity =
            !listing.devices.some((device) => device.deviceId === deviceId) &&
            !listing.omittedDeviceIds?.some((omitted) => omitted === null || omitted === deviceId);
          if (!rejectedIdentity) throw new LocalError("proxy_unavailable");
          confirmedList = listing;
        }
        if (!rejectedIdentity) throw error;
        const expectedDeviceId = deviceId ?? (await this.dependencies.identity.getDeviceId(userId));
        assertOwner();
        await this.withStateMutation(async () => {
          assertOwner();
          if ((await this.dependencies.identity.getDeviceId(userId)) !== expectedDeviceId)
            throw new DOMException("Device identity superseded", "AbortError");
          assertOwner();
          // Never fall back to credentials issued for a rejected device, even if
          // a later enrollment fails for a transient reason.
          this.deviceSessionRevision += 1;
          this.credentialsAllowed = false;
          this.authorizedSessionId = null;
          this.activeSession = null;
          this.publish({ protected: false, activeLocationId: null });
          await this.blockSafety(this.security.killSwitchEnabled);
          assertOwner();
          if (!this.requiresBlockingGuard()) await this.dependencies.proxy.clear();
          await this.clearTransientCredentials();
          await this.dependencies.alarms.clearAll();
          assertOwner();
          this.security = { ...this.security, retrySuspended: false, nextRetryAt: null };
          await this.writeSecurity();
          assertOwner();
          const pending = await this.dependencies.identity.getRecovery(userId);
          assertOwner();
          if (rotated || pending.pending) {
            await this.dependencies.identity.markRecoveryExhausted(userId, expectedDeviceId);
            assertOwner();
            throw new DeviceRecoveryExhaustedError();
          }
          if (!(await this.dependencies.identity.beginRecovery(userId, expectedDeviceId)))
            throw new DOMException("Device identity superseded", "AbortError");
          assertOwner();
          rotated = true;
          const noNewerList =
            listRevision === this.deviceListRevision || displayedDevices === this.snapshot.devices;
          ++this.deviceListRevision;
          // Use the same evidence of removal for the list before appending the
          // replacement. A newer published list already owns its own rows.
          if (confirmedList && noNewerList) this.publishDeviceList(confirmedList, null, null);
          else this.publish({ currentDeviceId: null, error: null });
        });
      }
    }
    throw new DeviceRecoveryExhaustedError();
  }

  /**
   * A renewal creates a session as its first request, and a creation which gets no answer
   * suspends the next ones until that session would have ended. The browser reports a
   * request which never left in the same way: a public read, with no credential, goes
   * first. Without a network it fails in its place and leaves nothing in doubt. So does a
   * service which is down for a moment, as long as another attempt can follow in time. On
   * the last one, a second read tells a service which is down from a list which fails alone:
   * only the latter leaves a creation its chance. Whatever else they answer decides nothing.
   *
   * What the browser says of its network can be wrong for as long as it runs. It only
   * makes a renewal which can still wait do so, once: the next attempt asks the server.
   *
   * `lastStart` is the time by which a renewal must begin, or null when a user asked for it.
   */
  private async assertServerReachable(
    lastStart: number | null,
    attempts: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const canWait = (delay: number) =>
      lastStart !== null && this.dependencies.now() + delay < lastStart;
    const trustsBrowser = attempts === 0 && canWait(REFRESH_RETRY_MS);
    if (trustsBrowser) assertOnline();
    try {
      await this.dependencies.api.getLocations(signal);
    } catch (error) {
      if (error instanceof NetworkError && error.kind !== "invalid_response") throw error;
      if (lastStart !== null && isServerFailure(error)) {
        const delay = Math.max(REFRESH_RETRY_MS, this.serverDelayRemaining(error));
        // The next attempt needs the time of a slow answer too.
        if (canWait(delay + API_TIMEOUT_MS)) throw error;
        await this.assertServiceNotDown(signal);
      }
    }
    if (trustsBrowser) assertOnline();
  }

  private async assertServiceNotDown(signal?: AbortSignal): Promise<void> {
    const token = this.persisted.auth?.accessToken;
    if (!token) return;
    try {
      await this.dependencies.api.getProxySessions?.(token, signal);
    } catch (error) {
      if (isServerFailure(error)) throw error;
    }
  }

  private assertCreationDue(): void {
    if (this.retryAllowedAt() > this.dependencies.now()) throw new LocalError("rate_limited");
  }

  /**
   * A refusal which carries the time of the server tells whether the date of the proof is
   * what was refused. Returns whether that proof is to be signed again, which is done once.
   */
  private correctClock(
    clock: ServerClock,
    error: unknown,
    signedAt: number,
    requestedAt: number,
  ): boolean {
    if (
      !(error instanceof ApiError) ||
      error.code !== "device_proof_invalid" ||
      error.serverTime === undefined
    )
      return false;
    // As for a session: the refusal follows the request, on a clock which may have gone back.
    const lag = error.serverTime - Math.min(requestedAt, this.dependencies.now());
    if (this.activeSession) this.followServerClock(this.activeSession, lag);
    if (clock.corrected || significantLag(error.serverTime - signedAt) === 0) return false;
    clock.corrected = true;
    clock.lag = significantLag(lag);
    return true;
  }

  private async createSignedProxySessionAttempt(
    locationId: string,
    deviceId: string,
    clock: ServerClock,
    signal?: AbortSignal,
    trace = this.captureConnectionTrace(),
    selectionRevision?: number,
  ): Promise<ProxySession> {
    const token = this.requireToken();
    const userId = this.requireUserId();
    const account = this.accountAbort.signal;
    // Renewed before anything is sent: a failure here leaves no creation in doubt.
    if (this.dependencies.api.prepareSession)
      await this.dependencies.api.prepareSession(token, signal);
    const signedAt = this.dependencies.now() + clock.lag;
    const proof = await this.dependencies.identity.createProof(
      userId,
      deviceId,
      locationId,
      signedAt,
    );
    if (signal) assertNotAborted(signal);
    const sequence = ++this.creationSequence;
    let finish!: () => void;
    const creation: PendingProxyCreation = {
      token,
      sequence,
      settled: new Promise<void>((resolve) => {
        finish = resolve;
      }),
      outcome: "pending",
    };
    this.proxyCreations.add(creation);
    let sent = false;
    let requestedAt = signedAt;
    try {
      await this.withStateMutation(async () => {
        if (signal) assertNotAborted(signal);
        // A previous POST can report a delay while this attempt prepares its proof.
        this.assertCreationDue();
        this.creationMarkerOwner = sequence;
        // A marker already set belongs to an earlier unknown creation: its deadline
        // applies again if this request is refused and leaves only that one unknown.
        this.creationMarkerPrevious = this.security.proxyCreationUncertain
          ? {
              sequence,
              until: this.security.proxyCreationUncertainUntil,
              signedAt: this.security.proxyCreationSignedAt,
            }
          : null;
        // Until a failure says otherwise, only this marker suspends automatic retries.
        this.failureSuspendedRetries = false;
        // A worker stopped during the request leaves the next one this time to wait for.
        this.creationCleanupUntil = this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS;
        this.security = {
          ...this.security,
          proxyCreationUncertain: true,
          // A session this request creates without its answer arriving has expired by
          // then: the marker suspends automatic retries until that time, not for ever.
          proxyCreationUncertainUntil: this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS,
          ...(this.dependencies.api.getProxySessions ? { proxyCreationSignedAt: signedAt } : {}),
          proxyCleanupUncertain: true,
          retrySuspended: true,
        };
        // A worker interrupted during the POST must not replay it at startup. Without any
        // answer it may be, after thirty seconds: this alarm then has what follows done.
        await this.writeSecurity();
        if (this.creationVerifiable()) await this.scheduleCreationCheck();
      });
      if (signal) assertNotAborted(signal);
      sent = true;
      // Once sent, allow the bounded API request to return its identifier.
      // Cancelling the user's intent must not throw away a committed session ID.
      requestedAt = this.dependencies.now();
      const session = withClockLag(
        await this.dependencies.api.createProxySession(token, locationId, proof, undefined, signal),
        requestedAt,
        this.dependencies.now(),
        clock.lag !== 0,
      );
      creation.outcome = "created";
      this.rememberRemoteSession(token, session, sequence, userId);
      this.pendingSessions.set(session, token);
      try {
        await this.cleanup.add(userId, session);
      } catch {
        this.pendingSessions.delete(session);
        // The ID is known: its proven revocation, or a retried durable record,
        // settles this creation instead of leaving an unknown without identity.
        // The revocation is bounded by the API timeout and holds no state lock.
        if (
          (await this.revokeRemoteSession(token, session.id)) === "confirmed" ||
          (await this.cleanup.add(userId, session).then(
            () => true,
            () => false,
          ))
        ) {
          await this.clearCreationMarker(sequence, token);
          throw new StorageRefusedError();
        }
        // Only this worker's memory holds the ID: it stays a durable unknown,
        // even if a later logout of this worker revokes it.
        await this.recordUnknownCreation(creation);
        throw new ProxyCreationUncertainError();
      }
      return session;
    } catch (error) {
      // A creation which returned its ID has already been settled above.
      if (creation.outcome !== "pending") throw error;
      if (!sent || isDefinitiveProxyCreationRejection(error)) {
        creation.outcome = "rejected";
        const refusal =
          sent &&
          error instanceof ApiError &&
          (error.status === 429 || (error.status === 503 && error.code === "capacity_unavailable"))
            ? error
            : undefined;
        if (refusal?.retryAfterSeconds)
          this.creationDelay.set(refusal, this.monotonicNow() + refusal.retryAfterSeconds * 1_000);
        if (
          sent &&
          signal?.aborted &&
          error instanceof ApiError &&
          (error.status === 429 || isCapacityApiError(error))
        ) {
          await this.settleAbandonedCreation(token, {
            throttled: {
              sequence,
              userId,
              account,
              error,
              code: isCapacityApiError(error) ? error.code : "rate_limited",
              locationId,
              trace,
              selectionRevision,
            },
          });
        } else {
          // Nothing was asked of the server, it refused a target which is no longer
          // the chosen one, or the next attempt repairs what it refused.
          const repairable =
            !sent ||
            this.correctClock(clock, error, signedAt, requestedAt) ||
            this.isSelectionSuperseded(selectionRevision, locationId) ||
            isRepairedByNextAttempt(error);
          // Persist the account deadline together with the refusal, even if an active
          // session survives and its caller never enters the reconnect path.
          const cleared = this.clearCreationMarker(
            sequence,
            token,
            refusal,
            repairable ? null : mapError(error),
            !signal?.aborted,
          );
          if (signal?.aborted) {
            // A refused write leaves the settled marker in memory for the next one.
            await cleared.catch(() => undefined);
            await this.settleAbandonedCreation(token, { failure: repairable ? null : error });
          } else await cleared;
        }
        throw error;
      }
      await this.recordUnknownCreation(creation);
      const unknown = new ProxyCreationUncertainError();
      if (signal?.aborted) await this.settleAbandonedCreation(token, { failure: unknown });
      throw unknown;
    } finally {
      this.proxyCreations.delete(creation);
      finish();
      this.forgetCompletedToken(token);
    }
  }

  /**
   * Caller holds stateMutation. Past its deadline, an unanswered creation no longer
   * suspends automatic retries: a session it created has expired, so another creation
   * duplicates nothing. The cleanup marker keeps its own time, which ends no earlier.
   * With `resume`, a retry which nothing else scheduled is due at once. Returns whether
   * the marker ended. Once the server has `settled` what became of it, the deadline no
   * longer matters.
   */
  private async lapseCreationUncertainty(resume: boolean, settled = false): Promise<boolean> {
    const until = this.security.proxyCreationUncertainUntil;
    if (
      !this.security.proxyCreationUncertain ||
      until === undefined ||
      (until > this.dependencies.now() && !settled) ||
      // A request still in flight settles its own marker.
      this.proxyCreations.size > 0
    )
      return false;
    const previous = this.security;
    const lapsed = withCreationUncertainty(
      { ...previous, proxyCleanupUncertain: this.cleanupUncertain() },
      false,
    );
    this.security = {
      ...lapsed,
      // Only a capacity block still suspends them: a failure with a cause of its own
      // removed the deadline, and this lapse with it.
      retrySuspended: !!lapsed.capacityBlockedLocationId,
      nextRetryAt:
        lapsed.nextRetryAt ??
        (resume && lapsed.protectionRequested ? this.dependencies.now() : null),
    };
    try {
      await this.writeSecurity();
    } catch {
      // The marker which storage still holds keeps suspending: the next alarm or
      // worker lapses it again.
      this.security = previous;
      return false;
    }
    this.retrySuspendingTokens.clear();
    return true;
  }

  /**
   * Caller holds stateMutation, or restores. The deadline of an unanswered creation ends
   * its suspension: this worker, or the next, resumes then. That date is announced like
   * the one of any other retry, unless a full location still waits for the user.
   */
  private async scheduleCreationDeadline(): Promise<void> {
    const { proxyCreationUncertain, proxyCreationUncertainUntil: until } = this.security;
    if (!proxyCreationUncertain || until === undefined) return;
    const scheduled = this.reconnectDueAt();
    const due = !this.creationVerifiable()
      ? Math.max(until, scheduled ?? 0)
      : // A check which came due while no worker ran is not put off again by the one it starts.
        scheduled && scheduled < until
        ? scheduled
        : Math.max(this.creationRetryAt(until), this.retryAllowedAt());
    if (!this.security.capacityBlockedLocationId && this.security.nextRetryAt !== due) {
      this.security = { ...this.security, nextRetryAt: due };
      // The next worker finds the same date again from the marker.
      await this.writeSecurity().catch(() => undefined);
    }
    await this.scheduleCreationAlarm(due);
  }

  /** An alarm set in the past may ring before the browser is asked whether it exists. */
  private scheduleCreationAlarm(due: number): Promise<void> {
    return this.dependencies.alarms.scheduleReconnect(
      Math.max(due, this.dependencies.now() + 1_000),
    );
  }

  /** Whether the server can be asked what became of the creation which got no answer. */
  private creationVerifiable(): boolean {
    return (
      this.security.proxyCreationUncertain &&
      this.security.proxyCreationSignedAt !== undefined &&
      this.dependencies.api.getProxySessions !== undefined
    );
  }

  /** When that creation is next looked at: soon if the server is asked, else once it is over. */
  private creationRetryAt(until: number): number {
    return this.creationVerifiable()
      ? Math.min(until, this.dependencies.now() + CREATION_CHECK_MS)
      : until;
  }

  /**
   * The same after a failure of another cause, whose own retry is due at retryAt. Asking the
   * server never makes the connection wait for longer than the deadline alone would.
   */
  private creationRetryAfter(until: number, retryAt: number): number {
    const due = Math.max(retryAt, this.creationRetryAt(until));
    return this.creationVerifiable() && until > this.dependencies.now() + 1_000
      ? Math.min(due, until)
      : due;
  }

  /** Beside a session in use, which goes on: no retry is announced, only this alarm is set. */
  private async scheduleCreationCheck(): Promise<void> {
    const until = this.security.proxyCreationUncertainUntil;
    if (until === undefined) return;
    await this.scheduleCreationAlarm(this.creationRetryAt(until)).catch(() => undefined);
  }

  /**
   * Has the server tell what became of a creation which got no answer, in place of waiting
   * until a session which it may have left has expired. Returns whether its suspension
   * ended: the connection, or the renewal of the session in use, is then due. Otherwise the
   * next check is set, or the deadline is left to stand when the server cannot tell.
   */
  private async settleUnansweredCreation(): Promise<boolean> {
    const id = this.operationId;
    const signedAt = this.security.proxyCreationSignedAt;
    const verdict = await this.verifyUnansweredCreation(signedAt);
    return this.withStateMutation(async () => {
      const until = this.security.proxyCreationUncertainUntil;
      if (
        !this.security.protectionRequested ||
        until === undefined ||
        this.security.proxyCreationSignedAt !== signedAt ||
        this.proxyCreations.size > 0
      )
        return false;
      // What a newer command is doing goes first: it may ask for a session itself.
      const superseded =
        !this.isCurrent(id) || (this.ownsBusyStatus() && this.snapshot.status !== "refreshing");
      if (verdict === "settled" && !superseded && (await this.endUnansweredCreation())) return true;
      const wait = typeof verdict === "number" ? verdict : CREATION_CHECK_MS;
      if (verdict === null) delete this.security.proxyCreationSignedAt;
      const due = Math.max(
        verdict === null ? until : Math.min(until, this.dependencies.now() + wait),
        this.retryAllowedAt(),
      );
      if (!this.activeSession && !superseded && !this.security.capacityBlockedLocationId) {
        this.security = { ...this.security, nextRetryAt: due };
        this.publish({});
      }
      await this.writeSecurity().catch(() => undefined);
      await persistently(() => this.scheduleCreationAlarm(due));
      return false;
    });
  }

  /**
   * Caller holds stateMutation. The connection is due at once, the first time. A server which
   * keeps leaving creations without an answer is then asked less and less often, though never
   * later than the deadline of the creation which this ends.
   */
  private async endUnansweredCreation(): Promise<boolean> {
    const now = this.dependencies.now();
    const { connectedSince, backoffLevel, reconnectAttempts } = this.security;
    const lasted = connectedSince !== undefined && now - connectedSince >= STABLE_CONNECTION_MS;
    const level = lasted ? 0 : (backoffLevel ?? reconnectAttempts);
    const previous = this.security;
    const retryAt =
      level === 0
        ? now
        : Math.min(
            now + this.retryDelay(level - 1),
            Math.max(now, previous.proxyCreationUncertainUntil ?? Infinity),
          );
    const session = this.activeSession;
    this.security = {
      ...previous,
      backoffLevel: level + 1,
      nextRetryAt:
        session || previous.capacityBlockedLocationId
          ? null
          : Math.max(retryAt, this.retryAllowedAt()),
    };
    // What the next worker tells of this wait, unless a more precise cause is known.
    if (!session && retryAt > now) this.security.retryCause ??= "request_timeout";
    if (!(await this.lapseCreationUncertainty(!session, true))) {
      this.security = previous;
      return false;
    }
    if (session)
      await this.writeTransient({
        proxySession: session,
        ...(retryAt > now
          ? { refreshAttempts: 1, refreshRetryAt: retryAt }
          : { refreshAttempts: 0 }),
        retiredSessions: this.retiredSessions,
      });
    return true;
  }

  /**
   * "settled" when that creation leaves no session behind and can no longer create one, a
   * delay when it is too soon to tell, null when the server cannot.
   *
   * The server gives the credentials of a session once, to the request which creates it. A
   * session of this device which this browser does not know can therefore serve nobody: it is
   * the one whose answer was lost, and it is revoked. When there is none, the request may
   * still be on its way for as long as its proof is accepted. The server dates the sessions
   * and its answer by its own clock: that of this device decides nothing. A proof which a
   * clock running far ahead dated was refused as well, and is not accepted any time soon.
   */
  private async verifyUnansweredCreation(
    signedAt: number | undefined,
  ): Promise<"settled" | number | null> {
    const token = this.persisted.auth?.accessToken;
    const userId = this.persisted.profile?.userId;
    if (signedAt === undefined || !token || !userId) return null;
    if (this.proxyCreations.size > 0 || !this.hasValidApiSession()) return CREATION_CHECK_MS;
    try {
      const deviceId = await this.dependencies.identity.getDeviceId(userId);
      const listing = await this.dependencies.api.getProxySessions?.(
        token,
        this.accountAbort.signal,
      );
      if (!deviceId || !listing) return null;
      // A command asked for a session meanwhile: the list may show it before its answer.
      if (this.proxyCreations.size > 0) return CREATION_CHECK_MS;
      const own = listing.sessions.filter((session) => session.deviceId === deviceId);
      const lost = own.filter(
        ({ id, active }) => active && !this.isKnownSession(token, userId, id),
      );
      const revoked = await Promise.all(lost.map(({ id }) => this.revokeRemoteSession(token, id)));
      if (revoked.some((result) => result !== "confirmed")) return CREATION_CHECK_MS;
      const answered = lost.some(
        ({ issuedAt }) =>
          Math.abs(Date.parse(issuedAt) - signedAt) <= PROOF_VALIDITY_MS + CLOCK_TOLERANCE_MS,
      );
      if (answered) return "settled";
      // A list without any session of this device may be one which leaves them out.
      if (own.length === 0 || listing.serverTime === null) return null;
      const age = listing.serverTime - signedAt;
      return age > PROOF_VALIDITY_MS + API_TIMEOUT_MS || age < -2 * PROOF_VALIDITY_MS
        ? "settled"
        : CREATION_CHECK_MS;
    } catch (error) {
      if (error instanceof ApiError)
        return error.status >= 500 || error.status === 429
          ? Math.max(REFRESH_RETRY_MS, this.serverDelayRemaining(error))
          : null;
      if (error instanceof NetworkError && error.kind === "invalid_response") return null;
      return CREATION_CHECK_MS;
    }
  }

  /** Whether this browser still has a use for that session, or already sees to its end. */
  private isKnownSession(token: string, userId: string, id: string): boolean {
    return (
      this.activeSession?.id === id ||
      this.retiredSessions.some(({ sessionId }) => sessionId === id) ||
      this.cleanup.forAccount(userId).some(({ sessionId }) => sessionId === id) ||
      (this.remoteSessions.get(token)?.get(id)?.sequence ?? 0) > 0
    );
  }

  /** The POST may have created an ID which no ledger record or revocation settles. */
  private async recordUnknownCreation(creation: PendingProxyCreation): Promise<void> {
    creation.outcome = "uncertain";
    this.uncertainCreationTokens.add(creation.token);
    this.retrySuspendingTokens.add(creation.token);
    // The marker is global: an unknown ID created before a logout or an
    // account change still needs cleanup, and nothing else will record it.
    await this.withStateMutation(() => this.recordCleanupUncertainty()).catch(() => undefined);
  }

  /**
   * The only rule for the durable unknown cleanup marker. A POST still in flight
   * stays resolvable by its later ID or refusal. A creation leaves proxyCreations
   * only once its ID is recorded in the ledger, revoked or historical, or with the
   * write resolving its refusal: pendingSessions adds no unknown.
   */
  private cleanupUncertain(): boolean {
    return this.historicalCleanupUncertain || this.proxyCreations.size > 0;
  }

  /** Caller holds stateMutation. An older response can only extend an account delay. */
  private recordCreationDelay(error: ApiError): boolean {
    const remaining = this.serverDelayRemaining(error);
    if (remaining <= 0 || this.dependencies.now() + remaining <= this.retryAllowedAt())
      return false;
    this.security = { ...this.security, retryNotBefore: this.serverRetryDeadline(remaining) };
    return true;
  }

  private async clearCreationMarker(
    sequence: number,
    token: string,
    refusal?: ApiError,
    cause: AppErrorCode | null = null,
    reported = false,
  ): Promise<void> {
    const account = this.accountAbort.signal;
    const userId = this.persisted.profile?.userId;
    await this.withStateMutation(async () => {
      this.forgetCreation(sequence);
      if (
        refusal &&
        !account.aborted &&
        userId === this.persisted.profile?.userId &&
        this.persisted.auth?.accessToken === token &&
        this.recordCreationDelay(refusal)
      ) {
        if (this.creationMarkerOwner !== sequence) await this.writeSecurity();
      }
      if (this.creationMarkerOwner !== sequence || this.persisted.auth?.accessToken !== token)
        return this.resolveCleanupMarker(token).catch(() => undefined);
      this.security = this.earlierCreationDeadline(
        sequence,
        withCreationUncertainty(
          { ...this.security, proxyCleanupUncertain: this.cleanupUncertain() },
          this.retrySuspendingTokens.has(token),
        ),
      );
      this.creationMarkerOwner = 0;
      // The failure of this attempt is recorded next. A worker stopped before that would
      // leave the next one a suspension without its reason, or which has none any more.
      if (!this.activeSession && !this.retriesSuspended()) {
        if (isSuspensionCause(cause) && !isRetryCause(cause))
          this.security = withSuspensionCause(this.security, cause);
        else if (reported) this.security = { ...this.security, retrySuspended: false };
      }
      await this.writeSecurity();
    });
  }

  /**
   * A refused creation leaves the marker to the earlier unknown creation it found, with
   * that creation's deadline: an attempt which created nothing postpones no retry.
   */
  private earlierCreationDeadline(sequence: number, state: SecurityState): SecurityState {
    const previous = this.creationMarkerPrevious;
    if (previous?.sequence !== sequence) return state;
    this.creationMarkerPrevious = null;
    if (!state.proxyCreationUncertain) return state;
    const next = { ...state };
    if (previous.until === undefined) delete next.proxyCreationUncertainUntil;
    else next.proxyCreationUncertainUntil = previous.until;
    if (previous.signedAt === undefined) delete next.proxyCreationSignedAt;
    else next.proxyCreationSignedAt = previous.signedAt;
    return next;
  }

  /**
   * An attempt failed before committing a creation whose ID the ledger recorded: that
   * record, or the revocation completing it, is known cleanup. As on the settle paths,
   * the cleanup marker follows cleanupUncertain(), and the creation marker, which
   * suspends automatic retries, stays set only for an unknown creation of that token.
   */
  private async settleFailedCreation(session: ProxySession): Promise<void> {
    const token = this.pendingSessions.get(session);
    const sequence = token ? this.remoteSessions.get(token)?.get(session.id)?.sequence : undefined;
    // Once committed, or owned by a newer attempt, the marker is not this creation's to settle.
    if (!token || !sequence || this.creationMarkerOwner !== sequence) return;
    // A failed write keeps the recomputed marker in memory for the next security write.
    await this.clearCreationMarker(sequence, token).catch(() => undefined);
  }

  /**
   * Caller holds stateMutation. A resolved creation leaves proxyCreations with the
   * marker update it causes: a write queued behind it never counts it in flight.
   */
  private forgetCreation(sequence: number): void {
    for (const creation of this.proxyCreations)
      if (creation.sequence === sequence) this.proxyCreations.delete(creation);
  }

  /**
   * Caller holds stateMutation. A creation settled outside its account or marker
   * owner resumes nothing, but its unknown cleanup ends with its last cause.
   * A late result never writes another connected account's state: that account's
   * next security write persists the resolved marker.
   */
  private async resolveCleanupMarker(token: string | undefined): Promise<void> {
    if (!this.security.proxyCleanupUncertain || this.cleanupUncertain()) return;
    this.security = { ...this.security, proxyCleanupUncertain: false };
    if (this.persisted.auth && this.persisted.auth.accessToken !== token) return;
    await this.writeSecurity();
  }

  /**
   * Every end of a creation whose attempt was superseded. A setting or a permission which
   * changed takes over no connection: nothing else would report this outcome, nor resume
   * the protection which is still requested.
   */
  private settleAbandonedCreation(token: string | undefined, end: AbandonedCreation) {
    if ("failure" in end) return this.settleCreationWithoutSession(token, end.failure);
    return "session" in end
      ? this.settleDiscardedCreation(end.session, token)
      : this.settleDiscardedCreation(null, token, end.throttled);
  }

  /** It was refused, or got no answer. Without a failure to report, the retries resume. */
  private async settleCreationWithoutSession(
    token: string | undefined,
    failure: unknown,
  ): Promise<void> {
    const recovery: { id: number | null } = { id: null };
    let error = failure;
    try {
      await this.withStateMutation(async () => {
        if (
          !token ||
          this.persisted.auth?.accessToken !== token ||
          !this.security.protectionRequested ||
          this.activeSession ||
          // Only its own marker suspends the retries: a failure has reported its cause,
          // an attempt in progress reports its outcome, a stop wants none of them.
          !this.security.retrySuspended ||
          this.failureSuspendedRetries ||
          this.security.capacityBlockedLocationId ||
          [...this.proxyCreations].some(
            (creation) => creation.token === token && creation.outcome === "pending",
          ) ||
          this.ownsBusyStatus() ||
          this.localStops.size > 0 ||
          this.startupStopRequests > 0
        )
          return;
        recovery.id = this.operationId;
        if ((this.reconnectDueAt() ?? 0) > this.dependencies.now()) {
          // A failure met since has its own cause, and put its retry off until the end of
          // this marker. With the marker gone, nothing would lift the suspension by then.
          if (await this.resumeReconnection(this.operationId)) this.publish({});
          recovery.id = null;
          return;
        }
        if (failure !== null) return;
        // An earlier creation may still be unanswered: its deadline comes first.
        if (!(await this.resumeReconnection(this.operationId)))
          await this.scheduleCreationDeadline();
        this.publish({});
        recovery.id = null;
      });
    } catch (caught) {
      error = caught;
    }
    if (recovery.id !== null) await this.enterFailure(error, recovery.id);
  }

  /** A superseded POST returned a durable ID or a retryable refusal, resolving its marker. */
  private async settleDiscardedCreation(
    session: ProxySession | null,
    token: string | undefined,
    throttled?: ThrottledCreation,
  ): Promise<void> {
    const recovery: { id: number | null; refreshCapacity: boolean; reconnecting: boolean } = {
      id: null,
      refreshCapacity: false,
      reconnecting: false,
    };
    try {
      await this.withStateMutation(async () => {
        const known =
          throttled ??
          (token && session ? this.remoteSessions.get(token)?.get(session.id) : undefined);
        // A refused creation leaves with this update; one which returned its ID
        // already left when its attempt ended.
        if (throttled) this.forgetCreation(throttled.sequence);
        if (
          !token ||
          this.persisted.auth?.accessToken !== token ||
          known?.userId !== this.persisted.profile?.userId ||
          throttled?.account.aborted
        )
          return this.resolveCleanupMarker(token);
        if (this.creationMarkerOwner !== known?.sequence) {
          // A stop cancelled the marker and all alarms. The late server deadline
          // still applies to another request from that account, without resuming it.
          if (
            throttled &&
            throttled.code !== "server_full" &&
            this.recordCreationDelay(throttled.error)
          )
            await this.writeSecurity();
          return this.resolveCleanupMarker(token);
        }
        const id = this.operationId;
        recovery.id = id;
        const uncertain = this.retrySuspendingTokens.has(token);
        const current = this.activeSession;
        // A live authorized session proves no failure ended the connection: a
        // displayed account or capacity error must not cost it this renewal.
        const retained = this.isRetainedSession(current);
        const operationInProgress = this.ownsBusyStatus();
        const resume =
          !uncertain &&
          this.security.protectionRequested &&
          this.hasValidApiSession() &&
          !operationInProgress &&
          (retained ||
            // Without a session, retries resume unless a failure suspended them for a
            // cause of its own. The displayed error does not decide: unless it ends the
            // account, a failed account, device or catalog read, or a rejected command, only
            // reports itself, whatever its code. So does a takeover of the guard route, which
            // suspends nothing: the resumed reconnect checks control again at its deadline
            // (see reverifyGuardRoute).
            (!current && !this.failureSuspendedRetries));
        recovery.refreshCapacity =
          resume &&
          (throttled?.code === "server_full" || throttled?.code === "capacity_unavailable");
        // As in handleCapacityRejection, a capacity refusal of a target replaced by a
        // newer selection neither blocks nor reports that target. Replaced or not, only
        // rate_limited and capacity_unavailable record a delay below; server_full records none.
        const replaced =
          !!throttled &&
          throttled.code !== "rate_limited" &&
          this.isSelectionSuperseded(throttled.selectionRevision, throttled.locationId);
        const full = throttled?.code === "server_full" && !replaced;
        this.security = {
          ...withCreationUncertainty(this.security, uncertain),
          proxyCleanupUncertain: this.cleanupUncertain(),
          ...(throttled && throttled.code !== "server_full"
            ? {
                retryNotBefore: this.serverRetryDeadline(
                  Math.max(REFRESH_RETRY_MS, this.serverDelayRemaining(throttled.error)),
                ),
              }
            : {}),
          ...(resume && full
            ? { capacityBlockedLocationId: throttled.locationId, nextRetryAt: null }
            : {}),
        };
        // The settled marker no longer suspends retries; a capacity block still does.
        if (resume) this.security = { ...this.security, retrySuspended: this.retriesSuspended() };
        this.creationMarkerOwner = 0;
        await this.writeSecurity();
        this.assertCurrent(id);
        // An operation in progress owns a session refused since: it replaces or fails it.
        if (!operationInProgress) this.assertNoRetainedRefusal();
        if (resume && current) {
          const stored = await boundedRead(this.dependencies.storage.readTransient());
          this.assertCurrent(id);
          // A superseded write may have stored the discarded credentials before
          // the settings command retained the old, still authorized session.
          const transient: TransientState =
            stored.proxySession?.id === current.id
              ? stored
              : {
                  proxySession: current,
                  ...this.sessionRenewals.get(current),
                  refreshAttempts:
                    this.sessionRenewals.get(current)?.refreshAttempts ?? MAX_REFRESH_ATTEMPTS,
                  retiredSessions: this.retiredSessions,
                };
          if (stored.proxySession?.id !== current.id) {
            await this.writeTransient(transient);
            this.assertCurrent(id);
          }
          const resumeAt = this.refreshResumeAt(current, transient);
          await this.scheduleSession(
            current,
            resumeAt === null
              ? null
              : Math.max(computeRefreshAt(current, this.dependencies.now()), resumeAt),
          );
          this.assertCurrent(id);
        } else if (resume) recovery.reconnecting = await this.resumeReconnection(id);
        // A takeover still in progress explains the blocking state until our route is
        // effective again; the refusal's delay already defers the resumed reconnect.
        this.publish({
          ...(resume && throttled && !replaced && !isProxyControlError(this.snapshot.error)
            ? {
                error: throttled.code,
                retryAfterSeconds:
                  Math.ceil(this.serverDelayRemaining(throttled.error) / 1_000) || null,
              }
            : resume && this.snapshot.error === "proxy_creation_uncertain"
              ? { error: null }
              : {}),
        });
      });
      if (recovery.refreshCapacity && recovery.id !== null && throttled) {
        const id = recovery.id;
        const superseded = await this.handleCapacityRejection(
          throttled.error,
          throttled.locationId,
          id,
          throttled.trace,
          throttled.selectionRevision,
        );
        // The refused target is no longer selected: requested protection follows the
        // selection, unless this settlement already scheduled that reconnection.
        if (superseded && !recovery.reconnecting) await this.resumeSelection(id);
      }
    } catch (error) {
      if (recovery.id !== null && this.isCurrent(recovery.id))
        await this.enterFailure(error, recovery.id);
    }
  }

  /** Caller holds stateMutation and has persisted the session identifier. */
  private async commitCreationMarker(session: ProxySession): Promise<void> {
    const token = this.pendingSessions.get(session);
    const known = token ? this.remoteSessions.get(token)?.get(session.id) : undefined;
    if (this.creationMarkerOwner !== known?.sequence) return;
    // The committed creation ends what an earlier ambiguous one suspended: a later
    // definitive refusal must not suspend the retries again in its name.
    if (token) this.retrySuspendingTokens.delete(token);
    this.security = withCreationUncertainty(
      {
        ...this.security,
        retrySuspended: false,
        proxyCleanupUncertain: this.cleanupUncertain(),
      },
      false,
    );
    this.creationMarkerOwner = 0;
    await this.writeSecurity();
  }

  /** Under stateMutation. Only a failed local cleanup needs a durable retry. */
  private async clearDeletedDevice(userId: string, deviceId: string): Promise<boolean> {
    const retry = this.persisted.pendingDeviceCleanup === deviceId;
    // A concurrent refresh will wait on this mutation instead of reusing the old id.
    const marked = { ...this.persisted, pendingDeviceCleanup: deviceId };
    if (this.persisted.profile?.userId === userId) this.persisted = marked;
    try {
      if ((await this.dependencies.identity.getDeviceId(userId)) === deviceId)
        await this.dependencies.identity.clear(userId);
    } catch {
      if (this.persisted === marked)
        await this.dependencies.storage.writePersisted(marked).catch(() => undefined);
      return false;
    }
    if (this.persisted === marked) {
      const persisted: PersistedState = { ...marked };
      delete persisted.pendingDeviceCleanup;
      if (retry) {
        try {
          await this.dependencies.storage.writePersisted(persisted);
        } catch {
          return false;
        }
      }
      // Logout may already have removed this account while the write was pending.
      if (this.persisted === marked) this.persisted = persisted;
    }
    return true;
  }

  // The account is already stored. A cold IndexedDB open can outlast the read
  // deadline, so leave the current device unmarked until the next refresh.
  // Enrollment and deletion still require their own successful identity read.
  private deviceIdForDisplay(userId: string): Promise<string | null> {
    return boundedRead(this.dependencies.identity.getDeviceId(userId)).catch(() => null);
  }

  private async findBrowserDevice(
    userId: string,
    token: string,
    signal?: AbortSignal,
    devices?: DeviceList,
  ): Promise<string | null> {
    if (this.persisted.pendingDeviceCleanup) {
      await this.withStateMutation(async () => {
        if (signal) assertNotAborted(signal);
        if (this.persisted.profile?.userId !== userId)
          throw new DOMException("Device cleanup superseded", "AbortError");
        const removed = this.persisted.pendingDeviceCleanup;
        if (removed && !(await this.clearDeletedDevice(userId, removed)))
          throw new LocalError("storage_unavailable");
      });
    }
    await this.deviceDatabaseOpened();
    const existing = await this.dependencies.identity.getDeviceId(userId);
    if (signal) assertNotAborted(signal);
    if (existing) return existing;
    const legacy = await this.dependencies.identity.getLegacyDeviceId();
    if (signal) assertNotAborted(signal);
    if (!legacy) return null;
    const listing = devices ?? (await this.dependencies.api.getDevices(token, signal));
    if (signal) assertNotAborted(signal);
    // A row left out because it cannot be displayed still names a device of this account.
    if (
      !listing.devices.some((device) => device.deviceId === legacy) &&
      !listing.omittedDeviceIds?.includes(legacy)
    )
      return null;
    await this.withStateMutation(async () => {
      if (signal) assertNotAborted(signal);
      await this.dependencies.identity.migrateLegacy(userId, legacy);
      if (signal) assertNotAborted(signal);
    });
    return this.dependencies.identity.getDeviceId(userId);
  }

  private async ensureBrowserDevice(
    userId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const existing = await this.findBrowserDevice(userId, token, signal);
    if (signal) assertNotAborted(signal);
    if (existing) return existing;
    const publicKey = await this.dependencies.identity.getPublicKeySpkiBase64(userId);
    if (signal) assertNotAborted(signal);
    const name = browserDeviceName(await detectBrowserEnvironment());
    if (signal) assertNotAborted(signal);
    const enrolled = await this.dependencies.api.enrollBrowserDevice(
      token,
      name,
      publicKey,
      signal,
    );
    await this.withStateMutation(async () => {
      if (signal) assertNotAborted(signal);
      if (this.persisted.profile?.userId !== userId)
        throw new DOMException("Device enrollment superseded", "AbortError");
      await this.dependencies.identity.setDeviceId(userId, enrolled.deviceId, publicKey);
      if (signal) assertNotAborted(signal);
      // A list started before enrollment no longer reflects the occupied quota.
      // An existing row may already have the server's full metadata and profiles.
      ++this.deviceListRevision;
      const { devices, deviceLimit } = this.snapshot;
      this.publish({
        currentDeviceId: enrolled.deviceId,
        ...(deviceLimit !== null && !devices.some((device) => device.deviceId === enrolled.deviceId)
          ? { devices: [...devices, { ...enrolled, profiles: [] }] }
          : {}),
      });
    });
    return enrolled.deviceId;
  }

  private async allowExplicitDeviceRecovery(): Promise<boolean> {
    const userId = this.persisted.profile?.userId;
    if (!userId) return true;
    const id = this.operationId;
    await this.deviceDatabaseOpened();
    return this.withStateMutation(async () => {
      if (!this.isCurrent(id) || this.persisted.profile?.userId !== userId) return false;
      const deviceId = await this.dependencies.identity.getDeviceId(userId);
      if (!this.isCurrent(id)) return false;
      await this.dependencies.identity.allowRecoveryRetry(userId, deviceId);
      return this.isCurrent(id);
    });
  }

  /**
   * The catalogue leaves out a server for the minutes which its maintenance lasts. The
   * connection is therefore tried again a few times before the user is asked for another
   * location: nothing else would bring it back.
   */
  private assertCanConnect(
    locationId: string,
    retainedLocation: Location | undefined,
    trace: ConnectionRecorder,
    again = false,
  ): void {
    if (!this.persisted.subscription?.hasAccess) throw new LocalError("subscription_required");
    if (
      !this.snapshot.locations.some((location) => location.id === locationId) &&
      retainedLocation?.id !== locationId
    ) {
      const code = again ? "proxy_unavailable" : "invalid_location";
      this.traceConnection(
        {
          event: "failure",
          source: "local",
          reason: "catalog_missing",
          error: code,
          count: this.snapshot.locations.length,
          requestedPresent: false,
        },
        trace,
      );
      throw new LocalError(code);
    }
  }

  private assertSessionLocation(session: ProxySession, locationId: string): void {
    if (
      session.locationId !== locationId ||
      !session.username ||
      !session.password ||
      !Number.isFinite(Date.parse(session.expiresAt))
    )
      throw new NetworkError("invalid_response");
    if (this.isProxyExpired(session)) throw new LocalError("session_expired");
  }

  private hasValidApiSession(): boolean {
    return Boolean(
      this.persisted.auth && this.apiSessionExpiry(this.persisted.auth) > this.dependencies.now(),
    );
  }

  private accountRefusalPending(): boolean {
    const auth = this.persisted.auth;
    return !!auth && this.dependencies.accountSessions?.status(auth).kind === "refused";
  }

  /** The old session has expired, so no ordinary account read can confirm a refusal.
   * Only a repeated unsupported conversion warrants this read. Keep the pending
   * request on every inconclusive result, including a stop or a timeout. */
  private async reconcileExpiredRotation(handle: string, signal: AbortSignal): Promise<void> {
    const { api, accountSessions } = this.dependencies;
    if (!api.prepareSession) {
      accountSessions?.touch(handle);
      return;
    }
    await api.prepareSession(handle, signal);
    if (
      !signal.aborted &&
      this.persisted.auth?.accessToken === handle &&
      accountSessions?.takeConversionCheck(handle)
    )
      await api.getProfile(handle, signal);
  }

  /** The old expiry may also pass while this worker is awake. Never use it to
   * discard a rotation whose response may have extended the session. */
  private retryPendingRotation(): Promise<void> | null {
    const auth = this.persisted.auth;
    const sessions = this.dependencies.accountSessions;
    if (!auth || sessions?.status(auth).kind !== "pending") return null;
    return this.reconcileExpiredRotation(auth.accessToken, this.accountAbort.signal).catch(
      () => undefined,
    );
  }

  /** A session is about to be asked for: an unanswered renewal is sent again with it. */
  private hastenAccount(): void {
    const handle = this.persisted.auth?.accessToken;
    if (handle) this.dependencies.accountSessions?.hasten(handle);
  }

  private async accountRefused(handle: string): Promise<void> {
    // Let startup migrate the cleanup ledger before it clears any credentials.
    if (this.startupInProgress) await this.initialization;
    if (
      this.persisted.auth?.accessToken !== handle ||
      !this.accountRefusalPending() ||
      !this.startupSecondaryStorageLoaded ||
      this.startupStopRequests > 0 ||
      this.logoutInProgress
    )
      return;
    const cleanup = {
      handle,
      done: this.clearInvalidAccount("unauthorized").catch(() => undefined),
    };
    this.refusalCleanup = cleanup;
    await cleanup.done;
    if (this.refusalCleanup === cleanup) this.refusalCleanup = undefined;
  }

  /** A refused conversion never falls back to the original sign-in deadline. */
  private apiSessionExpiry(auth: AuthSession): number {
    const status = this.dependencies.accountSessions?.status(auth);
    return status?.kind === "refused" ? 0 : (status?.expiresAt ?? Date.parse(auth.expiresAt));
  }

  /** Loaded account context only: no restoration, refresh or storage migration. */
  getDiagnosticAccount(): {
    ownerId: string;
    token: string;
    expiresAt: number;
    generation: number;
  } | null {
    const auth = this.persisted.auth;
    const profile = this.persisted.profile;
    if (
      this.diagnosticAccountChanging ||
      !this.startupStorageLoaded ||
      !auth ||
      !profile ||
      this.snapshot.profile?.userId !== profile.userId ||
      !this.hasValidApiSession()
    )
      return null;
    return {
      ownerId: profile.userId,
      token: auth.accessToken,
      // The validity was checked above. Where sessions are renewable no deadline is
      // reported: it moves with every rotation, and a conversion or a renewal must not
      // be taken for a change of account.
      expiresAt: this.dependencies.accountSessions
        ? Number.MAX_SAFE_INTEGER
        : Date.parse(auth.expiresAt),
      generation: this.diagnosticAccountGeneration,
    };
  }

  /** Internal read model. The diagnostic collector selects safe fields explicitly. */
  getDiagnosticReadState(): {
    snapshot: AppSnapshot;
    safety: SecurityStatus;
    reconnectAttempts: number;
    proxyCreationUncertain: boolean;
    proxyCleanupUncertain: boolean;
  } {
    return {
      snapshot: this.getSnapshot(),
      safety: { ...this.safetyStatus },
      reconnectAttempts: this.security.reconnectAttempts,
      proxyCreationUncertain: this.security.proxyCreationUncertain,
      proxyCleanupUncertain: this.security.proxyCleanupUncertain,
    };
  }

  /** Inspect only the already loaded proxy; never call getActiveSession/initialize. */
  async verifyDiagnosticProxy(): Promise<boolean | null> {
    const session = this.activeSession;
    if (!session || this.isProxyExpired(session)) return null;
    const configured = await this.dependencies.proxy.isActiveConfiguration(session);
    if (session !== this.activeSession || this.isProxyExpired(session)) return null;
    return configured;
  }

  private beginDiagnosticAccountChange(): number {
    this.diagnosticAccountChanging = true;
    this.diagnosticAccountGeneration += 1;
    this.notifyDiagnosticAccountChanged();
    return this.diagnosticAccountGeneration;
  }

  /** Ends the change this generation began, unless a newer one replaced it. */
  private endDiagnosticAccountChange(generation: number): void {
    if (this.diagnosticAccountGeneration !== generation) return;
    this.diagnosticAccountChanging = false;
    this.notifyDiagnosticAccountChanged();
  }

  private notifyDiagnosticAccountChanged(): void {
    try {
      this.dependencies.onDiagnosticAccountChanged?.();
    } catch {
      // A diagnostic observer is deliberately outside the account state machine.
    }
  }

  private requireToken(): string {
    if (!this.persisted.auth) throw new LocalError("unauthorized");
    if (this.apiSessionExpiry(this.persisted.auth) <= this.dependencies.now()) {
      if (this.retryPendingRotation() !== null) throw new NetworkError("network");
      if (this.accountRefusalPending()) throw new LocalError("unauthorized");
      throw new LocalError("api_token_expired");
    }
    return this.persisted.auth.accessToken;
  }

  private requireUserId(): string {
    if (!this.persisted.profile?.userId) throw new LocalError("unauthorized");
    return this.persisted.profile.userId;
  }

  private isProxyExpired(session: ProxySession): boolean {
    // A date which cannot be read is no later than any other.
    return !(localExpiry(session) > this.dependencies.now() + PROXY_EXPIRY_MARGIN_MS);
  }

  private canUseCredentials(): boolean {
    if (this.dependencies.preferences && (!this.persisted.profile || !this.preferencesReady()))
      return false;
    return (
      this.credentialsAllowed && this.startupStopRequests === 0 && !this.accountRefusalPending()
    );
  }

  private assertNoStartupStop(): void {
    if (this.startupStopRequests > 0)
      throw new DOMException("Explicit stop requested", "AbortError");
  }

  private cancelAccountRefreshes(): void {
    this.pendingProfile = null;
    this.locationsRevision += 1;
    this.locationsRequest = null;
    this.accountAbort.abort();
    this.accountAbort = new AbortController();
    this.forgetAccountCache();
  }

  private startOperation(observer = this.captureConnectionObserver()): {
    id: number;
    signal: AbortSignal;
    trace: ConnectionRecorder;
  } {
    this.operationAbort?.abort();
    this.operationAbort = new AbortController();
    this.operationId += 1;
    return {
      id: this.operationId,
      signal: this.operationAbort.signal,
      trace: this.captureConnectionTrace(this.operationId, observer),
    };
  }

  /**
   * Starts an operation which repairs the route or ends the session. A change of location
   * which it interrupts is handed over to it: the user still wants to go there.
   */
  private startRecovery(
    observer?: ConnectionRecorder,
    change = this.locationChangeOf(this.operationId),
  ): ReturnType<AppController["startOperation"]> {
    const operation = this.startOperation(observer);
    if (change) this.locationChange = { ...change, operation: operation.id, previous: null };
    return operation;
  }

  private locationChangeOf(id: number): AppController["locationChange"] {
    return this.locationChange?.operation === id ? this.locationChange : null;
  }

  private assertCurrent(id: number): void {
    if (id !== this.operationId) throw new DOMException("Operation superseded", "AbortError");
  }

  /**
   * A selection accepted after `revision` supersedes another target of the attempt that
   * captured it. Callers without a revision (renewals) or a target follow the selection.
   */
  private isSelectionSuperseded(revision: number | undefined, locationId: string | null): boolean {
    return (
      revision !== undefined &&
      revision !== this.selectionRevision &&
      locationId !== null &&
      locationId !== this.security.selectedLocationId
    );
  }

  private assertSelectionOwner(revision: number | undefined, locationId: string | null): void {
    if (this.isSelectionSuperseded(revision, locationId)) throw new SelectionSupersededError();
  }

  /**
   * A newer selection superseded an attempt before it created a session. Its creation
   * marker or capacity refusal no longer suspends retries, and requested protection
   * without a retained session reconnects to that selection, as after a discarded creation.
   */
  private async resumeSelection(expectedId: number): Promise<void> {
    try {
      await this.withStateMutation(async () => {
        if (!this.isCurrent(expectedId)) return;
        this.assertNoRetainedRefusal();
        const current = this.activeSession;
        const retained = this.isRetainedSession(current);
        const suspended = this.retriesSuspended();
        if (!current) {
          // The attempt may have been superseded before its guard, after a superseded
          // stop released the guards: requested protection without a session is guarded again.
          if (this.security.protectionRequested) {
            await this.blockSafety(this.security.killSwitchEnabled);
            this.assertCurrent(expectedId);
          }
          await this.resumeReconnection(expectedId);
        } else if (retained && this.security.retrySuspended !== suspended) {
          this.security = { ...this.security, retrySuspended: suspended };
          await this.writeSecurity();
          this.assertCurrent(expectedId);
        }
        if (!retained) {
          // The attempt may have announced itself after the selection was published, and
          // the guards may have changed since the last inspection: publish their real state.
          await this.inspectSafety();
          this.assertCurrent(expectedId);
          this.publish({ status: "disconnected" });
        }
      });
    } catch (error) {
      if (this.isCurrent(expectedId)) await this.enterFailure(error, expectedId);
    }
  }

  /**
   * Caller holds stateMutation after a discarded attempt left no session. Requested
   * protection reconnects promptly once nothing suspends automatic retries; returns
   * whether that reconnection was scheduled.
   */
  private async resumeReconnection(expectedId: number, delay = 1_000): Promise<boolean> {
    if (!this.security.protectionRequested || !this.hasValidApiSession() || this.retriesSuspended())
      return false;
    const nextRetryAt = Math.max(this.dependencies.now() + delay, this.retryAllowedAt());
    this.security = { ...this.security, retrySuspended: false, nextRetryAt };
    await persistently(async () => {
      await this.writeSecurity();
      this.assertCurrent(expectedId);
      await this.dependencies.alarms.scheduleReconnect(nextRetryAt);
    });
    this.assertCurrent(expectedId);
    // The browser may deliver an alarm set this close half a minute late, with traffic
    // blocked meanwhile. This worker is awake: the alarm is for one which ends first.
    const wait = nextRetryAt - this.dependencies.now();
    if (wait <= EXPIRY_RECONNECT_DELAY_MS) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = setTimeout(() => {
        if (
          this.security.nextRetryAt === nextRetryAt &&
          this.reconnectionDue(EXPIRY_RECONNECT_DELAY_MS) &&
          !this.ownsBusyStatus()
        )
          void this.retryConnection(true).catch(() => undefined);
      }, wait);
    }
    return true;
  }

  private isCurrent(id: number): boolean {
    return id === this.operationId;
  }

  private async withStateMutation<T>(mutation: () => T | Promise<T>): Promise<T> {
    if (!this.startupStorageLoaded) throw new LocalError("storage_unavailable");
    const previous = this.stateMutation;
    let release!: () => void;
    this.stateMutation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await mutation();
    } finally {
      if (this.startupGuardFailure === null && this.routeIsIdle()) await this.releaseIdleRoute();
      release();
    }
  }

  /**
   * The rule which ends every mutation, whatever its outcome. A route without a session
   * refuses every page: it stands only while traffic must be blocked, or for a connection
   * in progress, which would otherwise let pages out directly until it is established.
   */
  private routeIsIdle(): boolean {
    return (
      this.routeMayStand &&
      this.startupSecondaryStorageLoaded &&
      !this.activeSession &&
      !this.connectionUnderway() &&
      // Without a request for protection, only an unsettled exclusion change blocks traffic.
      !this.requiresBlockingGuard(
        this.security.protectionRequested && this.security.killSwitchEnabled,
      )
    );
  }

  /** A start-up or an attempt in progress, or the connection which one of them left due. */
  private connectionUnderway(): boolean {
    return (
      this.startupInProgress ||
      this.startupConnection !== null ||
      this.connectionAttempt === this.operationId ||
      // A refused start-up connects nothing before its repair.
      (this.startupGuardFailure === null && this.reconnectionDue() && this.hasValidApiSession())
    );
  }

  /** Caller holds stateMutation. */
  private async releaseIdleRoute(): Promise<void> {
    try {
      const { proxy } = this.dependencies;
      // A route which another extension overrides would come back once that one lets go.
      if ((await boundedRead(proxy.getControlLevel())) !== "controllable_by_this_extension")
        await proxy.clear();
      this.routeMayStand = false;
    } catch {
      // The outcome of the mutation stands. The next one tries again.
    }
  }

  /**
   * The mutations of a restoration leave the route to its outcome. One refused for a
   * permission or for the proxy keeps it with the stored session, which the repair
   * restores through it. A WebRTC setting held by another extension and an account
   * service which does not answer may last: the route is then given back, but only here,
   * since a later mutation may belong to the repair.
   */
  private async settleStartupRoute(): Promise<void> {
    const refusal = this.startupGuardFailure;
    if (refusal !== null && refusal !== "webrtc_control_unavailable" && refusal !== "network_error")
      return;
    if (!this.security.protectionRequested || !this.routeIsIdle()) return;
    await this.withStateMutation(async () => {
      if (this.routeIsIdle()) await this.releaseIdleRoute();
    });
  }

  private async handleOperationError(
    error: unknown,
    protectedState: boolean,
    operation?: "read",
  ): Promise<void> {
    if (isUnauthorized(error)) {
      await this.clearInvalidAccount(
        error instanceof LocalError && error.code === "api_token_expired"
          ? "api_token_expired"
          : "unauthorized",
      );
      return;
    }
    if (error instanceof DOMException && error.name === "AbortError") return;
    // The error this one replaces may be the reason of a failed connection whose retry
    // is pending: it comes back once an account request succeeds again. A takeover of
    // the proxy is not recorded: the route verification alone decides when it ends.
    const shown = mapError(error);
    const record = this.displacedConnectionError;
    const replaced =
      record?.operation === this.operationId && this.snapshot.error === record.shown
        ? record.error
        : this.snapshot.error;
    this.displacedConnectionError =
      this.connectionRetryPending() && !isProxyControlError(replaced)
        ? { operation: this.operationId, error: replaced, shown }
        : null;
    // A concurrent account or device read can fail before the startup connection
    // schedules its retry. Only the operation that owns the busy status can end it.
    const idle =
      this.snapshot.status === "disconnected" &&
      this.persisted.profile !== null &&
      !this.security.protectionRequested &&
      !this.safetyStatus.trafficBlocked;
    const keepStatus = protectedState || idle || (operation === "read" && this.ownsBusyStatus());
    this.publish({
      status: keepStatus ? this.snapshot.status : "error",
      protected: protectedState,
      error: shown,
      retryAfterSeconds: error instanceof ApiError ? (error.retryAfterSeconds ?? null) : null,
    });
  }

  /** A connection failed and its automatic retry is scheduled: its outcome is unchanged. */
  private connectionRetryPending(): boolean {
    return (
      this.security.protectionRequested &&
      !this.snapshot.protected &&
      this.security.nextRetryAt !== null
    );
  }

  /**
   * What a successful account, device or verification request leaves displayed. It
   * erases the error of such a request, never the reason of a failed connection which
   * is still waiting for its retry.
   */
  private connectionErrorToKeep(): AppErrorCode | null {
    const record = this.displacedConnectionError;
    this.displacedConnectionError = null;
    if (!this.connectionRetryPending()) return null;
    // The recorded reason comes back only while the failed request's own error is still
    // displayed: any other publication since then owns what is shown.
    return record?.operation === this.operationId && this.snapshot.error === record.shown
      ? record.error
      : this.snapshot.error;
  }

  private captureConnectionObserver(): ConnectionRecorder {
    let record: ConnectionRecorder | undefined;
    try {
      record =
        this.dependencies.captureConnectionEvents?.() ??
        ((event) => this.dependencies.onConnectionEvent?.(event));
    } catch {
      /* Local observation cannot affect connection behavior. */
    }
    return (event) => {
      try {
        record?.(event);
      } catch {
        /* Local observation cannot affect connection behavior. */
      }
    };
  }

  private captureConnectionTrace(
    operation = this.operationId,
    observer = this.captureConnectionObserver(),
  ): ConnectionRecorder {
    return (event) => observer({ ...event, operation });
  }

  private traceConnection(event: ConnectionTrace, trace: ConnectionRecorder): void {
    trace(event);
  }

  private publish(changes: Partial<AppSnapshot>): void {
    if (changes.status !== undefined) this.statusOperation = this.operationId;
    if (changes.retryAfterSeconds !== undefined) {
      this.retryAfterSince = changes.retryAfterSeconds === null ? null : this.monotonicNow();
      if (changes.error === "verification_email_cooldown") ++this.verificationCooldownId;
    }
    this.snapshot = { ...this.snapshot, ...changes };
    // The choice shown for the ad blocker is that of one account, never of the next.
    if (
      this.snapshot.adBlocking?.enabled != null &&
      this.adBlockingUserId !== (this.snapshot.profile?.userId ?? null)
    )
      this.snapshot.adBlocking = EMPTY_AD_BLOCKING;
    this.snapshot.activeLocation = this.locationMetadata(this.activeSession);
    this.emit();
  }

  private emit(): void {
    if (this.startupGuardFailure && this.snapshot.error === null)
      this.snapshot.error = this.startupGuardFailure;
    if (this.security.capacityBlockedLocationId && this.snapshot.error === null)
      this.snapshot.error = "server_full";
    if (
      this.security.proxyCreationUncertain &&
      this.suspendedFailure() === "proxy_creation_uncertain" &&
      this.snapshot.error === null &&
      // The connection asked for meanwhile is what is shown, until it ends.
      this.snapshot.status !== "connecting" &&
      this.proxyCreations.size === 0 &&
      this.pendingSessions.size === 0
    )
      this.snapshot.error = "proxy_creation_uncertain";
    // A choice of location or a preference publishes that nothing is wrong with it. The
    // failure which still keeps protection down is not over for that: it is displayed
    // again, with the state it leaves, until its retry is made or its cause resolved.
    const standing = this.standingFailure();
    if (
      standing !== null &&
      this.snapshot.error === null &&
      (this.snapshot.status === "disconnected" ||
        this.snapshot.status === "error" ||
        this.snapshot.status === "logged_out")
    ) {
      this.snapshot.error = standing;
      if (this.snapshot.status !== "logged_out") this.snapshot.status = "error";
    }
    // Keep the suspension and the recovery due after a confirmed deletion.
    // With a complete list showing room, the recovery panel offers Retry
    // without asking the user to delete another device.
    if (
      this.deviceSlotAvailable &&
      this.security.protectionRequested &&
      !this.activeSession &&
      isDeviceQuota(this.snapshot.error)
    ) {
      this.snapshot.error = null;
      if (this.snapshot.status === "error") this.snapshot.status = "disconnected";
    }
    const renewal = this.activeSession && this.sessionRenewals.get(this.activeSession);
    this.snapshot = {
      ...this.snapshot,
      // A renewal which is not answered leaves none to attempt, for the next worker too.
      previousLocationKept:
        this.security.proxyCreationUncertain &&
        !!renewal &&
        renewal.refreshAttempts < MAX_REFRESH_ATTEMPTS,
      webLoginPending: this.webLoginAttempt !== null,
      webLoginFinalizing: this.webLoginAttempt !== null && this.webLoginCancel === null,
      siteExclusions: {
        ...this.exclusions.getState(),
        pending: this.exclusions.pending || this.exclusionsApplying,
      },
      blockingScope:
        this.safetyStatus.blockingScope ??
        (this.safetyStatus.trafficBlocked
          ? "all"
          : this.safetyStatus.filterActive
            ? "none"
            : "unverified"),
      securityPreferences: {
        killSwitchEnabled: this.security.killSwitchEnabled,
        webRtcProtectionEnabled: this.security.webRtcProtectionEnabled,
      },
      protectionRequested: this.security.protectionRequested,
      autoConnect: this.security.protectionRequested,
      trafficBlocked: this.safetyStatus.trafficBlocked,
      webRtcProtected: this.safetyStatus.webRtcProtected,
      nextRetryAt:
        this.security.nextRetryAt ??
        (this.startupGuardFailure === null ? null : this.restorationRetryAt),
    };
    if (
      this.exclusionsApplying ||
      !this.activeSession ||
      this.isProxyExpired(this.activeSession) ||
      !this.isTrafficAllowed() ||
      (this.security.webRtcProtectionEnabled && !this.safetyStatus.webRtcProtected)
    )
      this.snapshot.protected = false;
    this.dependencies.onStateChanged(this.getSnapshot());
  }
}

async function beforeDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<{ completed: true; value: T } | { completed: false }> {
  let timer!: ReturnType<typeof setTimeout>;
  const deadline = new Promise<{ completed: false }>((resolve) => {
    timer = setTimeout(() => resolve({ completed: false }), timeoutMs);
  });
  try {
    return await Promise.race([
      operation.then((value) => ({ completed: true as const, value })),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Another choice answers the refusal of the previous location. */
function withoutLocationRefusal(state: SecurityState): SecurityState {
  return state.suspensionCause === "invalid_location" ? withSuspensionCause(state, null) : state;
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Account request superseded", "AbortError");
}

class LocalError extends Error {
  constructor(readonly code: AppErrorCode) {
    super(code);
  }
}

/** A local store refused, or did not answer in time: nothing is said of the traffic guard. */
class StorageRefusedError extends LocalError {
  constructor(readonly refusal?: unknown) {
    super("storage_unavailable");
  }
}

async function fromStorage<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    // What a superseded write or a check made within it throws keeps its own meaning. The
    // errors of the browser itself have no code.
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw mapError(error) === "unknown_error" ? new StorageRefusedError(error) : error;
  }
}

/** The browser accepted a change or a read, and has not answered in time: it refused nothing. */
function isSilence(error: unknown): boolean {
  const cause = error instanceof StorageRefusedError ? error.refusal : error;
  return cause instanceof NativeTimeoutError;
}

/**
 * The same alarms, which a late confirmation does not refuse. One is set once more, without
 * waiting for it, in case the first request was lost.
 */
function outlivingSilence(alarms: AlarmService): AlarmService {
  return new Proxy(alarms, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        const call = () => Reflect.apply(member, target, args) as Promise<void>;
        try {
          await call();
        } catch (error) {
          if (!isSilence(error)) throw error;
          if (String(name).startsWith("schedule")) void call().catch(() => undefined);
        }
      };
    },
  });
}

/** The same store, whose refusals are reported as such wherever it is used. */
function reportingRefusals<T extends object>(store: T): T {
  return new Proxy(store, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) =>
        fromStorage(Reflect.apply(member, target, args) as Promise<unknown>);
    },
  });
}

class DeviceRecoveryExhaustedError extends LocalError {
  constructor() {
    super("proxy_unavailable");
  }
}

/** An older connection attempt lost its target to a newer accepted selection. */
class SelectionSupersededError extends DOMException {
  constructor() {
    super("Selection superseded", "AbortError");
  }
}

function selectLocation(selected: string | null, locations: Location[]): string | null {
  if (selected && locations.some((location) => location.id === selected)) return selected;
  return locations[0]?.id ?? null;
}

/** The service, or what stands before it, failed: this says nothing of the request itself. */
function isServerFailure(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 500;
}

function isCapacityApiError(
  error: unknown,
): error is ApiError & { code: "server_full" | "capacity_unavailable"; status: 409 | 503 } {
  return (
    error instanceof ApiError &&
    ((error.status === 409 && error.code === "server_full") ||
      (error.status === 503 && error.code === "capacity_unavailable"))
  );
}

function isCapacityErrorCode(error: AppErrorCode | null): boolean {
  return error === "server_full" || error === "capacity_unavailable";
}

function addRetiredSession(
  pending: RetiredProxySession[],
  sessionId: string,
  expiresAt: string,
): RetiredProxySession[] {
  return [...pending.filter((item) => item.sessionId !== sessionId), { sessionId, expiresAt }];
}

function isProxyCertificateError(error: string): boolean {
  return error.toUpperCase().includes("CERT");
}

function isUnauthorized(error: unknown): boolean {
  return (
    (error instanceof ApiError && (error.status === 401 || error.code === "unauthorized")) ||
    (error instanceof LocalError &&
      (error.code === "unauthorized" || error.code === "api_token_expired"))
  );
}

export function mapError(error: unknown): AppErrorCode {
  if (error instanceof LocationPreferenceError) return error.code;
  if (error instanceof WebAuthError) return error.code;
  if (error instanceof ProxyCreationUncertainError) return "proxy_creation_uncertain";
  if (error instanceof LocalError || error instanceof SafetyError) return error.code;
  if (error instanceof ProxyControlError) {
    if (error.level === "private_browsing_required" || error.level === "host_permissions_required")
      return error.level;
    if (error.level === "configuration_rejected") return "proxy_unavailable";
    return error.level === "controlled_by_other_extensions"
      ? "proxy_controlled_by_extension"
      : "proxy_controlled_by_policy";
  }
  if (error instanceof NetworkError) {
    if (error.kind === "network") return "network_error";
    if (error.kind === "timeout") return "request_timeout";
    return "invalid_response";
  }
  if (error instanceof ApiError) {
    if (error.status === 401 && error.code !== "invalid_credentials") return "unauthorized";
    if (isCapacityApiError(error)) return error.code;
    if (error.status >= 500 && error.status < 600) return "proxy_unavailable";
    const known: AppErrorCode[] = [
      "invalid_credentials",
      "unauthorized",
      "email_verification_required",
      "verification_email_cooldown",
      "subscription_required",
      "device_limit",
      "device_identity_revoked",
      "device_proof_invalid",
      "device_proof_replayed",
      "invalid_device",
      "device_exists",
      "not_found",
      "invalid_location",
      "rate_limited",
      "proxy_unavailable",
      "email_delivery_unavailable",
    ];
    return known.includes(error.code as AppErrorCode)
      ? (error.code as AppErrorCode)
      : error.status === 429
        ? "rate_limited"
        : "unknown_error";
  }
  return "unknown_error";
}

export function failedCommand(error: unknown): CommandResult {
  if (error instanceof DOMException && error.name === "AbortError") return supersededCommand();
  return {
    ok: false,
    commandError: mapError(error),
    ...(error instanceof ApiError && error.retryAfterSeconds !== undefined
      ? { commandRetryAfterSeconds: error.retryAfterSeconds }
      : {}),
  };
}

function supersededCommand(): CommandResult {
  return { ok: false, superseded: true };
}

/** No account, and nothing which an account left to remove. */
function isEmptyAccount(persisted: PersistedState): boolean {
  return (
    persisted.auth === null &&
    persisted.profile === null &&
    persisted.subscription === null &&
    persisted.selectedLocationId === null &&
    !persisted.autoConnect
  );
}

/** The same state gives the same key, whatever the order in which it was assembled. */
function securityKey(state: SecurityState): string {
  return JSON.stringify(
    Object.entries(state)
      .filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

function isProxyControlError(error: AppErrorCode | null): boolean {
  return error === "proxy_controlled_by_extension" || error === "proxy_controlled_by_policy";
}

/**
 * Whether the server has ended a session which was not over by its dates when it was issued,
 * should the clock which was ahead of them be right by now. A worker which started after that
 * change cannot tell it, and goes on allowing for the difference.
 */
function isOverOnceClockIsRight(session: ProxySession, now: number): boolean {
  const end = Date.parse(session.expiresAt) - PROXY_EXPIRY_MARGIN_MS;
  return localIssue(session) < end && now >= end;
}

/** Two clocks which are closer than this agree, for the server as for the date of a proof. */
function significantLag(lag: number): number {
  return Math.abs(lag) > PROOF_CLOCK_GAP_MS ? lag : 0;
}

function isUndatedProofRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.code === "device_proof_invalid" &&
    error.serverTime === undefined
  );
}

/** The next attempt signs again, or enrolls this browser again, and reports what remains. */
function isRepairedByNextAttempt(error: unknown): boolean {
  return (
    isUnauthorized(error) ||
    (error instanceof ApiError &&
      ["device_proof_replayed", "device_identity_revoked", "invalid_device", "not_found"].includes(
        error.code,
      ))
  );
}

/** For whoever can wait: neither value is a certainty, and no request may depend on it. */
function assertOnline(): void {
  const { navigator } = globalThis as { navigator?: { onLine?: boolean } };
  if (navigator?.onLine === false) throw new NetworkError("network");
}

/**
 * A browser call or a local store which refused or did not answer in time. It says
 * nothing of the server, of the account or of the traffic guard.
 */
function isLocalFault(error: unknown): boolean {
  if (error instanceof ApiError || error instanceof NetworkError) return false;
  if (error instanceof DOMException && error.name === "AbortError") return false;
  const code = mapError(error);
  return code === "storage_unavailable" || code === "unknown_error";
}

/**
 * For what replaces a record or a named alarm: doing it again changes nothing else, and
 * repairs a refusal which does not last.
 */
async function persistently<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isLocalFault(error)) throw error;
    return operation();
  }
}

/**
 * For each step of a stop: whatever refused it once is asked again, and nothing else. A
 * change which did not answer is not, since the stop would wait for it twice.
 */
async function twice<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const refusal = error instanceof StorageRefusedError ? error.refusal : error;
    if (
      refusal instanceof CallTimeoutError ||
      (refusal instanceof DOMException && refusal.name === "AbortError")
    )
      throw error;
    return operation();
  }
}

/**
 * Both requests are sent together. A refused account is told even though the catalogue,
 * whose refusal says nothing about the account, fails first.
 */
async function withCatalogue<T>(account: Promise<T>, catalogue: Promise<unknown>): Promise<T> {
  void catalogue.catch(() => undefined);
  const result = await account;
  await catalogue;
  return result;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new SafetyError("traffic_guard_failed");
}

/** Why a retry could not be scheduled: its date was not stored, or its alarm not set. */
function schedulingFailure(error: unknown): AppErrorCode {
  return error instanceof StorageRefusedError ? error.code : "traffic_guard_failed";
}

function isPermissionError(error: unknown): boolean {
  return error === "host_permissions_required" || error === "private_browsing_required";
}

function isDeviceQuota(error: AppErrorCode | null): boolean {
  return error === "device_limit" || error === "device_revoked_limit";
}
