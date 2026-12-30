// SPDX-License-Identifier: MPL-2.0

export interface NetworkObservation {
  status: "idle" | "checking" | "ready" | "unavailable";
  mode: "direct" | "vpn" | null;
  ip: string | null;
  checkedAt: number | null;
  latencyMs: number | null;
  locationId: string | null;
}

export const EMPTY_NETWORK_OBSERVATION: NetworkObservation = {
  status: "idle",
  mode: null,
  ip: null,
  checkedAt: null,
  latencyMs: null,
  locationId: null,
};
