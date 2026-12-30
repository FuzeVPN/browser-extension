// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../api/client";
import type { ProxySession } from "../../api/types";
import { LocalError, mapError, isProxyControlError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "assertCurrent"
  | "assertNoProxyRefusal"
  | "assertSelectionOwner"
  | "authorizeSession"
  | "authorizedSessionId"
  | "blockSafety"
  | "captureConnectionTrace"
  | "commitActiveSelection"
  | "guardMatchesPreferences"
  | "inspectSafety"
  | "isProxyExpired"
  | "isSelectionSuperseded"
  | "loadLocations"
  | "locationMetadata"
  | "locationsRequest"
  | "locationsRevision"
  | "operationId"
  | "persisted"
  | "publish"
  | "retiredSessions"
  | "scheduleRetainedSession"
  | "scheduleSession"
  | "security"
  | "selectionRevision"
  | "serverDelayRemaining"
  | "serverRetryDeadline"
  | "snapshot"
  | "withStateMutation"
  | "writeSecurity"
  | "writeTransient",
  "alarms" | "storage"
>;

export async function selectRetainedLocation(
  this: Context,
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

export async function clearCapacityBlock(
  this: Context,
  expectedId = this.operationId,
): Promise<boolean> {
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
export async function handleCapacityRejection(
  this: Context,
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
      ...(superseded || isProxyControlError(this.snapshot.error) ? {} : { error: mapError(error) }),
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
