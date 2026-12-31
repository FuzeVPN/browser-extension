// SPDX-License-Identifier: MPL-2.0

import { NativeTimeoutError } from "../../core/shared/read-deadline";
import type { SecurityStatus } from "../../core/shared/security";
import type { SiteExclusion } from "../../core/shared/site-exclusions";

export class SafetyError extends Error {
  constructor(readonly code: "traffic_guard_failed" | "webrtc_control_unavailable") {
    super(code);
    this.name = "SafetyError";
  }
}

/** What stopped a guard. A browser which does not answer in time has refused nothing. */
export function guardFailure(
  error: unknown,
  code: SafetyError["code"] = "traffic_guard_failed",
): Error {
  return error instanceof NativeTimeoutError ? error : new SafetyError(code);
}

/** Refuses an inspected guard which is not in place, or which could not be read. */
export function assertGuarded(status: SecurityStatus, webRtcRequired = false): void {
  if (!status.filterActive)
    throw status.filterUnread ? new NativeTimeoutError() : new SafetyError("traffic_guard_failed");
  if (webRtcRequired) assertWebRtcProtected(status);
}

export function assertWebRtcProtected(status: SecurityStatus): void {
  if (!status.webRtcProtected)
    throw status.webRtcUnread
      ? new NativeTimeoutError()
      : new SafetyError("webrtc_control_unavailable");
}

/**
 * Both adapters track the same restrictive intersection during a policy change.
 * The Firefox request listener also reads that policy between publications.
 */
export abstract class RouteExclusionPolicy {
  protected exclusions: SiteExclusion[] = [];
  protected exclusionGuard: SiteExclusion[] | null = null;

  getRouteExclusions(): SiteExclusion[] {
    return (this.exclusionGuard ?? this.exclusions).map((entry) => ({ ...entry }));
  }

  hasExclusionGuard(): boolean {
    return this.exclusionGuard !== null;
  }

  protected verifiedScope(
    baseline: object | undefined,
    sessionAllowance: object | undefined,
    exclusions: readonly object[],
  ): NonNullable<SecurityStatus["blockingScope"]> {
    if (this.exclusionGuard !== null)
      return this.exclusionGuard.length > 0 ? "except_excluded" : "all";
    if (baseline && !sessionAllowance) return exclusions.length > 0 ? "except_excluded" : "all";
    return "none";
  }
}

export interface NetworkSafetyService {
  /** Read the privacy controls needed for a new exclusion transaction before journaling it. */
  assertExclusionControl?(): Promise<void>;
  /** Reject rules Firefox cannot compile before committing a policy journal. */
  validateExclusions?(entries: SiteExclusion[]): Promise<void>;
  /** Set the expected policy before block/allow/inspect. Does not write Firefox settings. */
  configureExclusions?(entries: SiteExclusion[]): void;
  /** Persist a stricter transaction guard until the definitive policy is committed. */
  setExclusionGuard?(entries: SiteExclusion[] | null): Promise<void>;
  /** Whether this worker still holds that guard: allow() is refused until it is lifted. */
  hasExclusionGuard?(): boolean;
  suspend(): Promise<void>;
  /**
   * Whether the rules in place are exactly those which block() then allow() leave, the
   * allowance included: nothing would be rewritten. Reads only, and never throws. A
   * platform which cannot attest it leaves this out: its guard is closed at every start.
   */
  verifyAllowance?(killSwitchEnabled: boolean, webRtcRequired: boolean): Promise<boolean>;
  /**
   * Whether nothing of this extension is in place: no rule of its own in either store,
   * and no privacy setting under its control. release() would then change nothing.
   * Reads only, and never throws. A platform which cannot attest it leaves this out.
   */
  verifyReleased?(): Promise<boolean>;
  /** Request rules only; a blocking claim also requires ProxyService's verified route. */
  block(killSwitchEnabled: boolean): Promise<void>;
  allow(): Promise<void>;
  release(): Promise<void>;
  setWebRtc(enabled: boolean): Promise<void>;
  inspect(): Promise<SecurityStatus>;
}
