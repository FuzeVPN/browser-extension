// SPDX-License-Identifier: MPL-2.0

import type { AdBlockingChange } from "../../api/types";
import type { CommandResult } from "../../shared/messages";
import {
  assertNotAborted,
  LocalError,
  isCapacityErrorCode,
  isUnauthorized,
  failedCommand,
  supersededCommand,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "accountGeneration"
  | "adBlockingLevelRank"
  | "adBlockingRequest"
  | "adBlockingRequests"
  | "adBlockingUserId"
  | "assertCurrent"
  | "captureConnectionObserver"
  | "captureConnectionTrace"
  | "connectionErrorToKeep"
  | "deviceQuotaError"
  | "handleOperationError"
  | "hydrateAccount"
  | "initialize"
  | "isCurrent"
  | "loadLocations"
  | "monotonicNow"
  | "operationId"
  | "pendingProfile"
  | "persisted"
  | "publish"
  | "requireToken"
  | "requireUserId"
  | "snapshot"
  | "startupSecondaryStorageLoaded",
  "api"
>;

export async function resendVerification(this: Context): Promise<CommandResult> {
  const generation = this.accountGeneration;
  await this.initialize();
  if (generation !== this.accountGeneration) return supersededCommand();
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  const operation = { id: this.operationId, signal: this.accountAbort.signal };
  try {
    await this.dependencies.api.resendVerification(this.requireToken(), operation.signal);
    if (generation !== this.accountGeneration) return supersededCommand();
    this.assertCurrent(operation.id);
    assertNotAborted(operation.signal);
    this.publish({
      status: this.snapshot.status,
      error: this.connectionErrorToKeep(),
      retryAfterSeconds: null,
    });
    return { ok: true };
  } catch (error) {
    if (!this.isCurrent(operation.id) || operation.signal.aborted) return supersededCommand();
    await this.handleOperationError(error, this.snapshot.protected);
    return failedCommand(error);
  }
}

export async function refreshAccount(this: Context): Promise<CommandResult> {
  const observer = this.captureConnectionObserver();
  const trace = this.captureConnectionTrace(this.operationId, observer);
  await this.initialize(observer);
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  const pending = this.pendingProfile;
  if (pending && !this.persisted.profile) {
    const remaining = pending.retryAt - this.monotonicNow();
    if (remaining > 0)
      return {
        ok: false,
        commandError: pending.reason,
        commandRetryAfterSeconds: Math.ceil(remaining / 1_000),
      };
  }
  const operation = { id: this.operationId, signal: this.accountAbort.signal };
  try {
    if (!(await this.hydrateAccount(operation.signal, trace))) return supersededCommand();
    this.assertCurrent(operation.id);
    const kept = this.connectionErrorToKeep();
    this.publish({
      status: this.snapshot.status,
      protected: this.snapshot.protected,
      error:
        this.deviceQuotaError ??
        (isCapacityErrorCode(this.snapshot.error) ? this.snapshot.error : kept),
    });
    return { ok: true };
  } catch (error) {
    if (!this.isCurrent(operation.id)) return supersededCommand();
    await this.handleOperationError(error, this.snapshot.protected, "read");
    return failedCommand(error);
  }
}

/** Refresh only the selectable catalog, without disturbing a connection error or intent. */
export async function refreshLocations(this: Context): Promise<CommandResult> {
  const observer = this.captureConnectionObserver();
  const trace = this.captureConnectionTrace(this.operationId, observer);
  await this.initialize(observer);
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  const signal = this.accountAbort.signal;
  try {
    await this.loadLocations(false, undefined, trace);
    assertNotAborted(signal);
    return { ok: true };
  } catch (error) {
    if (signal.aborted) return supersededCommand();
    if (isUnauthorized(error)) await this.handleOperationError(error, this.snapshot.protected);
    // Catalog failures have their own UI state and do not change VPN protection.
    return failedCommand(error);
  }
}

/** Reads the choice of the account for the ad blocker. */
export function refreshAdBlocking(this: Context): Promise<CommandResult> {
  return this.adBlockingRequest(null);
}

/**
 * Records the switch or the level of the ad blocker: the service applies it to all the
 * devices of the account. The service takes both together, so the other one is read just
 * before, as another device may have changed it since it was shown here. The arrow keys
 * pass through every level: those which a newer one follows are left out.
 */
export function setAdBlocking(this: Context, change: AdBlockingChange): Promise<CommandResult> {
  if (!("level" in change)) return this.adBlockingRequest(change);
  const rank = ++this.adBlockingLevelRank;
  return this.adBlockingRequest(change, () => rank !== this.adBlockingLevelRank);
}

/**
 * A read or a change of the ad blocker, which publishes the state the service answers.
 * They are sent in the order they were asked: a read which overtook a change would
 * show the choice it replaced.
 */
export async function adBlockingRequest(
  this: Context,
  change: AdBlockingChange | null,
  replaced = () => false,
): Promise<CommandResult> {
  const generation = this.accountGeneration;
  await this.initialize();
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  const signal = this.accountAbort.signal;
  const run = async (): Promise<CommandResult> => {
    try {
      if (generation !== this.accountGeneration || replaced()) return supersededCommand();
      assertNotAborted(signal);
      const userId = this.requireUserId();
      const { api } = this.dependencies;
      let choice = await api.getAdBlocking(this.requireToken(), signal);
      assertNotAborted(signal);
      if (generation !== this.accountGeneration) return supersededCommand();
      if (change) {
        if (replaced()) return supersededCommand();
        const { enabled, level } = { ...choice, ...change };
        choice = await api.setAdBlocking(this.requireToken(), { enabled, level }, signal);
        assertNotAborted(signal);
        if (generation !== this.accountGeneration) return supersededCommand();
      }
      this.adBlockingUserId = userId;
      this.publish({
        adBlocking: {
          enabled: choice.enabled,
          level: choice.level,
          available: choice.available,
        },
      });
      return { ok: true };
    } catch (error) {
      if (signal.aborted || generation !== this.accountGeneration) return supersededCommand();
      // As for the catalogue: only a refused credential concerns the account. Any
      // other failure is the caller's to show, and changes nothing of the connection.
      if (isUnauthorized(error)) await this.handleOperationError(error, this.snapshot.protected);
      return failedCommand(error);
    }
  };
  const result = this.adBlockingRequests.then(run, run);
  this.adBlockingRequests = result.catch(() => undefined);
  return result;
}
