// SPDX-License-Identifier: MPL-2.0

import { distinctDisplayNames } from "./distinct-display-names";

/** Keep the complete visible action available to speech input in every locale. */
export function deviceAccessibleName(actionLabel: string, displayName: string): string {
  return `${actionLabel} — ${displayName}`;
}

/** Use the same target name in the visible row, its action and its confirmation. */
export function deviceDisplayNames<T extends { deviceId: string }>(
  devices: readonly T[],
  displayName: (device: T) => string,
  locale: string,
  fallbackName: (device: T) => string,
): ReadonlyMap<string, string> {
  return distinctDisplayNames(
    devices.map((device) => ({
      id: device.deviceId,
      names: [displayName(device), fallbackName(device)],
    })),
    locale,
  );
}
