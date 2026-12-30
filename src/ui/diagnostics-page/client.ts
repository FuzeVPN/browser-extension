// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import type {
  DiagnosticRequest,
  DiagnosticResponse,
  DiagnosticUiError,
  DiagnosticUiState,
  DiagnosticWorkerRequest,
} from "../../core/shared/diagnostics-ui";
import { isLanguagePreference } from "../../core/shared/language";

const statuses = new Set([
  "ready",
  "pending",
  "sending",
  "session_required",
  "received",
  "failed",
  "cancelled",
  "expired",
]);
const errors = new Set([
  "unavailable",
  "storage_unavailable",
  "session_required",
  "consent_required",
  "data_collection_required",
  "not_found",
  "queue_full",
  "draft_limit",
  "invalid_report",
  "delivery_failed",
  "content_unavailable",
  "expired",
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function invalidWorkerState(value: Record<string, unknown>): boolean {
  return (
    value.version !== 1 ||
    typeof value.workerId !== "string" ||
    !value.workerId ||
    value.workerId.length > 200 ||
    !integer(value.revision) ||
    (value.accountEpoch !== undefined && !integer(value.accountEpoch)) ||
    (value.ownerEpoch !== undefined && !integer(value.ownerEpoch)) ||
    (value.historyClearPending !== undefined && typeof value.historyClearPending !== "boolean")
  );
}

function invalidReportDetails(summary: Record<string, unknown>): boolean {
  return (
    (summary.type !== "simple" && summary.type !== "full") ||
    typeof summary.createdAt !== "string" ||
    !Number.isFinite(Date.parse(summary.createdAt)) ||
    typeof summary.status !== "string" ||
    !statuses.has(summary.status) ||
    (summary.temporary !== undefined &&
      (summary.temporary !== true || summary.status !== "ready" || summary.type !== "full")) ||
    !integer(summary.attempts) ||
    typeof summary.canSend !== "boolean" ||
    // The deadline will be passed to Intl.DateTimeFormat. Not every safe integer is a Date.
    (summary.nextAttemptAt !== null && !integer(summary.nextAttemptAt, 8_640_000_000_000_000)) ||
    (summary.error !== undefined &&
      (typeof summary.error !== "string" || !errors.has(summary.error)))
  );
}

function validReportReceipt(summary: Record<string, unknown>): boolean {
  if (summary.status === "received" && summary.receipt === undefined) return false;
  if (summary.receipt === undefined) return true;
  const receipt = summary.receipt;
  return (
    record(receipt) &&
    receipt.status === "received" &&
    receipt.client_report_id === summary.id &&
    typeof receipt.report_id === "string" &&
    uuid.test(receipt.report_id) &&
    typeof receipt.received_at === "string" &&
    Number.isFinite(Date.parse(receipt.received_at)) &&
    typeof receipt.expires_at === "string" &&
    Number.isFinite(Date.parse(receipt.expires_at)) &&
    typeof receipt.duplicate === "boolean"
  );
}

export function isDiagnosticUiState(value: unknown): value is DiagnosticUiState {
  if (
    !record(value) ||
    invalidWorkerState(value) ||
    !isLanguagePreference(value.language) ||
    value.language === "auto" ||
    typeof value.signedIn !== "boolean" ||
    typeof value.autoReporting !== "boolean" ||
    (value.autoReportingUnavailable !== undefined &&
      typeof value.autoReportingUnavailable !== "boolean") ||
    (value.draftsUnavailable !== undefined && typeof value.draftsUnavailable !== "boolean") ||
    typeof value.preparing !== "boolean" ||
    !integer(value.historyCount, 200) ||
    (value.connectionHistoryCount !== undefined && !integer(value.connectionHistoryCount, 200)) ||
    !Array.isArray(value.reports) ||
    value.reports.length > 200
  )
    return false;
  const ids = new Set<string>();
  return value.reports.every((summary: unknown) => {
    if (
      !record(summary) ||
      typeof summary.id !== "string" ||
      !uuid.test(summary.id) ||
      summary.id === "00000000-0000-0000-0000-000000000000" ||
      ids.has(summary.id) ||
      invalidReportDetails(summary)
    )
      return false;
    ids.add(summary.id);
    return validReportReceipt(summary);
  });
}

// The page parses report contents separately before displaying or exporting them.
type ResponseEnvelope = Pick<DiagnosticResponse, "diagnosticsVersion" | "ok" | "state" | "error">;

/** Captured before sending. A broadcast can change both the owner and the visible error. */
interface RequestContext {
  readonly previous: DiagnosticUiState | null;
  readonly boundary: number;
  readonly allowHistoryReset: boolean;
  readonly generation: number;
  readonly errorGeneration: number;
  readonly refresh: number | undefined;
}

function isResponseEnvelope(response: unknown): response is ResponseEnvelope {
  return (
    record(response) &&
    response.diagnosticsVersion === 1 &&
    typeof response.ok === "boolean" &&
    isDiagnosticUiState(response.state) &&
    (response.error === undefined ||
      (typeof response.error === "string" && errors.has(response.error)))
  );
}

function commandError(
  request: DiagnosticWorkerRequest,
  response: ResponseEnvelope,
): DiagnosticUiError | null {
  // Temporarily unreadable data is shown directly from the state.
  // The next successful broadcast must be able to remove this warning.
  const next = response.state;
  const incompleteState =
    request.type === "diagnostics_state" &&
    (next.autoReportingUnavailable === true || next.draftsUnavailable === true) &&
    response.error === "storage_unavailable";
  return response.ok || incompleteState ? null : (response.error ?? "unavailable");
}

// A history reset advances accountEpoch, but leaves the owner of the view unchanged.
// Older workers only expose accountEpoch, so retain their stricter boundary.
function sameOwner(current: DiagnosticUiState | null, next: DiagnosticUiState): boolean {
  return (
    current !== null &&
    current.workerId === next.workerId &&
    current.signedIn === next.signedIn &&
    current.ownerEpoch === next.ownerEpoch &&
    (current.ownerEpoch !== undefined || current.accountEpoch === next.accountEpoch)
  );
}

/** Isolated from the popup's VPN request/error handling. */
export class DiagnosticConnection {
  state: DiagnosticUiState | null = null;
  available = false;
  private currentError: DiagnosticUiError | null = null;
  private errorGeneration = 0;
  /** The error which reports an unconfirmed deletion of the history, by its generation. */
  private clearErrorGeneration = -1;
  private readonly retiredWorkers = new Set<string>();
  private accountBoundary = 0;
  private actionGeneration = 0;
  private refreshGeneration = 0;

  constructor(
    private readonly changed: () => void,
    private readonly send: (request: DiagnosticWorkerRequest) => Promise<unknown> = (request) =>
      extensionApi.runtime.sendMessage(request),
    private readonly timeoutMs = 15_000,
  ) {}

  get error(): DiagnosticUiError | null {
    return this.currentError;
  }

  set error(value: DiagnosticUiError | null) {
    this.currentError = value;
    this.errorGeneration += 1;
  }

  hasSameOwner(previous: DiagnosticUiState | null): boolean {
    return this.state !== null && sameOwner(previous, this.state);
  }

  receive(message: unknown): void {
    if (!record(message) || message.type !== "diagnostics_changed") return;
    const transportLost = !this.available && this.error === "unavailable";
    if (isDiagnosticUiState(message.state) && this.accept(message.state)) {
      if (transportLost && this.error === "unavailable") {
        // A broadcast resolves a transport failure, not a command refused
        // with the same error code by a worker that was already responding.
        this.currentError = null;
        this.changed();
      }
    }
  }

  private accept(next: DiagnosticUiState): boolean {
    if (this.state?.workerId === next.workerId && next.revision < this.state.revision) return false;
    if (this.state?.workerId !== next.workerId) {
      if (this.retiredWorkers.has(next.workerId)) return false;
      if (this.state) this.retiredWorkers.add(this.state.workerId);
    }
    if (!sameOwner(this.state, next)) {
      this.accountBoundary += 1;
      if (this.state) this.error = null;
    }
    // The worker completed later the deletion which this error reported as failed.
    if (
      this.state?.historyClearPending &&
      !next.historyClearPending &&
      this.clearErrorGeneration === this.errorGeneration
    )
      this.error = null;
    this.state = structuredClone(next);
    this.available = true;
    this.changed();
    return true;
  }

  async requestWithDataConsent(
    request: DiagnosticRequest,
    requestConsent: () => Promise<boolean>,
    contextUnchanged: () => boolean = () => true,
  ): Promise<DiagnosticResponse | null> {
    const generation = ++this.actionGeneration;
    const errorGeneration = this.errorGeneration;
    const context = this.state;
    const boundary = this.accountBoundary;
    if (!this.available || !context?.signedIn) return null;
    const bound = this.bindContext(request, context);
    if (!bound) return null;
    // Invoked synchronously in the user gesture; no prior permission lookup or await.
    const granted = await requestConsent();
    if (!this.consentContextCurrent(context, boundary) || !contextUnchanged()) return null;
    if (!granted) {
      if (generation === this.actionGeneration && errorGeneration === this.errorGeneration) {
        this.error = "data_collection_required";
        this.changed();
      }
      return null;
    }
    return this.transmit(bound, generation, errorGeneration);
  }

  private consentContextCurrent(context: DiagnosticUiState, boundary: number): boolean {
    return (
      this.available &&
      this.state?.signedIn === true &&
      this.state.workerId === context.workerId &&
      this.state.accountEpoch === context.accountEpoch &&
      this.accountBoundary === boundary
    );
  }

  async request(request: DiagnosticRequest): Promise<DiagnosticResponse | null> {
    const generation = ++this.actionGeneration;
    const errorGeneration = this.errorGeneration;
    const bound = this.bindContext(request, this.state);
    return bound ? this.transmit(bound, generation, errorGeneration) : null;
  }

  /** Automatic reads update state and content without acknowledging a user's command. */
  refresh(
    request: Extract<DiagnosticRequest, { type: "diagnostics_state" | "diagnostics_report" }>,
  ): Promise<DiagnosticResponse | null> {
    return this.transmit(
      request,
      this.actionGeneration,
      this.errorGeneration,
      ++this.refreshGeneration,
    );
  }

  private bindContext(
    request: DiagnosticRequest,
    context: DiagnosticUiState | null,
  ): DiagnosticWorkerRequest | null {
    const local =
      request.type === "diagnostics_clear_history" || request.type === "diagnostics_run";
    if (request.type !== "diagnostics_set_auto" && request.type !== "diagnostics_send" && !local)
      return request;
    if (!this.available || context?.accountEpoch === undefined || (!local && !context.signedIn)) {
      this.error = local ? "invalid_report" : "session_required";
      this.changed();
      return null;
    }
    return { ...request, workerId: context.workerId, accountEpoch: context.accountEpoch };
  }

  private refusalError(
    request: DiagnosticWorkerRequest,
    response: ResponseEnvelope,
    previous: DiagnosticUiState | null,
  ): DiagnosticUiError | null {
    const next = response.state;
    if (request.type === "diagnostics_run") {
      // Only show a specific quota message after a restart if the two
      // views have a report in common. Otherwise ask for a fresh attempt.
      const sameList =
        this.hasSameOwner(previous) ||
        (previous?.signedIn === next.signedIn &&
          previous.workerId !== next.workerId &&
          previous.reports.some(({ id }) => next.reports.some((item) => item.id === id)));
      return sameList && (response.error === "draft_limit" || response.error === "queue_full")
        ? response.error
        : "invalid_report";
    }
    if (request.type === "diagnostics_delete") return "invalid_report";
    if (response.error !== "invalid_report") return null;
    if (request.type === "diagnostics_clear_history") return "invalid_report";
    if (
      (request.type === "diagnostics_set_auto" || request.type === "diagnostics_send") &&
      request.workerId !== next.workerId
    )
      return "invalid_report";
    return null;
  }

  private ignoreRefreshFailure(request: DiagnosticWorkerRequest, refresh: number): boolean {
    if (refresh !== this.refreshGeneration || this.error !== null) return true;
    return (
      request.type === "diagnostics_report" &&
      !this.state?.reports.some((item) => item.id === request.reportId)
    );
  }

  private updateReplyError(
    request: DiagnosticWorkerRequest,
    response: ResponseEnvelope,
    next: DiagnosticUiState,
    context: RequestContext,
  ): void {
    if (context.refresh === undefined) {
      this.error = commandError(request, response);
      if (request.type === "diagnostics_clear_history" && next.historyClearPending)
        this.clearErrorGeneration = this.errorGeneration;
    } else if (!this.available && this.error === "unavailable") {
      this.currentError = null;
    }
  }

  private applyReply(
    request: DiagnosticWorkerRequest,
    response: ResponseEnvelope,
    context: RequestContext,
  ): DiagnosticResponse | null {
    const { previous, boundary, allowHistoryReset, generation, errorGeneration } = context;
    const next = response.state;
    if (this.retiredWorkers.has(next.workerId)) return null;
    // A reply predating a confirmed worker change cannot establish another unknown worker.
    // Revisions remain comparable for replies from the worker already confirmed.
    if (
      this.state &&
      this.state.workerId !== next.workerId &&
      previous?.workerId !== this.state.workerId
    )
      return null;
    const sameContext = (state: DiagnosticUiState | null) =>
      sameOwner(state, next) && (allowHistoryReset || state?.accountEpoch === next.accountEpoch);
    const currentContext = previous
      ? boundary === this.accountBoundary && sameContext(previous) && sameContext(this.state)
      : !this.state || sameContext(this.state);
    // State freshness and the action owning the error are independent: an older
    // action can still deliver a newer state without replacing a later refusal.
    if (
      generation === this.actionGeneration &&
      errorGeneration === this.errorGeneration &&
      currentContext
    )
      this.updateReplyError(request, response, next, context);
    this.accept(next);
    // A page can outlive its worker. Explain the current command's refusal
    // without replaying it or overwriting feedback from a newer action.
    if (
      !response.ok &&
      generation === this.actionGeneration &&
      sameContext(this.state) &&
      this.error === null
    ) {
      const refusal = this.refusalError(request, response, previous);
      if (refusal !== null) this.error = refusal;
    }
    this.changed();
    return response;
  }

  private async transmit(
    request: DiagnosticWorkerRequest,
    generation: number,
    errorGeneration: number,
    refresh?: number,
  ): Promise<DiagnosticResponse | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const previous = this.state;
    const boundary = this.accountBoundary;
    const allowHistoryReset =
      request.type === "diagnostics_clear_history" ||
      request.type === "diagnostics_delete" ||
      (request.type === "diagnostics_set_auto" && !request.enabled);
    try {
      const response: unknown = await Promise.race([
        this.send(request),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("diagnostics_unavailable")), this.timeoutMs);
        }),
      ]);
      if (!isResponseEnvelope(response)) throw new Error("diagnostics_unavailable");
      return this.applyReply(request, response, {
        previous,
        boundary,
        allowHistoryReset,
        generation,
        errorGeneration,
        refresh,
      });
    } catch {
      if (
        generation !== this.actionGeneration ||
        errorGeneration !== this.errorGeneration ||
        boundary !== this.accountBoundary ||
        (!allowHistoryReset && previous?.accountEpoch !== this.state?.accountEpoch) ||
        (refresh !== undefined && this.ignoreRefreshFailure(request, refresh))
      )
        return null;
      this.available = false;
      if (refresh !== undefined) this.currentError = "unavailable";
      else this.error = "unavailable";
      this.changed();
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function diagnosticErrorKey(error: DiagnosticUiError): string {
  if (error === "unavailable") return "diagnosticsUnavailable";
  if (error === "session_required") return "diagnosticsAccountRequired";
  if (error === "consent_required") return "diagnosticsConsent";
  if (error === "data_collection_required") return "diagnosticsDataCollectionRequired";
  if (error === "queue_full") return "diagnosticsQueueFull";
  if (error === "draft_limit") return "diagnosticsDraftLimit";
  // This generic message asks the user to check their settings and try again.
  if (error === "invalid_report" || error === "storage_unavailable")
    return "siteExclusionsSaveError";
  if (["not_found", "content_unavailable", "expired"].includes(error))
    return "diagnosticsContentUnavailable";
  return "diagnosticsFailure";
}
