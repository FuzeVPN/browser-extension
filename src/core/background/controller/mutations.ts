// SPDX-License-Identifier: MPL-2.0

import type { Scope } from "./context";
import { LocalError, failedCommand } from "./support";

type Context = Scope<
  | "initialization"
  | "releaseIdleRoute"
  | "routeIsIdle"
  | "startupGuardFailure"
  | "startupRecoveryCommands"
  | "startupStorageLoaded"
  | "stateMutation"
  | "withStateMutation"
>;

/**
 * A mutation which arms or releases a guard of its own after a start-up which was refused,
 * or which could not read its stores. The events of its writes would try that start-up again
 * in the middle of it, which would take that guard for the one of a requested connection:
 * they wait for its end.
 */
export function beforeStartupRepair<T>(this: Context, mutation: () => Promise<T>): Promise<T> {
  const change = this.withStateMutation(mutation);
  if (this.startupGuardFailure !== null || !this.initialization) {
    const ended = change.then(() => ({ ok: true }), failedCommand);
    this.startupRecoveryCommands.add(ended);
    void ended.then(() => this.startupRecoveryCommands.delete(ended));
  }
  return change;
}

export async function withStateMutation<T>(
  this: Context,
  mutation: () => T | Promise<T>,
): Promise<T> {
  if (!this.startupStorageLoaded) throw new LocalError("storage_unavailable");
  const previous = this.stateMutation;
  let release!: () => void;
  this.stateMutation = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await mutation();
  } finally {
    if (this.startupGuardFailure === null && this.routeIsIdle()) await this.releaseIdleRoute();
    release();
  }
}
