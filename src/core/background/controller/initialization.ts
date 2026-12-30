// SPDX-License-Identifier: MPL-2.0

import type {
  ConnectionRecorder,
  StartupAttempt,
  StartupAccount,
  StartupRefresh,
} from "./contracts";
import {
  isProxyControlError,
  isLocalFault,
  isPermissionError,
  isSilence,
  mapError,
  isUnauthorized,
} from "./support";
import type { Scope } from "./context";
import { hurryNativeReads } from "../../shared/read-deadline";
import { ALARM_EXPIRY, REFRESH_RETRY_MS } from "../../shared/config";
import type { AppErrorCode } from "../../shared/state";
import { AlarmNotScheduledError } from "../session-refresh";

type Context = Scope<
  | "accountRefusalPending"
  | "activeSession"
  | "allowanceStandsAtStartup"
  | "answersNow"
  | "assertExclusionControl"
  | "authorizedSessionId"
  | "beginStartup"
  | "beginStartupConnection"
  | "blockSafety"
  | "clearStartupProxyFailures"
  | "connectInitialized"
  | "credentialsAllowed"
  | "doInitialize"
  | "enterFailure"
  | "establishStartupGuard"
  | "expireSession"
  | "handleStartupFailure"
  | "hasProxyRefusal"
  | "hasValidApiSession"
  | "hydrateAccountBestEffort"
  | "hydrateWaitingAccount"
  | "initialization"
  | "initialize"
  | "inspectSafety"
  | "isProxyExpired"
  | "localStops"
  | "logoutInProgress"
  | "logoutLocalCleanupPending"
  | "logoutUnmigratedAccount"
  | "openStartupDevice"
  | "operationId"
  | "persisted"
  | "publish"
  | "readStartupSessions"
  | "readStartupStorage"
  | "readStopOrder"
  | "recordTemporaryGuard"
  | "recoverUnreadStartupStorage"
  | "refusalLifted"
  | "refusedAccountRead"
  | "repeatingStartup"
  | "restoreStartupAccount"
  | "restoreStartupPolicy"
  | "restoring"
  | "resumeStartup"
  | "safetyStatus"
  | "scheduleRestoration"
  | "security"
  | "settleStartupRoute"
  | "snapshot"
  | "startupConnection"
  | "startupConnectionEnd"
  | "startupGuardFailure"
  | "startupInProgress"
  | "startupRecoveryCommands"
  | "startupSecondaryStorageLoaded"
  | "startupStopRequests"
  | "startupStorageLoaded"
  | "startupStorageRecovery"
  | "takeExpiryReconnection"
  | "unfinishedStop"
  | "unsettledRestoration"
  | "webLoginAttempt",
  "alarms" | "now" | "onStartupConnection" | "proxy" | "safety"
>;

export function initialize(this: Context, observer?: ConnectionRecorder): Promise<void> {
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
 * A setting or a permission changed. A start-up in progress may have read it before, and
 * be refused for what has just been given back: no other event would say so. It is made
 * again once: its own writes are reported too, and must not have it made without end.
 */
export async function initializeAfterChange(
  this: Context,
  observer?: ConnectionRecorder,
): Promise<void> {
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
export async function refusalLifted(this: Context): Promise<boolean> {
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
 * A refused start-up ends before it reads the account: the popup would show no location,
 * and offer none, for as long as the refusal lasts. The user asks for it, by opening the
 * popup or trying again, and nobody waits for it. Nothing of the refusal is touched.
 */
export function readRefusedAccount(this: Context): void {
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
 * A restoration which finds protection requested and no session to restore leaves
 * the connection to be made here, once it has ended: nothing which awaits the
 * restoration, a Disconnect least of all, then waits for the network behind it. The
 * connection is started before any of them goes on, and publishes that it is in
 * progress: a command of theirs supersedes it as it does any other.
 */
export function beginStartupConnection(this: Context): void {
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
export function startupConnectionSettled(this: Context): Promise<void> {
  return this.startupConnectionEnd ?? Promise.resolve();
}

function retryGuardAfterStop(context: Context, startup: StartupAttempt): boolean {
  return (
    !!startup.guardFailure && isSilence(startup.guardFailure) && context.startupStopRequests === 0
  );
}

// Start the optional read at the end of initialization. Starting it deep inside
// restoration lets a following popup refresh join an already answered catalogue.
function startAccountRefresh(
  context: Context,
  account: StartupAccount,
  refresh: StartupRefresh,
  observer?: ConnectionRecorder,
): void {
  if (account.accountFresh) return;
  if (refresh === "background") void context.hydrateAccountBestEffort(observer);
  else if (refresh === "waiting")
    void context.hydrateWaitingAccount(account.cachedAccount, observer);
}

export async function doInitialize(this: Context, observer?: ConnectionRecorder): Promise<void> {
  const startup = this.beginStartup(observer);
  let stopSettled: (() => void) | undefined;
  let findingStop = true;
  /** A stop left to finish shortens the native reads from the first ones, the guard's included. */
  const hurryUnfinishedStop = () => {
    if (findingStop && this.unfinishedStop()) stopSettled ??= hurryNativeReads();
  };
  try {
    // Keep a standing allowance only as long as all of its prerequisites hold.
    if (startup.repairingGuardFailure === null && (await this.allowanceStandsAtStartup())) {
      startup.allowance = "kept";
    } else {
      // Read again below, with the other stores: here, nothing depends on it.
      if (this.startupStorageLoaded) hurryUnfinishedStop();
      else void this.readStopOrder().then(hurryUnfinishedStop, () => undefined);
      await this.dependencies.safety.suspend().catch(startup.noteGuardFailure);
    }
    if (!this.startupStorageLoaded) await this.readStartupStorage(startup);
    const unfinishedStop = this.unfinishedStop();
    hurryUnfinishedStop();
    findingStop = false;
    if (unfinishedStop) {
      // Whatever the worker which received it left in place is released, never restored.
      startup.recoveringUnreadStorage = "temporary_guard";
      this.security = { ...this.security, protectionRequested: false };
    } else if (stopSettled) {
      // A connection asked for since has withdrawn that order: its reads are patient again,
      // and so is the closing of the guard which that order had cut short.
      stopSettled();
      stopSettled = undefined;
      if (retryGuardAfterStop(this, startup)) {
        startup.guardFailure = undefined;
        await this.dependencies.safety.suspend().catch(startup.noteGuardFailure);
      }
    }
    if (this.restoring()) await this.openStartupDevice(startup);
    await this.restoreStartupPolicy(startup);
    const account = await this.restoreStartupAccount(startup);
    if (this.security.protectionRequested) await this.establishStartupGuard(startup);
    const { transient, recoveryPending } = await this.readStartupSessions();
    const refresh = await this.resumeStartup(
      startup,
      account.operationId,
      transient,
      recoveryPending,
      unfinishedStop,
    );
    startAccountRefresh(this, account, refresh, observer);
  } catch (error) {
    await this.handleStartupFailure(startup, error);
  } finally {
    findingStop = false;
    stopSettled?.();
    this.startupInProgress = false;
    if (this.startupSecondaryStorageLoaded && !this.startupGuardFailure)
      this.clearStartupProxyFailures();
  }
}

function clearStartupCredentials(controller: Context): void {
  controller.credentialsAllowed = false;
  controller.activeSession = null;
  controller.authorizedSessionId = null;
}

function storedSessionExpired(
  controller: Context,
  startup: StartupAttempt,
  error: unknown,
  code: AppErrorCode,
): boolean {
  if (!startup.restoringStoredSession || !controller.security.protectionRequested) return false;
  return (
    code === "session_expired" ||
    (error instanceof AlarmNotScheduledError &&
      error.alarmName === ALARM_EXPIRY &&
      controller.isProxyExpired(startup.restoringStoredSession))
  );
}

function canRepairGuardFailure(
  controller: Context,
  startup: StartupAttempt,
  error: unknown,
  code: AppErrorCode,
): boolean {
  if (!controller.startupSecondaryStorageLoaded) return false;
  if (controller.startupGuardFailure) return true;
  if (
    startup.repairingGuardFailure &&
    startup.restoringStoredSession &&
    controller.security.protectionRequested &&
    !controller.isProxyExpired(startup.restoringStoredSession) &&
    !isUnauthorized(error) &&
    !controller.hasProxyRefusal(startup.restoringStoredSession)
  )
    return true;
  return isPermissionError(code) || isProxyControlError(code);
}

export async function handleStartupFailure(
  this: Context,
  startup: StartupAttempt,
  error: unknown,
): Promise<void> {
  const { observer } = startup;
  const verified = startup.allowance === "verified";
  if (startup.allowance !== "withdrawn") {
    // Every path below was written for a guard closed since the first instruction,
    // and for what a start-up which keeps nothing has done by the time it restores:
    // the rules rewritten, and WebRTC restricted while requests are blocked. Each
    // step is attempted whatever the others do; the error being handled stands.
    startup.allowance = "withdrawn";
    await (
      verified
        ? this.blockSafety(this.security.killSwitchEnabled)
        : this.dependencies.safety.suspend()
    ).catch(() => undefined);
  }
  if (
    this.startupStopRequests > 0 &&
    error instanceof DOMException &&
    error.name === "AbortError"
  ) {
    clearStartupCredentials(this);
    return;
  }
  let errorCode = mapError(error);
  if (storedSessionExpired(this, startup, error, errorCode)) {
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
    startup.restoringStoredSession &&
    errorCode === "proxy_unavailable" &&
    !this.hasProxyRefusal(startup.restoringStoredSession)
  ) {
    // Every exit below refuses credentials: never lend them during this check.
    this.credentialsAllowed = false;
    errorCode = await this.dependencies.proxy.assertControllable().then(() => errorCode, mapError);
  }
  if (canRepairGuardFailure(this, startup, error, errorCode)) {
    // Permissions or proxy control may disappear at any awaited restoration
    // boundary; such refusals stay repairable, like the initial guard's.
    // Secondary alarm failures cannot turn a repairable refusal into cleanup.
    clearStartupCredentials(this);
    this.startupGuardFailure ??= errorCode;
    await this.dependencies.safety.suspend().catch(() => undefined);
    await this.dependencies.alarms.clearAll().catch(() => undefined);
    if (isLocalFault(error)) await this.scheduleRestoration(startup.scheduledRetryAt);
    await this.inspectSafety();
    this.publish({
      protected: false,
      activeLocationId: null,
      status: "error",
      error: this.startupGuardFailure,
    });
    return;
  }
  if (!this.startupSecondaryStorageLoaded) return this.recoverUnreadStartupStorage(startup);
  // Even corrupt/unreadable account storage must not remove an existing persistent guard.
  this.security = { ...this.security, protectionRequested: true };
  // A proxy which refused the restored session, or a local refusal, ends no retry.
  const refused =
    !!startup.restoringStoredSession && this.hasProxyRefusal(startup.restoringStoredSession);
  await this.enterFailure(error, this.operationId, refused || isLocalFault(error));
}

export async function recoverUnreadStartupStorage(
  this: Context,
  startup: StartupAttempt,
): Promise<void> {
  const { observer } = startup;
  // Unknown account/security data is not an empty account. Preserve both
  // stores and transient credentials until a later read can recover them.
  const previousSafety =
    this.startupStorageRecovery === "none"
      ? await this.dependencies.safety.inspect().catch(() => null)
      : null;
  if (!this.startupStorageLoaded && startup.lateDisk && (await this.answersNow(startup.lateDisk))) {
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
  if (!this.startupStorageLoaded) this.security = { ...this.security, protectionRequested: true };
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
  void startup.lateDisk
    ?.then(() => this.initialization?.catch(() => undefined))
    .then(() => (this.startupSecondaryStorageLoaded ? undefined : this.initialize()))
    .catch(() => undefined);
  // The alarm which started this worker may have been the last one set.
  await this.dependencies.alarms
    .scheduleReconnect(this.dependencies.now() + REFRESH_RETRY_MS)
    .catch(() => undefined);
}
