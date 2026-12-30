// SPDX-License-Identifier: MPL-2.0

import { EXPIRY_RECONNECT_DELAY_MS } from "../../shared/config";
import { boundedRead } from "../../shared/read-deadline";
import type { ConnectionRecorder } from "./contracts";
import { SelectionSupersededError, persistently } from "./support";
import type { Scope, Controller as AppController } from "./context";

type Context = Scope<
  | "activeSession"
  | "assertCurrent"
  | "captureConnectionObserver"
  | "captureConnectionTrace"
  | "connectionAttempt"
  | "connectionUnderway"
  | "hasValidApiSession"
  | "isSelectionSuperseded"
  | "locationChange"
  | "locationChangeOf"
  | "operationAbort"
  | "operationId"
  | "reconnectionDue"
  | "requiresBlockingGuard"
  | "resumeTimer"
  | "retriesSuspended"
  | "retryAllowedAt"
  | "routeMayStand"
  | "security"
  | "selectionRevision"
  | "startOperation"
  | "startupConnection"
  | "startupGuardFailure"
  | "startupInProgress"
  | "startupSecondaryStorageLoaded"
  | "writeSecurity",
  "alarms" | "now" | "proxy" | "scheduleResume"
>;

export function startOperation(
  this: Context,
  observer = this.captureConnectionObserver(),
): {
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
export function startRecovery(
  this: Context,
  observer?: ConnectionRecorder,
  change = this.locationChangeOf(this.operationId),
): ReturnType<AppController["startOperation"]> {
  const operation = this.startOperation(observer);
  if (change) this.locationChange = { ...change, operation: operation.id, previous: null };
  return operation;
}

export function locationChangeOf(this: Context, id: number): AppController["locationChange"] {
  return this.locationChange?.operation === id ? this.locationChange : null;
}

export function assertCurrent(this: Context, id: number): void {
  if (id !== this.operationId) throw new DOMException("Operation superseded", "AbortError");
}

/**
 * A selection accepted after `revision` supersedes another target of the attempt that
 * captured it. Callers without a revision (renewals) or a target follow the selection.
 */
export function isSelectionSuperseded(
  this: Context,
  revision: number | undefined,
  locationId: string | null,
): boolean {
  return (
    revision !== undefined &&
    revision !== this.selectionRevision &&
    locationId !== null &&
    locationId !== this.security.selectedLocationId
  );
}

export function assertSelectionOwner(
  this: Context,
  revision: number | undefined,
  locationId: string | null,
): void {
  if (this.isSelectionSuperseded(revision, locationId)) throw new SelectionSupersededError();
}

/**
 * Caller holds stateMutation after a discarded attempt left no session. Requested
 * protection reconnects promptly once nothing suspends automatic retries; returns
 * whether that reconnection was scheduled.
 */
export async function resumeReconnection(
  this: Context,
  expectedId: number,
  delay = 1_000,
): Promise<boolean> {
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
    this.resumeTimer = this.dependencies.scheduleResume(nextRetryAt, wait);
  }
  return true;
}

export function isCurrent(this: Context, id: number): boolean {
  return id === this.operationId;
}

/**
 * The rule which ends every mutation, whatever its outcome. A route without a session
 * refuses every page: it stands only while traffic must be blocked, or for a connection
 * in progress, which would otherwise let pages out directly until it is established.
 */
export function routeIsIdle(this: Context): boolean {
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
export function connectionUnderway(this: Context): boolean {
  return (
    this.startupInProgress ||
    this.startupConnection !== null ||
    this.connectionAttempt === this.operationId ||
    // A refused start-up connects nothing before its repair.
    (this.startupGuardFailure === null && this.reconnectionDue() && this.hasValidApiSession())
  );
}

/** Caller holds stateMutation. */
export async function releaseIdleRoute(this: Context): Promise<void> {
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
