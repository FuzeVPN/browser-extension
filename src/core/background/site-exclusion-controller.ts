// SPDX-License-Identifier: MPL-2.0

import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../shared/config";
import { boundedRead, NativeTimeoutError, withReadDeadline } from "../shared/read-deadline";
import {
  acceptsNewExclusions,
  effectiveExclusions,
  intersectExclusions,
  validateSiteExclusionPolicy,
  type SiteExclusion,
  type SiteExclusionPolicy,
  type SiteExclusionsState,
} from "../shared/site-exclusions";
import {
  emptySiteExclusionRecord,
  InvalidSiteExclusionStorageError,
  type SiteExclusionRecord,
  type SiteExclusionStorage,
} from "../storage/site-exclusion-storage";
import { ProxyControlError, type ProxyService } from "./proxy-controller";
import { SafetyError, type NetworkSafetyService } from "./network-safety";
import { guardFailure } from "../../platform/contracts/network-safety";

/** All methods run under the app controller's network mutation lock. */
export class SiteExclusionController {
  private record: SiteExclusionRecord = emptySiteExclusionRecord();
  private error = false;
  private unreadable = true;
  private reading: Promise<void> | null = null;
  /** The policy which a rollback restored and storage refused: it may still hold the change. */
  private unwritten: { record: SiteExclusionRecord; refusal: unknown } | null = null;
  /** The last revision which an explicit stop withdrew. */
  private withdrawn = 0;

  constructor(
    private readonly storage: SiteExclusionStorage | undefined,
    private readonly proxy: ProxyService,
    private readonly safety: NetworkSafetyService,
    private readonly armGuard?: (allowed: SiteExclusion[]) => Promise<void>,
    private readonly beforeStage?: () => Promise<void>,
  ) {}

  getState(): SiteExclusionsState {
    return structuredClone({
      saved: this.record.saved,
      applied: this.record.applied,
      pending: this.record.pending || this.unreadable,
      error: this.error,
      ...(this.record.recoveryNotice ? { recoveryNotice: this.record.recoveryNotice } : {}),
    });
  }

  get pending(): boolean {
    return this.record.pending || this.unreadable;
  }

  /** Not a change which only waits: its last step, or the reading of the policy, failed. */
  get failed(): boolean {
    return this.error;
  }

  /**
   * A change is to be finished: the browser stays blocked, and the session in place waits.
   * Whatever finishes that change authorizes it again. No one else can meanwhile, nor has
   * to give it up for that.
   */
  get interrupted(): boolean {
    return this.pending || this.error;
  }

  /**
   * One read at a time: a caller arriving during a read joins it. No read is then left
   * to end, with what storage held when it began, after a caller has moved on. Storage is
   * not believed while it still holds a change which was withdrawn.
   */
  initialize(): Promise<void> {
    if (this.unwritten?.record === this.record) {
      // The caller may have emptied what the proxy and the guard apply meanwhile.
      this.configure();
      return Promise.resolve();
    }
    this.reading ??= this.read().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(): Promise<void> {
    try {
      this.record = this.storage
        ? await boundedRead(this.storage.read())
        : emptySiteExclusionRecord();
      this.raise();
      this.unreadable = false;
      this.error = false;
      this.configure();
    } catch (error) {
      this.unreadable = true;
      this.error = true;
      this.configure();
      throw error;
    }
  }

  /** Bound the browser's read-only regex check, never the writes which follow it. */
  private async validateRules(entries: SiteExclusion[]): Promise<void> {
    const check = this.safety.validateExclusions?.(entries);
    if (check) await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) => wait(check));
  }

  /** The popup is not the only sender: a site too broad to be added is refused here too. */
  private assertValid(target: SiteExclusionPolicy): void {
    if (
      !validateSiteExclusionPolicy(target) ||
      !acceptsNewExclusions(this.record.saved.entries, target.entries)
    )
      throw new Error("invalid_site_exclusions");
  }

  async stage(expectedRevision: number, enabled: boolean, entries: SiteExclusion[]): Promise<void> {
    if (!this.storage || this.pending || expectedRevision !== this.record.saved.revision)
      throw new Error("site_exclusion_revision_conflict");
    const target: SiteExclusionPolicy = { revision: expectedRevision + 1, enabled, entries };
    this.assertValid(target);
    // Syntax and DNS length do not establish Chrome RE2 support. Preflight even
    // disabled entries, so enabling a saved policy cannot arm an impossible journal.
    await this.validateRules(entries);
    // Even an uncertain first journal write can require a guard. Persist its origin first.
    await this.beforeStage?.();
    const journal: SiteExclusionRecord = {
      version: 1,
      saved: structuredClone(target),
      applied: this.record.applied,
      pending: true,
      ...(this.record.recoveryNotice ? { recoveryNotice: this.record.recoveryNotice } : {}),
    };
    // The journal is written BEFORE either network mechanism is changed. Retain
    // it in memory even on uncertain writes so the next operation cannot allow traffic.
    this.record = journal;
    try {
      await this.storage.write(journal);
    } catch (error) {
      this.error = true;
      throw error;
    }
    this.error = false;
  }

  /**
   * The policy which withdraw() would commit, or null when the change keeps an exclusion
   * in force or the policy is not settled: its transaction then decides. Throws what
   * stage() throws for a change of another revision or an invalid one.
   */
  private withdrawal(
    expectedRevision: number,
    enabled: boolean,
    entries: SiteExclusion[],
  ): SiteExclusionPolicy | null {
    if (!this.storage || this.pending || this.error) return null;
    if (enabled && entries.length > 0) return null;
    if (expectedRevision !== this.record.saved.revision)
      throw new Error("site_exclusion_revision_conflict");
    const target: SiteExclusionPolicy = { revision: expectedRevision + 1, enabled, entries };
    this.assertValid(target);
    return target;
  }

  /** Whether withdraw() would commit this change: asked before anything is released for it. */
  canWithdraw(expectedRevision: number, enabled: boolean, entries: SiteExclusion[]): boolean {
    return this.withdrawal(expectedRevision, enabled, entries) !== null;
  }

  /**
   * Commits a change which leaves no exclusion in force, without its transaction. Only
   * for a caller which has verified that nothing of this extension routes or filters:
   * there is then nothing to confine, and a policy which excludes nothing exposes
   * nothing. False when the change is not such a one, or the policy is not settled.
   */
  async withdraw(
    expectedRevision: number,
    enabled: boolean,
    entries: SiteExclusion[],
  ): Promise<boolean> {
    const target = this.withdrawal(expectedRevision, enabled, entries);
    if (!target || !this.storage) return false;
    // Entries kept disabled are preflighted as stage() does: enabling them goes through it.
    await this.validateRules(entries);
    const committed: SiteExclusionRecord = {
      version: 1,
      saved: structuredClone(target),
      applied: structuredClone(target),
      pending: false,
    };
    try {
      await this.storage.write(committed);
    } catch (error) {
      // A write which could not be verified may have landed all the same. Storage is
      // read again, so that this worker goes on with what the next one will find: either
      // record is settled. One which cannot be read is unreadable, as at any start.
      await this.initialize().catch(() => undefined);
      throw error;
    }
    this.record = committed;
    this.configure();
    return true;
  }

  /** The caller will clear our route and guards. Only a journal needs a new one. */
  async applyPendingBeforeRelease(): Promise<void> {
    // A failed withdrawal can leave a settled policy unreadable. Recheck storage
    // without discarding a known journal whose first write may be uncertain.
    if (this.unreadable || !this.record.pending) await this.initialize();
    if (this.record.pending) await this.apply();
  }

  async apply(confineUntilAdoption = false): Promise<void> {
    if (this.unreadable) await this.initialize();
    if (!this.record.pending) {
      try {
        // An uncertain earlier commit may already be durable while its old
        // temporary route still needs restoring. Never remove that guard first.
        const target = effectiveExclusions(this.record.saved);
        this.configure();
        await this.restrictTraffic(target, [target]);
        await this.safety.setExclusionGuard?.(null);
        this.error = false;
      } catch (error) {
        this.error = true;
        throw error;
      }
      return;
    }
    if (
      !this.storage ||
      !this.proxy.updateExistingExclusions ||
      !this.proxy.configureExclusions ||
      !this.safety.configureExclusions ||
      !this.safety.setExclusionGuard
    )
      throw new SafetyError("traffic_guard_failed");
    const journal = structuredClone(this.record);
    const previous = effectiveExclusions(journal.applied);
    // Complete an interrupted journal without opening a bypass for an unknown owner.
    // The parent restores the durable policy only after the account has been verified.
    const target = confineUntilAdoption ? [] : effectiveExclusions(journal.saved);
    const intersection = intersectExclusions(previous, target);
    try {
      // Reconfirm durability after an uncertain first write, including explicit retry.
      await this.storage.write(this.record);
      this.configure();
      await this.restrictTraffic(intersection, [previous, effectiveExclusions(journal.saved)]);
      // Verify target rules below the separate, persistent intersection guard.
      // Keep the proxy's direct routes at the intersection too: raw ICE traffic
      // is not intercepted by DNR, even while its universal guard is active.
      this.safety.configureExclusions(target);
      await this.safety.block(true);
      const committed: SiteExclusionRecord = {
        version: 1,
        saved: this.record.saved,
        applied: this.record.saved,
        pending: false,
      };
      await this.storage.write(committed);
      // New-only direct routes are authorized only after the preference commit.
      // If this step is interrupted, either durable journal can resume safely.
      this.proxy.configureExclusions(target);
      await this.proxy.updateExistingExclusions(intersection, target);
      await this.proxy.ensureBlockingConfiguration();
      if (!(await this.proxy.isGuardedConfiguration()))
        throw new SafetyError("traffic_guard_failed");
      await this.safety.setExclusionGuard(null);
      this.record = committed;
      this.error = false;
      this.configure();
    } catch (error) {
      this.record = journal;
      this.error = true;
      this.configure();
      await this.restrictTraffic(intersection, [previous, target]).catch(() => undefined);
      // If removal of the guard was uncertain after committing, restore the
      // durable pending journal. Either record can safely resume after restart.
      await this.storage.write(journal).catch(() => undefined);
      throw error;
    }
  }

  async retainGuard(): Promise<void> {
    this.error = true;
    this.configure();
    const previous = effectiveExclusions(this.record.applied);
    const target = effectiveExclusions(this.record.saved);
    await this.restrictTraffic(this.unreadable ? [] : intersectExclusions(previous, target), [
      previous,
      target,
    ]);
  }

  /** Explicit disconnect calls this after clearing our proxy; never apply a failed target. */
  async rollback(): Promise<void> {
    if (this.unreadable) {
      try {
        await this.initialize();
      } catch (error) {
        if (!(error instanceof InvalidSiteExclusionStorageError)) throw error;
        await this.recoverCorruptRecord();
      }
    }
    if (!this.record.pending) {
      await this.safety.setExclusionGuard?.(null);
      this.error = false;
      return;
    }
    if (!this.storage || !this.safety.configureExclusions || !this.safety.setExclusionGuard)
      throw new SafetyError("traffic_guard_failed");
    const restored = withoutChange(this.record);
    try {
      // A poisoned target may never compile. Use an empty temporary policy and
      // a universal guard while the last committed preference is restored.
      const applied = effectiveExclusions(this.record.applied);
      const target = effectiveExclusions(this.record.saved);
      this.safety.configureExclusions([]);
      await this.confineForRelease([applied, target, intersectExclusions(applied, target)]);
      await this.storage.write(restored).catch((refusal: unknown) => {
        this.unwritten = { record: restored, refusal };
        throw refusal;
      });
      this.record = restored;
      this.configure();
      await this.safety.setExclusionGuard(null);
      this.error = false;
    } catch (error) {
      // Keep the universal guard if durability or removal is uncertain. A
      // successful restored journal is retained so a later disconnect can finish.
      this.error = true;
      this.configure();
      throw error;
    }
  }

  /**
   * After a rollback which only storage refused, for an explicit stop: this worker goes on
   * with the last applied policy. The change stays in storage: the caller records its
   * revision for withdrawStored(). False when something else was refused.
   */
  async settleUnwritten(refusal: unknown): Promise<boolean> {
    if (!this.unwritten || this.unwritten.refusal !== refusal) return false;
    // A connection may overtake the stop before it removes the other guards. It would find
    // no change to finish, and nothing else lifts this one.
    await this.safety.setExclusionGuard?.(null);
    this.record = this.unwritten.record;
    this.error = false;
    this.configure();
    return true;
  }

  /** The same in a later worker, which has just read that change again, or what preceded it. */
  withdrawStored(revision: number): void {
    this.withdrawn = revision;
    if (this.record.pending && this.record.saved.revision <= revision) {
      this.record = withoutChange(this.record, revision);
      this.unwritten = { record: this.record, refusal: null };
    }
    this.raise();
    this.configure();
  }

  /**
   * A settled list never stays behind the withdrawn revision: the next change would take it,
   * and be withdrawn in its turn. Storage is left alone: a reset still to be made for another
   * account knows the list by its content.
   */
  private raise(): void {
    if (!this.record.pending && this.record.saved.revision < this.withdrawn)
      this.record = withoutChange(this.record, this.withdrawn);
  }

  /** Storage no longer holds the withdrawn change, or this throws. */
  async writeSettled(): Promise<void> {
    if (this.unwritten?.record === this.record) await this.storage?.write(this.record);
    this.unwritten = null;
  }

  private async recoverCorruptRecord(): Promise<void> {
    if (
      !this.storage?.recoverForDisconnect ||
      !this.safety.configureExclusions ||
      !this.safety.setExclusionGuard
    ) {
      throw new SafetyError("traffic_guard_failed");
    }
    // Only rollback reaches this path, after the parent has verified proxy.clear().
    // Keep a universal guard until the replacement and its diagnosis are durable.
    this.safety.configureExclusions([]);
    await this.confineForRelease([]);
    this.record = await this.storage.recoverForDisconnect();
    this.unreadable = false;
    this.configure();
  }

  /**
   * The confinement of an explicit release, whose parent has verified proxy.clear() and
   * ends with nothing routed. Where the full guard cannot be armed (a permission Firefox
   * has not granted, a proxy or a WebRTC policy which another extension holds), asking
   * for it would keep the browser blocked for ever and protect nothing: the release
   * needs no route. The request guard alone then confines the browser while the journal
   * is restored, provided no route of this extension is left to carry another policy.
   */
  private async confineForRelease(accepted: SiteExclusion[][]): Promise<void> {
    try {
      await this.restrictTraffic([], accepted);
    } catch (error) {
      // The browser accepted each change and does not say what is in place: nothing is
      // routed any more, and a stop does not wait for an answer which may never come.
      if (error instanceof NativeTimeoutError) return;
      if (!this.safety.setExclusionGuard) throw error;
      // A level which cannot be read is taken as a route of ours: nothing is assumed.
      const level = await this.proxy.getControlLevel().catch(() => null);
      const routeSettled =
        level !== null &&
        // A route of ours must be the verified one, which carries the empty policy.
        (level !== "controlled_by_this_extension" ||
          (await this.proxy.isGuardedConfiguration().catch(() => false)));
      if (!routeSettled) throw error;
      // restrictTraffic does not say which mechanism refused: these two are asked again
      // by themselves, and their own refusal keeps the guard as it did before.
      await this.safety.suspend();
      await this.safety.setExclusionGuard([]);
    }
  }

  /** Gives the proxy and the guard the list again, for a caller which emptied theirs. */
  configure(): void {
    const previous = effectiveExclusions(this.record.applied);
    const target = effectiveExclusions(this.record.saved);
    const allowed = this.unreadable
      ? []
      : this.record.pending
        ? intersectExclusions(previous, target)
        : target;
    this.proxy.configureExclusions?.(allowed);
    this.safety.configureExclusions?.(allowed);
  }

  /** Confine both browser requests and raw ICE before exposing a pending policy. */
  private async restrictTraffic(
    allowed: SiteExclusion[],
    accepted: SiteExclusion[][],
  ): Promise<void> {
    if (
      !this.proxy.configureExclusions ||
      !this.proxy.updateExistingExclusions ||
      !this.safety.setExclusionGuard
    )
      throw new SafetyError("traffic_guard_failed");
    const updateExistingExclusions = this.proxy.updateExistingExclusions.bind(this.proxy);
    const setExclusionGuard = this.safety.setExclusionGuard.bind(this.safety);
    let failure: Error | undefined;
    const attempt = async (operation: () => Promise<void>) => {
      try {
        await operation();
      } catch (error) {
        failure ??= error instanceof Error ? error : new SafetyError("traffic_guard_failed");
      }
    };
    // Attempt each independent mechanism even if another one is unavailable.
    // The fallback route must still be installed when a DNR write is rejected.
    await attempt(() => this.safety.setWebRtc(true));
    await attempt(() => this.safety.suspend());
    this.proxy.configureExclusions(allowed);
    await attempt(async () => {
      // Explicit disconnect already cleared our proxy. Do not feed a poisoned
      // target back through a routing compiler when no owned route remains.
      if ((await this.proxy.getControlLevel()) === "controllable_by_this_extension") return;
      const candidates = [
        ...new Map(
          [...accepted, allowed].map((entries) => [JSON.stringify(entries), entries]),
        ).values(),
      ];
      for (const [index, candidate] of candidates.entries()) {
        try {
          await updateExistingExclusions(candidate, allowed);
          return;
        } catch (error) {
          // Restart can observe the old route, an already restricted route, or
          // a target written just before an uncertain post-commit operation.
          if (
            !(error instanceof ProxyControlError) ||
            error.level !== "configuration_rejected" ||
            index === candidates.length - 1
          )
            throw error;
        }
      }
    });
    await attempt(() => setExclusionGuard(allowed));
    await attempt(async () => {
      if (this.armGuard) await this.armGuard(allowed);
      else {
        await this.proxy.ensureBlockingConfiguration();
        await this.safety.block(true);
      }
    });
    try {
      if (!(await this.proxy.isGuardedConfiguration()))
        failure ??= new SafetyError("traffic_guard_failed");
    } catch (error) {
      failure ??= guardFailure(error);
    }
    if (failure !== undefined) throw failure;
  }
}

/** The policy last applied, once the change which a journal holds is withdrawn. */
function withoutChange(
  journal: SiteExclusionRecord,
  // Preserve monotonic revisions when canceling a staged change.
  revision = journal.saved.revision,
): SiteExclusionRecord {
  const previous: SiteExclusionPolicy = { ...structuredClone(journal.applied), revision };
  return {
    version: 1,
    saved: previous,
    applied: previous,
    pending: false,
    ...(journal.recoveryNotice ? { recoveryNotice: journal.recoveryNotice } : {}),
  };
}
