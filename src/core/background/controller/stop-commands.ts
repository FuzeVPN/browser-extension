// SPDX-License-Identifier: MPL-2.0

import { hurryNativeReads } from "../../shared/read-deadline";
import type { CommandResult } from "../../shared/messages";
import { LocalError, failedCommand, supersededCommand } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountGeneration"
  | "beginDiagnosticAccountChange"
  | "commandRevision"
  | "connectionIntentRevision"
  | "credentialsAllowed"
  | "currentStop"
  | "disconnectInitialized"
  | "endDiagnosticAccountChange"
  | "initialize"
  | "localStops"
  | "locationChangeOf"
  | "logoutGeneration"
  | "logoutInProgress"
  | "logoutInitialized"
  | "operationId"
  | "orderStop"
  | "performLogout"
  | "runStop"
  | "selectionRevision"
  | "setStopOrder"
  | "startupRotationWait"
  | "startupStopRequests"
  | "startupStorageLoaded"
  | "stopOrder"
>;

export async function disconnect(this: Context): Promise<CommandResult> {
  this.connectionIntentRevision += 1;
  this.commandRevision += 1;
  // Logout already includes the VPN stop. Join its local result, even if it is
  // repairing unread stores, without waiting for a remote revocation.
  const stopping = this.currentStop();
  if (stopping) return stopping;
  // Refused from here on, that change may end before this stop starts its own operation.
  const change = this.locationChangeOf(this.operationId);
  const selection = this.selectionRevision;
  this.orderStop("disconnect");
  this.startupStopRequests += 1;
  const settled = hurryNativeReads();
  this.startupRotationWait?.abort();
  this.credentialsAllowed = false;
  try {
    await this.initialize();
  } finally {
    this.startupStopRequests -= 1;
    settled();
  }
  if (!this.startupStorageLoaded) return failedCommand(new LocalError("storage_unavailable"));
  return (
    this.currentStop() ??
    this.runStop(() =>
      // A choice accepted meanwhile is more recent than that change.
      this.disconnectInitialized(selection === this.selectionRevision ? change : null),
    )
  );
}

export function logout(this: Context): Promise<CommandResult> {
  this.connectionIntentRevision += 1;
  this.commandRevision += 1;
  if (this.logoutInProgress && this.accountGeneration === this.logoutGeneration)
    return this.logoutInProgress;
  this.orderStop("logout");
  this.logoutGeneration = this.accountGeneration;
  const diagnosticGeneration = this.beginDiagnosticAccountChange();
  const logout = this.performLogout(diagnosticGeneration);
  this.logoutInProgress = logout;
  void logout
    .finally(() => {
      if (this.logoutInProgress === logout) this.logoutInProgress = null;
    })
    .catch(() => undefined);
  return logout;
}

export async function performLogout(
  this: Context,
  diagnosticGeneration: number,
): Promise<CommandResult> {
  const generation = this.accountGeneration;
  this.startupStopRequests += 1;
  const settled = hurryNativeReads();
  this.startupRotationWait?.abort();
  this.credentialsAllowed = false;
  try {
    await this.initialize();
  } finally {
    this.startupStopRequests -= 1;
    settled();
  }
  if (!this.startupStorageLoaded) {
    // No account could be read, so none was left: its diagnostics are not changing.
    this.endDiagnosticAccountChange(diagnosticGeneration);
    // That failure is reported and the account stays. Stopping the VPN needs no account.
    if (this.stopOrder === "logout") this.setStopOrder("disconnect");
    return failedCommand(new LocalError("storage_unavailable"));
  }
  // In the opposite order, finish the VPN stop before removing its account.
  while (this.localStops.size) await Promise.all(this.localStops);
  if (generation !== this.accountGeneration) {
    this.endDiagnosticAccountChange(diagnosticGeneration);
    return supersededCommand();
  }
  return this.runStop((localDone) => this.logoutInitialized(localDone));
}
