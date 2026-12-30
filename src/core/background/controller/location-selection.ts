// SPDX-License-Identifier: MPL-2.0

import { boundedRead } from "../../shared/read-deadline";
import type { CommandResult } from "../../shared/messages";
import { assertNotAborted, LocalError, failedCommand, supersededCommand } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "activeSession"
  | "authorizedSessionId"
  | "captureConnectionObserver"
  | "captureConnectionTrace"
  | "changeActiveLocation"
  | "changeLocation"
  | "clearTransientCredentials"
  | "commandRevision"
  | "commitLocationSelection"
  | "connectInitialized"
  | "connectionIntentRevision"
  | "exclusions"
  | "exclusionsApplying"
  | "initialize"
  | "isProxyExpired"
  | "isRetainedSession"
  | "locationChange"
  | "operationId"
  | "persistLocationTarget"
  | "persisted"
  | "publish"
  | "resumeSiteExclusions"
  | "safeRevoke"
  | "security"
  | "selectionRevision"
  | "snapshot"
  | "startupGuardFailure"
  | "startupGuardRefused"
  | "startupSecondaryStorageLoaded"
  | "stopOrder"
  | "traceConnection"
  | "withStateMutation"
  | "withdrawStop",
  "preferences" | "storage"
>;

// Capture the intent before withdrawing the previous stop. A later command
// can supersede this request while storage or exclusions are being restored.
function beginRouteRequest(
  controller: Pick<Context, "connectionIntentRevision" | "commandRevision" | "withdrawStop">,
): number {
  const intent = ++controller.connectionIntentRevision;
  controller.commandRevision += 1;
  controller.withdrawStop();
  return intent;
}

export async function connect(
  this: Context,
  locationId: string | null,
  observer = this.captureConnectionObserver(),
): Promise<CommandResult> {
  beginRouteRequest(this);
  await this.initialize(observer);
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  if (this.startupGuardFailure) return { ok: false, commandError: this.startupGuardFailure };
  if (
    this.activeSession?.id === this.authorizedSessionId &&
    !this.isProxyExpired(this.activeSession)
  ) {
    // A stop received since is newer, and a change of location would withdraw its order.
    if (this.stopOrder) return supersededCommand();
    return this.changeLocation(
      locationId ?? this.activeSession.locationId,
      observer,
      locationId === null,
    );
  }
  // Keep the mode confirmed in the popup throughout hydration. Only Auto may
  // replace its displayed recommendation with one from the refreshed catalog.
  const selection = this.dependencies.preferences?.selectLocation
    ? { automatic: locationId === null, save: false }
    : undefined;
  return this.connectInitialized(locationId, true, observer, selection);
}

function exclusionRecoveryFailure(
  controller: Context,
  requested: NonNullable<Context["locationChange"]>,
  intent: number,
  resumed: CommandResult | null,
): CommandResult | null {
  if (controller.locationChange === requested) controller.locationChange = null;
  if (resumed?.commandError) return resumed;
  // A command received since then may not have started its operation yet.
  if (intent !== controller.connectionIntentRevision) return supersededCommand();
  if (resumed && !resumed.ok && controller.exclusions.getState().error) return resumed;
  return null;
}

export async function changeLocation(
  this: Context,
  locationId: string,
  observer = this.captureConnectionObserver(),
  automaticSelection = false,
): Promise<CommandResult> {
  const intent = beginRouteRequest(this);
  await this.initialize(observer);
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  if (
    this.security.protectionRequested &&
    this.exclusions.getState().error &&
    !this.startupGuardFailure
  ) {
    // Neither session could be used before that change is finished. Where it cannot be,
    // the session in place ends, and its reconnection follows this choice.
    const requested = {
      operation: this.operationId,
      previous: this.activeSession,
      locationId,
      automatic: automaticSelection,
    };
    this.locationChange = requested;
    const resumed = await this.resumeSiteExclusions(true);
    const failure = exclusionRecoveryFailure(this, requested, intent, resumed);
    if (failure) return failure;
  }
  const previous = this.activeSession;
  const requestedMode = this.dependencies.preferences?.selectLocation
    ? automaticSelection
    : undefined;
  if (previous?.id !== this.authorizedSessionId || this.isProxyExpired(previous)) {
    if (this.startupGuardFailure) return { ok: false, commandError: this.startupGuardFailure };
    return this.connectInitialized(
      automaticSelection ? null : locationId,
      true,
      observer,
      requestedMode === undefined ? undefined : { automatic: requestedMode, save: true },
    );
  }
  return this.changeActiveLocation(previous, locationId, observer, {
    automaticSelection,
    requestedMode,
  });
}

export async function selectLocation(
  this: Context,
  locationId: string,
  observer = this.captureConnectionObserver(),
  automatic?: boolean,
): Promise<CommandResult> {
  this.connectionIntentRevision += 1;
  const owner = this.snapshot.profile?.userId;
  const request = this.accountAbort.signal;
  const trace = this.captureConnectionTrace(this.operationId, observer);
  const shown = this.snapshot.protected;
  await this.initialize(observer);
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  if (!this.snapshot.locations.some((location) => location.id === locationId)) {
    this.traceConnection(
      {
        event: "failure",
        source: "local",
        reason: "select_missing",
        error: "invalid_location",
        count: this.snapshot.locations.length,
        requestedPresent: false,
      },
      trace,
    );
    this.publish({ status: "error", error: "invalid_location" });
    return { ok: false, commandError: "invalid_location" };
  }
  const signal = this.accountAbort.signal;
  // Read before the lock: a repair which a setting or an event starts meanwhile forgets
  // that refusal until it ends, but restores nothing before this choice is stored.
  const refused = this.startupGuardRefused();
  // An exclusion, a setting or a renewal being applied hides the protection which stands:
  // what is chosen meanwhile changes the location of that session, like any choice made
  // under it. A change in progress which shows that protection only loses its target.
  const change = this.locationChange;
  const replacesTarget = shown && this.snapshot.protected && change?.operation === this.operationId;
  const requested = () => this.security.protectionRequested;
  if (requested() && this.activeSession && !replacesTarget) {
    // What is being applied ends first, a renewed session being authorized for instance.
    if (this.exclusionsApplying || !this.isRetainedSession(this.activeSession))
      await this.withStateMutation(() => undefined);
    assertNotAborted(signal);
    // Another location was asked for since: this older choice does not replace it.
    if (this.locationChange && this.locationChange !== change) return supersededCommand();
    if (requested() && this.isRetainedSession(this.activeSession))
      return this.changeLocation(locationId, observer, automatic ?? false);
  }
  await this.withStateMutation(async () => {
    assertNotAborted(signal);
    if (automatic !== undefined) {
      const preferences = this.dependencies.preferences;
      if (!preferences?.selectLocation) throw new LocalError("storage_unavailable");
      await preferences.selectLocation(automatic, async (save, restore) => {
        assertNotAborted(request);
        if (!owner || owner !== this.persisted.profile?.userId || !preferences.ready(owner))
          throw new LocalError("storage_unavailable");
        await this.commitLocationSelection(locationId, save, restore);
      });
    } else {
      await this.persistLocationTarget(locationId, signal);
    }
    assertNotAborted(signal);
    if ((refused || this.startupGuardRefused()) && !this.activeSession) {
      // The session which a refused restoration keeps for its repair leads elsewhere: that
      // repair connects to this choice instead of restoring it over the choice.
      const kept = (await boundedRead(this.dependencies.storage.readTransient())).proxySession;
      if (kept && kept.locationId !== locationId) {
        await this.clearTransientCredentials();
        void this.safeRevoke(kept.id);
      }
      assertNotAborted(signal);
    }
    // A pending connection attempt must not commit another target over this choice. An
    // older change of location, interrupted, is no longer where the user wants to go.
    this.selectionRevision += 1;
    this.locationChange = null;
    this.publish({
      status: this.activeSession ? "connected" : "disconnected",
      selectedLocationId: locationId,
      error: null,
    });
  });
  return { ok: true };
}
