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

/**
 * Check each item in a window which ends before the next planned retry, so that whatever
 * is observed in a window was caused by its checks. The deadline is only read, never moved.
 *
 * `open` waits for the retry of the previous window, if any, and returns the next deadline.
 * `observe` reads what happened since then, and `assertQuiet` judges it. A check which
 * outlasts its window may have met the retry: it proves nothing and is made again, in full,
 * in the next one. Retry delays grow, so a second overrun is a failure.
 */
export async function checkBetweenRetries(
  items,
  { open, check, observe, assertQuiet, now = Date.now },
) {
  const repeated = [];
  let windows = 1;
  let last = 0;
  let deadline = await open();
  const reopen = async () => {
    windows += 1;
    deadline = await open();
  };
  for (const item of items) {
    // Room for twice the previous check: one which was slow alone costs no other window.
    if (now() + last * 2 >= deadline) await reopen();
    for (let overran = false; ; overran = true) {
      const started = now();
      await check(item);
      const observed = await observe();
      const ended = now();
      last = ended - started;
      if (ended < deadline) {
        assertQuiet(observed, item);
        break;
      }
      assert(!overran, `The check of ${item} outlasted two retry windows`);
      repeated.push(item);
      await reopen();
    }
  }
  return { windows, repeated };
}
