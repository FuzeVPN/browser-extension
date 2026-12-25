// SPDX-License-Identifier: MPL-2.0

import { withReadDeadline } from "../../core/shared/read-deadline";
import type { BrowserEnvironment } from "../contracts/environment";
export type { BrowserEnvironment, BrowserName } from "../contracts/environment";

const DETECTION_TIMEOUT_MS = 500;

export async function detectBrowserEnvironment(
  source: unknown = typeof navigator === "undefined" ? undefined : navigator,
): Promise<BrowserEnvironment> {
  const environment: BrowserEnvironment = { browserName: "unknown" };
  try {
    const info = await withReadDeadline(DETECTION_TIMEOUT_MS, (wait) =>
      wait(browser.runtime.getBrowserInfo()),
    );
    if (isVersion(info.version)) return { ...environment, browserVersion: info.version };
  } catch {
    /* Keep the server-compatible name even when the optional API is absent or silent. */
  }
  const userAgent =
    source !== null && typeof source === "object" && "userAgent" in source
      ? source.userAgent
      : undefined;
  const version =
    typeof userAgent === "string"
      ? /Firefox\/([0-9]{1,5}(?:\.[0-9]{1,5}){0,3})(?:\s|$)/.exec(userAgent)?.[1]
      : undefined;
  return { ...environment, ...(isVersion(version) ? { browserVersion: version } : {}) };
}

export function browserDeviceName(_environment: BrowserEnvironment): string {
  return "Firefox";
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}$/.test(value);
}
