// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../api/client";
import type { ProxySession } from "../../api/types";
import { MAX_REFRESH_ATTEMPTS, REFRESH_RETRY_MS } from "../../shared/config";
import type { AppErrorCode, AppSnapshot } from "../../shared/state";
import type { TransientState } from "../../storage/storage";
import { computeRefreshAt } from "../session-refresh";
import {
  isRetryCause,
  isSuspensionCause,
  withCreationUncertainty,
  withSuspensionCause,
  type SecurityState,
} from "../../shared/security";
import { boundedRead } from "../../shared/read-deadline";
import type { ThrottledCreation, AbandonedCreation, KnownRemoteSession } from "./contracts";
import { isProxyControlError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "activeSession"
  | "assertCurrent"
  | "assertNoRetainedRefusal"
  | "cleanupUncertain"
  | "clearCreationMarker"
  | "creationMarkerOwner"
  | "creationMarkerPrevious"
  | "earlierCreationDeadline"
  | "enterFailure"
  | "failureSuspendedRetries"
  | "forgetCreation"
  | "handleCapacityRejection"
  | "hasValidApiSession"
  | "isCurrent"
  | "isRetainedSession"
  | "isSelectionSuperseded"
  | "localStops"
  | "operationId"
  | "ownsBusyStatus"
  | "pendingSessions"
  | "persisted"
  | "proxyCreations"
  | "publish"
  | "reconnectDueAt"
  | "recordCreationDelay"
  | "refreshResumeAt"
  | "remoteSessions"
  | "resolveCleanupMarker"
  | "resumeReconnection"
  | "resumeSelection"
  | "retiredSessions"
  | "retriesSuspended"
  | "retrySuspendingTokens"
  | "scheduleCreationDeadline"
  | "scheduleSession"
  | "security"
  | "serverDelayRemaining"
  | "serverRetryDeadline"
  | "sessionRenewals"
  | "settleCreationMarker"
  | "settleCreationWithoutSession"
  | "settleDiscardedCreation"
  | "snapshot"
  | "startupStopRequests"
  | "withStateMutation"
  | "writeSecurity"
  | "writeTransient",
  "now" | "storage"
>;

export async function clearCreationMarker(
  this: Context,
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
export function earlierCreationDeadline(
  this: Context,
  sequence: number,
  state: SecurityState,
): SecurityState {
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
export async function settleFailedCreation(this: Context, session: ProxySession): Promise<void> {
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
export function forgetCreation(this: Context, sequence: number): void {
  for (const creation of this.proxyCreations)
    if (creation.sequence === sequence) this.proxyCreations.delete(creation);
}

/**
 * Caller holds stateMutation. A creation settled outside its account or marker
 * owner resumes nothing, but its unknown cleanup ends with its last cause.
 * A late result never writes another connected account's state: that account's
 * next security write persists the resolved marker.
 */
export async function resolveCleanupMarker(
  this: Context,
  token: string | undefined,
): Promise<void> {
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
export function settleAbandonedCreation(
  this: Context,
  token: string | undefined,
  end: AbandonedCreation,
) {
  if ("failure" in end) return this.settleCreationWithoutSession(token, end.failure);
  return "session" in end
    ? this.settleDiscardedCreation(end.session, token)
    : this.settleDiscardedCreation(null, token, end.throttled);
}

/** It was refused, or got no answer. Without a failure to report, the retries resume. */
export async function settleCreationWithoutSession(
  this: Context,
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
      if (!(await this.resumeReconnection(this.operationId))) await this.scheduleCreationDeadline();
      this.publish({});
      recovery.id = null;
    });
  } catch (caught) {
    error = caught;
  }
  if (recovery.id !== null) await this.enterFailure(error, recovery.id);
}

function belongsToCurrentAccount(
  context: Context,
  token: string,
  known: KnownRemoteSession | ThrottledCreation | undefined,
  throttled: ThrottledCreation | undefined,
): boolean {
  return (
    context.persisted.auth?.accessToken === token &&
    known?.userId === context.persisted.profile?.userId &&
    !throttled?.account.aborted
  );
}

/** Decide under the lock, before the marker or retry suspension changes. */
function planResumption(context: Context, token: string, throttled: ThrottledCreation | undefined) {
  const uncertain = context.retrySuspendingTokens.has(token);
  const current = context.activeSession;
  // A displayed account or capacity error must not cost a retained session its renewal.
  const retained = context.isRetainedSession(current);
  const operationInProgress = context.ownsBusyStatus();
  // Without a session, only a failure which suspended retries in its own right
  // prevents resumption. A guard takeover is checked again at the retry deadline.
  const resume =
    !uncertain &&
    context.security.protectionRequested &&
    context.hasValidApiSession() &&
    !operationInProgress &&
    (retained || (!current && !context.failureSuspendedRetries));
  const refreshCapacity =
    resume && (throttled?.code === "server_full" || throttled?.code === "capacity_unavailable");
  return { uncertain, current, operationInProgress, resume, refreshCapacity };
}

/** A superseded write may have stored discarded credentials over the retained session. */
function retainedTransient(
  context: Context,
  current: ProxySession,
  stored: TransientState,
): TransientState {
  if (stored.proxySession?.id === current.id) return stored;
  return {
    proxySession: current,
    ...context.sessionRenewals.get(current),
    refreshAttempts: context.sessionRenewals.get(current)?.refreshAttempts ?? MAX_REFRESH_ATTEMPTS,
    retiredSessions: context.retiredSessions,
  };
}

function settlementChanges(
  context: Context,
  resume: boolean,
  throttled: ThrottledCreation | undefined,
  replaced: boolean,
): Partial<AppSnapshot> {
  if (!resume) return {};
  // A takeover still explains the blocking state until our route is effective
  // again. The refusal's delay already defers the resumed reconnect.
  if (throttled && !replaced && !isProxyControlError(context.snapshot.error))
    return {
      error: throttled.code,
      retryAfterSeconds: Math.ceil(context.serverDelayRemaining(throttled.error) / 1_000) || null,
    };
  return context.snapshot.error === "proxy_creation_uncertain" ? { error: null } : {};
}

/** A superseded POST returned a durable ID or a retryable refusal, resolving its marker. */
export async function settleDiscardedCreation(
  this: Context,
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
      if (!token || !belongsToCurrentAccount(this, token, known, throttled))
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
      const plan = planResumption(this, token, throttled);
      const { uncertain, current, operationInProgress, resume } = plan;
      recovery.refreshCapacity = plan.refreshCapacity;
      const replaced = this.settleCreationMarker(uncertain, resume, throttled);
      await this.writeSecurity();
      this.assertCurrent(id);
      // An operation in progress owns a session refused since: it replaces or fails it.
      if (!operationInProgress) this.assertNoRetainedRefusal();
      if (resume && current) {
        const stored = await boundedRead(this.dependencies.storage.readTransient());
        this.assertCurrent(id);
        const transient = retainedTransient(this, current, stored);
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
      this.publish(settlementChanges(this, resume, throttled, replaced));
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

/** Under the state lock. Returns whether a newer selection superseded the refusal. */
export function settleCreationMarker(
  this: Context,
  uncertain: boolean,
  resume: boolean,
  throttled?: ThrottledCreation,
): boolean {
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
  return replaced;
}

/** Caller holds stateMutation and has persisted the session identifier. */
export async function commitCreationMarker(this: Context, session: ProxySession): Promise<void> {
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
