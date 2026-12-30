// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../api/client";
import type { CommandResult } from "../../shared/messages";
import type { ConnectionRecorder } from "./contracts";
import {
  LocalError,
  isUnauthorized,
  failedCommand,
  supersededCommand,
  isDeviceQuota,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "accountGeneration"
  | "activeSession"
  | "assertCurrent"
  | "captureConnectionObserver"
  | "clearDeletedDevice"
  | "commitDeviceRemoval"
  | "connectInitialized"
  | "connectionErrorToKeep"
  | "connectionIntentRevision"
  | "deviceDeletionCommands"
  | "deviceDeletions"
  | "deviceListRevision"
  | "deviceQuotaError"
  | "deviceQuotaRecovery"
  | "deviceSessionRevision"
  | "disconnect"
  | "findBrowserDevice"
  | "finishDeviceRemoval"
  | "handleOperationError"
  | "initialize"
  | "isCurrent"
  | "operationId"
  | "performDeleteDevice"
  | "persisted"
  | "publish"
  | "publishDeviceList"
  | "requireToken"
  | "requireUserId"
  | "security"
  | "siblingQuotaRecovery"
  | "snapshot"
  | "standingFailure"
  | "startOperation"
  | "startupSecondaryStorageLoaded"
  | "stopOvertaken"
  | "waitingForDeviceSlot"
  | "withStateMutation",
  "api" | "identity"
>;

/** A newer operation owns the displayed error, but cannot undo an account refusal. */
function shouldHandleDeviceError(ownsStatus: boolean, error: unknown): boolean {
  return ownsStatus || isUnauthorized(error);
}

export async function refreshDevices(this: Context): Promise<CommandResult> {
  const generation = this.accountGeneration;
  await this.initialize();
  if (generation !== this.accountGeneration) return supersededCommand();
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  const operation = { id: this.operationId, signal: this.accountAbort.signal };
  const revision = ++this.deviceListRevision;
  const intent = this.connectionIntentRevision;
  // Renewing the same connection does not replace the account's device list.
  const ownsRead = () =>
    !operation.signal.aborted &&
    generation === this.accountGeneration &&
    intent === this.connectionIntentRevision &&
    revision === this.deviceListRevision;
  try {
    const token = this.requireToken();
    const userId = this.requireUserId();
    const result = await this.dependencies.api.getDevices(token, operation.signal);
    if (!ownsRead()) return supersededCommand();
    const currentDeviceId = await this.findBrowserDevice(userId, token, operation.signal, result);
    if (!ownsRead()) return supersededCommand();
    const kept = this.isCurrent(operation.id) ? this.connectionErrorToKeep() : this.snapshot.error;
    this.publishDeviceList(
      result,
      this.deviceQuotaError ?? (isDeviceQuota(this.snapshot.error) ? this.snapshot.error : kept),
      currentDeviceId,
    );
    return { ok: true };
  } catch (error) {
    if (!ownsRead()) return supersededCommand();
    if (shouldHandleDeviceError(this.isCurrent(operation.id), error))
      await this.handleOperationError(error, this.snapshot.protected, "read");
    return failedCommand(error);
  }
}

export async function deleteDevice(
  this: Context,
  deviceId: string,
  observer = this.captureConnectionObserver(),
): Promise<CommandResult> {
  const generation = this.accountGeneration;
  await this.initialize(observer);
  if (generation !== this.accountGeneration) return supersededCommand();
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  let key: string;
  try {
    key = JSON.stringify([this.requireUserId(), this.accountGeneration, deviceId]);
  } catch (error) {
    // Like every command, an account without a profile is a result, not a rejection.
    // Nothing else changes: this command neither clears that account nor replaces
    // what a logout in progress is publishing.
    return failedCommand(error);
  }
  const pending = this.deviceDeletionCommands.get(key);
  if (pending) return pending;
  const command = this.performDeleteDevice(deviceId, observer);
  this.deviceDeletionCommands.set(key, command);
  try {
    return await command;
  } finally {
    if (this.deviceDeletionCommands.get(key) === command) this.deviceDeletionCommands.delete(key);
  }
}

export function waitingForDeviceSlot(this: Context): boolean {
  return (
    this.security.protectionRequested &&
    (this.deviceQuotaError !== null ||
      isDeviceQuota(this.snapshot.error) ||
      isDeviceQuota(this.standingFailure()))
  );
}

/** A deletion only belongs to the account and credential that initiated it. */
function deletionAccount(context: Context) {
  const accountSignal = context.accountAbort.signal;
  const accountGeneration = context.accountGeneration;
  let token: string;
  let userId: string;
  try {
    token = context.requireToken();
    userId = context.requireUserId();
  } catch (error) {
    return failedCommand(error);
  }
  const ownsAccount = () =>
    !accountSignal.aborted &&
    context.accountGeneration === accountGeneration &&
    context.persisted.profile?.userId === userId &&
    context.persisted.auth?.accessToken === token;
  return { accountSignal, accountGeneration, token, userId, ownsAccount };
}

/** Reserve the current device synchronously, before disconnecting. */
function reserveDeviceDeletion(
  context: Context,
  userId: string,
  deletingCurrent: boolean,
): { pending: Promise<void> } | { release?: () => void } {
  if (!deletingCurrent) return {};
  const pending = context.deviceDeletions.get(userId);
  if (pending) return { pending };
  let finishDeletion!: () => void;
  const deletion = new Promise<void>((resolve) => {
    finishDeletion = resolve;
  });
  context.deviceDeletions.set(userId, deletion);
  return {
    release() {
      if (context.deviceDeletions.get(userId) === deletion) context.deviceDeletions.delete(userId);
      finishDeletion();
    },
  };
}

/** An idempotent 404 confirms the absence like 204 and keeps its slot credit. */
function confirmsDeviceAbsence(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === "not_found";
}

export async function performDeleteDevice(
  this: Context,
  deviceId: string,
  observer: ConnectionRecorder,
): Promise<CommandResult> {
  const account = deletionAccount(this);
  if ("ok" in account) return account;
  const { accountSignal, accountGeneration, token, userId, ownsAccount } = account;
  const connected = this.activeSession !== null;
  const deviceSessionRevision = this.deviceSessionRevision;
  let intentRevision = this.connectionIntentRevision;
  const resumeAfterQuota = this.waitingForDeviceSlot();
  const cleanupOnly = this.persisted.pendingDeviceCleanup === deviceId;
  const ownsLookup = () => ownsAccount() && this.connectionIntentRevision === intentRevision;
  let currentDeviceId: string | null;
  try {
    currentDeviceId = await this.findBrowserDevice(userId, token, accountSignal);
  } catch (error) {
    if (!ownsLookup()) return supersededCommand();
    await this.handleOperationError(error, this.snapshot.protected);
    return failedCommand(error);
  }
  if (!ownsLookup()) return supersededCommand();
  if (cleanupOnly) {
    this.publish({ currentDeviceId, error: this.connectionErrorToKeep() });
    return { ok: true };
  }
  const deletingCurrent = currentDeviceId === deviceId;
  const reservation = reserveDeviceDeletion(this, userId, deletingCurrent);
  if ("pending" in reservation) {
    await reservation.pending;
    return supersededCommand();
  }
  try {
    if (deletingCurrent) {
      // An automatic renewal during the lookup above does not replace this command.
      const initialId = this.operationId;
      const disconnected = await this.disconnect();
      if (!disconnected.ok) return disconnected;
      if (await this.stopOvertaken(initialId, intentRevision)) return supersededCommand();
      if (!ownsAccount()) return supersededCommand();
      intentRevision = this.connectionIntentRevision;
    }
    const operation = { id: this.operationId, signal: accountSignal };
    // Automatic session renewals and a sibling deletion's pending recovery
    // advance the operation id without replacing this account or intent.
    const renewed = () =>
      connected &&
      !deletingCurrent &&
      !this.isCurrent(operation.id) &&
      this.deviceSessionRevision === deviceSessionRevision;
    const ownsDeletion = () =>
      this.connectionIntentRevision === intentRevision &&
      ownsAccount() &&
      (this.isCurrent(operation.id) ||
        renewed() ||
        (resumeAfterQuota && !this.activeSession && this.security.protectionRequested));
    ++this.deviceListRevision;
    try {
      await this.dependencies.api.deleteDevice(token, deviceId, operation.signal);
    } catch (error) {
      if (!confirmsDeviceAbsence(error)) {
        // A remote-device failure waits for quota recovery unless the account
        // was rejected. Check again after each sibling in this same async frame.
        const recoveryToWaitFor = () =>
          deletingCurrent || isUnauthorized(error)
            ? null
            : this.siblingQuotaRecovery(intentRevision, accountGeneration);
        let sibling: Promise<CommandResult> | null;
        while ((sibling = recoveryToWaitFor()) !== null) await sibling;
        if (!ownsDeletion()) return supersededCommand();
        if (shouldHandleDeviceError(!renewed(), error))
          await this.handleOperationError(error, this.snapshot.protected);
        return failedCommand(error);
      }
    }
    const cleaned = await this.commitDeviceRemoval(userId, deviceId, deletingCurrent, ownsAccount);
    if (!ownsDeletion()) return supersededCommand();
    if (!cleaned) {
      this.publish({ error: "storage_unavailable" });
      return failedCommand(new LocalError("storage_unavailable"));
    }

    // Keep the reservation until the list and any quota recovery have both settled.
    return await this.finishDeviceRemoval({
      token,
      operation,
      ownsDeletion,
      renewed,
      intentRevision,
      accountGeneration,
      recoverQuota: resumeAfterQuota && !deletingCurrent,
      observer,
    });
  } finally {
    reservation.release?.();
  }
}

export function commitDeviceRemoval(
  this: Context,
  userId: string,
  deviceId: string,
  deletingCurrent: boolean,
  ownsAccount: () => boolean,
): Promise<boolean> {
  return this.withStateMutation(async () => {
    if (ownsAccount()) {
      // A confirmed removal survives failure of either local cleanup or list refresh.
      ++this.deviceListRevision;
      this.publish({
        devices: this.snapshot.devices.filter((device) => device.deviceId !== deviceId),
        currentDeviceId:
          deletingCurrent && this.snapshot.currentDeviceId === deviceId
            ? null
            : this.snapshot.currentDeviceId,
      });
    }
    // A newer connection intent cannot undo an already confirmed deletion.
    return !deletingCurrent || this.clearDeletedDevice(userId, deviceId);
  });
}

export async function finishDeviceRemoval(
  this: Context,
  {
    token,
    operation,
    ownsDeletion,
    renewed,
    intentRevision,
    accountGeneration,
    recoverQuota,
    observer,
  }: {
    token: string;
    operation: { id: number; signal: AbortSignal };
    ownsDeletion: () => boolean;
    renewed: () => boolean;
    intentRevision: number;
    accountGeneration: number;
    recoverQuota: boolean;
    observer: ConnectionRecorder;
  },
): Promise<CommandResult> {
  const revision = ++this.deviceListRevision;
  let presentationError: unknown = null;
  try {
    const result = await this.dependencies.api.getDevices(token, operation.signal);
    if (!ownsDeletion()) return supersededCommand();
    // Enrollment by a sibling can already have replaced the local marker.
    if (revision === this.deviceListRevision)
      this.publishDeviceList(result, this.isCurrent(operation.id) ? null : this.snapshot.error);
  } catch (error) {
    if (!ownsDeletion()) return supersededCommand();
    if (isUnauthorized(error)) {
      await this.handleOperationError(error, this.snapshot.protected);
      return failedCommand(error);
    }
    presentationError = error;
  }
  // The DELETE business action is confirmed. A presentation-only GET (or
  // its replacement by Refresh) cannot cancel using the freed device slot.
  if (ownsDeletion() && recoverQuota && this.security.protectionRequested) {
    // Every confirmed DELETE owns one newly freed slot. Serialize their
    // recoveries; a failed quota retry cannot invalidate another deletion.
    let sibling: Promise<CommandResult> | null;
    while ((sibling = this.siblingQuotaRecovery(intentRevision, accountGeneration)) !== null)
      await sibling;
    if (!ownsDeletion() || this.activeSession) return supersededCommand();
    const recovery = {
      intentRevision,
      accountGeneration,
      promise: this.connectInitialized(this.security.selectedLocationId, false, observer),
    };
    this.deviceQuotaRecovery = recovery;
    try {
      return await recovery.promise;
    } finally {
      if (this.deviceQuotaRecovery === recovery) this.deviceQuotaRecovery = null;
    }
  }
  if (presentationError && revision === this.deviceListRevision) {
    if (!renewed()) await this.handleOperationError(presentationError, this.snapshot.protected);
    return failedCommand(presentationError);
  }
  return { ok: true };
}

/**
 * The pending quota recovery of a sibling deletion within this intent and account.
 * Callers loop on it in their own frame: an async wait would yield between finding
 * none and their next step, letting a sibling start a concurrent recovery.
 */
export function siblingQuotaRecovery(
  this: Context,
  intentRevision: number,
  accountGeneration: number,
): Promise<CommandResult> | null {
  const recovery = this.deviceQuotaRecovery;
  return recovery?.intentRevision === intentRevision &&
    recovery.accountGeneration === accountGeneration
    ? recovery.promise
    : null;
}

/**
 * After the stop which a command on this device made: whether a newer command took over.
 * A start-up which was refused is made again by that stop, and by the settings which it
 * gives back. It ends here, and its operations are no command.
 */
export async function stopOvertaken(
  this: Context,
  operationId: number,
  intent: number,
): Promise<boolean> {
  if (this.isCurrent(operationId + 1)) return false;
  await this.initialize();
  return this.connectionIntentRevision !== intent + 1 || this.security.protectionRequested;
}

export async function resetDeviceIdentity(this: Context): Promise<CommandResult> {
  const generation = this.accountGeneration;
  await this.initialize();
  if (generation !== this.accountGeneration) return supersededCommand();
  if (!this.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  let userId: string;
  try {
    userId = this.requireUserId();
  } catch (error) {
    return failedCommand(error);
  }
  const initialId = this.operationId;
  const intent = this.connectionIntentRevision;
  const disconnected = await this.disconnect();
  if (!disconnected.ok) return disconnected;
  if (
    (await this.stopOvertaken(initialId, intent)) ||
    generation !== this.accountGeneration ||
    // A sign-out received during that stop has just begun, and is not to be superseded.
    this.persisted.profile?.userId !== userId
  )
    return supersededCommand();
  const operation = this.startOperation();
  await this.withStateMutation(async () => {
    this.assertCurrent(operation.id);
    await this.dependencies.identity.clear(userId);
    this.assertCurrent(operation.id);
    // A device-list refresh may have read the old identity while this reset was pending.
    ++this.deviceListRevision;
    this.publish({ currentDeviceId: null, error: null });
  });
  return { ok: true };
}
