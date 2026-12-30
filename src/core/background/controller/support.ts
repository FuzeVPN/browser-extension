// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError, ProxyCreationUncertainError } from "../../api/client";
import { localIssue, type Location, type ProxySession } from "../../api/types";
import { WebAuthError } from "../../auth/web-auth";
import { PROOF_CLOCK_GAP_MS, PROXY_EXPIRY_MARGIN_MS } from "../../shared/config";
import type { AppErrorCode } from "../../shared/state";
import type { PersistedState, RetiredProxySession } from "../../storage/storage";
import { ProxyControlError } from "../proxy-controller";
import type { AlarmService } from "../session-refresh";
import { withSuspensionCause, type SecurityState } from "../../shared/security";
import { SafetyError } from "../network-safety";
import { CallTimeoutError, NativeTimeoutError } from "../../shared/read-deadline";
import type { CommandResult } from "../../shared/messages";
import { LocationPreferenceError } from "../location-preferences";

export async function beforeDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<{ completed: true; value: T } | { completed: false }> {
  let timer!: ReturnType<typeof setTimeout>;
  const deadline = new Promise<{ completed: false }>((resolve) => {
    timer = setTimeout(() => resolve({ completed: false }), timeoutMs);
  });
  try {
    return await Promise.race([
      operation.then((value) => ({ completed: true as const, value })),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Another choice answers the refusal of the previous location. */
export function withoutLocationRefusal(state: SecurityState): SecurityState {
  return state.suspensionCause === "invalid_location" ? withSuspensionCause(state, null) : state;
}

export function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Account request superseded", "AbortError");
}

export class LocalError extends Error {
  constructor(readonly code: AppErrorCode) {
    super(code);
  }
}

/** A local store refused, or did not answer in time: nothing is said of the traffic guard. */
export class StorageRefusedError extends LocalError {
  constructor(readonly refusal?: unknown) {
    super("storage_unavailable");
  }
}

export async function fromStorage<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    // What a superseded write or a check made within it throws keeps its own meaning. The
    // errors of the browser itself have no code.
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw mapError(error) === "unknown_error" ? new StorageRefusedError(error) : error;
  }
}

/** The browser accepted a change or a read, and has not answered in time: it refused nothing. */
export function isSilence(error: unknown): boolean {
  const cause = error instanceof StorageRefusedError ? error.refusal : error;
  return cause instanceof NativeTimeoutError;
}

/**
 * The same alarms, which a late confirmation does not refuse. One is set once more, without
 * waiting for it, in case the first request was lost.
 */
export function outlivingSilence(alarms: AlarmService): AlarmService {
  return new Proxy(alarms, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        const call = () => Reflect.apply(member, target, args) as Promise<void>;
        try {
          await call();
        } catch (error) {
          if (!isSilence(error)) throw error;
          if (String(name).startsWith("schedule")) void call().catch(() => undefined);
        }
      };
    },
  });
}

/** The same store, whose refusals are reported as such wherever it is used. */
export function reportingRefusals<T extends object>(store: T): T {
  return new Proxy(store, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) =>
        fromStorage(Reflect.apply(member, target, args) as Promise<unknown>);
    },
  });
}

export class DeviceRecoveryExhaustedError extends LocalError {
  constructor() {
    super("proxy_unavailable");
  }
}

/** An older connection attempt lost its target to a newer accepted selection. */
export class SelectionSupersededError extends DOMException {
  constructor() {
    super("Selection superseded", "AbortError");
  }
}

export function selectLocation(selected: string | null, locations: Location[]): string | null {
  if (selected && locations.some((location) => location.id === selected)) return selected;
  return locations[0]?.id ?? null;
}

/** The service, or what stands before it, failed: this says nothing of the request itself. */
export function isServerFailure(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 500;
}

export function isCapacityApiError(
  error: unknown,
): error is ApiError & { code: "server_full" | "capacity_unavailable"; status: 409 | 503 } {
  return (
    error instanceof ApiError &&
    ((error.status === 409 && error.code === "server_full") ||
      (error.status === 503 && error.code === "capacity_unavailable"))
  );
}

export function isCapacityErrorCode(error: AppErrorCode | null): boolean {
  return error === "server_full" || error === "capacity_unavailable";
}

export function addRetiredSession(
  pending: RetiredProxySession[],
  sessionId: string,
  expiresAt: string,
): RetiredProxySession[] {
  return [...pending.filter((item) => item.sessionId !== sessionId), { sessionId, expiresAt }];
}

export function isProxyCertificateError(error: string): boolean {
  return error.toUpperCase().includes("CERT");
}

export function isUnauthorized(error: unknown): boolean {
  return (
    (error instanceof ApiError && (error.status === 401 || error.code === "unauthorized")) ||
    (error instanceof LocalError &&
      (error.code === "unauthorized" || error.code === "api_token_expired"))
  );
}

export function mapError(error: unknown): AppErrorCode {
  if (error instanceof LocationPreferenceError) return error.code;
  if (error instanceof WebAuthError) return error.code;
  if (error instanceof ProxyCreationUncertainError) return "proxy_creation_uncertain";
  if (error instanceof LocalError || error instanceof SafetyError) return error.code;
  if (error instanceof ProxyControlError) return mapProxyControlError(error);
  if (error instanceof NetworkError) return mapNetworkError(error);
  if (error instanceof ApiError) return mapApiError(error);
  return "unknown_error";
}

function mapProxyControlError(error: ProxyControlError): AppErrorCode {
  if (error.level === "private_browsing_required" || error.level === "host_permissions_required")
    return error.level;
  if (error.level === "configuration_rejected") return "proxy_unavailable";
  return error.level === "controlled_by_other_extensions"
    ? "proxy_controlled_by_extension"
    : "proxy_controlled_by_policy";
}

function mapNetworkError(error: NetworkError): AppErrorCode {
  if (error.kind === "network") return "network_error";
  if (error.kind === "timeout") return "request_timeout";
  return "invalid_response";
}

function mapApiError(error: ApiError): AppErrorCode {
  if (error.status === 401 && error.code !== "invalid_credentials") return "unauthorized";
  if (isCapacityApiError(error)) return error.code;
  if (error.status >= 500 && error.status < 600) return "proxy_unavailable";
  const known: AppErrorCode[] = [
    "invalid_credentials",
    "unauthorized",
    "email_verification_required",
    "verification_email_cooldown",
    "subscription_required",
    "device_limit",
    "device_identity_revoked",
    "device_proof_invalid",
    "device_proof_replayed",
    "invalid_device",
    "device_exists",
    "not_found",
    "invalid_location",
    "rate_limited",
    "proxy_unavailable",
    "email_delivery_unavailable",
  ];
  if (known.includes(error.code as AppErrorCode)) return error.code as AppErrorCode;
  return error.status === 429 ? "rate_limited" : "unknown_error";
}

export function failedCommand(error: unknown): CommandResult {
  if (error instanceof DOMException && error.name === "AbortError") return supersededCommand();
  return {
    ok: false,
    commandError: mapError(error),
    ...(error instanceof ApiError && error.retryAfterSeconds !== undefined
      ? { commandRetryAfterSeconds: error.retryAfterSeconds }
      : {}),
  };
}

export function supersededCommand(): CommandResult {
  return { ok: false, superseded: true };
}

/** No account, and nothing which an account left to remove. */
export function isEmptyAccount(persisted: PersistedState): boolean {
  return (
    persisted.auth === null &&
    persisted.profile === null &&
    persisted.subscription === null &&
    persisted.selectedLocationId === null &&
    !persisted.autoConnect
  );
}

/** The same state gives the same key, whatever the order in which it was assembled. */
export function securityKey(state: SecurityState): string {
  return JSON.stringify(
    Object.entries(state)
      .filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

export function isProxyControlError(error: AppErrorCode | null): boolean {
  return error === "proxy_controlled_by_extension" || error === "proxy_controlled_by_policy";
}

/**
 * Whether the server has ended a session which was not over by its dates when it was issued,
 * should the clock which was ahead of them be right by now. A worker which started after that
 * change cannot tell it, and goes on allowing for the difference.
 */
export function isOverOnceClockIsRight(session: ProxySession, now: number): boolean {
  const end = Date.parse(session.expiresAt) - PROXY_EXPIRY_MARGIN_MS;
  return localIssue(session) < end && now >= end;
}

/** Two clocks which are closer than this agree, for the server as for the date of a proof. */
export function significantLag(lag: number): number {
  return Math.abs(lag) > PROOF_CLOCK_GAP_MS ? lag : 0;
}

export function isUndatedProofRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.code === "device_proof_invalid" &&
    error.serverTime === undefined
  );
}

/** The next attempt signs again, or enrolls this browser again, and reports what remains. */
export function isRepairedByNextAttempt(error: unknown): boolean {
  return (
    isUnauthorized(error) ||
    (error instanceof ApiError &&
      ["device_proof_replayed", "device_identity_revoked", "invalid_device", "not_found"].includes(
        error.code,
      ))
  );
}

/** For whoever can wait: neither value is a certainty, and no request may depend on it. */
export function assertOnline(): void {
  const { navigator } = globalThis as { navigator?: { onLine?: boolean } };
  if (navigator?.onLine === false) throw new NetworkError("network");
}

/**
 * A browser call or a local store which refused or did not answer in time. It says
 * nothing of the server, of the account or of the traffic guard.
 */
export function isLocalFault(error: unknown): boolean {
  if (error instanceof ApiError || error instanceof NetworkError) return false;
  if (error instanceof DOMException && error.name === "AbortError") return false;
  const code = mapError(error);
  return code === "storage_unavailable" || code === "unknown_error";
}

/**
 * For what replaces a record or a named alarm: doing it again changes nothing else, and
 * repairs a refusal which does not last.
 */
export async function persistently<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isLocalFault(error)) throw error;
    return operation();
  }
}

/**
 * For each step of a stop: whatever refused it once is asked again, and nothing else. A
 * change which did not answer is not, since the stop would wait for it twice.
 */
export async function twice<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const refusal = error instanceof StorageRefusedError ? error.refusal : error;
    if (
      refusal instanceof CallTimeoutError ||
      (refusal instanceof DOMException && refusal.name === "AbortError")
    )
      throw error;
    return operation();
  }
}

/**
 * Both requests are sent together. A refused account is told even though the catalogue,
 * whose refusal says nothing about the account, fails first.
 */
export async function withCatalogue<T>(
  account: Promise<T>,
  catalogue: Promise<unknown>,
): Promise<T> {
  void catalogue.catch(() => undefined);
  const result = await account;
  await catalogue;
  return result;
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new SafetyError("traffic_guard_failed");
}

/** Why a retry could not be scheduled: its date was not stored, or its alarm not set. */
export function schedulingFailure(error: unknown): AppErrorCode {
  return error instanceof StorageRefusedError ? error.code : "traffic_guard_failed";
}

export function isPermissionError(error: unknown): boolean {
  return error === "host_permissions_required" || error === "private_browsing_required";
}

export function isDeviceQuota(error: AppErrorCode | null): boolean {
  return error === "device_limit" || error === "device_revoked_limit";
}
