// SPDX-License-Identifier: MPL-2.0

import { httpDate } from "../shared/http-date";
import {
  EMPTY_NETWORK_OBSERVATION,
  NETWORK_OBSERVATION_CACHE_MS as CACHE_MS,
  NETWORK_OBSERVATION_POLL_MS,
  NETWORK_OBSERVATION_TIMEOUT_MS as TIMEOUT_MS,
  networkRouteKey,
  type NetworkObservation,
} from "../shared/network";
import { boundedRead } from "../shared/read-deadline";
import type { AppSnapshot } from "../shared/state";

export const IP_ENDPOINT = "https://api.ipify.org?format=json";
export const FALLBACK_IP_ENDPOINT = "https://ipv4.icanhazip.com/";
/**
 * The longest a provider is left alone after it asked to be. A provider which asks for
 * a day, or names a date which a wrong clock makes distant, would otherwise leave the
 * address unknown for as long: it is asked again, once, after this.
 */
const MAX_PROVIDER_COOLDOWN_MS = 10 * 60_000;
const MAX_STORED_COOLDOWNS = 256;
const PROVIDER_TIMEOUT_MS = 3_000;
const FALLBACK_HEDGE_MS = 750;
const VPN_RETRY_DELAY_MS = 500;
const MAX_RESPONSE_BYTES = 1_024;

type RouteMode = "direct" | "vpn";

interface CooldownStorage {
  read(): Promise<unknown>;
  write(value: [string, number][]): Promise<void>;
}

/**
 * Only provider deadlines are shared between the popup and fresh diagnostic probes.
 * The session copy uses the browser's monotonic timeline across worker time origins.
 * Neither an observed address nor its latency is included.
 */
export class NetworkCooldowns {
  private readonly deadlines = new Map<string, number>();
  private initialization: Promise<void> | null = null;
  private writes = Promise.resolve();

  constructor(private readonly storage?: CooldownStorage) {}

  initialize(): Promise<void> {
    this.initialization ??= this.restore().catch(() => {
      // Keep using in-memory delays and retry the read before the next probe.
      this.initialization = null;
    });
    return this.initialization;
  }

  private async restore(): Promise<void> {
    if (!this.storage) return;
    const stored = await boundedRead(this.storage.read());
    if (!Array.isArray(stored)) return;
    const now = performance.now();
    for (const entry of stored.slice(-MAX_STORED_COOLDOWNS) as unknown[]) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, deadline] = entry as unknown[];
      if (
        typeof key !== "string" ||
        key.length > 256 ||
        !(key.endsWith(`|${IP_ENDPOINT}`) || key.endsWith(`|${FALLBACK_IP_ENDPOINT}`)) ||
        !(key.startsWith("direct|") || key.startsWith("vpn:")) ||
        typeof deadline !== "number" ||
        !Number.isFinite(deadline)
      )
        continue;
      const until = deadline - performance.timeOrigin;
      if (until > now && until <= now + MAX_PROVIDER_COOLDOWN_MS)
        this.deadlines.set(key, Math.max(until, this.get(key)));
    }
  }

  get(key: string): number {
    return this.deadlines.get(key) ?? 0;
  }

  defer(key: string, now: number, delay: number): void {
    for (const [id, until] of this.deadlines) if (until <= now) this.deadlines.delete(id);
    this.deadlines.set(key, Math.max(this.get(key), now + delay));
    const storage = this.storage;
    if (!storage || !this.initialization) return;
    // Serialize the two providers' updates, without holding up either measurement.
    this.writes = this.writes
      .then(() =>
        storage.write(
          [...this.deadlines]
            .slice(-MAX_STORED_COOLDOWNS)
            .map(([id, until]) => [id, performance.timeOrigin + until]),
        ),
      )
      .catch(() => undefined);
  }
}

interface NetworkObserverOptions {
  getSnapshot(): AppSnapshot;
  verifyRoute(mode: RouteMode): Promise<boolean>;
  onChanged(): void;
  /**
   * The IPv4 last measured through a VPN location. It is displayed at once while the
   * measurement of the new route runs, and is never reported as a measurement itself.
   */
  recall?(locationId: string): string | null;
  fetch?: typeof fetch;
  now?: () => number;
  useFallback?: boolean;
  cooldowns?: NetworkCooldowns;
}

class UnverifiedRouteError extends Error {}
class TransportObservationError extends Error {}

interface PendingObservation {
  revision: number;
  sent: boolean;
  abort: AbortController;
  promise: Promise<void>;
}

/** An on-demand observation of the current route, never an exemption from it. */
export class NetworkObserver {
  private state: NetworkObservation = { ...EMPTY_NETWORK_OBSERVATION };
  private routeKey: string | null = null;
  private revision = 0;
  private pending: PendingObservation | null = null;
  // Deadlines share the elapsed clock. Only checkedAt and HTTP dates use wall time.
  private cacheUntil = 0;
  private readonly cooldowns: NetworkCooldowns;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly elapsedNow: () => number;

  constructor(private readonly options: NetworkObserverOptions) {
    this.cooldowns = options.cooldowns ?? new NetworkCooldowns();
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.elapsedNow = options.now ?? (() => performance.now());
  }

  getState(): NetworkObservation {
    return { ...this.state };
  }

  observe(snapshot: AppSnapshot): void {
    const nextKey = networkRouteKey(snapshot);
    if (nextKey === this.routeKey) return;
    this.routeKey = nextKey;
    this.revision += 1;
    this.pending?.abort.abort();
    this.pending = null;
    this.cacheUntil = 0;
    const mode = eligibleMode(snapshot);
    const locationId = mode === "vpn" ? snapshot.activeLocationId : null;
    this.replace({
      ...EMPTY_NETWORK_OBSERVATION,
      mode,
      locationId,
      ip: this.remembered(mode, locationId),
    });
  }

  /**
   * The memory may finish loading or expire after a route was first observed.
   * During a check only revalidate a preview which was already on display.
   */
  remind(): void {
    const checkingPreview = this.state.status === "checking" && this.state.ip !== null;
    if (
      this.state.mode !== "vpn" ||
      this.state.checkedAt !== null ||
      (this.state.status !== "idle" && !checkingPreview)
    )
      return;
    if (this.routeKey !== networkRouteKey(this.options.getSnapshot())) return;
    const ip = this.remembered(this.state.mode, this.state.locationId);
    if (ip !== this.state.ip) this.replace({ ...this.state, ip });
  }

  /** Only for a VPN location, and only an address which could have been measured. */
  private remembered(mode: RouteMode | null, locationId: string | null): string | null {
    if (mode !== "vpn" || !locationId) return null;
    let ip: string | null = null;
    try {
      ip = this.options.recall?.(locationId) ?? null;
    } catch {
      /* A failing memory cannot prevent or delay the measurement. */
    }
    return ip !== null && isPublicIpv4(ip) ? ip : null;
  }

  refresh(): Promise<void> {
    const snapshot = this.options.getSnapshot();
    this.observe(snapshot);
    const mode = eligibleMode(snapshot);
    if (!mode) return Promise.resolve();
    if (this.pending) return this.pending.promise;
    if (this.elapsedNow() < this.cacheUntil) return Promise.resolve();

    const revision = this.revision;
    const abort = new AbortController();
    // Register the promise before notifying the UI, so another request deduplicates.
    const promise = Promise.resolve().then(() => this.probe(mode, revision, abort));
    this.pending = { revision, abort, promise, sent: false };
    const locationId = mode === "vpn" ? snapshot.activeLocationId : null;
    this.replace({
      ...this.state,
      status: "checking",
      mode,
      locationId,
      // Recheck even a populated preview. A measured route keeps its own result.
      ...(this.state.checkedAt === null ? { ip: this.remembered(mode, locationId) } : {}),
    });
    return promise;
  }

  private async probe(mode: RouteMode, revision: number, abort: AbortController): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new Error("network_observation_timeout"));
        }, TIMEOUT_MS);
      });
      const result = await Promise.race([
        this.readProviders(mode, revision, abort.signal),
        deadline,
      ]);
      if (!this.isCurrent(revision)) return;
      this.cacheUntil = this.elapsedNow() + CACHE_MS;
      this.replace({
        ...this.state,
        status: "ready",
        ip: result.ip,
        latencyMs: result.latencyMs,
        checkedAt: this.now(),
      });
    } catch {
      if (!this.isCurrent(revision)) return;
      const now = this.elapsedNow();
      const cooldowns = this.providers(mode).map((endpoint) =>
        this.cooldowns.get(this.cooldownKey(mode, endpoint)),
      );
      const limited = cooldowns.every((until) => until > now);
      this.cacheUntil = limited ? Math.min(...cooldowns) : now + NETWORK_OBSERVATION_POLL_MS;
      this.replace({
        ...this.state,
        status: "unavailable",
        ip: null,
        latencyMs: null,
        // A deferred probe did not measure a failure.
        checkedAt: limited && !this.pending?.sent ? null : this.now(),
      });
    } finally {
      clearTimeout(timer);
      abort.abort();
      if (this.pending?.revision === revision) this.pending = null;
    }
  }

  private providers(mode: RouteMode): string[] {
    const policy = this.options.getSnapshot().siteExclusions.applied;
    const fallbackExcluded =
      mode === "vpn" &&
      policy.enabled &&
      policy.entries.some(
        ({ domain, includeSubdomains }) =>
          domain === "ipv4.icanhazip.com" ||
          (includeSubdomains && "ipv4.icanhazip.com".endsWith(`.${domain}`)),
      );
    return this.options.useFallback && !fallbackExcluded
      ? [IP_ENDPOINT, FALLBACK_IP_ENDPOINT]
      : [IP_ENDPOINT];
  }

  private async readProviders(
    mode: RouteMode,
    revision: number,
    signal: AbortSignal,
  ): Promise<{ ip: string; latencyMs: number }> {
    if (this.options.cooldowns) {
      await this.cooldowns.initialize();
      this.assertCurrent(revision, signal);
    }
    const retryVpn = this.options.useFallback && mode === "vpn";
    if (retryVpn && this.state.checkedAt === null) {
      await waitForRetry(signal);
      this.assertCurrent(revision, signal);
    }
    let endpoints = this.providers(mode);
    for (let round = 0; round < (retryVpn ? 3 : 1); round++) {
      this.assertCurrent(revision, signal);
      const retryEndpoints: string[] = [];
      const now = this.elapsedNow();
      const eligible = endpoints.filter(
        (endpoint) => this.cooldowns.get(this.cooldownKey(mode, endpoint)) <= now,
      );
      const result = await this.readRound(mode, revision, signal, eligible, retryEndpoints);
      if (result) return result;
      if (!retryVpn || round === 2 || retryEndpoints.length === 0) break;
      await waitForRetry(signal);
      this.assertCurrent(revision, signal);
      // Retry in the original provider order, whichever request failed first.
      endpoints = endpoints.filter((endpoint) => retryEndpoints.includes(endpoint));
    }
    throw new Error("network_observation_failed");
  }

  /**
   * Tries providers in order. A request still unanswered after the hedge delay no longer
   * holds back the next provider; the first verified IPv4 wins and cancels the others.
   */
  private readRound(
    mode: RouteMode,
    revision: number,
    signal: AbortSignal,
    endpoints: string[],
    retryEndpoints: string[],
  ): Promise<{ ip: string; latencyMs: number } | null> {
    const round = new AbortController();
    const cancel = (): void => round.abort();
    signal.addEventListener("abort", cancel, { once: true });
    return new Promise((resolve, reject) => {
      let next = 0;
      let pending = 0;
      let settled = false;
      let hedge: ReturnType<typeof setTimeout> | undefined;
      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(hedge);
        signal.removeEventListener("abort", cancel);
        round.abort();
        settle();
      };
      const start = (): void => {
        clearTimeout(hedge);
        if (settled) return;
        const endpoint = endpoints[next];
        if (endpoint === undefined) {
          if (pending === 0) finish(() => resolve(null));
          return;
        }
        try {
          this.assertCurrent(revision, signal);
        } catch (superseded) {
          finish(() => reject(asError(superseded)));
          return;
        }
        next += 1;
        pending += 1;
        const started = next;
        // Count the hedge delay from the request itself, never from its route check.
        const sent = (): void => {
          if (!settled && started === next && this.options.useFallback && next < endpoints.length)
            hedge = setTimeout(start, FALLBACK_HEDGE_MS);
        };
        this.readCurrentRoute(mode, revision, round.signal, endpoint, sent).then(
          (result) => finish(() => resolve(result)),
          (error: unknown) => {
            pending -= 1;
            if (settled) return;
            try {
              this.assertCurrent(revision, signal);
            } catch (superseded) {
              finish(() => reject(asError(superseded)));
              return;
            }
            if (error instanceof UnverifiedRouteError) {
              finish(() => reject(error));
              return;
            }
            if (error instanceof TransportObservationError) retryEndpoints.push(endpoint);
            start();
          },
        );
      };
      start();
    });
  }

  private async readCurrentRoute(
    mode: RouteMode,
    revision: number,
    signal: AbortSignal,
    endpoint: string,
    sent: () => void = () => undefined,
  ): Promise<{ ip: string; latencyMs: number }> {
    await this.verifyRoute(mode, revision, signal);
    this.assertCurrent(revision, signal);
    // The other observer may have received a limit during route verification.
    if (this.cooldowns.get(this.cooldownKey(mode, endpoint)) > this.elapsedNow())
      throw new Error("network_observation_rate_limited");
    if (this.pending) this.pending.sent = true;
    sent();
    const startedAt = this.elapsedNow();
    const attempt = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel = (): void => undefined;
    let ip: string;
    try {
      const deadline = new Promise<never>((_, reject) => {
        cancel = () => {
          attempt.abort();
          reject(new DOMException("Network observation superseded", "AbortError"));
        };
        signal.addEventListener("abort", cancel, { once: true });
        if (this.options.useFallback)
          timer = setTimeout(() => {
            attempt.abort();
            reject(new Error("network_observation_timeout"));
          }, PROVIDER_TIMEOUT_MS);
      });
      ip = await Promise.race([
        this.readResponse(mode, endpoint, revision, attempt.signal),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      attempt.abort();
    }
    const latencyMs = Math.max(0, Math.round(this.elapsedNow() - startedAt));
    await this.verifyRoute(mode, revision, signal);
    this.assertCurrent(revision, signal);
    return { ip, latencyMs };
  }

  private async verifyRoute(mode: RouteMode, revision: number, signal: AbortSignal): Promise<void> {
    let verified = false;
    try {
      verified = await this.options.verifyRoute(mode);
    } catch {
      /* An unavailable route inspection is not permission to try another provider. */
    }
    this.assertCurrent(revision, signal);
    if (!verified) throw new UnverifiedRouteError("network_route_unverified");
  }

  /**
   * A provider limits the address which asks: the one of a VPN location, which many
   * users share, or the user's own. Its delay holds for that address only.
   */
  private cooldownKey(mode: RouteMode, endpoint: string): string {
    const route =
      mode === "vpn" ? `vpn:${this.options.getSnapshot().activeLocationId ?? ""}` : "direct";
    return `${route}|${endpoint}`;
  }

  private async readResponse(
    mode: RouteMode,
    endpoint: string,
    revision: number,
    signal: AbortSignal,
  ): Promise<string> {
    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal,
      });
    } catch {
      this.assertCurrent(revision, signal);
      throw new TransportObservationError("network_observation_transport_failed");
    }
    this.assertCurrent(revision, signal);
    if (response.status === 429) {
      void response.body?.cancel().catch(() => undefined);
      const retryAfter = response.headers.get("retry-after");
      const delay = retryAfter
        ? /^\d+$/.test(retryAfter)
          ? Number(retryAfter) * 1_000
          : (httpDate(retryAfter, this.now()) ?? NaN) - this.now()
        : CACHE_MS;
      this.cooldowns.defer(
        this.cooldownKey(mode, endpoint),
        this.elapsedNow(),
        Number.isFinite(delay)
          ? Math.min(MAX_PROVIDER_COOLDOWN_MS, Math.max(CACHE_MS, delay))
          : CACHE_MS,
      );
      throw new Error("network_observation_rate_limited");
    }
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("network_observation_failed");
    }
    const raw = await readBoundedBody(response, signal);
    this.assertCurrent(revision, signal);
    const ip = endpoint === FALLBACK_IP_ENDPOINT ? raw.trim() : parsePublicIp(JSON.parse(raw));
    if (!ip || !isPublicIpv4(ip)) throw new Error("network_observation_invalid_ip");
    return ip;
  }

  private assertCurrent(revision: number, signal: AbortSignal): void {
    if (signal.aborted || !this.isCurrent(revision))
      throw new DOMException("Network observation superseded", "AbortError");
  }

  private isCurrent(revision: number): boolean {
    // Guard even if the caller has not yet published a changed snapshot.
    this.observe(this.options.getSnapshot());
    return revision === this.revision;
  }

  private replace(state: NetworkObservation): void {
    if (JSON.stringify(state) === JSON.stringify(this.state)) return;
    this.state = state;
    this.options.onChanged();
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function waitForRetry(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Network observation superseded", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, VPN_RETRY_DELAY_MS);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function eligibleMode(snapshot: AppSnapshot): RouteMode | null {
  if (snapshot.siteExclusions.pending || snapshot.siteExclusions.error) return null;
  if (snapshot.trafficBlocked) return null;
  if (
    snapshot.protected &&
    snapshot.activeLocationId &&
    (snapshot.status === "connected" || snapshot.status === "error")
  )
    return "vpn";
  if (
    !snapshot.protected &&
    !snapshot.protectionRequested &&
    (snapshot.status === "disconnected" || snapshot.status === "logged_out")
  )
    return "direct";
  return null;
}

async function readBoundedBody(response: Response, signal: AbortSignal): Promise<string> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength && Number(declaredLength) > MAX_RESPONSE_BYTES)
    throw new Error("network_observation_oversized");
  if (!response.body) throw new Error("network_observation_empty");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let text = "";
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        signal.throwIfAborted();
        throw new TransportObservationError("network_observation_transport_failed");
      }
      signal.throwIfAborted();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error("network_observation_oversized");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", cancel);
    void reader.cancel().catch(() => undefined);
  }
}

function parsePublicIp(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ip = (value as Record<string, unknown>).ip;
  return typeof ip === "string" && isPublicIpv4(ip) ? ip : null;
}

export function isPublicIpv4(ip: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) return false;
  const octets = ip.split(".").map(Number);
  if (octets.some((part) => part > 255)) return false;
  const [first, second, third] = octets;
  if (first === undefined || second === undefined || third === undefined) return false;
  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    first >= 224 ||
    isSharedOrLocalRange(first, second) ||
    (first === 192 && isReserved192Range(second, third)) ||
    (first === 198 && isReserved198Range(second, third)) ||
    (first === 203 && second === 0 && third === 113)
  );
}

function isSharedOrLocalRange(first: number, second: number): boolean {
  return (
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31)
  );
}

function isReserved192Range(second: number, third: number): boolean {
  return (
    (second === 0 && (third === 0 || third === 2)) ||
    second === 168 ||
    (second === 88 && third === 99)
  );
}

function isReserved198Range(second: number, third: number): boolean {
  return second === 18 || second === 19 || (second === 51 && third === 100);
}
