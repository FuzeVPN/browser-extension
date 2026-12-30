// SPDX-License-Identifier: MPL-2.0

import { ProxyCreationUncertainError } from "../../api/client";
import type { ProxySession } from "../../api/types";
import type { PendingProxyCreation } from "./contracts";
import { StorageRefusedError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "cleanup"
  | "clearCreationMarker"
  | "pendingSessions"
  | "recordCleanupUncertainty"
  | "recordUnknownCreation"
  | "rememberRemoteSession"
  | "retrySuspendingTokens"
  | "revokeRemoteSession"
  | "uncertainCreationTokens"
  | "withStateMutation"
>;

export async function trackCreatedSession(
  this: Context,
  creation: PendingProxyCreation,
  userId: string,
  session: ProxySession,
): Promise<void> {
  const { token, sequence } = creation;
  this.rememberRemoteSession(token, session, sequence, userId);
  this.pendingSessions.set(session, token);
  try {
    await this.cleanup.add(userId, session);
  } catch {
    this.pendingSessions.delete(session);
    // The ID is known: its proven revocation, or a retried durable record,
    // settles this creation instead of leaving an unknown without identity.
    // The revocation is bounded by the API timeout and holds no state lock.
    if (
      (await this.revokeRemoteSession(token, session.id)) === "confirmed" ||
      (await this.cleanup.add(userId, session).then(
        () => true,
        () => false,
      ))
    ) {
      await this.clearCreationMarker(sequence, token);
      throw new StorageRefusedError();
    }
    // Only this worker's memory holds the ID: it stays a durable unknown,
    // even if a later logout of this worker revokes it.
    await this.recordUnknownCreation(creation);
    throw new ProxyCreationUncertainError();
  }
}

/** The POST may have created an ID which no ledger record or revocation settles. */
export async function recordUnknownCreation(
  this: Context,
  creation: PendingProxyCreation,
): Promise<void> {
  creation.outcome = "uncertain";
  this.uncertainCreationTokens.add(creation.token);
  this.retrySuspendingTokens.add(creation.token);
  // The marker is global: an unknown ID created before a logout or an
  // account change still needs cleanup, and nothing else will record it.
  await this.withStateMutation(() => this.recordCleanupUncertainty()).catch(() => undefined);
}
