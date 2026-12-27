// SPDX-License-Identifier: MPL-2.0

import { localExpiry, type ProxySession } from "../../core/api/types";
import { PROXY_AUTH_RESTORE_TIMEOUT_MS, PROXY_EXPIRY_MARGIN_MS } from "../../core/shared/config";
import { withReadDeadline, type WaitForRead } from "../../core/shared/read-deadline";
import { protectedBrowserContexts, type ProxyChallenger } from "./proxy-controller";

const MAX_TRACKED_REQUESTS = 4_096;
const REQUEST_PROVENANCE_MS = 5 * 60_000;
const REQUEST_ROUTE_RETRY_MS = 1_000;
/**
 * The routes a worker verified, kept for the browser session so that the next worker
 * knows them from its first instruction. Endpoints only: no credential is stored.
 */
export const VERIFIED_ROUTES_KEY = "fuzevpnVerifiedProxyRoutes";

type RequestRoutes = ReadonlyMap<boolean, ProxyChallenger | null | undefined>;

interface StartedRequest {
  requestId: string;
  startedAt: number;
  tabId: number;
  routeGeneration: number;
  routes: Promise<RequestRoutes>;
  verifiedRoutes: RequestRoutes | null;
  /** For a request which began before this worker had read anything: see register(). */
  inheritedRoutes: Promise<RequestRoutes | null> | null;
}

import type { ProxyAuthDependencies } from "../contracts/proxy-auth";
export type { ProxyAuthDependencies } from "../contracts/proxy-auth";

export class ProxyAuthHandler {
  private readonly attemptedSessionsByRequest = new Map<string, string>();
  private readonly startedRequests = new Map<string, StartedRequest>();
  private requestRoutes: Promise<RequestRoutes> = Promise.resolve(new Map());
  private verifiedRequestRoutes: RequestRoutes | null = null;
  private requestRouteGeneration = 0;
  private pendingRequestRouteRead: Promise<RequestRoutes> | null = null;
  private requestRoutesNeedRecovery = false;
  private nextRequestRouteReadAt = 0;
  private reportedFailureSessionId: string | null = null;
  private inheritedRequestRoutes: Promise<RequestRoutes | null> = Promise.resolve(null);
  private initialRequestRoutesSettled = false;
  private readonly credentialResponses = new WeakMap<
    chrome.webRequest.BlockingResponse,
    { session: ProxySession; request: StartedRequest }
  >();

  constructor(private readonly dependencies: ProxyAuthDependencies) {}

  private get readTimeoutMs(): number {
    return this.dependencies.restoreTimeoutMs ?? PROXY_AUTH_RESTORE_TIMEOUT_MS;
  }

  register(): void {
    // Capture a route generation at request start, not its URL. A historic endpoint
    // alone cannot distinguish a late FuzeVPN 407 from a new request using another
    // extension's proxy. Reads are shared until Chrome reports a setting change.
    this.refreshRequestRoutes();
    // The request which starts a worker began before that worker could read anything,
    // and so did those which arrive while its first read is pending. Their route is
    // nonetheless known when an earlier worker verified it and nothing has changed
    // since: every change of the settings is reported to a worker, which forgets the
    // verified routes before it handles any later request. Routes still kept, and equal
    // to those in place, were therefore in place when these requests began. Without
    // this, the first request after a pause cannot answer the proxy's challenge once a
    // renewal has replaced the credentials the browser remembers, and its page fails.
    this.inheritedRequestRoutes = this.inheritRequestRoutes(this.requestRoutes);
    chrome.proxy.settings.onChange.addListener(() => {
      this.requestRouteGeneration++;
      // Before anything else: no later worker may inherit a route which has changed.
      forgetVerifiedRoutes();
      this.refreshRequestRoutes();
    });
    chrome.webRequest.onBeforeRequest.addListener(
      (details) => {
        this.rememberRequest(details.requestId, details.tabId);
        try {
          this.dependencies.onRequest?.();
        } catch {
          // What a request wakes costs it neither its provenance nor its answer.
        }
        return undefined;
      },
      { urls: ["<all_urls>"] },
    );
    chrome.webRequest.onAuthRequired.addListener(
      (details, callback) => {
        if (!callback) return {};
        void this.handle(details)
          .then(
            (response) => {
              const credentials = this.credentialResponses.get(response);
              // Disconnect can also run between handle() resolving and this callback.
              callback(
                credentials &&
                  (!this.canSendCredentials(credentials.session) ||
                    !this.isRequestProvenanceCurrent(credentials.request))
                  ? { cancel: true }
                  : response,
              );
            },
            () => callback({ cancel: true }),
          )
          // A closed channel cannot receive a second reply.
          .catch(() => undefined);
        return undefined;
      },
      { urls: ["<all_urls>"] },
      ["asyncBlocking"],
    );
    chrome.webRequest.onCompleted.addListener((details) => this.cleanup(details.requestId), {
      urls: ["<all_urls>"],
    });
    chrome.webRequest.onErrorOccurred.addListener((details) => this.cleanup(details.requestId), {
      urls: ["<all_urls>"],
    });
  }

  async handle(
    details: chrome.webRequest.OnAuthRequiredDetails,
  ): Promise<chrome.webRequest.BlockingResponse> {
    if (!details.isProxy) return {};
    return withReadDeadline(this.readTimeoutMs, (wait) => this.decide(details, wait)).catch(() => ({
      cancel: true,
    }));
  }

  private async decide(
    details: chrome.webRequest.OnAuthRequiredDetails,
    wait: WaitForRead,
  ): Promise<chrome.webRequest.BlockingResponse> {
    // Capture ownership before waiting for startup restoration. The recovery
    // path may clear the stale proxy before it reports that no credentials are
    // available, but Chrome must still not display a login prompt for it.
    const configuredByFuzeVpn = await wait(
      this.dependencies.isConfiguredProxyChallenge(details.challenger).catch(() => false),
    );
    if (!configuredByFuzeVpn) {
      if (this.attemptedSessionsByRequest.has(details.requestId)) return { cancel: true };
      // An unavailable history is unknown. Let handle() cancel this request.
      const usedByFuzeVpn = await wait(this.dependencies.wasUsedProxyChallenge(details.challenger));
      if (!usedByFuzeVpn) return {};
      const started = this.startedRequests.get(details.requestId);
      if (this.isRequestProvenanceCurrent(started)) {
        // A pending route read can observe settings newer than the request. A
        // setting change also invalidates evidence while the tab scope is read.
        if (
          (await wait(startedOnDifferentRoute(started, details.challenger))) &&
          this.isRequestProvenanceCurrent(started)
        )
          return {};
      }
      // Requests already in flight when a worker starts have no onBeforeRequest
      // record. Preserve cancel-only recovery for those potentially late 407s.
      return { cancel: true };
    }
    const started = this.startedRequests.get(details.requestId);
    // Current proxy settings cannot establish how an already pending request
    // reached its challenger. In particular, taking over an HTTP proxy with HTTPS
    // at the same endpoint must not release credentials on its old cleartext TCP
    // connection. Only a settled TLS route observed before request start is proof.
    if (
      !this.isRequestProvenanceCurrent(started) ||
      !(await wait(startedOnVerifiedRoute(started, details.challenger))) ||
      !this.isRequestProvenanceCurrent(started)
    )
      return { cancel: true };
    const session = await wait(this.dependencies.getSession());
    if (!session || !this.canSendCredentials(session)) return { cancel: true };
    if (!challengerMatches(details.challenger, session)) return { cancel: true };
    if (!(await wait(this.dependencies.isConfiguredProxyChallenge(details.challenger))))
      return { cancel: true };
    // The final ownership read is asynchronous: never emit credentials captured
    // before a disconnect, expiration or session replacement during that read.
    if (!this.canSendCredentials(session) || !this.isRequestProvenanceCurrent(started))
      return { cancel: true };
    if (this.attemptedSessionsByRequest.get(details.requestId) === session.id) {
      this.reportAuthenticationFailure(session);
      return { cancel: true };
    }
    this.attemptedSessionsByRequest.set(details.requestId, session.id);
    const response = {
      authCredentials: { username: session.username, password: session.password },
    };
    this.credentialResponses.set(response, { session, request: started });
    return response;
  }

  cleanup(requestId: string): void {
    this.attemptedSessionsByRequest.delete(requestId);
    this.startedRequests.delete(requestId);
  }

  private inheritRequestRoutes(initial: Promise<RequestRoutes>): Promise<RequestRoutes | null> {
    // Asked for now: what this worker keeps later is written after this read.
    const kept = withReadDeadline(this.readTimeoutMs, (wait) => wait(readVerifiedRoutes()));
    const settled = () => {
      this.initialRequestRoutesSettled = true;
    };
    void initial.then(settled, settled);
    return Promise.all([kept, initial]).then(
      ([verified, routes]) =>
        this.requestRouteGeneration === 0 && verified !== null && sameRoutes(verified, routes)
          ? routes
          : null,
      () => null,
    );
  }

  private refreshRequestRoutes(invalidate = true): void {
    const generation = this.requestRouteGeneration;
    // A pending read may observe a configuration installed after onBeforeRequest.
    // Never attach its eventual result to requests that have already started.
    if (invalidate) this.verifiedRequestRoutes = null;
    this.requestRoutesNeedRecovery = false;
    this.nextRequestRouteReadAt = this.dependencies.now() + REQUEST_ROUTE_RETRY_MS;
    const pending = withReadDeadline(this.readTimeoutMs, readRequestRoutes);
    this.requestRoutes = pending;
    this.pendingRequestRouteRead = pending;
    void pending
      .then((routes) => {
        if (generation !== this.requestRouteGeneration || this.requestRoutes !== pending) return;
        this.verifiedRequestRoutes = routes;
        this.requestRoutesNeedRecovery =
          routes.size === 0 || [...routes.values()].some((route) => route === undefined);
        // What the next worker may rely on: this extension's HTTPS proxy in every scope.
        keepVerifiedRoutes(routes);
      })
      .catch(() => {
        if (generation === this.requestRouteGeneration && this.requestRoutes === pending)
          this.requestRoutesNeedRecovery = true;
      })
      .finally(() => {
        if (this.pendingRequestRouteRead === pending) this.pendingRequestRouteRead = null;
      });
  }

  private isRequestProvenanceCurrent(
    started: StartedRequest | undefined,
  ): started is StartedRequest {
    if (started?.routeGeneration !== this.requestRouteGeneration) return false;
    // Terminal cleanup and eviction revoke a record that pending reads still hold.
    if (this.startedRequests.get(started.requestId) !== started) return false;
    const age = this.dependencies.now() - started.startedAt;
    return age >= 0 && age < REQUEST_PROVENANCE_MS;
  }

  private rememberRequest(requestId: string, tabId: number): void {
    // Redirects retain their request ID and original provenance. Bound abandoned
    // requests as well as relying on onCompleted/onErrorOccurred for cleanup.
    if (this.startedRequests.has(requestId)) return;
    const now = this.dependencies.now();
    for (const [id, request] of this.startedRequests) {
      if (
        this.startedRequests.size < MAX_TRACKED_REQUESTS &&
        now - request.startedAt < REQUEST_PROVENANCE_MS
      )
        break;
      // Attempts are recorded only under registered provenance: evict both.
      this.cleanup(id);
    }
    this.startedRequests.set(requestId, {
      requestId,
      startedAt: now,
      tabId,
      routeGeneration: this.requestRouteGeneration,
      routes: this.requestRoutes,
      verifiedRoutes: this.verifiedRequestRoutes,
      inheritedRoutes:
        this.requestRouteGeneration === 0 && !this.initialRequestRoutesSettled
          ? this.inheritedRequestRoutes
          : null,
    });
    // The triggering request keeps its original evidence. Retry unknown scopes
    // only for later requests, with one shared read and no autonomous retry loop.
    if (
      this.requestRoutesNeedRecovery &&
      !this.pendingRequestRouteRead &&
      now >= this.nextRequestRouteReadAt
    )
      this.refreshRequestRoutes(false);
  }

  private reportAuthenticationFailure(session: ProxySession): void {
    if (
      !this.dependencies.onAuthenticationFailure ||
      this.reportedFailureSessionId === session.id
    ) {
      return;
    }
    this.reportedFailureSessionId = session.id;
    // Cancel the challenged request independently of any storage/network work in
    // recovery. Concurrent rejected requests report this session only once.
    void Promise.resolve()
      .then(async () => {
        if (!this.canSendCredentials(session)) return;
        // Bound the read holding the report latch. A late reply cannot notify the owner.
        const owned = await withReadDeadline(this.readTimeoutMs, (wait) =>
          wait(this.dependencies.isConfiguredProxyChallenge(session)),
        ).catch(() => false);
        if (!owned || !this.canSendCredentials(session)) return;
        await this.dependencies.onAuthenticationFailure?.(session);
      })
      .catch(() => {
        // Do not log the rejected error: it could contain proxy credentials.
        console.warn("FuzeVPN: proxy authentication recovery failed.");
      })
      .finally(() => {
        // The latch only merges concurrent rejections. A session its owner kept after
        // this report can be refused, and reported, again.
        if (this.reportedFailureSessionId === session.id) this.reportedFailureSessionId = null;
      });
  }

  private canSendCredentials(session: ProxySession): boolean {
    const expires = localExpiry(session);
    return (
      Number.isFinite(expires) &&
      expires > this.dependencies.now() + PROXY_EXPIRY_MARGIN_MS &&
      this.dependencies.isSessionCurrent(session)
    );
  }
}

async function startedOnDifferentRoute(
  started: StartedRequest,
  challenger: ProxyChallenger,
): Promise<boolean> {
  return startedRouteSatisfies(
    started,
    (route) => route === null || (route !== undefined && !sameEndpoint(route, challenger)),
  );
}

async function startedOnVerifiedRoute(
  started: StartedRequest,
  challenger: ProxyChallenger,
): Promise<boolean> {
  return startedRouteSatisfies(
    started,
    (route) => route !== null && route !== undefined && sameEndpoint(route, challenger),
    true,
  );
}

async function startedRouteSatisfies(
  started: StartedRequest,
  satisfies: (route: ProxyChallenger | null | undefined) => boolean,
  verifiedOnly = false,
): Promise<boolean> {
  const routes = verifiedOnly
    ? (started.verifiedRoutes ?? (await started.inheritedRoutes))
    : await started.routes;
  if (!routes) return false;
  if (routes.size === 1 && routes.has(false)) return satisfies(routes.get(false));
  if (!routes.has(false) || !routes.has(true)) return false;
  const regular = satisfies(routes.get(false));
  const privateWindow = satisfies(routes.get(true));
  if (regular === privateWindow) return regular;
  // webRequest has no incognito field. Only a mixed-scope challenge needs the
  // tab's basic incognito flag; no URL/title or additional permission is needed.
  if (started.tabId < 0) return false;
  try {
    const tab = await chrome.tabs.get(started.tabId);
    return typeof tab.incognito === "boolean" && (tab.incognito ? privateWindow : regular);
  } catch {
    return false;
  }
}

async function readRequestRoutes(wait: WaitForRead): Promise<RequestRoutes> {
  const contexts = await wait(protectedBrowserContexts()).catch(() => []);
  const routes = new Map<boolean, ProxyChallenger | null | undefined>();
  await Promise.all(
    contexts.map(async (incognito) => {
      routes.set(incognito, undefined);
      try {
        const setting = await wait(chrome.proxy.settings.get({ incognito }));
        const proxy = setting.value.rules?.singleProxy;
        if (setting.levelOfControl !== "controlled_by_this_extension") {
          routes.set(incognito, null);
        } else if (
          setting.value.mode === "fixed_servers" &&
          proxy?.scheme === "https" &&
          typeof proxy.host === "string" &&
          proxy.host.length > 0 &&
          typeof proxy.port === "number" &&
          Number.isInteger(proxy.port) &&
          proxy.port > 0 &&
          proxy.port <= 65535
        ) {
          routes.set(incognito, { host: proxy.host, port: proxy.port });
        }
      } catch {
        // Undefined scope means unknown, never evidence of foreign ownership.
      }
    }),
  );
  return routes;
}

type KeptRoute = [incognito: boolean, host: string, port: number];

/** Kept only when every scope is routed by this extension's HTTPS proxy; else forgotten. */
function keepVerifiedRoutes(routes: RequestRoutes): void {
  const kept: KeptRoute[] = [];
  for (const [incognito, route] of routes) {
    if (!route) {
      forgetVerifiedRoutes();
      return;
    }
    kept.push([incognito, route.host, route.port]);
  }
  if (kept.length === 0) {
    forgetVerifiedRoutes();
    return;
  }
  try {
    void chrome.storage.session.set({ [VERIFIED_ROUTES_KEY]: kept }).catch(() => undefined);
  } catch {
    // Routes which are not kept are only not inherited: the next worker verifies its own.
  }
}

function forgetVerifiedRoutes(): void {
  try {
    void chrome.storage.session.remove(VERIFIED_ROUTES_KEY).catch(() => undefined);
  } catch {
    // Without session storage nothing was kept, and nothing is inherited.
  }
}

/** Null when nothing usable is kept: nothing is then known of earlier requests. */
async function readVerifiedRoutes(): Promise<RequestRoutes | null> {
  try {
    const stored = await chrome.storage.session.get(VERIFIED_ROUTES_KEY);
    const kept: unknown = stored[VERIFIED_ROUTES_KEY];
    if (!Array.isArray(kept) || kept.length === 0 || kept.length > 2) return null;
    const routes = new Map<boolean, ProxyChallenger>();
    for (const entry of kept as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 3) return null;
      const [incognito, host, port] = entry as unknown[];
      if (
        typeof incognito !== "boolean" ||
        routes.has(incognito) ||
        typeof host !== "string" ||
        host.length === 0 ||
        typeof port !== "number" ||
        !Number.isInteger(port) ||
        port <= 0 ||
        port > 65535
      )
        return null;
      routes.set(incognito, { host, port });
    }
    return routes;
  } catch {
    return null;
  }
}

/** The same scopes, each routed by the same HTTPS proxy of this extension. */
function sameRoutes(verified: RequestRoutes, routes: RequestRoutes): boolean {
  if (verified.size !== routes.size) return false;
  for (const [incognito, route] of routes) {
    const kept = verified.get(incognito);
    if (!route || !kept || !sameEndpoint(route, kept)) return false;
  }
  return true;
}

function sameEndpoint(left: ProxyChallenger, right: ProxyChallenger): boolean {
  return left.host.toLowerCase() === right.host.toLowerCase() && left.port === right.port;
}

export function challengerMatches(
  challenger: chrome.webRequest.OnAuthRequiredDetails["challenger"],
  session: ProxySession,
): boolean {
  return (
    challenger.host.toLowerCase() === session.host.toLowerCase() && challenger.port === session.port
  );
}
