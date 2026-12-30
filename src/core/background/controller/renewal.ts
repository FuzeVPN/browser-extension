// SPDX-License-Identifier: MPL-2.0

import { ApiError, ProxyCreationUncertainError } from "../../api/client";
import { localExpiry, type ProxySession } from "../../api/types";
import {
  EXPIRY_RECONNECT_DELAY_MS,
  MAX_REFRESH_ATTEMPTS,
  REFRESH_RETRY_MS,
} from "../../shared/config";
import type { AppErrorCode } from "../../shared/state";
import type { RetiredProxySession, TransientState } from "../../storage/storage";
import { isRetryCause } from "../../shared/security";
import { boundedRead } from "../../shared/read-deadline";
import type { CommandResult } from "../../shared/messages";
import type { ConnectionRecorder } from "./contracts";
import {
  LocalError,
  fromStorage,
  addRetiredSession,
  isUnauthorized,
  mapError,
  failedCommand,
  supersededCommand,
  isUndatedProofRefusal,
  persistently,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "allowExplicitDeviceRecovery"
  | "assertCurrent"
  | "assertServerReachable"
  | "assertSessionLocation"
  | "authorizeSession"
  | "authorizedSessionId"
  | "captureConnectionObserver"
  | "captureConnectionTrace"
  | "clearCapacityBlock"
  | "commitCreationMarker"
  | "createSignedProxySession"
  | "credentialsAllowed"
  | "deviceSessionRevision"
  | "discardSupersededSession"
  | "enterFailure"
  | "expireSession"
  | "expiryReconnection"
  | "followSessionClock"
  | "forgetCompletedToken"
  | "handleOperationError"
  | "hasProxyRefusal"
  | "hastenAccount"
  | "installRenewal"
  | "isCurrent"
  | "isProxyExpired"
  | "operationId"
  | "pendingSessions"
  | "persisted"
  | "publish"
  | "reconnectDueAt"
  | "refreshResumeAt"
  | "renewal"
  | "retainAfterRenewalFailure"
  | "retiredSessions"
  | "safeRevoke"
  | "scheduleSession"
  | "security"
  | "serverDelayRemaining"
  | "serverRetryDeadline"
  | "sessionActivatedAt"
  | "sessionRenewals"
  | "settleAbandonedCreation"
  | "settleFailedCreation"
  | "snapshot"
  | "startOperation"
  | "withStateMutation"
  | "writeTransient",
  "alarms" | "now" | "proxy" | "storage"
>;

/** Capture the session and its owner before any asynchronous check. */
function renewalSource(context: Context) {
  const previous = context.activeSession;
  const deviceSessionRevision = context.deviceSessionRevision;
  const token = context.persisted.auth?.accessToken;
  if (previous?.id !== context.authorizedSessionId || !context.credentialsAllowed) return null;
  return { previous, deviceSessionRevision, token };
}

/** The in-memory budget also applies if the transient read itself fails. */
function initialAttempts(context: Context, previous: ProxySession, manual: boolean): number {
  return manual ? 0 : (context.sessionRenewals.get(previous)?.refreshAttempts ?? 0);
}

/** A due renewal proceeds immediately. Only maintaining an alarm needs the mutation queue. */
function deferRenewalIfNeeded(
  context: Context,
  id: number,
  previous: ProxySession,
  transient: TransientState,
  manual: boolean,
): Promise<boolean> | null {
  const resumeAt = manual ? 0 : context.refreshResumeAt(previous, transient);
  if (resumeAt === null || resumeAt > context.dependencies.now()) {
    return context.withStateMutation(async () => {
      context.assertCurrent(id);
      // An earlier renewal may have installed its session while this request waited.
      if (context.activeSession !== previous) return false;
      if (resumeAt === null) await context.dependencies.alarms.clearRefresh();
      else await context.dependencies.alarms.scheduleRetry(resumeAt);
      return true;
    });
  }
  return null;
}

function deferredRenewalResult(context: Context, deferred: boolean): CommandResult {
  if (!deferred) return supersededCommand();
  return {
    ok: false,
    commandError: context.security.proxyCreationUncertain
      ? "proxy_creation_uncertain"
      : "rate_limited",
  };
}

function finishRenewal(
  context: Context,
  id: number,
  replacement: ProxySession | null,
  token: string | undefined,
): void {
  if (context.renewal === id) context.renewal = null;
  if (replacement) context.pendingSessions.delete(replacement);
  if (token) context.forgetCompletedToken(token);
}

export async function refreshProxySession(
  this: Context,
  manual = false,
  observer = this.captureConnectionObserver(),
): Promise<CommandResult> {
  const source = renewalSource(this);
  if (!source) return supersededCommand();
  const { previous, deviceSessionRevision, token } = source;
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
  let attempts = initialAttempts(this, previous, manual);
  try {
    await this.dependencies.proxy.assertControllable();
    this.assertCurrent(operation.id);
    const transient = await fromStorage(boundedRead(this.dependencies.storage.readTransient()));
    attempts = manual ? 0 : transient.refreshAttempts;
    this.assertCurrent(operation.id);
    // An earlier renewal may have installed its session, with an alarm of its own.
    if (this.activeSession !== previous) return supersededCommand();
    // A deferred or exhausted retry only maintains its alarm. It must not
    // supersede an exclusion transaction that will restore this live session.
    const deferral = deferRenewalIfNeeded(this, operation.id, previous, transient, manual);
    if (deferral) return deferredRenewalResult(this, await deferral);
    operation = this.startOperation(observer);
    this.renewal = operation.id;
    this.publish({
      status: "refreshing",
      protected: !this.hasProxyRefusal(previous),
      error: null,
    });
    if (manual) {
      if (!(await this.allowExplicitDeviceRecovery())) return supersededCommand();
      await this.clearCapacityBlock(operation.id);
    }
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
    await this.installRenewal(operation.id, previous, replacement, retiredBefore);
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
    const retain = () =>
      this.retainAfterRenewalFailure({
        id: operation.id,
        previous,
        replacement,
        retiredBefore,
        error,
        deviceSessionRevision,
        attempts,
      });
    let retained = false;
    try {
      retained = await persistently(retain);
    } catch {
      /* Any unverifiable fallback is handled by the persistent guard below. */
    }
    if (!retained && this.isCurrent(operation.id)) await this.enterFailure(error, operation.id);
    return failedCommand(error);
  } finally {
    finishRenewal(this, operation.id, replacement, token);
  }
}

export function installRenewal(
  this: Context,
  id: number,
  previous: ProxySession,
  session: ProxySession,
  retiredBefore: RetiredProxySession[],
): Promise<void> {
  return this.withStateMutation(async () => {
    this.assertCurrent(id);
    this.retiredSessions = addRetiredSession(retiredBefore, previous.id, previous.expiresAt);
    await this.writeTransient({
      proxySession: session,
      refreshAttempts: 0,
      retiredSessions: this.retiredSessions,
    });
    this.assertCurrent(id);
    await this.commitCreationMarker(session);
    this.assertCurrent(id);
    this.activeSession = session;
    this.sessionActivatedAt.set(session, performance.now());
    this.credentialsAllowed = true;
    await this.dependencies.proxy.apply(session);
    this.assertCurrent(id);
    await this.scheduleSession(session);
    await this.authorizeSession(session, id);
    this.publish({
      status: "connected",
      protected: true,
      activeLocationId: session.locationId,
      error: null,
    });
  });
}

export function retainAfterRenewalFailure(
  this: Context,
  {
    id,
    previous,
    replacement,
    retiredBefore,
    error,
    deviceSessionRevision,
    attempts,
  }: {
    id: number;
    previous: ProxySession;
    replacement: ProxySession | null;
    retiredBefore: RetiredProxySession[];
    error: unknown;
    deviceSessionRevision: number;
    attempts: number;
  },
): Promise<boolean> {
  return this.withStateMutation(async () => {
    this.assertCurrent(id);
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
      return false;
    this.assertCurrent(id);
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
    this.assertCurrent(id);
    const resumeAt = this.refreshResumeAt(previous, retained);
    // Both alarms: its end may have followed the clock since they were set.
    await this.dependencies.alarms.scheduleSession(previous, resumeAt);
    await this.authorizeSession(previous, id);
    this.publish({
      status: resumeAt === null ? "connected" : "refreshing",
      protected: true,
      error: mapError(error),
    });
    return true;
  });
}

export async function expireSession(this: Context): Promise<void> {
  await this.enterFailure(
    new LocalError(this.security.capacityBlockedLocationId ? "server_full" : "session_expired"),
    this.operationId,
    true,
    true,
  );
  this.expiryReconnection = true;
}

export function takeExpiryReconnection(this: Context): boolean {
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

export async function failActiveSession(this: Context, error: AppErrorCode): Promise<void> {
  await this.enterFailure(new LocalError(error), this.operationId);
}
