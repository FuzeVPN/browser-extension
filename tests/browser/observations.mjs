// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";

// Count both attempted and issued sessions. A failed extra attempt is a
// reconnection too, even if the IP address and the last session are unchanged.
export function assertSingleConnection(before, observed) {
  assert.deepEqual(
    observed,
    { attempts: before.attempts + 1, creations: before.creations + 1 },
    "Expected exactly one connection attempt and one new session",
  );
}

export function assertNoApiRequests(requests) {
  assert.deepEqual(requests, [], "Unexpected API request during restoration");
}
