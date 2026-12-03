// SPDX-License-Identifier: MPL-2.0

import type { ExtensionRequest } from "../../core/shared/messages";
import type { SiteExclusionPolicy, SiteExclusionsState } from "../../core/shared/site-exclusions";
import type { AppErrorCode } from "../../core/shared/state";

/**
 * The refusals of a change which say what the user must do before it can succeed: a
 * permission to grant, another extension or a policy which holds a setting. Their own
 * message stands in place of the generic one; any other failure keeps the generic one.
 */
const EXCLUSION_REFUSALS: readonly AppErrorCode[] = [
  "private_browsing_required",
  "host_permissions_required",
  "proxy_controlled_by_extension",
  "proxy_controlled_by_policy",
  "webrtc_control_unavailable",
];

export function exclusionRefusal(code: AppErrorCode | null | undefined): AppErrorCode | null {
  return code && EXCLUSION_REFUSALS.includes(code) ? code : null;
}

export interface ExclusionIntent {
  base: SiteExclusionPolicy;
  target: Pick<SiteExclusionPolicy, "enabled" | "entries">;
}

type ExclusionRetry =
  | { type: "complete" }
  | { type: "conflict" }
  | Extract<ExtensionRequest, { type: "retry_site_exclusions" | "update_site_exclusions" }>;

/** Retry only the original intent or its journal, never overwrite a newer preference. */
export function exclusionRetry(
  intent: ExclusionIntent | null,
  state: SiteExclusionsState,
): ExclusionRetry {
  if (!intent) return { type: "retry_site_exclusions" };
  if (samePolicy(intent.target, state.saved)) {
    if (state.pending || state.error) return { type: "retry_site_exclusions" };
    return samePolicy(intent.target, state.applied) ? { type: "complete" } : { type: "conflict" };
  }
  if (
    state.pending ||
    state.error ||
    state.saved.revision !== intent.base.revision ||
    !samePolicy(intent.base, state.saved)
  )
    return { type: "conflict" };
  return {
    type: "update_site_exclusions",
    expectedRevision: state.saved.revision,
    ...structuredClone(intent.target),
  };
}

function samePolicy(
  left: Pick<SiteExclusionPolicy, "enabled" | "entries">,
  right: Pick<SiteExclusionPolicy, "enabled" | "entries">,
): boolean {
  return (
    left.enabled === right.enabled &&
    left.entries.length === right.entries.length &&
    left.entries.every(
      (entry, index) =>
        entry.domain === right.entries[index]?.domain &&
        entry.includeSubdomains === right.entries[index].includeSubdomains,
    )
  );
}
