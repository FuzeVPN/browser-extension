// SPDX-License-Identifier: MPL-2.0

import type { StopOrder } from "../../storage/security-storage";
import { boundedRead } from "../../shared/read-deadline";
import { fromStorage, twice } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "commandRevision"
  | "failureRecords"
  | "latestStop"
  | "localStops"
  | "logoutInProgress"
  | "outcomePending"
  | "persisted"
  | "readStopOrder"
  | "setStopOrder"
  | "startupInProgress"
  | "startupSecondaryStorageLoaded"
  | "startupStopRequests"
  | "stopOrder"
  | "stopOrderRead"
  | "stopOrderStored"
  | "stopOrderWrites"
  | "storedStopOrder",
  "securityStorage"
>;

/** Recorded at once, and never waited for: what stops the VPN goes on meanwhile. */
export function orderStop(this: Context, order: StopOrder): void {
  // Closing the account includes stopping the VPN.
  this.setStopOrder(this.stopOrder === "logout" ? "logout" : order);
}

/**
 * A connection is asked for. None can be made without an account, nor with the one being
 * closed: that closure goes on whatever is asked for meanwhile, and its order stands. So
 * does the one which an earlier worker left, until this start-up has carried it out.
 */
export function withdrawStop(this: Context): void {
  const restoring = this.startupInProgress || !this.startupSecondaryStorageLoaded;
  if (this.stopOrder === "logout" && (!this.persisted.auth || this.logoutInProgress || restoring))
    return;
  if (this.stopOrder !== null) this.setStopOrder(null);
  // It runs until the connection starts, but a stop asked for next has to follow both.
  if (!this.logoutInProgress) this.latestStop = undefined;
}

export function setStopOrder(this: Context, order: StopOrder | null): void {
  this.stopOrder = order;
  void this.stopOrderStored().catch(() => undefined);
}

/** Resolves once storage holds the order as it now stands. */
export async function stopOrderStored(this: Context): Promise<void> {
  const write = this.stopOrderWrites.then(async () => {
    // Written first, any other order would erase a closure which was not read yet.
    if (!this.stopOrderRead && this.stopOrder !== "logout")
      await twice(() => boundedRead(this.readStopOrder()));
    // The latest one, whichever asked for this write: an older one never follows it.
    const order = this.stopOrder ?? null;
    if (order === this.storedStopOrder) return;
    this.stopOrderRead = true;
    this.storedStopOrder = undefined;
    await twice(async () => this.dependencies.securityStorage.writeStopOrder?.(order));
    this.storedStopOrder = order;
  });
  this.stopOrderWrites = write.catch(() => undefined);
  await fromStorage(write);
}

/** After its last write: nothing awaits this one, which a next connection would. */
export function stopCarriedOut(this: Context): void {
  // A closure ends with the account it removes, not with the VPN.
  if (this.stopOrder === "disconnect" || !this.persisted.auth) this.setStopOrder(null);
}

/**
 * What this worker was asked for is more recent, except for a closure still to be made:
 * neither a disconnection nor a connection takes its place.
 */
export async function readStopOrder(this: Context): Promise<void> {
  const stored = (await this.dependencies.securityStorage.readStopOrder?.()) ?? null;
  // The start-up and the first write both read it: this worker may have written since.
  if (this.stopOrderRead) return;
  this.stopOrderRead = true;
  this.storedStopOrder = stored;
  if (this.stopOrder === undefined || stored === "logout") this.stopOrder = stored;
}

/** The stop which a restoration has to carry out, no command waiting for it to do so. */
export function unfinishedStop(this: Context): StopOrder | null {
  if (this.stopOrder === "logout") return this.logoutInProgress ? null : "logout";
  return this.startupStopRequests > 0 ? null : (this.stopOrder ?? null);
}

/**
 * Settings and permissions re-evaluate the state which an explicit stop or a failure
 * leaves. Superseding a failure midway would lose its cause and what blocks traffic.
 * A stop never waits here: it supersedes the failure, whose record then ends.
 * Callers check first that there is something to wait for: what they do next would
 * otherwise come after a command which was received later. Resolves to whether one was
 * received meanwhile. It goes on from that state itself, and is not to be superseded.
 */
export async function overtakenAfterOutcomes(this: Context, command: number): Promise<boolean> {
  while (this.outcomePending())
    await Promise.allSettled([...this.localStops, ...this.failureRecords]);
  return command !== this.commandRevision;
}

export function outcomePending(this: Context): boolean {
  return this.localStops.size > 0 || this.failureRecords.size > 0;
}
