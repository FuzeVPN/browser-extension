// SPDX-License-Identifier: MPL-2.0

import {
  NATIVE_READ_PATIENCE_MS,
  SECONDARY_CALL_TIMEOUT_MS,
  SILENT_READ_TIMEOUT_MS,
  STARTUP_PREFLIGHT_TIMEOUT_MS,
} from "./config";

export type WaitForRead = <T>(read: Promise<T>) => Promise<T>;

/** Bound one local read. Apply its result only after this promise fulfills. */
export function boundedRead<T>(read: Promise<T>): Promise<T> {
  return withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) => wait(read));
}

/** How many stops are asked for and not ended, and what gives up each read in progress. */
let stops = 0;
const waiting = new Set<() => void>();
/** One of these stops has waited in full for an answer: it does not for each of the next ones. */
let silent = false;

/** Until the function it returns is called, native reads hold no lock for longer than a stop may wait. */
export function hurryNativeReads(): () => void {
  stops += 1;
  if (stops === 1) for (const hurry of waiting) hurry();
  return () => {
    stops -= 1;
    if (stops === 0) silent = false;
  };
}

/**
 * Bound one read of a native setting, rule or permission. A busy browser takes seconds to
 * answer, which refuses nothing: only a stop shortens that wait. The read is made once more
 * meanwhile, in case its answer was lost, unless a stop has made it useless.
 */
export function nativeRead<T>(read: () => Promise<T>): Promise<T> {
  return patientRead(read, true);
}

/**
 * The same for the first answer of a store, whose disk takes seconds to open while the browser
 * or the machine starts. Its silence says nothing about the settings which a stop reads.
 */
export function diskRead<T>(read: () => Promise<T>): Promise<T> {
  return patientRead(read, false);
}

async function patientRead<T>(read: () => Promise<T>, tellsSilence: boolean): Promise<T> {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number, action: () => void) => timers.push(setTimeout(action, ms));
  let giveUp!: () => void;
  const late = new Promise<T>((resolve, reject) => {
    after(STARTUP_PREFLIGHT_TIMEOUT_MS / 2, () => {
      Promise.resolve().then(read).then(resolve, reject);
    });
    giveUp = () =>
      after(tellsSilence && silent ? SILENT_READ_TIMEOUT_MS : STARTUP_PREFLIGHT_TIMEOUT_MS, () => {
        if (tellsSilence) silent = stops > 0;
        reject(new NativeTimeoutError());
      });
  });
  const hurry = () => {
    clearTimeout(timers[0]);
    giveUp();
  };
  // In two steps: if the first one ends during a sleep, the answer still has the second.
  if (stops > 0) giveUp();
  else after(NATIVE_READ_PATIENCE_MS, giveUp);
  waiting.add(hurry);
  try {
    return await Promise.race([read(), late]);
  } finally {
    waiting.delete(hurry);
    timers.forEach(clearTimeout);
  }
}

/** For what confirms a removal which the browser has accepted: its silence denies nothing. */
export async function unlessSilent<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof NativeTimeoutError) return null;
    throw error;
  }
}

/**
 * A native read which only helps, given up after a second in every case and not made again.
 * A stop counts its silence like that of the others: the reads which follow do not wait for it.
 */
export async function helpfulRead<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await boundedRead(read());
  } catch (error) {
    if (error instanceof NativeTimeoutError) silent = stops > 0;
    return null;
  }
}

/** Bound one native call which is not worth holding a stop or a connection for. */
export function boundedCall<T>(call: Promise<T>): Promise<T> {
  return withReadDeadline(SECONDARY_CALL_TIMEOUT_MS, (wait) => wait(call), CallTimeoutError);
}

/** No answer in time, as opposed to a refusal. A later read may succeed. */
export class NativeTimeoutError extends Error {
  constructor() {
    super("native_read_timeout");
  }
}

/** The call may still take effect: asking for the same change again repairs nothing. */
export class CallTimeoutError extends NativeTimeoutError {}

/**
 * All native reads in a decision share one timer. Race each read, so an answer which
 * arrives after expiry cannot continue the decision or commit any of its side effects.
 */
export async function withReadDeadline<T>(
  timeoutMs: number,
  operation: (wait: WaitForRead) => Promise<T>,
  Timeout = NativeTimeoutError,
): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Timeout()), timeoutMs);
  });
  try {
    return await operation((read) => Promise.race([read, deadline]));
  } finally {
    clearTimeout(timer);
  }
}
