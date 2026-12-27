// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../core/api/types";
import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../core/shared/config";
import {
  boundedCall,
  boundedRead,
  helpfulRead,
  nativeRead,
  unlessSilent,
  withReadDeadline,
} from "../../core/shared/read-deadline";
import {
  MAX_SITE_EXCLUSIONS,
  validateSiteExclusionPolicy,
  type SiteExclusion,
} from "../../core/shared/site-exclusions";

export const PROXY_BYPASS_LIST = ["https://api.fuzevpn.com:443", "<-loopback>"] as const;
// A TLS proxy on the loopback discard port cannot route a browser request directly
// to its destination. Keep the normal exact API exception so recovery can proceed.
export const BLOCKING_PROXY_ENDPOINT = { host: "127.0.0.1", port: 9 } as const;

import {
  ProxyControlError,
  type ProxyControlLevel,
  type ProxyChallenger,
  type ProxyService,
} from "../contracts/proxy";
export {
  ProxyControlError,
  type ProxyControlLevel,
  type ProxyChallenger,
  type ProxyService,
} from "../contracts/proxy";

/** Private windows may have an independent override despite a verified regular setting. */
export async function protectedBrowserContexts(): Promise<boolean[]> {
  return (await chrome.extension.isAllowedIncognitoAccess()) ? [false, true] : [false];
}

export class PlatformProxyService implements ProxyService {
  private readonly usedEndpoints = new Map<string, ProxyChallenger>();
  private endpointStorage: Promise<void> = Promise.resolve();
  private endpointRead?: Promise<void>;
  private exclusions: SiteExclusion[] = [];

  configureExclusions(entries: SiteExclusion[]): void {
    assertExclusions(entries);
    this.exclusions = entries.map((entry) => ({ ...entry }));
  }

  async isExclusionConfiguration(): Promise<boolean> {
    const settings = await this.readSettings();
    return settings.every((current) => this.matchesExclusionConfiguration(current));
  }

  private matchesExclusionConfiguration(
    current: chrome.types.ChromeSettingGetResult<chrome.proxy.ProxyConfig>,
  ): boolean {
    if (current.levelOfControl === "controllable_by_this_extension") return true;
    if (current.levelOfControl !== "controlled_by_this_extension") return false;
    const proxy = current.value.rules?.singleProxy;
    if (
      !proxy ||
      typeof proxy.host !== "string" ||
      !proxy.host ||
      typeof proxy.port !== "number" ||
      !Number.isInteger(proxy.port) ||
      (proxy.port ?? 0) < 1 ||
      (proxy.port ?? 0) > 65535
    ) {
      return false;
    }
    return matches(current.value, { host: proxy.host, port: proxy.port }, this.exclusions);
  }

  /** Updates only a proxy already owned by FuzeVPN; never creates a session or changes its node. */
  async updateExistingExclusions(previous: SiteExclusion[], next: SiteExclusion[]): Promise<void> {
    assertExclusions(previous);
    assertExclusions(next);
    await this.assertProxyControl();
    const current = await nativeRead(() => chrome.proxy.settings.get({ incognito: false }));
    if (current.levelOfControl !== "controlled_by_this_extension") {
      if (current.levelOfControl === "controllable_by_this_extension") return;
      throw new ProxyControlError(current.levelOfControl);
    }
    const proxy = current.value.rules?.singleProxy;
    if (
      !proxy ||
      typeof proxy.host !== "string" ||
      !proxy.host ||
      typeof proxy.port !== "number" ||
      !Number.isInteger(proxy.port) ||
      (proxy.port ?? 0) < 1 ||
      (proxy.port ?? 0) > 65535
    ) {
      throw new ProxyControlError("configuration_rejected");
    }
    const endpoint = { host: proxy.host, port: proxy.port };
    // A worker may have stopped after writing the target configuration.
    if (matches(current.value, endpoint, next)) {
      await this.verifyExclusions(endpoint, next);
      return;
    }
    if (!matches(current.value, endpoint, previous)) {
      throw new ProxyControlError("configuration_rejected");
    }
    await chrome.proxy.settings.set({
      scope: "regular",
      value: { ...current.value, rules: { ...current.value.rules, bypassList: bypassList(next) } },
    });
    await this.verifyExclusions(endpoint, next);
  }

  async getControlLevel(): Promise<ProxyControlLevel> {
    const levels = (await this.readSettings()).map((result) => result.levelOfControl);
    if (levels.includes("not_controllable")) return "not_controllable";
    if (levels.includes("controlled_by_other_extensions")) return "controlled_by_other_extensions";
    return levels.includes("controlled_by_this_extension")
      ? "controlled_by_this_extension"
      : "controllable_by_this_extension";
  }

  async assertControllable(): Promise<void> {
    // Without access to every site, the browser no longer asks this extension for the proxy
    // credentials: each page would fail behind a connection which is said to protect it.
    if (!(await nativeRead(() => chrome.permissions.contains({ origins: ["<all_urls>"] })))) {
      throw new ProxyControlError("host_permissions_required");
    }
    await this.assertProxyControl();
  }

  /** All that the blocking route and its exclusions need: they answer no challenge. */
  private async assertProxyControl(): Promise<void> {
    const level = await this.getControlLevel();
    if (level !== "controllable_by_this_extension" && level !== "controlled_by_this_extension") {
      throw new ProxyControlError(level);
    }
  }

  async isFree(): Promise<boolean> {
    return (await this.readSettings()).every(
      ({ levelOfControl, value }) =>
        levelOfControl === "controlled_by_this_extension" ||
        (levelOfControl === "controllable_by_this_extension" &&
          ["system", "direct", "auto_detect"].includes(value.mode)),
    );
  }

  async apply(session: ProxySession): Promise<void> {
    await this.assertControllable();
    // The endpoint being replaced may have been inherited from an earlier browser
    // session, whose history is gone: its late challenges are still ours to cancel.
    await (
      await this.rememberOwnedEndpoint()
    ).saved;
    // A request may receive its first 407 after this proxy is cleared. Keep only
    // its endpoint (never credentials) for canceling those late challenges.
    await this.rememberEndpoint(session);
    await chrome.proxy.settings.set({
      scope: "regular",
      value: proxyConfig(session, this.exclusions),
    });
    if (!(await this.isActiveConfiguration(session))) {
      throw new ProxyControlError("configuration_rejected");
    }
  }

  async ensureBlockingConfiguration(): Promise<void> {
    await this.assertProxyControl();
    // Refresh and failure handling may retain a real HTTPS proxy. Replacing it
    // would destroy a valid session fallback without strengthening confinement.
    if (await this.isGuardedConfiguration()) return;
    const current = await nativeRead(() => chrome.proxy.settings.get({ incognito: false }));
    // An exclusion recovery may change only the bypass policy. Rebuild that
    // policy without discarding an otherwise usable, already owned TLS node.
    const endpoint =
      current.levelOfControl === "controlled_by_this_extension"
        ? (httpsEndpoint(current.value) ?? BLOCKING_PROXY_ENDPOINT)
        : BLOCKING_PROXY_ENDPOINT;
    this.usedEndpoints.set(endpointKey(endpoint), endpoint);
    await chrome.proxy.settings.set({
      scope: "regular",
      value: proxyConfig(endpoint, this.exclusions),
    });
    await this.verifyExclusions(endpoint, this.exclusions);
  }

  async isGuardedConfiguration(): Promise<boolean> {
    const settings = await this.readSettings();
    const endpoint = settings[0] && httpsEndpoint(settings[0].value);
    if (!endpoint) return false;
    return settings.every(
      (current) =>
        current.levelOfControl === "controlled_by_this_extension" &&
        matches(current.value, endpoint, this.exclusions),
    );
  }

  async clear(): Promise<void> {
    // Its durable copy does not delay the removal: this worker already remembers it.
    await this.rememberOwnedEndpoint();
    await chrome.proxy.settings.clear({ scope: "regular" });
    if (
      (await unlessSilent(this.readSettings()))?.some(
        (result) => result.levelOfControl === "controlled_by_this_extension",
      )
    ) {
      throw new ProxyControlError("configuration_rejected");
    }
  }

  /** Records the endpoint this extension owns before it is replaced or cleared. */
  private async rememberOwnedEndpoint(): Promise<{ saved: Promise<void> }> {
    const current = await helpfulRead(() => chrome.proxy.settings.get({ incognito: false }));
    const endpoint = current?.value.rules?.singleProxy;
    if (
      current?.levelOfControl === "controlled_by_this_extension" &&
      current.value.mode === "fixed_servers" &&
      endpoint?.scheme === "https"
    ) {
      // Also covers a configuration created before endpoint tracking existed.
      // Failure to persist this cancel-only history must not prevent the change.
      return {
        saved: boundedRead(
          this.rememberEndpoint({ host: endpoint.host, port: endpoint.port ?? 443 }),
        ).catch(() => undefined),
      };
    }
    return { saved: Promise.resolve() };
  }

  async isActiveConfiguration(session: ProxySession): Promise<boolean> {
    return (await this.readSettings()).every(
      (result) =>
        result.levelOfControl === "controlled_by_this_extension" &&
        matches(result.value, session, this.exclusions),
    );
  }

  async isConfiguredProxyChallenge(challenger: ProxyChallenger): Promise<boolean> {
    // The authentication handler holds no lock and sets its own, longer deadline.
    return (await this.nativeSettings(await protectedBrowserContexts())).every(
      (result) =>
        result.levelOfControl === "controlled_by_this_extension" &&
        matchesChallenger(result.value, challenger),
    );
  }

  private async readSettings(): Promise<
    chrome.types.ChromeSettingGetResult<chrome.proxy.ProxyConfig>[]
  > {
    const contexts = await nativeRead(protectedBrowserContexts);
    return nativeRead(() => this.nativeSettings(contexts));
  }

  private nativeSettings(
    contexts: boolean[],
  ): Promise<chrome.types.ChromeSettingGetResult<chrome.proxy.ProxyConfig>[]> {
    return Promise.all(contexts.map((incognito) => chrome.proxy.settings.get({ incognito })));
  }

  private async verifyExclusions(
    endpoint: ProxyChallenger,
    entries: SiteExclusion[],
  ): Promise<void> {
    if (
      !(await this.readSettings()).every(
        (result) =>
          result.levelOfControl === "controlled_by_this_extension" &&
          matches(result.value, endpoint, entries),
      )
    ) {
      throw new ProxyControlError("configuration_rejected");
    }
  }

  async wasUsedProxyChallenge(challenger: ProxyChallenger): Promise<boolean> {
    const key = endpointKey(challenger);
    if (this.usedEndpoints.has(key)) return true;
    // Lookups only merge into memory. They must never hold the write queue during removal.
    this.endpointRead ??= this.loadEndpoints().finally(() => {
      this.endpointRead = undefined;
    });
    await this.endpointRead;
    return this.usedEndpoints.has(key);
  }

  private async rememberEndpoint(endpoint: ProxyChallenger): Promise<void> {
    const safe = { host: endpoint.host.toLowerCase(), port: endpoint.port };
    this.usedEndpoints.set(endpointKey(safe), safe);
    await this.withEndpointStorage(async () => {
      await this.loadEndpoints();
      // Session storage survives worker suspension and is cleared with Chrome.
      // Bounded, or one write which does not answer would refuse every later connection.
      await boundedCall(
        chrome.storage.session.set({
          [PROXY_ENDPOINTS_KEY]: [...this.usedEndpoints.values()],
        }),
      );
    });
  }

  private async loadEndpoints(): Promise<void> {
    const stored = await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) =>
      wait(chrome.storage.session.get(PROXY_ENDPOINTS_KEY)),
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
      const endpoint = { host: item.host.toLowerCase(), port: item.port };
      this.usedEndpoints.set(endpointKey(endpoint), endpoint);
    }
  }

  private async withEndpointStorage(operation: () => Promise<void>): Promise<void> {
    const pending = this.endpointStorage.then(operation);
    this.endpointStorage = pending.catch(() => undefined);
    await pending;
  }
}

const PROXY_ENDPOINTS_KEY = "fuzevpnProxyEndpoints";

function endpointKey(endpoint: ProxyChallenger): string {
  return JSON.stringify([endpoint.host.toLowerCase(), endpoint.port]);
}

function httpsEndpoint(value: chrome.proxy.ProxyConfig): ProxyChallenger | null {
  const endpoint = value.rules?.singleProxy;
  if (
    value.mode !== "fixed_servers" ||
    endpoint?.scheme !== "https" ||
    typeof endpoint.host !== "string" ||
    !endpoint.host ||
    typeof endpoint.port !== "number" ||
    !Number.isInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65535
  ) {
    return null;
  }
  return { host: endpoint.host, port: endpoint.port };
}

export function proxyConfig(
  session: ProxyChallenger,
  exclusions: SiteExclusion[] = [],
): chrome.proxy.ProxyConfig {
  assertExclusions(exclusions);
  return {
    mode: "fixed_servers",
    rules: {
      singleProxy: {
        scheme: "https",
        host: session.host,
        port: session.port,
      },
      bypassList: bypassList(exclusions),
    },
  };
}

function matches(
  value: chrome.proxy.ProxyConfig,
  session: ProxyChallenger,
  exclusions: SiteExclusion[],
): boolean {
  const proxy = value.rules?.singleProxy;
  const expectedBypass = bypassList(exclusions);
  return (
    value.mode === "fixed_servers" &&
    proxy?.scheme === "https" &&
    proxy.host.toLowerCase() === session.host.toLowerCase() &&
    proxy.port === session.port &&
    value.rules?.bypassList?.length === expectedBypass.length &&
    expectedBypass.every((rule) => value.rules?.bypassList?.includes(rule)) &&
    !value.pacScript &&
    !value.rules.proxyForHttp &&
    !value.rules.proxyForHttps &&
    !value.rules.proxyForFtp &&
    !value.rules.fallbackProxy
  );
}

function assertExclusions(entries: SiteExclusion[]): void {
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

function bypassList(entries: SiteExclusion[]): string[] {
  // Chrome preserves a DNS root dot in host matching. Cover it explicitly, just
  // as the destination-only DNR rules do, without matching neighboring domains.
  return [
    ...PROXY_BYPASS_LIST,
    ...entries.flatMap(({ domain, includeSubdomains }) =>
      includeSubdomains
        ? [domain, `${domain}.`, `*.${domain}`, `*.${domain}.`]
        : [domain, `${domain}.`],
    ),
  ];
}

function matchesChallenger(value: chrome.proxy.ProxyConfig, challenger: ProxyChallenger): boolean {
  const proxy = value.rules?.singleProxy;
  return (
    value.mode === "fixed_servers" &&
    proxy?.scheme === "https" &&
    proxy.host.toLowerCase() === challenger.host.toLowerCase() &&
    proxy.port === challenger.port
  );
}
