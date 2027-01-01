// SPDX-License-Identifier: MPL-2.0

import { heldAt, type ExtensionApi, type PlatformEventHandlers } from "../contracts/extension-api";
import { boundedCall } from "../../core/shared/read-deadline";

/** Resolve at access time: imports must not capture an absent API or a test fixture. */
function nativeApi(): typeof chrome {
  if (typeof chrome === "undefined") throw new Error("Extension API unavailable");
  return chrome;
}

export const extensionApi = new Proxy({} as ExtensionApi, {
  get(_target, property) {
    const api = nativeApi();
    return Reflect.get(api, property) as unknown;
  },
});

/** See SilentAlarmWatch: Chrome dates its alarms by a clock which can be set back. */
export const ALARMS_CAN_BE_SILENT = true as boolean;

export function hasExtensionApi(): boolean {
  return typeof chrome !== "undefined" && Boolean(chrome.runtime);
}

export async function configureTrustedStorage(): Promise<void> {
  const api = nativeApi();
  // Chromium has it there since version 140 only. The extension has no content script to keep out.
  const local: Partial<typeof api.storage.local> = api.storage.local;
  // A start-up awaits it before it reads anything, and a stop awaits that start-up.
  await boundedCall(
    Promise.all([
      local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }),
      api.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
    ]),
  );
}

export async function inspectWebRtc(): Promise<boolean> {
  const api = nativeApi();
  // A private window may hold its own override: like the safety inspection, the claim
  // covers every context this extension can reach.
  const contexts = (await api.extension.isAllowedIncognitoAccess()) ? [false, true] : [false];
  const settings = await Promise.all(
    contexts.map((incognito) => api.privacy.network.webRTCIPHandlingPolicy.get({ incognito })),
  );
  return settings.every((setting) => heldAt(setting, "disable_non_proxied_udp"));
}

export function registerPlatformEvents(handlers: PlatformEventHandlers): void {
  const api = nativeApi();
  api.proxy.settings.onChange.addListener((details) =>
    handlers.proxyChanged(details.levelOfControl),
  );
  api.proxy.onProxyError.addListener((details) => handlers.proxyError(details.error));
  api.permissions.onRemoved.addListener(() => handlers.permissionsChanged());
  api.permissions.onAdded.addListener(() => handlers.permissionsChanged());
  api.privacy.network.webRTCIPHandlingPolicy.onChange.addListener(() => handlers.privacyChanged());
  api.privacy.network.networkPredictionEnabled.onChange.addListener(() =>
    handlers.privacyChanged(),
  );
}
