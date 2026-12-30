// SPDX-License-Identifier: MPL-2.0

import type { DeviceList } from "../../api/types";
import type { PersistedState } from "../../storage/storage";
import { boundedRead, diskRead, withReadDeadline } from "../../shared/read-deadline";
import { browserDeviceName, detectBrowserEnvironment } from "../../shared/browser-environment";
import { assertNotAborted, LocalError } from "./support";
import type { Scope } from "./context";
import type { AppErrorCode } from "../../shared/state";

type Context = Scope<
  | "clearDeletedDevice"
  | "deviceDatabaseOpened"
  | "deviceListRevision"
  | "deviceSlotAvailable"
  | "findBrowserDevice"
  | "isCurrent"
  | "operationId"
  | "persisted"
  | "publish"
  | "snapshot"
  | "withStateMutation",
  "api" | "identity" | "storage"
>;

/**
 * Awaited before the first use of the device in a worker, never under the state lock. A
 * database which does not open is reported by the read which follows.
 */
export async function deviceDatabaseOpened(this: Context, within?: number): Promise<boolean> {
  const { identity } = this.dependencies;
  const open = identity.opened?.bind(identity);
  if (!open) return true;
  const answer = within ? withReadDeadline(within, (wait) => wait(open())) : diskRead(open);
  return answer.then(
    () => true,
    () => false,
  );
}

/** Under stateMutation. Only a failed local cleanup needs a durable retry. */
export async function clearDeletedDevice(
  this: Context,
  userId: string,
  deviceId: string,
): Promise<boolean> {
  const retry = this.persisted.pendingDeviceCleanup === deviceId;
  // A concurrent refresh will wait on this mutation instead of reusing the old id.
  const marked = { ...this.persisted, pendingDeviceCleanup: deviceId };
  if (this.persisted.profile?.userId === userId) this.persisted = marked;
  try {
    if ((await this.dependencies.identity.getDeviceId(userId)) === deviceId)
      await this.dependencies.identity.clear(userId);
  } catch {
    if (this.persisted === marked)
      await this.dependencies.storage.writePersisted(marked).catch(() => undefined);
    return false;
  }
  if (this.persisted === marked) {
    const persisted: PersistedState = { ...marked };
    delete persisted.pendingDeviceCleanup;
    if (retry) {
      try {
        await this.dependencies.storage.writePersisted(persisted);
      } catch {
        return false;
      }
    }
    // Logout may already have removed this account while the write was pending.
    if (this.persisted === marked) this.persisted = persisted;
  }
  return true;
}

// The account is already stored. A cold IndexedDB open can outlast the read
// deadline, so leave the current device unmarked until the next refresh.
// Enrollment and deletion still require their own successful identity read.
export function deviceIdForDisplay(this: Context, userId: string): Promise<string | null> {
  return boundedRead(this.dependencies.identity.getDeviceId(userId)).catch(() => null);
}

export async function findBrowserDevice(
  this: Context,
  userId: string,
  token: string,
  signal?: AbortSignal,
  devices?: DeviceList,
): Promise<string | null> {
  if (this.persisted.pendingDeviceCleanup) {
    await this.withStateMutation(async () => {
      if (signal) assertNotAborted(signal);
      if (this.persisted.profile?.userId !== userId)
        throw new DOMException("Device cleanup superseded", "AbortError");
      const removed = this.persisted.pendingDeviceCleanup;
      if (removed && !(await this.clearDeletedDevice(userId, removed)))
        throw new LocalError("storage_unavailable");
    });
  }
  await this.deviceDatabaseOpened();
  const existing = await this.dependencies.identity.getDeviceId(userId);
  if (signal) assertNotAborted(signal);
  if (existing) return existing;
  const legacy = await this.dependencies.identity.getLegacyDeviceId();
  if (signal) assertNotAborted(signal);
  if (!legacy) return null;
  const listing = devices ?? (await this.dependencies.api.getDevices(token, signal));
  if (signal) assertNotAborted(signal);
  // A row left out because it cannot be displayed still names a device of this account.
  if (
    !listing.devices.some((device) => device.deviceId === legacy) &&
    !listing.omittedDeviceIds?.includes(legacy)
  )
    return null;
  await this.withStateMutation(async () => {
    if (signal) assertNotAborted(signal);
    await this.dependencies.identity.migrateLegacy(userId, legacy);
    if (signal) assertNotAborted(signal);
  });
  return this.dependencies.identity.getDeviceId(userId);
}

export async function ensureBrowserDevice(
  this: Context,
  userId: string,
  token: string,
  signal?: AbortSignal,
): Promise<string> {
  const existing = await this.findBrowserDevice(userId, token, signal);
  if (signal) assertNotAborted(signal);
  if (existing) return existing;
  const publicKey = await this.dependencies.identity.getPublicKeySpkiBase64(userId);
  if (signal) assertNotAborted(signal);
  const name = browserDeviceName(await detectBrowserEnvironment());
  if (signal) assertNotAborted(signal);
  const enrolled = await this.dependencies.api.enrollBrowserDevice(token, name, publicKey, signal);
  await this.withStateMutation(async () => {
    if (signal) assertNotAborted(signal);
    if (this.persisted.profile?.userId !== userId)
      throw new DOMException("Device enrollment superseded", "AbortError");
    await this.dependencies.identity.setDeviceId(userId, enrolled.deviceId, publicKey);
    if (signal) assertNotAborted(signal);
    // A list started before enrollment no longer reflects the occupied quota.
    // An existing row may already have the server's full metadata and profiles.
    ++this.deviceListRevision;
    const { devices, deviceLimit } = this.snapshot;
    this.publish({
      currentDeviceId: enrolled.deviceId,
      ...(deviceLimit !== null && !devices.some((device) => device.deviceId === enrolled.deviceId)
        ? { devices: [...devices, { ...enrolled, profiles: [] }] }
        : {}),
    });
  });
  return enrolled.deviceId;
}

export async function allowExplicitDeviceRecovery(this: Context): Promise<boolean> {
  const userId = this.persisted.profile?.userId;
  if (!userId) return true;
  const id = this.operationId;
  await this.deviceDatabaseOpened();
  return this.withStateMutation(async () => {
    if (!this.isCurrent(id) || this.persisted.profile?.userId !== userId) return false;
    const deviceId = await this.dependencies.identity.getDeviceId(userId);
    if (!this.isCurrent(id)) return false;
    await this.dependencies.identity.allowRecoveryRetry(userId, deviceId);
    return this.isCurrent(id);
  });
}

export function publishDeviceList(
  this: Context,
  result: DeviceList,
  error: AppErrorCode | null,
  currentDeviceId = this.snapshot.currentDeviceId,
): void {
  const incomplete = Boolean(result.omittedDeviceIds?.length);
  this.deviceSlotAvailable = !incomplete && result.devices.length < result.limit;
  this.publish({
    devices: result.devices,
    deviceLimit: result.limit,
    deviceListIncomplete: incomplete,
    currentDeviceId,
    error,
  });
}
