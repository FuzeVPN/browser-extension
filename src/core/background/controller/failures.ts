// SPDX-License-Identifier: MPL-2.0

import {
  EXPIRY_RECONNECT_DELAY_MS,
  SECONDARY_CALL_TIMEOUT_MS,
  STABLE_CONNECTION_MS,
} from "../../shared/config";
import type { AppErrorCode } from "../../shared/state";
import {
  isLimitedRetryCause,
  isRetryCause,
  MAX_LIMITED_RETRIES,
  withSuspensionCause,
} from "../../shared/security";
import type { ConnectionFailure } from "./contracts";
import {
  beforeDeadline,
  LocalError,
  DeviceRecoveryExhaustedError,
  mapError,
  isProxyControlError,
  isLocalFault,
  persistently,
  schedulingFailure,
  isPermissionError,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "activeSession"
  | "applyFailureRetry"
  | "assertCurrent"
  | "blockSafety"
  | "clearTransientCredentials"
  | "commitLocationSelection"
  | "creationRetryAfter"
  | "creationVerifiable"
  | "credentialsAllowed"
  | "deviceListRevision"
  | "deviceQuotaError"
  | "deviceSlotAvailable"
  | "failureHold"
  | "failureRecords"
  | "failureRetryPlan"
  | "failureSuspendedRetries"
  | "followClock"
  | "followRequestedLocation"
  | "hasValidApiSession"
  | "inspectSafety"
  | "isCurrent"
  | "isProxyExpired"
  | "localStops"
  | "locationChangeOf"
  | "missingControl"
  | "persistLocationTarget"
  | "persisted"
  | "publish"
  | "reconnectDueAt"
  | "requiresBlockingGuard"
  | "retryClock"
  | "retryDelay"
  | "reverifyGuardRoute"
  | "safeRevoke"
  | "security"
  | "serverDelayRemaining"
  | "serverRetryDeadline"
  | "settingHeld"
  | "startOperation"
  | "unrecordedFailure"
  | "withStateMutation"
  | "writeRetryRecord",
  "alarms" | "now" | "preferences" | "proxy"
>;

export async function enterFailure(
  this: Context,
  error: unknown,
  expectedId: number,
  retry = true,
  // An expiry is no failed attempt: its retry is due at once and counts for no backoff.
  immediate = false,
  // When the retry was due which an attempt of the user came before.
  scheduled: number | null = null,
): Promise<void> {
  if (!this.isCurrent(expectedId)) return;
  const attempt = beginFailure(this, expectedId, error);
  const record = recordFailure(this, attempt, { error, retry, immediate, scheduled });
  this.failureRecords.add(record);
  try {
    await record;
  } finally {
    this.failureRecords.delete(record);
  }
  const { operation } = attempt;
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

/** Withdraw the failed session synchronously, before waiting for the mutation lock. */
function beginFailure(context: Context, expectedId: number, error: unknown) {
  const abandoned = context.activeSession;
  // The session which a change of location was leaving ended before it.
  const change = context.locationChangeOf(expectedId);
  const requested = change?.previous === null || change?.previous === abandoned ? change : null;
  const operation = context.startOperation();
  const abandonedToken = context.persisted.auth?.accessToken;
  context.credentialsAllowed = false;
  context.activeSession = null;
  const connectionError = mapError(error);
  context.deviceQuotaError =
    connectionError === "device_limit" || connectionError === "device_revoked_limit"
      ? connectionError
      : null;
  if (context.deviceQuotaError) {
    // Only a list read after this refusal can suggest that a place opened up.
    ++context.deviceListRevision;
    context.deviceSlotAvailable = false;
  }
  context.publish({ protected: false, activeLocationId: null });
  return { abandoned, requested, operation, abandonedToken };
}

function cleanupFailure(
  cause: AppErrorCode,
  guarded: boolean,
  cleanup: PromiseSettledResult<unknown>[],
): AppErrorCode {
  let reported = cause;
  for (const step of cleanup)
    if (step.status === "rejected")
      // A guard which failed is what matters, whatever storage refused as well.
      reported = guarded ? schedulingFailure(step.reason) : "traffic_guard_failed";
  return reported;
}

/** Track the mutation itself so stops wait for exactly the operation holding the lock. */
function recordFailure(
  context: Context,
  { abandoned, requested, operation, abandonedToken }: ReturnType<typeof beginFailure>,
  {
    error,
    retry,
    immediate,
    scheduled,
  }: Pick<ConnectionFailure, "error" | "retry" | "immediate" | "scheduled">,
): Promise<void> {
  return context.withStateMutation(async () => {
    if (!context.isCurrent(operation.id)) return;
    let reported = mapError(error);
    let guarded = true;
    // Closed again and verified by the retry: only what the guard refuses waits for its cause.
    let guardRefused = false;
    try {
      if (context.security.protectionRequested) {
        // Revoke the temporary allowance BEFORE credentials/alarms are cleared.
        await context.blockSafety(context.security.killSwitchEnabled);
        context.assertCurrent(operation.id);
        if (!context.requiresBlockingGuard()) await context.dependencies.proxy.clear();
      }
    } catch (caught) {
      reported = mapError(caught);
      guarded = false;
      guardRefused = !isLocalFault(caught);
    }
    context.assertCurrent(operation.id);
    const cause = reported;
    const cleanup = await Promise.allSettled([
      context.clearTransientCredentials(),
      context.dependencies.alarms.clearAll(),
    ]);
    reported = cleanupFailure(cause, guarded, cleanup);
    context.assertCurrent(operation.id);
    if (requested) {
      await context.followRequestedLocation(requested.locationId, requested.automatic);
      context.assertCurrent(operation.id);
    }
    // The session is given up for good: the server need not hold it until it expires.
    // Each failure of a node which gives sessions would otherwise leave one behind.
    if (abandoned && !context.isProxyExpired(abandoned))
      void context.safeRevoke(abandoned.id, abandonedToken);

    context.applyFailureRetry({
      error,
      cause,
      reported,
      guardRefused,
      retry,
      immediate,
      scheduled,
    });
    const arm = async () => {
      context.assertCurrent(operation.id);
      await context.writeRetryRecord();
      context.assertCurrent(operation.id);
      const due = context.reconnectDueAt();
      if (due) await context.dependencies.alarms.scheduleReconnect(due);
    };
    try {
      await persistently(arm);
    } catch (caught) {
      context.assertCurrent(operation.id);
      reported = guarded ? schedulingFailure(caught) : "traffic_guard_failed";
      context.failureSuspendedRetries = true;
      context.security = { ...context.security, nextRetryAt: null };
      context.unrecordedFailure = reported;
    }
    context.assertCurrent(operation.id);
    await context.inspectSafety();
    context.publish({
      status: "error",
      protected: false,
      activeLocationId: null,
      error: reported,
      retryAfterSeconds: Math.ceil(context.serverDelayRemaining(error) / 1_000) || null,
    });
  });
}

function canResumeProtection(context: Context): boolean {
  return (
    context.security.protectionRequested &&
    context.hasValidApiSession() &&
    !context.security.capacityBlockedLocationId
  );
}

/** A creation still pending defers a retry. A separate suspension outlives its deadline. */
function deferredCreationDeadline(
  context: Context,
  retryable: boolean,
  retry: boolean,
  cause: AppErrorCode,
): number | null {
  if (!context.security.proxyCreationUncertain) return null;
  if (retryable || (retry && cause === "proxy_creation_uncertain" && canResumeProtection(context)))
    return context.security.proxyCreationUncertainUntil ?? null;
  return null;
}

/** Compute retry eligibility and time before changing the persisted failure state. */
export function failureRetryPlan(
  this: Context,
  { error, cause, reported, guardRefused, retry, immediate, scheduled }: ConnectionFailure,
) {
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
    canResumeProtection(this) &&
    isRetryCause(cause) &&
    (!limited || (!guardRefused && limitedRetries < MAX_LIMITED_RETRIES));
  const shouldRetry = retryable && !this.security.proxyCreationUncertain;
  const deferredUntil = deferredCreationDeadline(this, retryable, retry, cause);
  const countAttempt = shouldRetry && !immediate && !kept;
  return {
    retryable,
    shouldRetry,
    deferredUntil,
    retryNotBefore,
    retryAt,
    level,
    limited,
    limitedRetries,
    countAttempt,
  };
}

export function failureHold(this: Context, shouldRetry: boolean, reported: AppErrorCode) {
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
  return { held, refused, onlyHeld };
}

function nextRetryDeadline(
  context: Context,
  cause: AppErrorCode,
  { shouldRetry, deferredUntil, retryNotBefore, retryAt }: ReturnType<typeof failureRetryPlan>,
): number | null {
  if (shouldRetry) return Math.max(retryAt, retryNotBefore ?? 0);
  if (deferredUntil === null) return null;
  // The server is only asked what became of that creation.
  const checkOnly = context.creationVerifiable() && cause === "proxy_creation_uncertain";
  return Math.max(
    retryNotBefore ?? 0,
    context.creationRetryAfter(deferredUntil, checkOnly ? 0 : retryAt),
  );
}

/** Under the state lock, after closing the guard and before writing the retry record. */
export function applyFailureRetry(this: Context, failure: ConnectionFailure): void {
  const { cause, reported } = failure;
  const plan = this.failureRetryPlan(failure);
  const {
    retryable,
    shouldRetry,
    deferredUntil,
    retryNotBefore,
    level,
    limited,
    limitedRetries,
    countAttempt,
  } = plan;
  this.failureSuspendedRetries = !retryable;
  const { held, refused, onlyHeld } = this.failureHold(shouldRetry, reported);
  const { retrySuspended, heldSince } = this.security;
  const nextRetryAt = nextRetryDeadline(this, cause, plan);
  const failed = withSuspensionCause(
    {
      ...this.security,
      reconnectAttempts: this.security.reconnectAttempts + (countAttempt ? 1 : 0),
      nextRetryAt,
      retrySuspended: !shouldRetry,
      retryNotBefore,
      backoffLevel: countAttempt ? level + 1 : level,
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
}

/**
 * Caller holds stateMutation, with the guard closed or the browser released. The next
 * connection goes where the user asked, in the mode asked for: neither the location being
 * left nor an automatic choice takes over again. A choice which cannot be stored leaves
 * the previous one. So does one whose turn does not come soon enough for a stop.
 */
export async function followRequestedLocation(
  this: Context,
  locationId: string,
  automatic: boolean,
): Promise<void> {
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
