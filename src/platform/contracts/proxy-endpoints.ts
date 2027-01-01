// SPDX-License-Identifier: MPL-2.0

import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../core/shared/config";
import { boundedCall, withReadDeadline } from "../../core/shared/read-deadline";
import {
  MAX_SITE_EXCLUSIONS,
  validateSiteExclusionPolicy,
  type SiteExclusion,
} from "../../core/shared/site-exclusions";
import type { StorageArea } from "./extension-api";
import { ProxyControlError, type ProxyChallenger } from "./proxy";

const PROXY_ENDPOINTS_KEY = "fuzevpnProxyEndpoints";

/** The proxies used since the browser started: their late challenges are ours to cancel. */
export class ProxyEndpointHistory {
  private readonly endpoints = new Map<string, ProxyChallenger>();
  private writes: Promise<void> = Promise.resolve();
  private reading?: Promise<void>;

  constructor(private readonly storage: () => Pick<StorageArea, "get" | "set">) {}

  add(endpoint: ProxyChallenger): void {
    this.endpoints.set(endpointKey(endpoint), endpoint);
  }

  async has(challenger: ProxyChallenger): Promise<boolean> {
    const key = endpointKey(challenger);
    if (this.endpoints.has(key)) return true;
    // Lookups only merge into memory. They must never hold the write queue during removal.
    this.reading ??= this.load().finally(() => {
      this.reading = undefined;
    });
    await this.reading;
    return this.endpoints.has(key);
  }

  async remember(endpoint: ProxyChallenger): Promise<void> {
    const safe = { host: endpoint.host.toLowerCase(), port: endpoint.port };
    this.add(safe);
    await this.withStorage(async () => {
      await this.load();
      // Session storage survives worker suspension and is cleared with the browser.
      // Bounded, or one write which does not answer would refuse every later connection.
      await boundedCall(
        this.storage().set({
          [PROXY_ENDPOINTS_KEY]: [...this.endpoints.values()],
        }),
      );
    });
  }

  private async load(): Promise<void> {
    const stored = await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) =>
      wait(this.storage().get(PROXY_ENDPOINTS_KEY)),
    );
    const values: unknown = stored[PROXY_ENDPOINTS_KEY];
    if (!Array.isArray(values)) return;
    for (const value of values as unknown[]) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      if (
        typeof item.host !== "string" ||
        !item.host ||
        item.host.length > 253 ||
        typeof item.port !== "number" ||
        !Number.isInteger(item.port) ||
        item.port < 1 ||
        item.port > 65535
      )
        continue;
      this.add({ host: item.host.toLowerCase(), port: item.port });
    }
  }

  private async withStorage(operation: () => Promise<void>): Promise<void> {
    const pending = this.writes.then(operation);
    this.writes = pending.catch(() => undefined);
    await pending;
  }
}

function endpointKey(endpoint: ProxyChallenger): string {
  return JSON.stringify([endpoint.host.toLowerCase(), endpoint.port]);
}

export function assertExclusions(entries: SiteExclusion[]): void {
  // A transaction can intersect two 100-entry user policies into 198 routes.
  // Reuse the user validator per bounded segment, then enforce global uniqueness.
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_SITE_EXCLUSIONS * 2 ||
    !validateSiteExclusionPolicy({
      revision: 0,
      enabled: true,
      entries: entries.slice(0, MAX_SITE_EXCLUSIONS),
    }) ||
    !validateSiteExclusionPolicy({
      revision: 0,
      enabled: true,
      entries: entries.slice(MAX_SITE_EXCLUSIONS),
    }) ||
    new Set(entries.map((entry) => entry.domain)).size !== entries.length
  ) {
    throw new ProxyControlError("configuration_rejected");
  }
}
