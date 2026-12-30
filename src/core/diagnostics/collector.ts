// SPDX-License-Identifier: MPL-2.0

import { detectBrowserEnvironment } from "../shared/browser-environment";
import { withReadDeadline } from "../shared/read-deadline";
import { extensionApi } from "@platform/bridge";
import type { AppSnapshot } from "../shared/state";
import type { SecurityStatus } from "../shared/security";
import type { NetworkObservation } from "../shared/network";
import type { ProxyControlLevel } from "../background/proxy-controller";
import {
  DIAGNOSTIC_MAX_DURATION_MS,
  DIAGNOSTIC_MAX_EVENTS,
  isDiagnosticCode,
  normalizeDiagnosticState,
  parseDiagnosticReport,
  type DiagnosticCheck,
  type DiagnosticError,
  type DiagnosticEnvironment,
  type DiagnosticEvent,
  type DiagnosticReport,
  type DiagnosticSnapshot,
  type FirefoxDiagnosticDetails,
} from "../shared/diagnostic-report";

// Two parallel-read batches plus the 8 s probe fit inside the client's 15 s deadline.
const NATIVE_BATCH_MS = 2_000;

export interface DiagnosticReadModel {
  snapshot: AppSnapshot;
  safety: SecurityStatus;
  reconnectAttempts: number;
  proxyCreationUncertain: boolean;
  proxyCleanupUncertain: boolean;
}

export function diagnosticError(
  code: unknown,
  operation: DiagnosticError["operation"] = "unknown",
): DiagnosticError {
  // UI-only hints stay local; the API keeps its existing closed vocabulary.
  const normalized =
    code === "private_browsing_required" || code === "host_permissions_required"
      ? "proxy_controlled_by_policy"
      : code === "device_revoked_limit"
        ? "device_limit"
        : code === "server_full"
          ? "invalid_location"
          : code === "capacity_unavailable"
            ? "proxy_unavailable"
            : code;
  const safe = isDiagnosticCode(normalized) ? normalized : "unknown_error";
  let domain: DiagnosticError["domain"] = "client";
  let stage: DiagnosticError["stage"] = "unknown";
  if (safe === "storage_unavailable") {
    domain = "storage";
    stage = "storage";
  } else if (safe === "traffic_guard_failed") {
    domain = "protection";
    stage = "guard_verify";
  } else if (safe === "webrtc_control_unavailable") {
    domain = "protection";
    stage = "webrtc_check";
  } else if (safe.startsWith("proxy_")) {
    domain = "proxy";
    stage = safe === "proxy_certificate_invalid" ? "certificate" : "proxy_configuration";
  } else if (
    ["network_error", "request_timeout", "invalid_response", "rate_limited"].includes(safe)
  ) {
    domain = "api";
    stage = safe === "invalid_response" ? "api_response" : "api_request";
  } else if (safe !== "unknown_error") {
    domain = "api";
    stage = "authentication";
  }
  return { domain, code: safe, operation, stage };
}

export function diagnosticOperation(command: string): DiagnosticError["operation"] {
  if (command === "login" || command === "web_login") return "authenticate";
  if (["connect", "change_location", "retry_connection"].includes(command)) return "connect";
  if (["disconnect", "logout"].includes(command)) return "disconnect";
  if (["initialize", "runtime.onStartup", "runtime.onInstalled"].includes(command))
    return "startup";
  if (command === "refresh_network") return "probe";
  if (command === "proxy_authentication" || command === "startup_connection") return "connect";
  if (command.startsWith("refresh_") || command === "alarms.onAlarm") return "refresh";
  if (command.startsWith("update_") || command.startsWith("retry_site")) return "update";
  return "unknown";
}

export function operationStage(operation: DiagnosticError["operation"]): DiagnosticError["stage"] {
  switch (operation) {
    case "authenticate":
      return "authentication";
    case "connect":
      return "proxy_configuration";
    case "disconnect":
      return "disconnect";
    case "startup":
      return "startup";
    case "probe":
      return "network_check";
    case "refresh":
      return "recovery";
    default:
      return "unknown";
  }
}

export function reportBase(
  id: string,
  now: number,
  version: string,
  state: AppSnapshot["status"],
  type: "simple" | "full",
  environment: DiagnosticEnvironment,
): DiagnosticReport {
  return {
    schema_version: 1,
    report_id: id,
    report_type: type,
    platform: "chrome_extension",
    app_version: version,
    created_at: new Date(now).toISOString(),
    consent: { mode: type === "full" ? "manual" : "automatic_opt_in", notice_version: 1 },
    protocol: "browser_proxy",
    state: normalizeDiagnosticState(state),
    occurrences: 1,
    environment,
    truncated: false,
    dropped_events: 0,
  };
}

export interface CollectorDependencies {
  read(): DiagnosticReadModel;
  inspectSafety(): Promise<SecurityStatus>;
  inspectWebRtc(): Promise<boolean>;
  getProxyControl(): Promise<ProxyControlLevel>;
  verifyProxy(): Promise<boolean | null>;
  probe(): Promise<NetworkObservation>;
  now(): number;
}

/** Manual checks are reads and the existing bounded network probe only. */
export async function collectDiagnostic(
  dependencies: CollectorDependencies,
  base: DiagnosticReport,
  history: { events: DiagnosticEvent[]; dropped: number },
): Promise<DiagnosticReport> {
  const started = dependencies.now();
  const initial = dependencies.read();
  const readings = await readNativeChecks(dependencies);
  const native = summarizeNativeChecks(initial.snapshot, readings);
  const probe = await dependencies.probe().then(
    (value) => ({ value, failed: false }),
    () => ({ value: null, failed: true }),
  );
  const model = dependencies.read();
  const current = model.snapshot;
  const sameRoute = routeUnchanged(initial.snapshot, current);
  // Only observations from this route can confirm protection or include probe timings.
  const observations = sameRoute ? native : unknownChecks(native);
  addConnectionState(observations, model, dependencies);
  const { snapshot, details, checks } = observations;
  checks.push(connectivityCheck(details, sameRoute ? probe : null, dependencies));

  const report: DiagnosticReport = {
    ...base,
    state: normalizeDiagnosticState(current.status),
    ...(current.error ? { error: diagnosticError(current.error, "probe") } : {}),
    duration_ms: duration(dependencies.now() - started),
    snapshot,
    chrome: details,
    checks,
    events: history.events.slice(-DIAGNOSTIC_MAX_EVENTS),
    truncated: history.dropped > 0,
    dropped_events: Math.min(1_000_000, history.dropped),
  };
  return parseDiagnosticReport(report);
}

function readNativeChecks(dependencies: CollectorDependencies) {
  return withReadDeadline(NATIVE_BATCH_MS, (wait) =>
    Promise.allSettled([
      wait(Promise.resolve().then(() => dependencies.inspectSafety())),
      wait(Promise.resolve().then(() => dependencies.inspectWebRtc())),
      wait(Promise.resolve().then(() => dependencies.getProxyControl())),
      wait(Promise.resolve().then(() => dependencies.verifyProxy())),
    ]),
  );
}

interface NativeChecks {
  checks: DiagnosticCheck[];
  snapshot: DiagnosticSnapshot;
  details: FirefoxDiagnosticDetails;
  verifiedProxy: boolean | null;
}

function unknownChecks({ checks }: NativeChecks): NativeChecks {
  return {
    checks: checks.map(({ id }) => ({ id, result: "unknown" })),
    snapshot: {},
    details: { blocking_scope: "unverified" },
    verifiedProxy: null,
  };
}

function protectionResult(requested: boolean, active: boolean): DiagnosticCheck["result"] {
  if (!requested) return "skipped";
  return active ? "passed" : "failed";
}

function summarizeNativeChecks(
  initial: AppSnapshot,
  [guardResult, webRtcResult, controlResult, proxyResult]: Awaited<
    ReturnType<typeof readNativeChecks>
  >,
): NativeChecks {
  const checks: DiagnosticCheck[] = [];
  const snapshot: DiagnosticSnapshot = {};
  const details: FirefoxDiagnosticDetails = {};
  const guard = guardResult.status === "fulfilled" ? guardResult.value : null;
  if (guard?.blockingScope) details.blocking_scope = guard.blockingScope;
  if (guard && guard.blockingScope !== "unverified" && guard.blockingScope !== undefined) {
    snapshot.kill_switch_verified = guard.filterActive;
    snapshot.traffic_blocked = guard.trafficBlocked;
    checks.push({
      id: "kill_switch",
      result: protectionResult(
        initial.protectionRequested && initial.securityPreferences.killSwitchEnabled,
        guard.filterActive,
      ),
    });
  } else checks.push({ id: "kill_switch", result: "unknown" });
  if (webRtcResult.status === "fulfilled") {
    snapshot.webrtc_protected = webRtcResult.value;
    checks.push({
      id: "webrtc",
      result: protectionResult(
        initial.protectionRequested && initial.securityPreferences.webRtcProtectionEnabled,
        webRtcResult.value,
      ),
    });
  } else checks.push({ id: "webrtc", result: "unknown" });
  const verifiedProxy = proxyResult.status === "fulfilled" ? proxyResult.value : null;
  checks.push({
    id: "proxy_settings",
    result: verifiedProxy === null ? "unknown" : verifiedProxy ? "passed" : "failed",
  });
  if (controlResult.status === "fulfilled") {
    const level = controlResult.value;
    if (level === "controlled_by_this_extension") details.controlled_by = "self";
    else if (level === "controlled_by_other_extensions") details.controlled_by = "extension";
    else if (level === "not_controllable") details.controlled_by = "policy";
    else details.controlled_by = "unknown";
  }

  return { checks, snapshot, details, verifiedProxy };
}

function routeUnchanged(initial: AppSnapshot, current: AppSnapshot): boolean {
  return (
    initial.status === current.status &&
    initial.protected === current.protected &&
    initial.trafficBlocked === current.trafficBlocked &&
    initial.profile?.userId === current.profile?.userId &&
    initial.activeLocationId === current.activeLocationId &&
    initial.protectionRequested === current.protectionRequested &&
    initial.siteExclusions.applied.revision === current.siteExclusions.applied.revision &&
    initial.siteExclusions.pending === current.siteExclusions.pending &&
    initial.siteExclusions.error === current.siteExclusions.error &&
    initial.securityPreferences.killSwitchEnabled ===
      current.securityPreferences.killSwitchEnabled &&
    initial.securityPreferences.webRtcProtectionEnabled ===
      current.securityPreferences.webRtcProtectionEnabled
  );
}

function addConnectionState(
  { snapshot, details, verifiedProxy }: NativeChecks,
  model: DiagnosticReadModel,
  dependencies: CollectorDependencies,
): void {
  const current = model.snapshot;
  snapshot.kill_switch_requested =
    current.protectionRequested && current.securityPreferences.killSwitchEnabled;
  if (
    Number.isSafeInteger(model.reconnectAttempts) &&
    model.reconnectAttempts >= 0 &&
    model.reconnectAttempts <= 1_000_000
  )
    snapshot.reconnect_count = model.reconnectAttempts;
  snapshot.recovery_state =
    current.nextRetryAt !== null
      ? "pending"
      : current.status === "refreshing"
        ? "retrying"
        : "none";
  const exclusions = current.siteExclusions;
  details.exclusions_enabled = exclusions.saved.enabled;
  details.exclusions_count = exclusions.saved.entries.length;
  if (exclusions.error) details.exclusions_state = "failed";
  else if (exclusions.pending) details.exclusions_state = "pending";
  else details.exclusions_state = exclusions.applied.enabled ? "applied" : "disabled";
  details.proxy_creation_state = model.proxyCreationUncertain
    ? "uncertain"
    : verifiedProxy === true
      ? "confirmed"
      : "unknown";
  const sessions = current.logoutOutcome?.proxySessions;
  if (model.proxyCleanupUncertain || sessions === "unconfirmed")
    details.proxy_revocation_state = "uncertain";
  else if (sessions === "confirmed" || sessions === "pending")
    details.proxy_revocation_state = sessions;
  else details.proxy_revocation_state = "none";
  if (current.nextRetryAt !== null)
    details.retry_after_ms = duration(current.nextRetryAt - dependencies.now());
}

interface ProbeResult {
  value: NetworkObservation | null;
  failed: boolean;
}

function probeOutcome(
  probe: ProbeResult | null,
): NonNullable<FirefoxDiagnosticDetails["probe_result"]> {
  if (!probe) return "unknown";
  if (probe.failed) return "failed";
  switch (probe.value?.status) {
    case "ready":
      return "passed";
    case "unavailable":
      return "failed";
    case "checking":
      return "unknown";
    default:
      return "not_run";
  }
}

function connectivityCheck(
  details: FirefoxDiagnosticDetails,
  probe: ProbeResult | null,
  dependencies: CollectorDependencies,
): DiagnosticCheck {
  const observation = probe?.value;
  details.probe_result = probeOutcome(probe);
  const probeCheck: DiagnosticCheck = {
    id: "connectivity",
    result: details.probe_result === "not_run" ? "skipped" : details.probe_result,
  };
  if (observation?.checkedAt !== null && observation?.checkedAt !== undefined) {
    probeCheck.age_ms = duration(dependencies.now() - observation.checkedAt);
  }
  if (observation?.latencyMs !== null && observation?.latencyMs !== undefined) {
    details.probe_latency_ms = duration(observation.latencyMs);
    probeCheck.duration_ms = details.probe_latency_ms;
  }
  return probeCheck;
}

function duration(value: number): number | undefined {
  return Number.isFinite(value) && value >= 0 && value <= DIAGNOSTIC_MAX_DURATION_MS
    ? Math.round(value)
    : undefined;
}

export async function diagnosticEnvironment(): Promise<DiagnosticEnvironment> {
  const [browserResult, platformResult] = await withReadDeadline(NATIVE_BATCH_MS, (wait) =>
    Promise.allSettled([
      wait(detectBrowserEnvironment()),
      wait(Promise.resolve().then(() => extensionApi.runtime.getPlatformInfo())),
    ]),
  );
  const browserEnvironment = browserResult.status === "fulfilled" ? browserResult.value : null;
  const environment: DiagnosticEnvironment = {
    browser_name: browserEnvironment?.browserName ?? "unknown",
    ...(browserEnvironment?.browserVersion
      ? { browser_version: browserEnvironment.browserVersion }
      : {}),
  };
  const platform = platformResult.status === "fulfilled" ? platformResult.value : null;
  if (platform) {
    const systems: Record<string, NonNullable<DiagnosticEnvironment["os_family"]>> = {
      win: "windows",
      mac: "macos",
      linux: "linux",
      cros: "chromeos",
      android: "android",
    };
    environment.os_family = systems[platform.os] ?? "unknown";
    const architectures: Record<string, NonNullable<DiagnosticEnvironment["architecture"]>> = {
      "x86-64": "x64",
      "x86-32": "x86",
      arm: "armv7",
      arm64: "arm64",
    };
    environment.architecture = architectures[platform.arch] ?? "unknown";
  }
  return environment;
}
