// SPDX-License-Identifier: MPL-2.0

import type { SiteExclusionsState } from "../../core/shared/site-exclusions";
import type { AppErrorCode, AppSnapshot } from "../../core/shared/state";
import type { PopupSnapshot } from "./snapshot";

type RecoveryAction = "read_account" | "resume_exclusions" | "sign_in" | "reconnect";

/** What the button of the recovery panel does in this state. */
export function recoveryAction(next: PopupSnapshot): RecoveryAction {
  const unreadable = next.error === "storage_unavailable";
  if (next.profileRetry || (next.profile === null && unreadable)) return "read_account";
  // Nothing asked for a connection: what blocks is the guard of an interrupted change of
  // the exclusions, which finishing that change lifts. After a failure of the storage,
  // trying to connect again also resumes the start-up, which the change needs first.
  if (
    !next.protectionRequested &&
    next.siteExclusionsAvailable &&
    next.siteExclusions.error &&
    !unreadable
  )
    return "resume_exclusions";
  return next.profile === null ? "sign_in" : "reconnect";
}

/**
 * Whether the exclusions could not be read. A change which stopped has at least the
 * revision it was making: without one, the empty list published is not what was saved.
 * A list from an earlier read may remain: it is pending at the revision already applied.
 */
export function exclusionsUnread(state: SiteExclusionsState): boolean {
  const { saved, applied, pending, error } = state;
  return error && (saved.revision === 0 || (pending && saved.revision === applied.revision));
}

/**
 * The connection is up, and unverified only until a change of the exclusions is in place. It
 * may be up beside an error, a refused location for instance: a failure leaves none active.
 */
export function appliesExclusions(next: AppSnapshot): boolean {
  const { pending, error } = next.siteExclusions;
  const up =
    next.status === "connected" || (next.status === "error" && next.activeLocationId !== null);
  return up && !next.protected && pending && !error;
}

/** The text of an error, which calls for other words in another browser or beside a live connection. */
export function errorKey(code: AppErrorCode, next: AppSnapshot | null, firefox: boolean): string {
  const key = `error_${code}`;
  // Firefox alone keeps the access to sites in its add-ons page.
  if (code === "host_permissions_required") return firefox ? key : `${key}_chromium`;
  if (code !== "proxy_creation_uncertain" || !next) return key;
  // A renewal leaves the connection up. Only a change of location ends in an error beside
  // it, and trying again renews that connection where it is: neither text would be true. That
  // status lasts until the next worker or setting, the unanswered creation for longer.
  if (next.protected)
    return next.status === "error" || next.previousLocationKept
      ? "previousLocationKept"
      : `${key}_active`;
  return next.nextRetryAt === null ? key : `${key}_scheduled`;
}
