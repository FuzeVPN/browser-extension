// SPDX-License-Identifier: MPL-2.0

import { sameEndpoint, type ProxyChallenger } from "../contracts/proxy";

/** Inspect Firefox's effective request route instead of merely its configured PAC URL. */
export function requestUsesProxy(proxyInfo: unknown, endpoint: ProxyChallenger): boolean {
  if (!proxyInfo || typeof proxyInfo !== "object") return false;
  const route = proxyInfo as { type?: unknown; host?: unknown; port?: unknown };
  return route.type === "https" && validEndpoint(route) && sameEndpoint(route, endpoint);
}

export function validEndpoint(value: unknown): value is ProxyChallenger {
  if (!value || typeof value !== "object") return false;
  const endpoint = value as ProxyChallenger;
  return (
    typeof endpoint.host === "string" &&
    endpoint.host.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(endpoint.host) &&
    !endpoint.host.includes("..") &&
    Number.isInteger(endpoint.port) &&
    endpoint.port >= 1 &&
    endpoint.port <= 65535
  );
}
