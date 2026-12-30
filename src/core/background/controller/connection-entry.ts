// SPDX-License-Identifier: MPL-2.0

import type { ConnectionRecorder } from "./contracts";
import { LocalError, failedCommand, supersededCommand } from "./support";
import type { Scope } from "./context";
import type { CommandResult } from "../../shared/messages";

type Context = Scope<
  | "captureConnectionObserver"
  | "deviceDeletions"
  | "disconnectInitialized"
  | "isCurrent"
  | "logoutInProgress"
  | "operationId"
  | "ownsBusyStatus"
  | "persisted"
  | "preferencesReady"
  | "publish"
  | "runConnection"
  | "runStop"
  | "security"
  | "selectionRevision"
  | "snapshot"
  | "startOperation"
  | "startupStopRequests"
  | "stopOrder"
  | "waitForSetting"
  | "withStateMutation"
  | "wouldDisplaceProxy"
>;

function interceptConnection(
  context: Pick<
    Context,
    | "stopOrder"
    | "startupStopRequests"
    | "logoutInProgress"
    | "runStop"
    | "disconnectInitialized"
    | "persisted"
    | "ownsBusyStatus"
    | "startOperation"
    | "publish"
    | "preferencesReady"
  >,
  manual: boolean,
  observer: ConnectionRecorder,
): CommandResult | Promise<CommandResult> | undefined {
  if (context.stopOrder) {
    // The user asked for a stop since. One which failed is carried out here, instead of
    // the connection which an event or an alarm would make again.
    if (manual || context.startupStopRequests > 0 || context.logoutInProgress)
      return supersededCommand();
    return context.runStop(() => context.disconnectInitialized());
  }
  if (manual && !context.persisted.auth) {
    // The account was closed meanwhile, for instance: no protection is requested, and
    // nothing blocked, for nobody. A sign-in in progress gives way all the same.
    if (context.ownsBusyStatus()) {
      context.startOperation(observer);
      context.publish({ status: "logged_out" });
    }
    return failedCommand(new LocalError("unauthorized"));
  }
  if (!context.preferencesReady()) return failedCommand(new LocalError("storage_unavailable"));
  return undefined;
}

export async function connectInitialized(
  this: Context,
  requestedLocationId: string | null,
  manual = false,
  observer = this.captureConnectionObserver(),
  selection?: { automatic: boolean; save: boolean },
): Promise<CommandResult> {
  const intercepted = interceptConnection(this, manual, observer);
  if (intercepted) return intercepted;
  const requestedMode = selection?.save ? selection.automatic : undefined;
  const requestedLocation = manual
    ? this.snapshot.locations.find((location) => location.id === requestedLocationId)
    : undefined;
  const waitingId = this.operationId;
  // A selection accepted while this attempt waits below also replaces its target.
  const selectionRevision = this.selectionRevision;
  const userId = this.persisted.profile?.userId;
  const deletingDevice = userId ? this.deviceDeletions.get(userId) : undefined;
  if (deletingDevice) {
    await deletingDevice;
    if (!this.isCurrent(waitingId)) return supersededCommand();
  }
  if (!manual && this.security.heldSince !== undefined && (await this.wouldDisplaceProxy())) {
    // Another VPN was started since the setting came back.
    await this.withStateMutation(async () => {
      if (!this.isCurrent(waitingId)) return;
      await this.waitForSetting(this.security.heldSince);
      this.publish({ error: null });
    });
    return { ok: true };
  }
  if (!this.isCurrent(waitingId)) return supersededCommand();
  return this.runConnection(requestedLocationId, observer, {
    manual,
    requestedLocation,
    selectionRevision,
    requestedMode,
    selection,
  });
}
