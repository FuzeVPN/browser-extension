// SPDX-License-Identifier: MPL-2.0

export interface SecurityState {
  killSwitchEnabled: boolean;
  webRtcProtectionEnabled: boolean;
  protectionRequested: boolean;
  reconnectAttempts: number;
  nextRetryAt: number | null;
  /** How long that retry had to wait: bounds it if the clock was set back between workers. */
  nextRetryAfterMs?: number;
  retrySuspended: boolean;
  proxyCreationUncertain: boolean;
  /**
   * When the unanswered creation stops suspending automatic retries: a session it may
   * have created has expired by then. Absent, the marker suspends them until it is
   * settled, as it does once a failure has suspended them for a cause of its own.
   */
  proxyCreationUncertainUntil?: number;
  /**
   * The date of the proof which that creation carries, by which the server can tell what
   * became of it. Absent once it could not, or when an earlier version stored the marker.
   */
  proxyCreationSignedAt?: number;
  proxyCleanupUncertain: boolean;
  /**
   * When every session the cleanup marker may stand for has expired: nothing is left to
   * revoke from then on, and the next worker or logout ends the marker. Absent on a
   * marker stored by an earlier version, which the worker reading it dates.
   */
  proxyCleanupUncertainUntil?: number;
  retryNotBefore: number | null;
  /** Bounds a stored server delay if the system clock changed between workers. */
  retryAfterMs?: number;
  selectedLocationId: string | null;
  /** A confirmed full target remains paused until a deliberate connection action. */
  capacityBlockedLocationId?: string | null;
  /** Why retries are suspended, when only the user can resolve it. */
  suspensionCause?: SuspensionCause;
  /**
   * Why the retry which nextRetryAt schedules is needed. Kept with that retry only, for
   * a worker which starts before it: it reports the failure it finds, not a generic one.
   */
  retryCause?: RetryCause;
  /**
   * How far the retry delays have grown. Unlike reconnectAttempts, a connection which
   * succeeds does not end it: only one which lasted does, or a deliberate disconnection.
   */
  backoffLevel?: number;
  /**
   * How many retries a cause of LIMITED_RETRY_CAUSES has used, or a setting which another
   * extension gave back. It ends like backoffLevel, and with an attempt which the user asks for.
   */
  limitedRetries?: number;
  /** Since when protection has been up without a failure. Absent while it is down. */
  connectedSince?: number;
  /**
   * Since when a setting which another extension holds is the only reason why protection
   * stopped: it resumes by itself once that setting is given back. Kept until it does, so
   * that extensions which contend for the setting are told from one which held it for long.
   */
  heldSince?: number;
  /**
   * The revision of a change of the exclusions which a stop withdrew and which storage
   * refused to replace. A worker which still reads that change there, or an earlier one,
   * does not complete it. It stays: every later change has a greater revision.
   */
  withdrawnExclusions?: number;
}

/** The failures after which the connection is tried again by itself. */
export const RETRY_CAUSES = [
  "network_error",
  "request_timeout",
  "proxy_unavailable",
  "capacity_unavailable",
  "proxy_certificate_invalid",
  "session_expired",
  "rate_limited",
] as const;

/**
 * The failures which may be an accident: a browser call or a local store which refused
 * or did not answer in time, an answer which makes no sense, a proof which the clock of
 * this device misdated and which may be corrected meanwhile. Nothing tells them from a
 * condition which lasts: they are tried again too, MAX_LIMITED_RETRIES times at most.
 */
export const LIMITED_RETRY_CAUSES = [
  "storage_unavailable",
  "unknown_error",
  "invalid_response",
  "not_found",
  "device_proof_replayed",
  "device_proof_invalid",
] as const;

export const MAX_LIMITED_RETRIES = 5;

export type RetryCause = (typeof RETRY_CAUSES)[number] | (typeof LIMITED_RETRY_CAUSES)[number];

export function isLimitedRetryCause(value: unknown): boolean {
  return LIMITED_RETRY_CAUSES.some((cause) => cause === value);
}

export function isRetryCause(value: unknown): value is RetryCause {
  return RETRY_CAUSES.some((cause) => cause === value) || isLimitedRetryCause(value);
}

/**
 * What leaves protection suspended until the next attempt: only the user can resolve it,
 * with the service or by granting a permission, or nothing tries it again by itself. It is
 * still the reason after a worker restart. A setting which another extension holds is not
 * one of them: every startup checks it again.
 */
export const SUSPENSION_CAUSES = [
  "subscription_required",
  "email_verification_required",
  "device_limit",
  "device_revoked_limit",
  "device_exists",
  "invalid_location",
  "proxy_authentication_failed",
  "unauthorized",
  "api_token_expired",
  "host_permissions_required",
  "private_browsing_required",
  "traffic_guard_failed",
  "proxy_unavailable",
  ...LIMITED_RETRY_CAUSES,
] as const;

export type SuspensionCause = (typeof SUSPENSION_CAUSES)[number];

export function isSuspensionCause(value: unknown): value is SuspensionCause {
  return SUSPENSION_CAUSES.some((cause) => cause === value);
}

/** What failed without a refusal which the user could resolve. */
export function isLocalCause(cause: SuspensionCause): boolean {
  return cause === "traffic_guard_failed" || isRetryCause(cause);
}

/** The state with its suspension cause set, or removed when there is none. */
export function withSuspensionCause(state: SecurityState, cause: unknown): SecurityState {
  const next = { ...state };
  if (isSuspensionCause(cause)) next.suspensionCause = cause;
  else delete next.suspensionCause;
  return next;
}

/** The state with its creation marker set or settled; the deadline never outlives the marker. */
export function withCreationUncertainty(state: SecurityState, uncertain: boolean): SecurityState {
  const next = { ...state, proxyCreationUncertain: uncertain };
  if (!uncertain) {
    delete next.proxyCreationUncertainUntil;
    delete next.proxyCreationSignedAt;
  }
  return next;
}

export const DEFAULT_SECURITY_STATE: SecurityState = {
  killSwitchEnabled: true,
  webRtcProtectionEnabled: true,
  protectionRequested: false,
  reconnectAttempts: 0,
  nextRetryAt: null,
  retrySuspended: false,
  proxyCreationUncertain: false,
  proxyCleanupUncertain: false,
  retryNotBefore: null,
  selectedLocationId: null,
  capacityBlockedLocationId: null,
};

export interface SecurityStatus {
  trafficBlocked: boolean;
  webRtcProtected: boolean;
  /** Set when that policy is only the one of another extension, whatever this one asked for. */
  webRtcHeldElsewhere?: true;
  filterActive: boolean;
  /** Verified scope of the guard; excluded destinations may remain reachable. */
  blockingScope?: "none" | "all" | "except_excluded" | "unverified";
  /** Set when the browser did not answer in time: what is not found active may well be. */
  filterUnread?: true;
  webRtcUnread?: true;
}
