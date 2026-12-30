// SPDX-License-Identifier: MPL-2.0

import { API_BASE_URL, ROUTE_GUARD_RESTORE_TIMEOUT_MS } from "../../core/shared/config";
import { NativeTimeoutError } from "../../core/shared/read-deadline";
import { normalizeSavedExclusion, type SiteExclusion } from "../../core/shared/site-exclusions";
import { requestUsesProxy } from "./proxy-controller";

import type { RouteGuardDependencies, RouteGuardState } from "../contracts/route-guard";
export type { RouteGuardState, RouteGuardDependencies } from "../contracts/route-guard";

/** Firefox exposes proxyInfo at runtime; its generated community typings omit it. */
export interface GuardedRequest {
  url: string;
  type: browser.webRequest.ResourceType;
  originUrl?: string;
  documentUrl?: string;
  proxyInfo?: unknown;
}

const { origin: API_ORIGIN, hostname: API_HOST } = new URL(API_BASE_URL);
const REQUEST_FILTER: browser.webRequest.RequestFilter = {
  urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"],
};
/** How many times a decision reads the state again when it changed, or expired, meanwhile. */
const STATE_REREADS = 3;

/** Complements persistent DNR rules when a PAC fails or Firefox selects a direct route. */
export class PlatformRouteGuard {
  constructor(private readonly dependencies: RouteGuardDependencies) {}

  /** Called during background evaluation, before any awaited initialization. */
  register(): void {
    browser.webRequest.onBeforeRequest.addListener(
      (details) => this.decide(details, false),
      REQUEST_FILTER,
      ["blocking"],
    );
    browser.webRequest.onBeforeSendHeaders.addListener(
      (details) => this.decide(details, true),
      REQUEST_FILTER,
      ["blocking"],
    );
  }

  async decide(
    details: GuardedRequest,
    routeResolved: boolean,
  ): Promise<browser.webRequest.BlockingResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const destination = new URL(details.url);
      if (!["http:", "https:", "ws:", "wss:"].includes(destination.protocol)) return {};
      // Origin equality alone treats every opaque moz-extension origin as "null" in
      // some URL implementations. Compare protocol and UUID hostname explicitly.
      if (isOwnApiRequest(details, destination, this.dependencies.extensionRoot())) return {};
      // Set before the read it bounds: the request which opens a shared read expires first.
      let expired = false;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error("route_restore_timeout"));
        }, this.dependencies.restoreTimeoutMs ?? ROUTE_GUARD_RESTORE_TIMEOUT_MS);
      });
      const state = await Promise.race([deadline, this.readCurrentState(() => expired)]);
      // Checked at the decision itself, which nothing interrupts from here on.
      if (!state?.isCurrent()) return { cancel: true };
      if (state.mode === "off") return {};
      // A website must never receive the API's direct-route exception, including
      // navigation, images, fetches and redirects to the otherwise authorized API.
      if (destination.hostname.replace(/\.$/, "") === API_HOST) return { cancel: true };
      if (isExcluded(destination.hostname, state.exclusions)) return {};
      if (state.mode === "block") return { cancel: true };
      // onBeforeRequest can precede proxy resolution. A reported wrong route is
      // rejected immediately; absent information MUST be checked at headers.
      if (!routeResolved && details.proxyInfo === undefined) return {};
      return requestUsesProxy(details.proxyInfo, state.endpoint) ? {} : { cancel: true };
    } catch {
      return { cancel: true };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * The state a decision rests on must still be the current one once it is read. A
   * renewal or a setting which changes meanwhile calls for another read, not for the
   * request to fail: it is decided by the new state, as any later request is. Null when
   * the state keeps changing, which is refused. A shared read which expires was given up
   * for the request which opened it: a later one reads again within its own deadline.
   */
  private async readCurrentState(expired: () => boolean): Promise<RouteGuardState | null> {
    for (let read = 0; read <= STATE_REREADS; read++) {
      try {
        const state = await this.dependencies.readState();
        if (state.isCurrent()) return state;
      } catch (error) {
        if (!(error instanceof NativeTimeoutError) || expired()) throw error;
      }
    }
    return null;
  }
}

function isOwnApiRequest(details: GuardedRequest, destination: URL, root: string): boolean {
  if (
    destination.origin !== API_ORIGIN ||
    destination.username ||
    destination.password ||
    details.type !== "xmlhttprequest" ||
    !details.originUrl
  )
    return false;
  const origin = new URL(details.originUrl);
  const extension = new URL(root);
  return (
    extension.protocol === "moz-extension:" &&
    origin.protocol === extension.protocol &&
    origin.hostname === extension.hostname &&
    !origin.username &&
    !origin.password &&
    !origin.port
  );
}

// Requests sharing a route snapshot share its entries. Keep only the validated values
// for the lifetime of each entry. A change to either field requires a fresh check.
const validated = new WeakMap<SiteExclusion, Readonly<SiteExclusion>>();

function checkedExclusion(entry: SiteExclusion): Readonly<SiteExclusion> {
  const { domain, includeSubdomains } = entry;
  const previous = validated.get(entry);
  if (previous) {
    if (previous.domain === domain && previous.includeSubdomains === includeSubdomains)
      return previous;
    validated.delete(entry);
  }
  // A saved site can have become a public suffix since it was chosen.
  const normalized = normalizeSavedExclusion(domain, includeSubdomains);
  if (normalized.domain !== domain) throw new Error("invalid_site_exclusions");
  validated.set(entry, normalized);
  return normalized;
}

function isExcluded(hostname: string, exclusions: SiteExclusion[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return exclusions.some((entry) => {
    const { domain, includeSubdomains } = checkedExclusion(entry);
    return host === domain || (includeSubdomains && host.endsWith(`.${domain}`));
  });
}
