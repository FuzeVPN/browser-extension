// SPDX-License-Identifier: MPL-2.0

import { EMPTY_SNAPSHOT, type AppErrorCode } from "../../shared/state";
import { EMPTY_PERSISTED_STATE } from "../../storage/storage";
import { withSuspensionCause } from "../../shared/security";
import { SafetyError } from "../network-safety";
import { StorageRefusedError, mapError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "accountRefusalPending"
  | "accountRemovalCause"
  | "activeSession"
  | "assertCurrent"
  | "beforeStartupRepair"
  | "beginDiagnosticAccountChange"
  | "blockSafety"
  | "cancelAccountRefreshes"
  | "clearInvalidAccount"
  | "credentialsAllowed"
  | "emit"
  | "forgetInvalidAccount"
  | "forgetServerDelay"
  | "initialization"
  | "inspectSafety"
  | "localStops"
  | "logoutInProgress"
  | "persisted"
  | "refusalCleanup"
  | "releaseProtection"
  | "requiresBlockingGuard"
  | "retiredSessions"
  | "security"
  | "snapshot"
  | "startOperation"
  | "startupGuardFailure"
  | "startupInProgress"
  | "startupSecondaryStorageLoaded"
  | "startupStopRequests"
  | "stopCarriedOut"
  | "withStateMutation"
  | "writeSecurity",
  "alarms" | "proxy" | "storage"
>;

export function forgetInvalidAccount(this: Context, error: AppErrorCode | null): void {
  this.cancelAccountRefreshes();
  this.forgetServerDelay();
  this.credentialsAllowed = false;
  this.activeSession = null;
  this.retiredSessions = [];
  this.persisted = { ...EMPTY_PERSISTED_STATE };
  // From this instant the account is no longer the one of this profile. Its removal
  // below takes several steps: a command which is answered meanwhile, one which this
  // removal superseded for instance, must already find the account gone.
  this.snapshot = { ...EMPTY_SNAPSHOT, error };
  this.emit();
}

export async function clearInvalidAccount(
  this: Context,
  error: AppErrorCode | null,
  source: "startup" | "runtime" = "runtime",
): Promise<void> {
  if (source === "runtime") {
    // A stale account read after logout finds no credential locally. It is
    // not a server refusal and must not replace the logout or its outcome.
    if (!this.persisted.auth && this.snapshot.logoutOutcome) return;
    // A real refusal during a VPN stop still removes that account, but only
    // after the stop has recorded the user's intent, and never a later login.
    const signal = this.accountAbort.signal;
    // Nor in the middle of a start-up: this removal forgets the marker of the temporary
    // guard, which that start-up would then take for the guard of a requested connection.
    while (this.localStops.size || this.startupInProgress)
      await Promise.all([...this.localStops, this.initialization?.catch(() => undefined)]);
    if (signal.aborted) return;
  }
  this.beginDiagnosticAccountChange();
  const operation = this.startOperation();
  this.forgetInvalidAccount(error);
  let failure: unknown = null;
  const remove = async () => {
    this.assertCurrent(operation.id);
    try {
      if (this.security.protectionRequested) {
        // Automatic account expiry is not an explicit request to stop protection.
        try {
          await this.blockSafety(this.security.killSwitchEnabled);
          this.assertCurrent(operation.id);
          if (!this.requiresBlockingGuard()) await this.dependencies.proxy.clear();
        } catch (caught) {
          // Its cause may end long before anyone signs in: why the account left is kept.
          this.assertCurrent(operation.id);
          failure = caught;
        }
        this.security = withSuspensionCause(
          {
            ...this.security,
            nextRetryAt: null,
            retrySuspended: true,
            capacityBlockedLocationId: null,
          },
          // A worker which finds the account already gone keeps the reason it left.
          error ?? this.security.suspensionCause,
        );
        delete this.security.heldSince;
        await this.writeSecurity();
      } else failure = await this.releaseProtection(operation.id);
    } catch (caught) {
      failure ??= caught;
    }
    const results = await Promise.allSettled([
      this.dependencies.storage.clearPersisted(),
      this.dependencies.storage.clearTransient(),
      this.dependencies.alarms.clearAll(),
    ]);
    for (const result of results)
      if (result.status === "rejected")
        failure ??=
          result.reason instanceof StorageRefusedError
            ? result.reason
            : new SafetyError("traffic_guard_failed");
    this.assertCurrent(operation.id);
    await this.inspectSafety();
    // A failed startup release must remain retryable even without a valid
    // account. Never turn its temporary guard into a connection request.
    if (failure && source === "startup" && !this.security.protectionRequested)
      this.startupGuardFailure = mapError(failure);
    else if (!failure && !this.security.protectionRequested) this.stopCarriedOut();
    this.snapshot = {
      ...EMPTY_SNAPSHOT,
      // The account is gone from this worker, whatever storage still holds of it: the
      // next one removes it again. Signing in is what is asked for meanwhile. A browser
      // which stays blocked keeps saying why the account left.
      error:
        failure && !(failure instanceof StorageRefusedError)
          ? mapError(failure)
          : (error ?? this.accountRemovalCause()),
    };
    this.emit();
  };
  await (source === "runtime" ? this.beforeStartupRepair(remove) : this.withStateMutation(remove));
}

/** Why an account which an earlier start-up already removed left the browser blocked. */
export function accountRemovalCause(this: Context): AppErrorCode | null {
  const { protectionRequested, suspensionCause: cause } = this.security;
  const removed = cause === "unauthorized" || cause === "api_token_expired";
  return protectionRequested && removed ? cause : null;
}

export async function accountRefused(this: Context, handle: string): Promise<void> {
  // Let startup migrate the cleanup ledger before it clears any credentials.
  if (this.startupInProgress) await this.initialization;
  if (
    this.persisted.auth?.accessToken !== handle ||
    !this.accountRefusalPending() ||
    !this.startupSecondaryStorageLoaded ||
    this.startupStopRequests > 0 ||
    this.logoutInProgress
  )
    return;
  const cleanup = {
    handle,
    done: this.clearInvalidAccount("unauthorized").catch(() => undefined),
  };
  this.refusalCleanup = cleanup;
  await cleanup.done;
  if (this.refusalCleanup === cleanup) this.refusalCleanup = undefined;
}
