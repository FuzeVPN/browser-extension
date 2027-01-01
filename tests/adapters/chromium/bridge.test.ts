// SPDX-License-Identifier: MPL-2.0

import {
  configureTrustedStorage,
  extensionApi,
  hasExtensionApi,
  inspectWebRtc,
  registerPlatformEvents,
} from "../../../src/platform/chromium/bridge";
import { SECONDARY_CALL_TIMEOUT_MS } from "../../../src/core/shared/config";

afterEach(() => vi.unstubAllGlobals());

describe("Chromium platform boundary", () => {
  it("resolves the browser API after import and after a fixture changes", () => {
    vi.stubGlobal("chrome", undefined);
    expect(hasExtensionApi()).toBe(false);
    expect(() => extensionApi.runtime).toThrow("Extension API unavailable");
    vi.stubGlobal("chrome", { runtime: { id: "first" } });
    expect(extensionApi.runtime.id).toBe("first");
    vi.stubGlobal("chrome", { runtime: { id: "second" } });
    expect(extensionApi.runtime.id).toBe("second");
  });

  it("does not continue with unprotected storage and can retry a failed initialization", async () => {
    const local = vi
      .fn()
      .mockRejectedValueOnce(new Error("storage policy rejected"))
      .mockResolvedValue(undefined);
    const session = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("chrome", {
      storage: { local: { setAccessLevel: local }, session: { setAccessLevel: session } },
    });
    await expect(configureTrustedStorage()).rejects.toThrow("storage policy rejected");
    await expect(configureTrustedStorage()).resolves.toBeUndefined();
    expect(local).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
    expect(session).toHaveBeenCalledTimes(2);
  });

  it("starts in Chromium 116 to 139, where only session storage has an access level", async () => {
    const session = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("chrome", { storage: { local: {}, session: { setAccessLevel: session } } });
    await expect(configureTrustedStorage()).resolves.toBeUndefined();
    expect(session).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
  });

  it("does not hold a start-up for a storage policy which is never confirmed", async () => {
    vi.useFakeTimers();
    try {
      const confirmed = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("chrome", {
        storage: {
          local: { setAccessLevel: () => new Promise(() => undefined) },
          session: { setAccessLevel: confirmed },
        },
      });
      const refusal = expect(configureTrustedStorage()).rejects.toThrow("native_read_timeout");
      await vi.advanceTimersByTimeAsync(SECONDARY_CALL_TIMEOUT_MS);
      await refusal;
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires both the restrictive WebRTC policy and current ownership", async () => {
    const get = vi.fn();
    vi.stubGlobal("chrome", {
      extension: { isAllowedIncognitoAccess: async () => false },
      privacy: { network: { webRTCIPHandlingPolicy: { get } } },
    });
    // Another extension which keeps exactly this policy owns it as well.
    for (const [value, levelOfControl, expected] of [
      ["disable_non_proxied_udp", "controlled_by_this_extension", true],
      ["disable_non_proxied_udp", "controlled_by_other_extensions", true],
      ["default_public_interface_only", "controlled_by_other_extensions", false],
      ["disable_non_proxied_udp", "controllable_by_this_extension", false],
      ["disable_non_proxied_udp", "not_controllable", false],
    ]) {
      get.mockResolvedValue({ value, levelOfControl });
      expect([value, levelOfControl, await inspectWebRtc()]).toEqual([
        value,
        levelOfControl,
        expected,
      ]);
    }
  });

  it("reports who controls the proxy, and each change of the permissions", () => {
    const listeners: Record<string, (details: unknown) => void> = {};
    const event = (name: string) => ({
      addListener: (listener: (details: unknown) => void) => (listeners[name] = listener),
    });
    vi.stubGlobal("chrome", {
      proxy: { settings: { onChange: event("proxy") }, onProxyError: event("error") },
      permissions: { onRemoved: event("removed"), onAdded: event("added") },
      privacy: {
        network: {
          webRTCIPHandlingPolicy: { onChange: event("webRtc") },
          networkPredictionEnabled: { onChange: event("prediction") },
        },
      },
    });
    const proxyChanged = vi.fn();
    const permissionsChanged = vi.fn();
    registerPlatformEvents({
      proxyChanged,
      permissionsChanged,
      proxyError: vi.fn(),
      privacyChanged: vi.fn(),
      diagnosticsConsentAdded: vi.fn(),
      diagnosticsConsentRemoved: vi.fn(),
    });

    listeners.proxy!({ levelOfControl: "controlled_by_other_extensions" });
    expect(proxyChanged).toHaveBeenCalledExactlyOnceWith("controlled_by_other_extensions");
    listeners.removed!({ origins: ["<all_urls>"] });
    expect(permissionsChanged).toHaveBeenCalledOnce();
    listeners.added!({ origins: ["<all_urls>"] });
    expect(permissionsChanged).toHaveBeenCalledTimes(2);
  });
});
