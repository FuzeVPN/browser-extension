// SPDX-License-Identifier: MPL-2.0

import type { Device } from "../../core/api/types";
import type { AppSnapshot } from "../../core/shared/state";

/** The local browser cannot identify another installation on the account. */
export function deviceDisplayName(
  device: Pick<Device, "deviceId" | "kind" | "name">,
  currentDeviceId: string | null,
  currentBrowserLabel: string,
  genericBrowserLabel?: string,
): string {
  return device.kind === "browser_extension" &&
    device.deviceId === currentDeviceId &&
    /^(?:Browser|Chrome|Firefox)$/i.test(device.name)
    ? currentBrowserLabel
    : device.kind === "browser_extension" && /^Browser$/i.test(device.name) && genericBrowserLabel
      ? genericBrowserLabel
      : device.name;
}

export function deviceKindMessageKey(
  device: Pick<Device, "deviceId" | "kind">,
  currentDeviceId: string | null,
  currentBrowserName: string,
): "deviceKindFirefox" | "deviceKindBrowser" | "deviceKindVpn" {
  if (device.kind !== "browser_extension") return "deviceKindVpn";
  return device.deviceId === currentDeviceId && currentBrowserName === "Firefox"
    ? "deviceKindFirefox"
    : "deviceKindBrowser";
}

/** A renewal uses the device of this browser alone: any other one can be deleted meanwhile. */
export function deviceIsHeld(
  deviceId: string,
  next: Pick<AppSnapshot, "status" | "currentDeviceId">,
): boolean {
  if (next.status === "refreshing")
    return next.currentDeviceId === null || deviceId === next.currentDeviceId;
  return next.status === "connecting" || next.status === "disconnecting";
}
