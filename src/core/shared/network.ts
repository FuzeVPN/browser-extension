// SPDX-License-Identifier: MPL-2.0

import type { AppSnapshot } from "./state";
export { EMPTY_NETWORK_OBSERVATION, type NetworkObservation } from "./network-observation";

// Successful observations stay cached for 30 seconds; failed ones can recover sooner.
export const NETWORK_OBSERVATION_POLL_MS = 5_000;
export const NETWORK_OBSERVATION_CACHE_MS = 30_000;
export const NETWORK_OBSERVATION_TIMEOUT_MS = 8_000;

type NetworkRouteSnapshot = Pick<
  AppSnapshot,
  "status" | "protected" | "trafficBlocked" | "protectionRequested" | "activeLocationId" | "profile"
> & {
  siteExclusions?: { applied?: { revision?: number }; pending?: boolean; error?: boolean } | null;
};

export function networkRouteKey(snapshot: NetworkRouteSnapshot): string {
  return JSON.stringify([
    snapshot.status,
    snapshot.protected,
    snapshot.trafficBlocked,
    snapshot.protectionRequested,
    snapshot.activeLocationId,
    snapshot.profile?.userId ?? null,
    snapshot.siteExclusions?.applied?.revision ?? 0,
    snapshot.siteExclusions?.pending ?? false,
    snapshot.siteExclusions?.error ?? false,
  ]);
}
