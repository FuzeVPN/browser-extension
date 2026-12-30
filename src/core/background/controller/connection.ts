// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../api/client";
import type { Location, ProxySession } from "../../api/types";
import { MAX_LIMITED_RETRIES, withSuspensionCause } from "../../shared/security";
import type { CommandResult } from "../../shared/messages";
import type { ConnectionTrace } from "../connection-journal";
import type { ConnectionRecorder } from "./contracts";
import {
  LocalError,
  SelectionSupersededError,
  isUnauthorized,
  mapError,
  failedCommand,
  supersededCommand,
} from "./support";
import type { Scope, Controller as AppController } from "./context";

type Context = Scope<
  | "activeSession"
  | "allowExplicitDeviceRecovery"
  | "assertCanConnect"
  | "assertCurrent"
  | "assertSelectionOwner"
  | "assertSessionLocation"
  | "authorizeSession"
  | "blockSafety"
  | "commitCreatedSession"
  | "commitCreationMarker"
  | "connectionAttempt"
  | "connectionTarget"
  | "createSignedProxySession"
  | "creationMarkerOwner"
  | "credentialsAllowed"
  | "deferToServerDelay"
  | "discardSupersededSession"
  | "enterFailure"
  | "failConnectionAttempt"
  | "forgetCompletedToken"
  | "handleOperationError"
  | "hastenAccount"
  | "hydrateAccount"
  | "inspectSafety"
  | "isCurrent"
  | "pendingSessions"
  | "persisted"
  | "prepareConnectionProtection"
  | "proxyCreations"
  | "publish"
  | "reconnectDueAt"
  | "refusalCleanup"
  | "resolveLocationMode"
  | "resumeSelection"
  | "retiredSessionIds"
  | "retiredSessions"
  | "retryAllowedAt"
  | "routeIsIdle"
  | "safeRevoke"
  | "scheduleSession"
  | "security"
  | "selectionRevision"
  | "sessionActivatedAt"
  | "settingHeld"
  | "settleAbandonedCreation"
  | "settleFailedCreation"
  | "snapshot"
  | "startOperation"
  | "stopOrderStored"
  | "storedStopOrder"
  | "traceConnection"
  | "traceConnectionFailure"
  | "withStateMutation"
  | "writeSecurity"
  | "writeTransient",
  "now" | "proxy" | "resolveAutomaticLocation" | "storage"
>;

export function resolveLocationMode(this: Context, requestedMode?: boolean) {
  const catalog = this.snapshot.locations;
  return requestedMode === undefined
    ? this.dependencies.resolveAutomaticLocation?.(catalog)
    : this.dependencies.resolveAutomaticLocation?.(catalog, requestedMode);
}

function planConnection(
  context: Pick<Context, "persisted" | "security" | "reconnectDueAt">,
  requestedLocationId: string | null,
  manual: boolean,
) {
  const token = context.persisted.auth?.accessToken;
  if (!manual && context.security.capacityBlockedLocationId) return null;
  const scheduled = manual ? context.reconnectDueAt() : null;
  // A location which is off the list may be back for the next attempt: an attempt made by
  // itself counts, and a click never ends the one which waits for the same location.
  const again = manual
    ? scheduled !== null && context.security.selectedLocationId === requestedLocationId
    : context.security.reconnectAttempts < MAX_LIMITED_RETRIES;
  return { token, scheduled, again };
}

function deferRateLimitedConnection(
  context: Pick<Context, "withStateMutation" | "assertCurrent" | "deferToServerDelay" | "publish">,
  operation: { id: number },
): Promise<void> {
  return context.withStateMutation(async () => {
    context.assertCurrent(operation.id);
    await context.deferToServerDelay();
    context.publish({ status: "error", error: "rate_limited", protected: false });
  });
}

function releaseConnectionReservations(
  context: Pick<Context, "pendingSessions" | "forgetCompletedToken" | "refusalCleanup">,
  created: ProxySession | null,
  token: string | undefined,
) {
  if (created) context.pendingSessions.delete(created);
  if (token) context.forgetCompletedToken(token);
  // A refusal can supersede an attempt while it waits for credentials. Its
  // account is already hidden, but the reply must wait for removal from storage.
  return token && context.refusalCleanup?.handle === token ? context.refusalCleanup : null;
}

export async function runConnection(
  this: Context,
  requestedLocationId: string | null,
  observer: ConnectionRecorder,
  request: {
    manual: boolean;
    requestedLocation?: Location;
    selectionRevision: number;
    requestedMode?: boolean;
    selection?: { automatic: boolean };
  },
): Promise<CommandResult> {
  const { manual, selectionRevision, requestedMode } = request;
  const plan = planConnection(this, requestedLocationId, manual);
  if (!plan) return { ok: false, commandError: "server_full" };
  const { token, scheduled, again } = plan;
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
    await this.prepareConnectionProtection(
      operation.id,
      selectionRevision,
      requestedLocationId,
      manual,
    );
    if (this.retryAllowedAt() > this.dependencies.now()) {
      await deferRateLimitedConnection(this, operation);
      return { ok: false, commandError: "rate_limited" };
    }
    await this.dependencies.proxy.assertControllable();
    this.assertCurrent(operation.id);
    this.hastenAccount();
    await this.hydrateAccount(operation.signal, operation.trace);
    this.assertCurrent(operation.id);
    const automatic = await this.resolveLocationMode(request.selection?.automatic);
    this.assertCurrent(operation.id);
    const locationId = this.connectionTarget(
      requestedLocationId,
      automatic,
      operation.trace,
      manual ? "manual" : "retry",
    );
    const retainedLocation = automatic === undefined ? request.requestedLocation : undefined;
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
    await this.commitCreatedSession(
      created,
      operation.id,
      locationId,
      selectionRevision,
      requestedMode,
    );
    return { ok: true };
  } catch (error) {
    // Run the refusal cleanup before releasing this attempt's reservation.
    return await this.failConnectionAttempt(operation, error, created, token, scheduled);
  } finally {
    if (this.connectionAttempt === operation.id) this.connectionAttempt = null;
    // An attempt which ended without a failure or a session leaves the route it found.
    if (this.isCurrent(operation.id) && this.routeIsIdle())
      await this.withStateMutation(() => undefined);
    const cleanup = releaseConnectionReservations(this, created, token);
    // Wait outside the mutation lock.
    if (cleanup) await cleanup.done;
  }
}

export async function failConnectionAttempt(
  this: Context,
  operation: ReturnType<AppController["startOperation"]>,
  error: unknown,
  created: ProxySession | null,
  token: string | undefined,
  scheduled: number | null,
): Promise<CommandResult> {
  if (!this.isCurrent(operation.id) || error instanceof SelectionSupersededError) {
    if (created) {
      await this.discardSupersededSession(created, token);
      await this.settleAbandonedCreation(token, { session: created });
    } else if (error instanceof SelectionSupersededError) await this.resumeSelection(operation.id);
    return supersededCommand();
  }
  this.traceConnectionFailure(error, operation.trace);
  if (created) {
    void this.safeRevoke(created.id, token);
    await this.settleFailedCreation(created);
  }
  if (isUnauthorized(error)) await this.handleOperationError(error, false);
  else await this.enterFailure(error, operation.id, true, false, scheduled);
  return failedCommand(error);
}

export function prepareConnectionProtection(
  this: Context,
  id: number,
  selectionRevision: number,
  requestedLocationId: string | null,
  manual: boolean,
): Promise<void> {
  return this.withStateMutation(async () => {
    this.assertCurrent(id);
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
      ![...this.proxyCreations].some((creation) => creation.sequence === this.creationMarkerOwner)
    )
      this.creationMarkerOwner = 0;
    await this.blockSafety(this.security.killSwitchEnabled);
    this.assertCurrent(id);
    await this.writeSecurity();
    this.assertCurrent(id);
    await this.inspectSafety();
  });
}

/** Only a new connection can fall back to a previously saved target. */
function chooseTarget(
  context: Pick<Context, "security" | "persisted">,
  requested: string | null,
  automatic: string | null | undefined,
  intent: "manual" | "retry" | "change",
): { locationId: string | null; source: NonNullable<ConnectionTrace["source"]> } {
  if (automatic !== undefined) return { locationId: automatic, source: "automatic" };
  if (requested !== null || intent === "change")
    return { locationId: requested, source: "requested" };
  if (context.security.selectedLocationId !== null)
    return { locationId: context.security.selectedLocationId, source: "security" };
  return { locationId: context.persisted.selectedLocationId, source: "persisted" };
}

export function connectionTarget(
  this: Context,
  requested: string | null,
  automatic: string | null | undefined,
  trace: ConnectionRecorder,
  intent: "manual" | "retry" | "change",
): string {
  const { locationId, source } = chooseTarget(this, requested, automatic, intent);
  this.traceConnection(
    {
      event: "target",
      source,
      count: this.snapshot.locations.length,
      requestedPresent: this.snapshot.locations.some((location) => location.id === locationId),
    },
    trace,
  );
  // During a switch the existing session and catalogue checks decide any explicit ID.
  if (locationId !== null && (intent === "change" || locationId)) return locationId;
  // An empty catalogue may last a moment, and a retry chose no location to correct.
  const code =
    automatic === null && intent === "retry" && this.snapshot.locations.length === 0
      ? "capacity_unavailable"
      : "invalid_location";
  this.traceConnection(
    {
      event: "failure",
      source: "local",
      reason: automatic === null ? "automatic_empty" : "no_target",
      error: code,
    },
    trace,
  );
  throw new LocalError(code);
}

/**
 * Install a new session under the mutation lock. The caller can revoke older
 * sessions once authorization succeeds and the lock has been released.
 */
export function commitCreatedSession(
  this: Context,
  session: ProxySession,
  id: number,
  locationId: string,
  selectionRevision: number,
  requestedMode: boolean | undefined,
  previous?: ProxySession,
): Promise<string[]> {
  this.assertCurrent(id);
  this.assertSessionLocation(session, locationId);
  return this.withStateMutation(async () => {
    this.assertCurrent(id);
    this.assertSelectionOwner(selectionRevision, locationId);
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
    const mode = this.selectionRevision === selectionRevision ? requestedMode : undefined;
    if (mode === undefined) {
      this.persisted = { ...this.persisted, selectedLocationId: locationId, autoConnect: true };
      await this.dependencies.storage.writePersisted(this.persisted);
      this.assertCurrent(id);
    }
    await this.scheduleSession(session);
    this.assertCurrent(id);
    let revoke: string[] = [];
    if (previous) {
      revoke = [previous.id, ...this.retiredSessionIds()];
      await this.writeTransient({
        proxySession: session,
        refreshAttempts: 0,
        retiredSessions: [],
      });
      this.assertCurrent(id);
      this.retiredSessions = [];
    }
    await this.authorizeSession(session, id, mode);
    this.publish({
      status: "connected",
      protected: true,
      activeLocationId: locationId,
      selectedLocationId: locationId,
      ...(previous ? {} : { autoConnect: true }),
      error: null,
    });
    return revoke;
  });
}

export function traceConnectionFailure(
  this: Context,
  error: unknown,
  trace: ConnectionRecorder,
): void {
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
    trace,
  );
}

/**
 * The catalogue leaves out a server for the minutes which its maintenance lasts. The
 * connection is therefore tried again a few times before the user is asked for another
 * location: nothing else would bring it back.
 */
export function assertCanConnect(
  this: Context,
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
