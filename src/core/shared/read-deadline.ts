// SPDX-License-Identifier: MPL-2.0

export type WaitForRead = <T>(read: Promise<T>) => Promise<T>;

/**
 * All native reads in a decision share one timer. Race each read, so an answer which
 * arrives after expiry cannot continue the decision or commit any of its side effects.
 */
export async function withReadDeadline<T>(
  timeoutMs: number,
  operation: (wait: WaitForRead) => Promise<T>,
): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("native_read_timeout")), timeoutMs);
  });
  try {
    return await operation((read) => Promise.race([read, deadline]));
  } finally {
    clearTimeout(timer);
  }
}
