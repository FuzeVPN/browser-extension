// SPDX-License-Identifier: MPL-2.0

import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../shared/config";
import { ProxyControlError } from "../proxy-controller";
import { SafetyError } from "../network-safety";
import { boundedRead, withReadDeadline } from "../../shared/read-deadline";
import type { SiteExclusion } from "../../shared/site-exclusions";
import { LocalError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "assertExclusionControl"
  | "exclusions"
  | "forgetTemporaryGuard"
  | "recordTemporaryGuard"
  | "releaseExclusionGuard"
  | "security"
  | "startupGuardFailure"
  | "temporaryGuardMarker"
  | "temporaryGuardRecorded"
  | "withdrawUnrequestedExclusions",
  "preferences" | "proxy" | "safety"
>;

/** Called during restoration or under the mutation lock, before exposing a profile.
 * Never re-enter initialize() or authorize a session from a preference reset. */
export async function preparePreferences(
  this: Context,
  userId: string,
  transferring?: () => Promise<void>,
): Promise<void> {
  const owner = this.dependencies.preferences;
  if (!owner || owner.ready(userId)) return;
  try {
    // Another account takes over a list whose storage holds nothing of the previous one.
    if (
      this.security.withdrawnExclusions !== undefined &&
      !(await boundedRead(owner.matches(userId)).catch(() => false))
    )
      await this.exclusions.writeSettled();
    await owner.adopt(
      userId,
      this.exclusions.getState(),
      async (revision) => {
        if (await this.withdrawUnrequestedExclusions(revision, false, [])) return;
        await this.assertExclusionControl();
        await this.exclusions.stage(revision, false, []);
        await this.exclusions.apply();
        if (!this.security.protectionRequested) await this.releaseExclusionGuard();
      },
      transferring,
    );
    if (owner.ready(userId)) return;
  } catch {
    // The durable reset journal will be retried on the next restoration.
  }
  this.dependencies.proxy.configureExclusions?.([]);
  this.dependencies.safety.configureExclusions?.([]);
  // An interrupted change, or a list to withdraw while protection is requested, waits
  // for the proxy or for the WebRTC setting, not for storage: say so.
  if (this.exclusions.pending || this.security.protectionRequested) {
    const { proxy, safety } = this.dependencies;
    await proxy
      .assertControllable()
      .then(() => safety.assertExclusionControl?.())
      .catch((error: unknown) => {
        if (error instanceof ProxyControlError || error instanceof SafetyError) throw error;
      });
  }
  throw new LocalError("storage_unavailable");
}

/**
 * For an explicit stop which only storage refused. What it withdraws is recorded with it,
 * or with the command which overtakes it: no later worker completes that change.
 */
export async function withdrawUnwrittenExclusions(
  this: Context,
  refusal: unknown,
): Promise<boolean> {
  if (!(await this.exclusions.settleUnwritten(refusal))) return false;
  const { revision } = this.exclusions.getState().saved;
  this.security = { ...this.security, withdrawnExclusions: revision };
  return true;
}

/** A silent browser read must release the mutation lock before any journal is staged. */
export function assertExclusionControl(this: Context): Promise<void> {
  const { proxy, safety } = this.dependencies;
  return withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, async (wait) => {
    await wait(proxy.assertControllable());
    if (safety.assertExclusionControl) await wait(safety.assertExclusionControl());
  });
}

/**
 * A change which leaves no exclusion in force, while nothing is requested, has nothing
 * to confine: it is written as it is, once whatever this extension still had in place
 * is released, and needs none of what its transaction arms. Whatever that transaction could
 * not obtain (a route, the WebRTC policy) then stands in the way of nothing. Without
 * this, the exclusions which another account left could not be withdrawn from the
 * account which signs in where the transaction cannot finish: it would stop with the
 * browser blocked, and that list would route the first connection after its release.
 * True when the change was committed; false leaves it to the transaction.
 */
export async function withdrawUnrequestedExclusions(
  this: Context,
  expectedRevision: number,
  enabled: boolean,
  entries: SiteExclusion[],
): Promise<boolean> {
  if (
    this.security.protectionRequested ||
    // A guard which a start-up could not close is repaired by that start-up alone.
    this.startupGuardFailure !== null ||
    !this.exclusions.canWithdraw(expectedRevision, enabled, entries)
  )
    return false;
  try {
    // What a transaction which nothing requested ends with. Each of these releases
    // what is left of this extension, verifies that nothing remains, or throws.
    await this.releaseExclusionGuard();
  } catch {
    // Something of this extension may still route or filter: its transaction decides.
    return false;
  }
  return this.exclusions.withdraw(expectedRevision, enabled, entries);
}

export async function prepareExclusionGuard(this: Context): Promise<void> {
  if (this.security.protectionRequested || (await this.temporaryGuardRecorded())) return;
  // A worker can stop after the policy commit, before the guard is released.
  // Confirm that the next worker can distinguish this guard from a connection.
  await this.recordTemporaryGuard();
  if (!this.temporaryGuardMarker) throw new LocalError("storage_unavailable");
}

export async function releaseExclusionGuard(this: Context): Promise<void> {
  await this.dependencies.proxy.clear();
  await this.dependencies.safety.setWebRtc(false);
  await this.dependencies.safety.release();
  await this.forgetTemporaryGuard();
}

/**
 * The browser stays blocked, and the session in place waits: whatever finishes that
 * change authorizes it again. No one else can meanwhile, nor has to give it up for that.
 */
export function exclusionsInterrupted(this: Context): boolean {
  return this.exclusions.pending || this.exclusions.getState().error;
}
