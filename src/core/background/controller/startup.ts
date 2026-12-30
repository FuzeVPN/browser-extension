// SPDX-License-Identifier: MPL-2.0

import { ACCOUNT_REFRESH_INTERVAL_MS, STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../shared/config";
import { EMPTY_SNAPSHOT } from "../../shared/state";
import type { TransientState } from "../../storage/storage";
import { securityFromLegacy } from "../../storage/security-storage";
import { SafetyError } from "../network-safety";
import { boundedRead, diskRead, withReadDeadline } from "../../shared/read-deadline";
import type { ConnectionRecorder, StartupAttempt, StartupAccount } from "./contracts";
import {
  fromStorage,
  isSilence,
  selectLocation,
  mapError,
  securityKey,
  isLocalFault,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountRefreshedAt"
  | "activeSession"
  | "authorizedSessionId"
  | "blockSafety"
  | "cleanup"
  | "credentialsAllowed"
  | "deviceDatabaseOpened"
  | "deviceIdForDisplay"
  | "exclusions"
  | "forfeitAllowance"
  | "inspectSafety"
  | "isTrafficAllowed"
  | "persisted"
  | "prepareExclusionGuard"
  | "preparePreferences"
  | "publish"
  | "readStopOrder"
  | "receivedCatalog"
  | "recordCleanupUncertainty"
  | "refuseForGuard"
  | "releaseExclusionGuard"
  | "restorationRetryAt"
  | "restoreAccountCache"
  | "restoreCleanupForAccount"
  | "restoreHistoricalCleanup"
  | "restoreStartupIntent"
  | "restoring"
  | "retiredSessions"
  | "safetyStatus"
  | "scheduleRestoration"
  | "security"
  | "sessionRenewals"
  | "snapshot"
  | "startOperation"
  | "startupGeneration"
  | "startupGuardFailure"
  | "startupInProgress"
  | "startupProxyFailures"
  | "startupSecondaryStorageLoaded"
  | "startupStopRequests"
  | "startupStorageLoaded"
  | "startupStorageRecovery"
  | "storedSecurityKey"
  | "temporaryGuardRecorded"
  | "withStateMutation"
  | "writeSecurity",
  "alarms" | "identity" | "now" | "preferences" | "proxy" | "safety" | "securityStorage" | "storage"
>;

export function beginStartup(this: Context, observer?: ConnectionRecorder): StartupAttempt {
  const startup: StartupAttempt = {
    generation: ++this.startupGeneration,
    observer,
    recoveringUnreadStorage: this.startupStorageRecovery,
    repairingGuardFailure: this.startupGuardFailure,
    scheduledRetryAt: this.restorationRetryAt,
    restoringStoredSession: null,
    allowance: "withdrawn",
    noteGuardFailure: (error) => {
      this.credentialsAllowed = false;
      startup.guardFailure ??=
        error instanceof Error ? error : new SafetyError("traffic_guard_failed");
    },
  };
  this.startupInProgress = true;
  for (const failure of this.startupProxyFailures) failure.generation = startup.generation;
  this.startupSecondaryStorageLoaded = false;
  this.startupGuardFailure = null;
  this.restorationRetryAt = null;
  return startup;
}

/** A guard which refused: the stores stay readable, their credentials wait for a repair. */
export async function refuseForGuard(
  this: Context,
  startup: StartupAttempt,
  failure: Error,
): Promise<void> {
  // A refused guard does not make readable account/session stores unknown.
  // Keep their credentials durable, but never expose or renew them until repair.
  this.credentialsAllowed = false;
  this.activeSession = null;
  this.authorizedSessionId = null;
  this.startupGuardFailure = mapError(failure);
  await this.dependencies.alarms.clearAll().catch(() => undefined);
  // In its turn: written during a choice of location, it would store the previous one.
  if (isLocalFault(failure))
    await this.withStateMutation(() => this.scheduleRestoration(startup.scheduledRetryAt));
  await this.inspectSafety();
  this.publish({
    protected: false,
    activeLocationId: null,
    status: "error",
    error: this.startupGuardFailure,
  });
}

/** Withdraws a kept allowance. True when the guard refused: the start-up ends there. */
export async function forfeitAllowance(this: Context, startup: StartupAttempt): Promise<boolean> {
  if (startup.allowance === "withdrawn") return false;
  const verified = startup.allowance === "verified";
  startup.allowance = "withdrawn";
  if (!verified) {
    // As the first instruction of a start-up which keeps nothing: a refusal is
    // noted, and dealt with where that start-up deals with it.
    await this.dependencies.safety.suspend().catch(startup.noteGuardFailure);
    return false;
  }
  // What that start-up has done by now: closed, rewritten, inspected, published.
  await this.withStateMutation(async () => {
    await this.blockSafety(this.security.killSwitchEnabled).catch(startup.noteGuardFailure);
    if (startup.guardFailure) return;
    await this.inspectSafety();
    this.publish({ protected: false });
  });
  if (!startup.guardFailure) return false;
  // Refused here as it may be at the first instruction, and repaired the same way:
  // that start-up reports it before it looks at the account or the session.
  await this.refuseForGuard(startup, startup.guardFailure);
  return true;
}

export async function readStartupStorage(this: Context, startup: StartupAttempt): Promise<void> {
  // The one wait for a disk which takes seconds to open. Nothing is read, written or
  // decided before it: every deadline below is for a store which has opened.
  const { storage } = this.dependencies;
  const open = storage.opened?.bind(storage);
  if (open)
    await diskRead(open).catch((error: unknown) => {
      if (isSilence(error)) startup.lateDisk = open();
      startup.lateDisk?.catch(() => undefined);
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

/** Still restoring requested protection for an account, with no pending stop. */
export function restoring(this: Context): boolean {
  return (
    this.security.protectionRequested &&
    this.persisted.profile !== null &&
    this.startupStopRequests === 0
  );
}

export async function openStartupDevice(this: Context, startup: StartupAttempt): Promise<void> {
  // An allowance found in place outlasts a busy moment, never that whole patience: one
  // second, then another if its route is still ours. A stop asked for ends both.
  const opened = () => this.deviceDatabaseOpened(STARTUP_PREFLIGHT_TIMEOUT_MS);
  if (startup.allowance !== "withdrawn" && !(await opened()) && this.restoring()) {
    const held = await boundedRead(this.dependencies.proxy.assertControllable()).then(
      () => true,
      () => false,
    );
    if (!held || (!(await opened()) && this.restoring())) await this.forfeitAllowance(startup);
  }
  if (this.restoring() && !(await this.deviceDatabaseOpened())) {
    startup.lateDisk = this.dependencies.identity.opened?.();
    startup.lateDisk?.catch(() => undefined);
  }
}

export async function restoreStartupIntent(this: Context, startup: StartupAttempt): Promise<void> {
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
  if (startup.recoveringUnreadStorage === "preserve_guard" && !this.security.protectionRequested) {
    if (await this.temporaryGuardRecorded()) startup.recoveringUnreadStorage = "temporary_guard";
    else {
      this.security = { ...this.security, protectionRequested: true };
      await this.writeSecurity();
    }
  }
}

function startupPolicyAccount(context: Context) {
  const profile = context.persisted.profile;
  const preferences = context.dependencies.preferences;
  return profile && preferences ? { profile, preferences } : undefined;
}

function needsPreferenceVerification(context: Context): boolean {
  return context.security.protectionRequested || context.exclusions.pending;
}

function blockUnverifiedExclusions(context: Context, startup: StartupAttempt): Promise<void> {
  context.dependencies.proxy.configureExclusions?.([]);
  context.dependencies.safety.configureExclusions?.([]);
  return context.blockSafety(true).catch(startup.noteGuardFailure);
}

function needsExclusionRecovery(context: Context, unverified: boolean): boolean {
  // A change which failed once committed, or before its journal was kept, left its guard.
  // The list read again says nothing of it, and no session is ever authorized under it.
  const guardLeft =
    context.security.protectionRequested &&
    !unverified &&
    context.dependencies.safety.hasExclusionGuard?.() === true;
  return context.exclusions.pending || guardLeft;
}

function hasUnrequestedGuard(context: Context): boolean {
  return (
    (context.safetyStatus.filterActive || context.safetyStatus.trafficBlocked) &&
    !context.security.protectionRequested
  );
}

function needsGuardMarkerCheck(context: Context, startup: StartupAttempt): boolean {
  return hasUnrequestedGuard(context) && startup.recoveringUnreadStorage === "none";
}

export async function restoreStartupPolicy(this: Context, startup: StartupAttempt): Promise<void> {
  await this.restoreStartupIntent(startup);
  // The stores may have changed since they were found in place.
  if (this.exclusions.pending || !this.security.protectionRequested)
    await this.forfeitAllowance(startup);
  const account = startupPolicyAccount(this);
  const unverified =
    account !== undefined &&
    needsPreferenceVerification(this) &&
    !(await boundedRead(account.preferences.matches(account.profile.userId)).catch(() => false));
  if (unverified) {
    account.preferences.invalidate();
    await this.forfeitAllowance(startup);
    if (this.security.protectionRequested) await blockUnverifiedExclusions(this, startup);
  }
  if (needsExclusionRecovery(this, unverified)) {
    // A pending journal created before the marker was introduced may need a
    // fresh guard during recovery, even when no connection was requested.
    await this.prepareExclusionGuard();
    await fromStorage(this.exclusions.apply(unverified)).catch(startup.noteGuardFailure);
    if (!startup.guardFailure && !this.security.protectionRequested)
      await this.releaseExclusionGuard();
  }
  await this.inspectSafety();
  // An earlier worker may have marked the guard as temporary, including when a
  // policy edit already committed but the worker stopped before releasing its guard.
  if (needsGuardMarkerCheck(this, startup) && (await this.temporaryGuardRecorded()))
    startup.recoveringUnreadStorage = "temporary_guard";
  // Recheck after the marker read. An interrupted write may have left a durable guard.
  if (hasUnrequestedGuard(this) && startup.recoveringUnreadStorage !== "temporary_guard") {
    this.security = { ...this.security, protectionRequested: true };
    await this.writeSecurity();
  }
  if (!account) return;
  const { profile, preferences } = account;
  await this.preparePreferences(profile.userId).catch(startup.noteGuardFailure);
  if (unverified && preferences.ready(profile.userId) && !startup.guardFailure)
    await this.exclusions.initialize();
  if (startup.guardFailure) await this.forfeitAllowance(startup);
}

// A recent refresh is not repeated by every worker: the popup asks for one when it
// opens, and a connection reads the subscription and the catalogue itself.
function canReuseAccountCache(
  context: Context,
  cachedAccount: NonNullable<StartupAccount["cachedAccount"]>,
): boolean {
  const cachedAge = context.dependencies.now() - cachedAccount.refreshedAt;
  return (
    // An empty catalogue is more likely a passing answer than the offer: it is asked again.
    cachedAccount.locations.length > 0 &&
    context.persisted.subscription !== null &&
    cachedAge >= 0 &&
    cachedAge < ACCOUNT_REFRESH_INTERVAL_MS
  );
}

// What was read since the refusal which this attempt repairs: a command which awaits
// the attempt may choose one of these locations.
function retainedCatalogue(context: Context, startup: StartupAttempt) {
  const { profile: shown, locations, locationsStatus, locationsError } = context.snapshot;
  const kept =
    startup.repairingGuardFailure !== null &&
    shown !== null &&
    shown.userId === context.persisted.profile?.userId &&
    (locations.length > 0 || locationsStatus !== "idle");
  return kept ? { locations, locationsStatus, locationsError } : {};
}

export async function restoreStartupAccount(
  this: Context,
  startup: StartupAttempt,
): Promise<StartupAccount> {
  const operation = this.startOperation(startup.observer);
  // IndexedDB and session storage are independent. Wait for both bounded reads before
  // publishing either result, even if one of the stores never answers.
  const { profile, pendingDeviceCleanup } = this.persisted;
  const [currentDeviceId, cachedAccount] = await Promise.all([
    profile && !pendingDeviceCleanup ? this.deviceIdForDisplay(profile.userId) : null,
    this.restoreAccountCache(),
  ]);
  if (cachedAccount) {
    this.accountRefreshedAt = cachedAccount.refreshedAt;
    this.receivedCatalog = cachedAccount.locations;
  }
  const accountFresh = cachedAccount !== null && canReuseAccountCache(this, cachedAccount);
  const restoredSelection = this.security.selectedLocationId ?? this.persisted.selectedLocationId;
  const kept = retainedCatalogue(this, startup);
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
    ...kept,
  };
  return { operationId: operation.id, accountFresh, cachedAccount };
}

export function establishStartupGuard(this: Context, startup: StartupAttempt): Promise<void> {
  return this.withStateMutation(async () => {
    await this.dependencies.proxy.assertControllable().catch(startup.noteGuardFailure);
    if (startup.allowance !== "withdrawn") {
      await this.inspectSafety();
      if (
        startup.guardFailure ||
        !this.isTrafficAllowed() ||
        (this.security.webRtcProtectionEnabled && !this.safetyStatus.webRtcProtected)
      )
        startup.allowance = "withdrawn";
      // Nothing is published either: no state stands between sleep and restoration.
      else startup.allowance = "verified";
    }
    if (startup.allowance !== "withdrawn") return;
    await this.blockSafety(this.security.killSwitchEnabled).catch(startup.noteGuardFailure);
    await this.inspectSafety();
    // A cause which is already known is never missing from what is shown meanwhile.
    this.publish({
      protected: false,
      ...(startup.guardFailure ? { status: "error", error: mapError(startup.guardFailure) } : {}),
    });
  });
}

export async function readStartupSessions(this: Context): Promise<{
  transient: TransientState;
  recoveryPending: boolean;
}> {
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
    owner && this.restoring()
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
  return { transient, recoveryPending: deviceRecovery?.pending === true };
}
