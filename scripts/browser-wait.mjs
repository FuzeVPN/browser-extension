// SPDX-License-Identifier: MPL-2.0

/** Poll asynchronous browser reads without treating their Promise as a match.
 * Return the matching value so assertions inspect the state that satisfied the wait. */
export async function waitForRead(
  read,
  matches,
  { timeoutMs = 30000, intervalMs = 25, message = "Timed out waiting for browser state" } = {},
) {
  const timeoutError = new Error(message);
  const expiresAt = performance.now() + timeoutMs;
  let stopped = false;
  let deadlineTimer;
  let pollingTimer;
  // Timers can run after queued promise continuations. A late successful
  // result must still fail if the event loop was busy at the deadline.
  function checkDeadline() {
    if (stopped || performance.now() >= expiresAt) throw timeoutError;
  }
  async function poll() {
    for (;;) {
      checkDeadline();
      const value = await read();
      checkDeadline();
      const matched = await matches(value);
      checkDeadline();
      if (matched) return value;
      await new Promise((resolve) => {
        pollingTimer = setTimeout(resolve, intervalMs);
      });
    }
  }
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        deadlineTimer = setTimeout(() => reject(timeoutError), timeoutMs);
      }),
      poll(),
    ]);
  } finally {
    stopped = true;
    clearTimeout(deadlineTimer);
    clearTimeout(pollingTimer);
  }
}

// In these fresh-profile tests the popup can already show the account while
// the worker is finalizing sign-in. A connect command can then be superseded.
export async function waitForPopupSignIn(read) {
  const state = await waitForRead(read, (current) => current.webLoginPending === false, {
    message: "Sign-in did not finish after the account view appeared",
  });
  if (!state.profile || state.status !== "disconnected") {
    throw new Error("Unexpected state after sign-in: expected a profile and a disconnected VPN");
  }
  return state;
}

export function waitForFirefox(read, predicate, label, timeout = 15000) {
  return waitForRead(read, predicate, {
    timeoutMs: timeout,
    intervalMs: 100,
    message: `Firefox timed out after ${timeout} ms: ${label}`,
  });
}
