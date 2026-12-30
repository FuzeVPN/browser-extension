// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../api/client";
import { localIssue, setClockLag, type AuthSession, type ProxySession } from "../../api/types";
import { API_TIMEOUT_MS, CLOCK_TOLERANCE_MS, REFRESH_RETRY_MS } from "../../shared/config";
import { EMPTY_SNAPSHOT, type AppErrorCode } from "../../shared/state";
import type { TransientState } from "../../storage/storage";
import { ProxyControlError } from "../proxy-controller";
import { computeRefreshAt } from "../session-refresh";
import type {
  ControllerDependencies,
  ConnectionRecorder,
  StartupAttempt,
  StartupRefresh,
} from "./contracts";
import { beforeDeadline, LocalError, isEmptyAccount, asError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountRefusalPending"
  | "activateStoredSession"
  | "activeSession"
  | "assertCurrent"
  | "assertNoStartupStop"
  | "authorizeSession"
  | "blockSafety"
  | "clearInvalidAccount"
  | "clearStartupProxyFailures"
  | "clearTransientCredentials"
  | "connectInitialized"
  | "credentialsAllowed"
  | "emit"
  | "enterFailure"
  | "finishWithoutSession"
  | "forfeitAllowance"
  | "forgetReleasedProtection"
  | "hasProxyRefusal"
  | "hasValidApiSession"
  | "historicalCleanupUncertain"
  | "isCurrent"
  | "isProxyExpired"
  | "lapseCreationUncertainty"
  | "liftPermissionSuspension"
  | "monotonicNow"
  | "nothingInPlace"
  | "persisted"
  | "planStartupConnection"
  | "publish"
  | "reconcileExpiredRotation"
  | "reconnectDueAt"
  | "refreshResumeAt"
  | "refuseForGuard"
  | "releaseProtection"
  | "requireToken"
  | "restorationRetryAt"
  | "resumeAfterHold"
  | "retrySuspendingTokens"
  | "scheduleCreationDeadline"
  | "security"
  | "snapshot"
  | "startupConnection"
  | "startupProxyFailureOverflow"
  | "startupProxyFailures"
  | "startupRotationWait"
  | "startupStopRequests"
  | "suspendedFailure"
  | "uncertainCreationTokens"
  | "undatedSession"
  | "waitForSetting"
  | "withStateMutation"
  | "wouldDisplaceProxy"
  | "writeSecurity"
  | "writeTransient",
  "alarms" | "now" | "proxy"
>;

/** Only a resolved rotation can allow restoration to continue. */
export async function recoverStartupRotation(
  this: Context,
  startup: StartupAttempt,
  restoredAuth: AuthSession,
  sessions: NonNullable<ControllerDependencies["accountSessions"]>,
): Promise<boolean> {
  // The previous deadline says nothing about a conversion or renewal whose
  // response was lost. Keep the guard closed while we recover that response.
  if (await this.forfeitAllowance(startup)) return false;
  this.assertNoStartupStop();
  this.credentialsAllowed = false;
  const wait = new AbortController();
  this.startupRotationWait = wait;
  try {
    await beforeDeadline(
      this.reconcileExpiredRotation(restoredAuth.accessToken, wait.signal).catch(() => undefined),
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
    await this.refuseForGuard(startup, new NetworkError("network"));
    const retryAt = this.dependencies.now() + REFRESH_RETRY_MS;
    await this.dependencies.alarms.scheduleReconnect(retryAt).then(
      () => {
        // Not stored: a worker which starts before the alarm tries at once.
        if (this.security.protectionRequested) this.restorationRetryAt = retryAt;
        this.publish({});
      },
      () => undefined,
    );
    return false;
  }
  return true;
}

function hasNoStartupRepair(startup: StartupAttempt): boolean {
  return startup.recoveringUnreadStorage === "none" && startup.repairingGuardFailure === null;
}

function signedOutStartupError(context: Context): AppErrorCode | null {
  if (context.accountRefusalPending()) return "unauthorized";
  return context.persisted.auth ? "api_token_expired" : null;
}

export async function finishSignedOutStartup(
  this: Context,
  startup: StartupAttempt,
  transient: TransientState,
): Promise<void> {
  if (await this.forfeitAllowance(startup)) return;
  const logoutOutcome = this.persisted.auth ? null : this.snapshot.logoutOutcome;
  // Nobody is signed in and nothing is in place: there is no account to remove
  // and nothing to release, at this start-up as at most of those of such a profile.
  if (
    hasNoStartupRepair(startup) &&
    isEmptyAccount(this.persisted) &&
    (await this.nothingInPlace(transient))
  ) {
    this.forgetReleasedProtection();
    this.credentialsAllowed = false;
    this.activeSession = null;
    this.snapshot = { ...EMPTY_SNAPSHOT, error: null };
    this.emit();
  } else await this.clearInvalidAccount(signedOutStartupError(this), "startup");
  if (logoutOutcome) this.publish({ logoutOutcome });
}

export function clearStartupProxyFailures(this: Context): void {
  this.startupProxyFailures.length = 0;
  this.startupProxyFailureOverflow = false;
}

function trackUncertainStartupCreation(context: Context): void {
  // An unanswered creation suspends the retries for as long as its marker stands,
  // which a refusal with a cause of its own can make longer than any session lives.
  if (context.security.proxyCreationUncertain)
    context.retrySuspendingTokens.add(context.requireToken());
  // The session it may have left is cleanup to report, and that has a time of its
  // own: the historical marker, raised with every unanswered creation, ends once
  // that session has expired. It alone says what a logout must report.
  if (context.historicalCleanupUncertain)
    context.uncertainCreationTokens.add(context.requireToken());
}

// Recheck after the control probe: both the requested protection and expiry can change.
function canRestoreSession(
  context: Context,
  transient: TransientState,
  recoveryPending: boolean,
): transient is TransientState & { proxySession: ProxySession } {
  return (
    context.security.protectionRequested &&
    !recoveryPending &&
    !!transient.proxySession &&
    !context.isProxyExpired(transient.proxySession)
  );
}

function findStartupProxyFailure(
  context: Context,
  startup: StartupAttempt,
  restoredConfiguration: boolean | null,
  session: ProxySession | null,
): Context["startupProxyFailures"][number] | undefined {
  // Consume only an endpoint actually restored in this startup generation or, when this
  // startup repairs a refusal, the saved one: that refusal kept the session with the
  // failures recorded since, including during this startup.
  if (restoredConfiguration !== true && startup.repairingGuardFailure === null) return;
  if (!session) return;
  return context.startupProxyFailures.find(
    (failure) =>
      failure.generation === startup.generation &&
      failure.host === session.host.toLowerCase() &&
      failure.port === session.port,
  );
}

export async function restoreStartupRoute(
  this: Context,
  startup: StartupAttempt,
  operationId: number,
  transient: TransientState,
  recoveryPending: boolean,
): Promise<StartupRefresh> {
  await this.withStateMutation(() => this.lapseCreationUncertainty(false));
  trackUncertainStartupCreation(this);
  const restoredConfiguration =
    transient.proxySession &&
    (await this.dependencies.proxy.isActiveConfiguration(transient.proxySession));
  if (canRestoreSession(this, transient, recoveryPending) && !restoredConfiguration)
    // Control lost since the initial guard also unconfigures this session. Refuse
    // before consuming TLS failures: like the guard's refusal, a control refusal keeps
    // the session, its budget and its endpoint's failures for the startup repairing it.
    // An inconclusive check proves no loss: the restoration below checks control again
    // with the session marked as restoring, which a repair then preserves.
    await this.dependencies.proxy.assertControllable().catch((error: unknown) => {
      if (error instanceof ProxyControlError) throw error;
    });
  const startupProxyFailure = findStartupProxyFailure(
    this,
    startup,
    restoredConfiguration,
    transient.proxySession,
  );
  // Never authorize credentials already known to have failed TLS.
  if (
    (startupProxyFailure || this.startupProxyFailureOverflow) &&
    this.security.protectionRequested
  ) {
    if (await this.forfeitAllowance(startup)) return;
    this.clearStartupProxyFailures();
    await this.enterFailure(
      new LocalError(startupProxyFailure ? startupProxyFailure.error : "proxy_unavailable"),
      operationId,
    );
    return;
  }
  this.clearStartupProxyFailures();
  if (
    canRestoreSession(this, transient, recoveryPending) &&
    (restoredConfiguration || (await this.dependencies.proxy.isGuardedConfiguration()))
  ) {
    const restoredSession = transient.proxySession;
    startup.restoringStoredSession = restoredSession;
    // A configuration which must be written again is not one found in place.
    if (!restoredConfiguration && (await this.forfeitAllowance(startup))) return;
    await this.activateStoredSession(
      operationId,
      transient,
      restoredSession,
      !!restoredConfiguration,
    );
    return "background";
  }
  return this.finishWithoutSession(startup, operationId, transient, recoveryPending);
}

function restoredRefreshPlan(
  session: ProxySession,
  transient: TransientState,
  resumeAt: number | null,
  now: number,
  setBack: boolean,
): { refreshAt: number | null; refreshing: boolean } {
  const renewAt = setBack ? now + CLOCK_TOLERANCE_MS : computeRefreshAt(session, now);
  if (resumeAt === null) return { refreshAt: null, refreshing: false };
  const refreshAt = Math.max(renewAt, resumeAt);
  // A renewal asked for early which failed leaves the session its own time to be
  // renewed at. Until that time comes close, nothing is being refreshed.
  const refreshing =
    transient.refreshAttempts > 0 && refreshAt <= Math.max(resumeAt, now + REFRESH_RETRY_MS);
  return { refreshAt, refreshing };
}

function restoredSessionError(context: Context): AppErrorCode | null {
  if (context.security.proxyCreationUncertain) return "proxy_creation_uncertain";
  return context.security.capacityBlockedLocationId ? "server_full" : null;
}

export function activateStoredSession(
  this: Context,
  operationId: number,
  transient: TransientState,
  restoredSession: ProxySession,
  restoredConfiguration: boolean,
): Promise<void> {
  return this.withStateMutation(async () => {
    this.activeSession = restoredSession;
    this.snapshot.activeLocation = transient.activeLocation ?? null;
    this.credentialsAllowed = true;
    if (!restoredConfiguration) {
      await this.dependencies.proxy.apply(restoredSession);
      this.assertCurrent(operationId);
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
      this.assertCurrent(operationId);
    }
    const { refreshAt, refreshing } = restoredRefreshPlan(
      restoredSession,
      transient,
      this.refreshResumeAt(restoredSession, transient),
      now,
      setBack,
    );
    await this.dependencies.alarms.scheduleSession(restoredSession, refreshAt);
    await this.authorizeSession(restoredSession, operationId);
    // A stop arriving as authorization resolves must neither see a protected
    // restore nor keep the traffic allowance just granted for it.
    if (this.startupStopRequests > 0) await this.blockSafety(this.security.killSwitchEnabled);
    this.assertNoStartupStop();
    this.publish({
      status: refreshing ? "refreshing" : "connected",
      protected: true,
      activeLocationId: restoredSession.locationId,
      selectedLocationId: this.security.selectedLocationId ?? restoredSession.locationId,
      error: restoredSessionError(this),
    });
  });
}

export async function finishWithoutSession(
  this: Context,
  startup: StartupAttempt,
  operationId: number,
  transient: TransientState,
  recoveryPending: boolean,
): Promise<StartupRefresh> {
  // Nothing is restored: the allowance has nothing left to stand for.
  if (await this.forfeitAllowance(startup)) return;
  // Refuse credentials before the control check below: both its outcomes withdraw them.
  this.credentialsAllowed = false;
  const unrestoredSession = transient.proxySession;
  if (
    this.security.protectionRequested &&
    !recoveryPending &&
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
    hasNoStartupRepair(startup) &&
    (await this.nothingInPlace(transient));
  if (this.security.protectionRequested)
    return this.planStartupConnection(operationId, startup.observer);
  if (pristine) this.forgetReleasedProtection();
  else {
    // The stored intent and the absence of an interrupted connection are
    // known. Release includes clearing alarms and transient storage. A failed
    // step needs another release, never a request to start a connection.
    try {
      const refused = await this.withStateMutation(() => this.releaseProtection(operationId));
      if (refused) throw asError(refused);
    } catch (error) {
      if (!this.isCurrent(operationId)) return;
      await this.refuseForGuard(startup, asError(error));
      return;
    }
  }
  this.publish({
    status: this.persisted.auth ? "disconnected" : "logged_out",
    protected: false,
    activeLocationId: null,
  });
  return "background";
}

function shouldCheckProxyDisplacement(context: Context): boolean {
  return (
    (context.security.heldSince ?? context.security.connectedSince) !== undefined &&
    !context.security.retrySuspended &&
    (context.reconnectDueAt() ?? 0) <= context.dependencies.now()
  );
}

function startupRetryError(context: Context): AppErrorCode {
  // A delay which the server imposed is a reason of its own.
  return (
    context.security.retryCause ??
    (context.security.nextRetryAt === context.security.retryNotBefore
      ? "rate_limited"
      : "proxy_unavailable")
  );
}

export async function planStartupConnection(
  this: Context,
  operationId: number,
  observer?: ConnectionRecorder,
): Promise<StartupRefresh> {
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
    await this.resumeAfterHold(operationId);
    // An update of this extension may give it the setting under a VPN in service.
    if (shouldCheckProxyDisplacement(this) && (await this.wouldDisplaceProxy()))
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
    return "waiting";
  }
  const due = this.reconnectDueAt();
  if (due && due > this.dependencies.now()) {
    await this.dependencies.alarms.scheduleReconnect(due);
    // Nothing failed: the setting which another extension held came back.
    const resuming = this.security.heldSince !== undefined && !this.security.retryCause;
    this.publish({
      protected: false,
      status: resuming ? "disconnected" : "error",
      error: resuming ? null : startupRetryError(this),
    });
    return "waiting";
  }
  this.startupConnection = () =>
    this.connectInitialized(this.security.selectedLocationId, false, observer);
}
