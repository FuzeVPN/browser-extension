// SPDX-License-Identifier: MPL-2.0

import { SafetyError } from "../network-safety";
import type { SiteExclusion } from "../../shared/site-exclusions";
import type { CommandResult } from "../../shared/messages";
import {
  LocalError,
  fromStorage,
  failedCommand,
  supersededCommand,
  isLocalFault,
  persistently,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "applySiteExclusions"
  | "assertExclusionControl"
  | "assertExclusionOwner"
  | "authorizeSession"
  | "beforeStartupRepair"
  | "blockSafety"
  | "connectionIntentRevision"
  | "credentialsAllowed"
  | "enterFailure"
  | "exclusions"
  | "exclusionsApplying"
  | "finishSiteExclusions"
  | "initialize"
  | "inspectSafety"
  | "isCurrent"
  | "isProxyExpired"
  | "operationId"
  | "persisted"
  | "preferencesReady"
  | "publish"
  | "reconnectDueAt"
  | "releaseExclusionGuard"
  | "retainExclusionGuard"
  | "scheduleRestoration"
  | "security"
  | "snapshot"
  | "startupGuardFailure"
  | "startupSecondaryStorageLoaded"
  | "withStateMutation"
  | "withdrawUnrequestedExclusions",
  "preferences"
>;

export function assertExclusionOwner(this: Context, expectedUserId?: string | null): void {
  if (this.dependencies.preferences && this.persisted.auth && !this.persisted.profile)
    throw new LocalError("storage_unavailable");
  if (expectedUserId !== undefined && expectedUserId !== (this.persisted.profile?.userId ?? null))
    throw new Error("site_exclusion_revision_conflict");
  if (!this.preferencesReady()) throw new LocalError("storage_unavailable");
}

export async function updateSiteExclusions(
  this: Context,
  expectedRevision: number,
  enabled: boolean,
  entries: SiteExclusion[],
  expectedUserId?: string | null,
): Promise<void> {
  await this.initialize();
  if (!this.startupSecondaryStorageLoaded) throw new LocalError("storage_unavailable");
  delete this.security.limitedRetries;
  const lost = await this.beforeStartupRepair(async () => {
    this.assertExclusionOwner(expectedUserId);
    let withdrawn: boolean;
    try {
      withdrawn = await this.withdrawUnrequestedExclusions(expectedRevision, enabled, entries);
      if (!withdrawn) {
        // The transaction arms a blocking route before it changes anything. Where that
        // route cannot be written (a permission Firefox has not granted, a proxy another
        // extension or a policy holds), it would end with the browser blocked and its
        // journal pending. The change is refused first, with its cause: nothing is armed.
        await this.assertExclusionControl();
        await this.exclusions.stage(expectedRevision, enabled, entries);
      }
    } catch (error) {
      if (this.exclusions.pending) {
        await this.retainExclusionGuard(error);
        await this.inspectSafety();
      }
      this.publish({});
      throw error;
    }
    if (!withdrawn) return this.applySiteExclusions();
    await this.inspectSafety();
    this.publish({});
    return null;
  });
  if (lost) await this.enterFailure(lost.error, lost.operationId);
}

export async function retrySiteExclusions(
  this: Context,
  expectedUserId?: string | null,
): Promise<void> {
  await this.initialize();
  if (!this.startupSecondaryStorageLoaded) throw new LocalError("storage_unavailable");
  delete this.security.limitedRetries;
  await this.finishSiteExclusions(expectedUserId);
}

/** For whoever has no connection to make: see resumeSiteExclusions() otherwise. */
export async function finishSiteExclusions(
  this: Context,
  expectedUserId?: string | null,
): Promise<void> {
  const lost = await this.beforeStartupRepair(async () => {
    this.assertExclusionOwner(expectedUserId);
    // A settled policy has nothing to resume: applying it again would arm the guard of
    // a transaction for nothing, and leave it armed where its route cannot be written.
    if (!this.exclusions.pending && !this.exclusions.getState().error) {
      await this.inspectSafety();
      this.publish({});
      return null;
    }
    return this.applySiteExclusions();
  });
  if (lost) await this.enterFailure(lost.error, lost.operationId);
}

/** The change is unfinished: the browser stays confined until it is made again. */
export async function retainExclusionGuard(
  this: Context,
  error: unknown,
  scheduled = true,
): Promise<void> {
  await this.exclusions.retainGuard().catch(() => undefined);
  if (scheduled && isLocalFault(error)) await this.scheduleRestoration(this.reconnectDueAt());
}

/**
 * Caller holds stateMutation. A connection which fails once the list is in force is
 * returned: it is a failure of its own, to record without this lock, not one of the list.
 * What stops the list is tried again by an alarm, unless the caller records the failure
 * of a connection: the retry of that one makes this change first, and is counted once.
 */
export async function applySiteExclusions(
  this: Context,
  scheduled = true,
): Promise<{ error: unknown; operationId: number } | null> {
  const operationId = this.operationId;
  let applied = false;
  const previousStatus = this.snapshot.status;
  const previouslyProtected = this.snapshot.protected;
  this.exclusionsApplying = true;
  this.publish({ protected: false });
  try {
    if (!this.security.protectionRequested && this.startupGuardFailure === null)
      await this.exclusions.applyPendingBeforeRelease();
    else await this.exclusions.apply();
    if (this.security.protectionRequested) {
      await this.blockSafety(this.security.killSwitchEnabled);
      if (
        this.isCurrent(operationId) &&
        this.credentialsAllowed &&
        this.activeSession &&
        !this.isProxyExpired(this.activeSession)
      ) {
        applied = true;
        const session = this.activeSession;
        await persistently(() => this.authorizeSession(session, operationId));
        this.exclusionsApplying = false;
        this.publish({
          status: previouslyProtected ? previousStatus : "connected",
          protected: true,
          error: null,
        });
      }
    } else {
      // The guard of this change is its own: a newer command does not take it over.
      await this.releaseExclusionGuard();
    }
    await this.inspectSafety();
    this.exclusionsApplying = false;
    this.publish({});
    return null;
  } catch (error) {
    // A newer operation withdraws the allowance which this one was verifying, for instance.
    const superseded =
      !this.isCurrent(operationId) &&
      (applied || (error instanceof DOMException && error.name === "AbortError"));
    if (
      (superseded || (applied && !(error instanceof SafetyError))) &&
      !this.exclusions.pending &&
      !this.exclusions.getState().error
    ) {
      // The policy is complete. The newer network operation now owns the
      // traffic guard; its cancellation must not become a policy failure.
      await this.inspectSafety();
      this.exclusionsApplying = false;
      this.publish({ protected: false });
      return superseded ? null : { error, operationId };
    }
    await this.retainExclusionGuard(error, scheduled);
    await this.inspectSafety();
    this.exclusionsApplying = false;
    this.publish({ protected: false });
    throw error;
  }
}

/**
 * No session can be used before an interrupted change of the excluded sites is finished:
 * one created first would only be given back. The session which that change suspended is
 * authorized again with it. Null when there is a connection to make.
 */
export async function resumeSiteExclusions(
  this: Context,
  manual = false,
): Promise<CommandResult | null> {
  const interrupted = () => this.exclusions.pending || this.exclusions.getState().error;
  if (!interrupted()) return null;
  if (manual) delete this.security.limitedRetries;
  const operation = this.operationId;
  const intent = this.connectionIntentRevision;
  const current = () => this.isCurrent(operation) && intent === this.connectionIntentRevision;
  try {
    const lost = await fromStorage(
      this.withStateMutation(() =>
        current() && interrupted() ? this.applySiteExclusions(false) : null,
      ),
    );
    if (lost) throw lost.error;
  } catch (error) {
    if (!current()) {
      // What took over may make no connection. A stop, or a finished change, leaves
      // nothing to try again.
      await this.withStateMutation(async () => {
        if (interrupted() && isLocalFault(error))
          await this.scheduleRestoration(this.reconnectDueAt());
      });
      return supersededCommand();
    }
    // The connection ended when that change was interrupted. The retries made since then
    // are among those which this failure may still make.
    if (this.security.limitedRetries) delete this.security.connectedSince;
    await this.enterFailure(error, operation);
    return failedCommand(error);
  }
  if (!current()) return supersededCommand();
  return this.snapshot.protected ? { ok: true } : null;
}
