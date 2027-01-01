// SPDX-License-Identifier: MPL-2.0

import type { AppErrorCode, MachineState } from "../shared/state";

const ACTIONS = [
  "connect",
  "disconnect",
  "retry_connection",
  "change_location",
  "select_location",
  "select_automatic_location",
  "refresh_account",
  "refresh_locations",
  "get_snapshot",
] as const;
const COMMAND_OUTCOMES = ["success", "failure", "superseded"] as const;
const STATES = [
  "logged_out",
  "disconnected",
  "connecting",
  "connected",
  "refreshing",
  "disconnecting",
  "blocked",
  "error",
] as const satisfies readonly MachineState[];
const ERRORS = [
  "invalid_credentials",
  "login_requires_disconnect",
  "web_login_cancelled",
  "web_login_timeout",
  "web_login_unavailable",
  "web_login_invalid_callback",
  "web_login_denied",
  "web_login_busy",
  "storage_unavailable",
  "unauthorized",
  "email_verification_required",
  "verification_email_cooldown",
  "subscription_required",
  "device_limit",
  "device_revoked_limit",
  "device_identity_revoked",
  "device_proof_invalid",
  "device_proof_replayed",
  "invalid_device",
  "device_exists",
  "not_found",
  "invalid_location",
  "server_full",
  "capacity_unavailable",
  "rate_limited",
  "proxy_unavailable",
  "proxy_creation_uncertain",
  "api_token_expired",
  "network_error",
  "request_timeout",
  "invalid_response",
  "proxy_certificate_invalid",
  "proxy_controlled_by_extension",
  "proxy_controlled_by_policy",
  "private_browsing_required",
  "host_permissions_required",
  "proxy_authentication_failed",
  "session_expired",
  "traffic_guard_failed",
  "webrtc_control_unavailable",
  "email_delivery_unavailable",
  "unknown_error",
] as const satisfies readonly AppErrorCode[];

export interface ConnectionTrace {
  event: "command" | "state" | "catalog" | "target" | "failure";
  phase?: "start" | "end";
  action?: (typeof ACTIONS)[number];
  /** Worker-local pair of command events, independent of controller operations. */
  commandId?: number;
  outcome?: (typeof COMMAND_OUTCOMES)[number];
  operation?: number;
  source?: "automatic" | "requested" | "security" | "persisted" | "local" | "api";
  reason?: "no_target" | "catalog_missing" | "select_missing" | "automatic_empty";
  status?: MachineState;
  error?: AppErrorCode | null;
  httpStatus?: number | null;
  count?: number;
  selectedPresent?: boolean;
  requestedPresent?: boolean;
  protected?: boolean;
  protectionRequested?: boolean;
  trafficBlocked?: boolean;
}

export interface ConnectionEvent extends ConnectionTrace {
  at: number;
  sequence: number;
}

const LIMIT = 200;
const WINDOW_MS = 600_000;
const MAX_SEQUENCE = 1_000_000_000;

/**
 * Local, bounded observations, kept in the memory of this worker only. Nothing would tell
 * a later worker whose stored entries are, so none is stored.
 */
export class ConnectionJournal {
  private events: ConnectionEvent[] = [];
  private sequence = 0;
  private commandSequence = 0;
  private generation = 0;

  constructor(private readonly options: { now(): number; onChanged?(): void }) {}

  nextCommandId(): number {
    this.commandSequence = (this.commandSequence % MAX_SEQUENCE) + 1;
    return this.commandSequence;
  }

  /** Bind asynchronous work to the history that existed before it started. */
  capture(): (event: ConnectionTrace) => void {
    const generation = this.generation;
    return (event) => {
      try {
        this.record(event, generation);
      } catch {
        /* Even a failing observer implementation cannot affect a command. */
      }
    };
  }

  record(event: ConnectionTrace, generation = this.generation): void {
    try {
      if (generation !== this.generation) return;
      const safe = sanitize(event);
      const at = this.options.now();
      if (!safe || !integer(at, 0, 8_640_000_000_000_000)) return;
      this.events.push({ ...safe, at, sequence: ++this.sequence });
      this.prune();
      this.changed();
    } catch {
      /* Logging is optional, including malformed runtime input. */
    }
  }

  snapshot(): ConnectionEvent[] {
    this.prune();
    return structuredClone(this.events);
  }

  clear(): void {
    this.generation++;
    this.events = [];
    this.changed();
  }

  count(): number {
    this.prune();
    return this.events.length;
  }

  private prune(): void {
    const now = this.options.now();
    this.events = this.events
      .filter((event) => event.at >= now - WINDOW_MS && event.at <= now)
      .slice(-LIMIT);
  }

  private changed(): void {
    try {
      this.options.onChanged?.();
    } catch {
      /* Observers cannot interrupt VPN operations. */
    }
  }
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function sanitize(value: unknown): ConnectionTrace | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (
    typeof input.event !== "string" ||
    !["command", "state", "catalog", "target", "failure"].includes(input.event)
  )
    return null;
  const output: Record<string, unknown> = { event: input.event };
  const vocabulary = {
    phase: ["start", "end"],
    action: ACTIONS,
    source: ["automatic", "requested", "security", "persisted", "local", "api"],
    reason: ["no_target", "catalog_missing", "select_missing", "automatic_empty"],
    status: STATES,
    error: ERRORS,
  };
  for (const [key, allowed] of Object.entries(vocabulary))
    if (typeof input[key] === "string" && allowed.some((item) => item === input[key]))
      output[key] = input[key];
  if (input.event === "command") {
    if (integer(input.commandId, 1, MAX_SEQUENCE)) output.commandId = input.commandId;
    if (input.phase === "end" && COMMAND_OUTCOMES.some((item) => item === input.outcome))
      output.outcome = input.outcome;
  }
  if (input.error === null) output.error = null;
  if (input.httpStatus === null || integer(input.httpStatus, 100, 599))
    output.httpStatus = input.httpStatus;
  if (integer(input.operation, 0, 1_000_000_000)) output.operation = input.operation;
  if (integer(input.count, 0, 1_000_000)) output.count = input.count;
  for (const key of [
    "selectedPresent",
    "requestedPresent",
    "protected",
    "protectionRequested",
    "trafficBlocked",
  ])
    if (typeof input[key] === "boolean") output[key] = input[key];
  return output as unknown as ConnectionTrace;
}
