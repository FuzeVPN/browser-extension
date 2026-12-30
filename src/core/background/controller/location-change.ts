// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import type { CommandResult } from "../../shared/messages";
import type { ConnectionRecorder } from "./contracts";
import {
  SelectionSupersededError,
  addRetiredSession,
  isUnauthorized,
  mapError,
  failedCommand,
  supersededCommand,
  isProxyControlError,
  isPermissionError,
} from "./support";
import type { Scope, Controller as AppController } from "./context";

type Context = Scope<
  | "activeSession"
  | "allowExplicitDeviceRecovery"
  | "assertCanConnect"
  | "assertCurrent"
  | "authorizeSession"
  | "clearCapacityBlock"
  | "commitCreatedSession"
  | "connectionTarget"
  | "createSignedProxySession"
  | "deviceSessionRevision"
  | "discardSupersededSession"
  | "enterFailure"
  | "failLocationChange"
  | "failureRecords"
  | "forgetCompletedToken"
  | "handleOperationError"
  | "hasProxyRefusal"
  | "hastenAccount"
  | "isCurrent"
  | "isProxyExpired"
  | "isRetainedAuthorizedSession"
  | "locationChange"
  | "locationChangeOf"
  | "pendingSessions"
  | "persisted"
  | "publish"
  | "refreshEntitlement"
  | "resolveLocationMode"
  | "restorePreviousSession"
  | "resumeSelection"
  | "retiredSessions"
  | "safeRevoke"
  | "safeRevokeMany"
  | "scheduleRetainedSession"
  | "selectRetainedLocation"
  | "selectionRevision"
  | "sessionRenewals"
  | "settleAbandonedCreation"
  | "settleFailedCreation"
  | "snapshot"
  | "startOperation"
  | "traceConnectionFailure"
  | "withStateMutation"
  | "writeTransient",
  "proxy" | "resolveAutomaticLocation"
>;

/** Capture the choice, account and operation before publishing or awaiting a reply. */
function beginLocationChange(
  controller: Context,
  previous: ProxySession,
  locationId: string,
  observer: ConnectionRecorder,
  automaticSelection: boolean,
) {
  const requestedLocation = controller.snapshot.locations.find(
    (location) => location.id === locationId,
  );
  const keepRequestedSession =
    previous.locationId === locationId && !controller.dependencies.resolveAutomaticLocation;
  const token = controller.persisted.auth?.accessToken;
  const deviceSessionRevision = controller.deviceSessionRevision;
  const operation = controller.startOperation(observer);
  const selectionRevision = controller.selectionRevision;
  controller.locationChange = {
    operation: operation.id,
    previous,
    locationId,
    automatic: automaticSelection,
  };
  if (!keepRequestedSession) {
    controller.publish({
      status: "connecting",
      protected: !controller.hasProxyRefusal(previous),
      error: null,
      retryAfterSeconds: null,
    });
  }
  return {
    requestedLocation,
    keepRequestedSession,
    token,
    deviceSessionRevision,
    operation,
    selectionRevision,
  };
}

function finishLocationChange(
  controller: Context,
  id: number,
  replacement: ProxySession | null,
  token: string | undefined,
): void {
  if (controller.locationChangeOf(id)) controller.locationChange = null;
  if (replacement) controller.pendingSessions.delete(replacement);
  if (token) controller.forgetCompletedToken(token);
}

export async function changeActiveLocation(
  this: Context,
  previous: ProxySession,
  locationId: string,
  observer: ConnectionRecorder,
  mode: { automaticSelection: boolean; requestedMode?: boolean },
): Promise<CommandResult> {
  const { automaticSelection, requestedMode } = mode;
  const {
    requestedLocation,
    keepRequestedSession,
    token,
    deviceSessionRevision,
    operation,
    selectionRevision,
  } = beginLocationChange(this, previous, locationId, observer, automaticSelection);
  let replacement: ProxySession | null = null;
  try {
    if (!keepRequestedSession && !(await this.allowExplicitDeviceRecovery()))
      return supersededCommand();
    const renewalScheduled = await this.clearCapacityBlock(operation.id);
    let retainedLocation = requestedLocation;
    if (!keepRequestedSession) {
      await this.dependencies.proxy.assertControllable();
      this.assertCurrent(operation.id);
      this.hastenAccount();
      await this.refreshEntitlement(operation.signal, operation.trace);
      this.assertCurrent(operation.id);
      const automatic = await this.resolveLocationMode(requestedMode);
      this.assertCurrent(operation.id);
      locationId = this.connectionTarget(locationId, automatic, operation.trace, "change");
      if (automatic !== undefined) retainedLocation = undefined;
    }
    if (keepRequestedSession || previous.locationId === locationId) {
      await this.selectRetainedLocation(
        previous,
        operation.id,
        renewalScheduled,
        selectionRevision,
        requestedMode,
      );
      return { ok: true };
    }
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
    const immediatelyRevoked = await this.commitCreatedSession(
      replacement,
      operation.id,
      locationId,
      selectionRevision,
      requestedMode,
      previous,
    );
    void this.safeRevokeMany(immediatelyRevoked, token);
    return { ok: true };
  } catch (error) {
    return await this.failLocationChange(
      operation,
      error,
      previous,
      replacement,
      token,
      deviceSessionRevision,
    );
  } finally {
    finishLocationChange(this, operation.id, replacement, token);
  }
}

function preserveRequestedLocation(
  controller: Context,
  change: Context["locationChange"],
  error: unknown,
): void {
  // Losing a permission or the proxy says nothing against the one asked for either.
  const cause = mapError(error);
  if (change && (isProxyControlError(cause) || isPermissionError(cause)))
    controller.locationChange = { ...change, previous: null };
}

export async function failLocationChange(
  this: Context,
  operation: ReturnType<AppController["startOperation"]>,
  error: unknown,
  previous: ProxySession,
  replacement: ProxySession | null,
  token: string | undefined,
  deviceSessionRevision: number,
): Promise<CommandResult> {
  // What this change met itself says nothing against the location which it leaves.
  const change = this.locationChangeOf(operation.id);
  if (change) this.locationChange = null;
  if (!this.isCurrent(operation.id) || error instanceof SelectionSupersededError) {
    if (replacement) {
      await this.discardSupersededSession(replacement, token);
      await this.settleAbandonedCreation(token, { session: replacement });
    } else if (error instanceof SelectionSupersededError) await this.resumeSelection(operation.id);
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
  this.traceConnectionFailure(error, operation.trace);
  if (isUnauthorized(error)) {
    await this.handleOperationError(error, false);
    return failedCommand(error);
  }
  const restored = await this.restorePreviousSession(
    previous,
    replacement,
    operation.id,
    deviceSessionRevision,
    error,
  );
  if (restored) return failedCommand(error);
  preserveRequestedLocation(this, change, error);
  if (this.isCurrent(operation.id)) await this.enterFailure(error, operation.id);
  return failedCommand(error);
}

/** Under the mutation lock, record a discarded replacement even if the old route expired. */
function preparePreviousSession(
  controller: Context,
  previous: ProxySession,
  replacement: ProxySession | null,
  id: number,
  deviceSessionRevision: number,
) {
  if (!controller.isCurrent(id)) return;
  if (controller.deviceSessionRevision !== deviceSessionRevision) return;
  if (replacement && replacement.id !== previous.id)
    controller.retiredSessions = addRetiredSession(
      controller.retiredSessions,
      replacement.id,
      replacement.expiresAt,
    );
  if (controller.isProxyExpired(previous) || controller.hasProxyRefusal(previous, replacement))
    return;
  return controller.sessionRenewals.get(previous);
}

export function restorePreviousSession(
  this: Context,
  previous: ProxySession,
  replacement: ProxySession | null,
  id: number,
  deviceSessionRevision: number,
  error: unknown,
): Promise<boolean> {
  return this.withStateMutation(async () => {
    const renewal = preparePreviousSession(this, previous, replacement, id, deviceSessionRevision);
    if (!renewal) return false;
    this.activeSession = previous;
    await this.writeTransient({
      proxySession: previous,
      ...renewal,
      retiredSessions: this.retiredSessions,
    });
    this.assertCurrent(id);
    try {
      if (!(await this.dependencies.proxy.isActiveConfiguration(previous)))
        await this.dependencies.proxy.apply(previous);
      this.assertCurrent(id);
      await this.scheduleRetainedSession(previous, id);
      this.assertCurrent(id);
      await this.authorizeSession(previous, id);
      this.publish({
        status: "error",
        protected: true,
        activeLocationId: previous.locationId,
        error: mapError(error),
      });
      return true;
    } catch {
      // The fallback is no longer safe; normal fatal cleanup follows.
      return false;
    }
  }).catch(() => false);
}
