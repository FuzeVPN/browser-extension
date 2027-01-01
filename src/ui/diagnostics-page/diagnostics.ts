// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import { DiagnosticConnection, diagnosticErrorKey } from "./client";
import { DiagnosticLanguageLoader } from "./language-loader";
import type {
  DiagnosticRequest,
  DiagnosticResponse,
  DiagnosticReportSummary,
  DiagnosticUiError,
  DiagnosticUiState,
} from "../../core/shared/diagnostics-ui";
import {
  parseDiagnosticReport,
  serializeDiagnosticReport,
  type DiagnosticReport,
} from "../../core/shared/diagnostic-report";
import { languageDirection, resolveLanguage, type Language } from "../../core/shared/language";
import { Translator } from "../../core/shared/translator";
import { configureLegalLinks } from "../../core/shared/legal-links";
import { requestDiagnosticsConsent } from "../../core/shared/data-consent";
import { withReadDeadline } from "../../core/shared/read-deadline";

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error("diagnostics_element_missing");
  return node as T;
}

const elements = {
  auto: element<HTMLInputElement>("autoReporting"),
  run: element<HTMLButtonElement>("runButton"),
  clear: element<HTMLButtonElement>("clearHistoryButton"),
  connectionLog: element<HTMLButtonElement>("connectionLogButton"),
  reload: element<HTMLButtonElement>("reloadButton"),
  select: element<HTMLSelectElement>("reportSelect"),
  consent: element<HTMLInputElement>("sendConsent"),
  send: element<HTMLButtonElement>("sendButton"),
  cancel: element<HTMLButtonElement>("cancelButton"),
  delete: element<HTMLButtonElement>("deleteButton"),
  export: element<HTMLButtonElement>("exportButton"),
};
const translator = new Translator();
let language: Language = resolveLanguage("auto", extensionApi.i18n.getUILanguage());
let languageCatalogFailed = false;
let message = (key: string, substitutions?: string[]): string =>
  extensionApi.i18n.getMessage(key, substitutions) || key;
// null allows automatic selection. An empty value requires an explicit choice
// after a refused deletion in an unconfirmed view.
let selectedId: string | null = null;
let content: DiagnosticReport | null = null;
let selectionRevision = 0;
let busy = false;
let exportingConnectionLog = false;
let localFailure: "diagnosticsFailure" | "reportExport" | null = null;
let contentFailure = false;
// Recover a read that went unanswered, or wait for the worker to restore
// the list before deciding whether the selected draft still exists.
let contentUnanswered: boolean | "awaitingList" = false;
let poll: ReturnType<typeof setTimeout> | undefined;
const urls = new Set<string>();
const client = new DiagnosticConnection(changed);
const languageLoader = new DiagnosticLanguageLoader({
  translator,
  loaded(next, translated) {
    message = translated;
    language = next;
    languageCatalogFailed = false;
    render();
  },
  failed() {
    languageCatalogFailed = true;
    render();
  },
});

extensionApi.runtime.onMessage.addListener((value: unknown) => client.receive(value));
elements.reload.addEventListener("click", () => location.reload());
element("retryReportButton").addEventListener("click", () => {
  if (!selectedId || !client.available || busy || !contentFailure) return;
  const restoreFocus = holdFocus();
  void selectReport(selectedId).then(() => restoreFocus([elements.select]));
});
elements.auto.addEventListener(
  "change",
  () => void command({ type: "diagnostics_set_auto", enabled: elements.auto.checked }),
);
elements.clear.addEventListener("click", () => void command({ type: "diagnostics_clear_history" }));
elements.connectionLog.addEventListener("click", () => void exportConnectionLog());
elements.run.addEventListener("click", () => {
  elements.consent.checked = false;
  void command({ type: "diagnostics_run" });
});
elements.select.addEventListener("change", () => void selectReport(elements.select.value));
elements.consent.addEventListener("change", render);
elements.send.addEventListener("click", () => {
  const summary = selected();
  if (!summary?.canSend || !client.state?.signedIn || !elements.consent.checked || !content) return;
  elements.consent.checked = false;
  void command({ type: "diagnostics_send", reportId: summary.id, consent: true, noticeVersion: 1 });
});
elements.cancel.addEventListener("click", () => {
  if (selectedId) void command({ type: "diagnostics_cancel", reportId: selectedId });
});
elements.delete.addEventListener("click", (event) => {
  // By the second click of a double click, the button already stands for the next report.
  if (event.detail > 1) return;
  if (selectedId) void command({ type: "diagnostics_delete", reportId: selectedId });
});
elements.export.addEventListener("click", () => {
  if (!content || !selectedId || !client.available) return;
  if (localFailure === "reportExport") localFailure = null;
  try {
    downloadJson(serializeDiagnosticReport(content), `fuzevpn-diagnostic-${selectedId}.json`);
  } catch {
    localFailure ??= "reportExport";
  }
  render();
});
window.addEventListener("pagehide", () => {
  clearTimeout(poll);
  languageLoader.dispose();
  for (const url of urls) URL.revokeObjectURL(url);
  urls.clear();
});
document.addEventListener("visibilitychange", () => schedulePoll(true));

languageLoader.request(language);
render();
void client.request({ type: "diagnostics_state" });

function downloadJson(content: string, filename: string): void {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  urls.add(url);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  // Keep the object alive while Chrome starts the download.
  setTimeout(() => {
    URL.revokeObjectURL(url);
    urls.delete(url);
  }, 60_000);
}

/**
 * To be called before an action which disables or hides its own control: the browser then
 * takes the keyboard focus from it. The function returned gives it back, unless the user
 * moved it meanwhile. When the control can no longer be used, or must not act again
 * (`moveOn`), the first usable replacement gets the focus.
 */
function holdFocus(): (replacements?: HTMLElement[], moveOn?: boolean) => void {
  const control = document.activeElement as HTMLElement | null;
  if (!control || control === document.body) return () => undefined;
  const keyboard = control.matches(":focus-visible");
  return (replacements = [], moveOn = false) => {
    const active = document.activeElement;
    if (active && active !== document.body && active !== control) return;
    const target = [...(moveOn ? [] : [control]), ...replacements].find(
      (node) => !node.closest(":disabled, [hidden]"),
    );
    // Nothing moves under a pointer which may click again.
    target?.focus({ preventScroll: target === control || !keyboard });
  };
}

/** What takes the focus from the control of a command. Enter does nothing on any of them. */
function focusReplacements(type: DiagnosticRequest["type"]): HTMLElement[] {
  switch (type) {
    case "diagnostics_clear_history":
      return [element("historyCount")];
    case "diagnostics_send":
      return [elements.consent, element("reportStatus")];
    case "diagnostics_cancel":
      return [element("reportStatus")];
    case "diagnostics_delete":
      return [elements.select, element("emptyReports")];
    default:
      return [];
  }
}

async function exportConnectionLog(): Promise<void> {
  if (exportingConnectionLog) return;
  const restoreFocus = holdFocus();
  exportingConnectionLog = true;
  if (localFailure === "diagnosticsFailure") localFailure = null;
  render();
  try {
    const response = (await withReadDeadline(15_000, (wait) =>
      wait(extensionApi.runtime.sendMessage({ type: "get_connection_journal" })),
    )) as
      | {
          ok?: boolean;
          journal?: { schemaVersion?: number; extensionVersion?: string; events?: unknown[] };
        }
      | undefined;
    if (
      response?.ok !== true ||
      response.journal?.schemaVersion !== 1 ||
      typeof response.journal.extensionVersion !== "string" ||
      !Array.isArray(response.journal.events) ||
      response.journal.events.length > 200
    )
      throw new Error("connection_journal_unavailable");
    downloadJson(JSON.stringify(response.journal, null, 2), "fuzevpn-connection-journal.json");
  } catch {
    localFailure = "diagnosticsFailure";
  } finally {
    exportingConnectionLog = false;
    render();
    restoreFocus();
  }
}

function changed(): void {
  const state = client.state;
  if (state) languageLoader.request(state.language);
  if (selectedId && !selected()) {
    const target = selectedId;
    const awaitingList = contentUnanswered === "awaitingList";
    resetSelection();
    if (state?.draftsUnavailable) {
      // Discard the content and consent immediately, but do not switch to a
      // different report while the draft list is incomplete.
      selectedId = target;
      contentUnanswered = "awaitingList";
    } else if (awaitingList) selectedId = "";
  }
  if (!state?.signedIn || !selected()?.canSend) elements.consent.checked = false;
  if (selectedId === null && state?.reports[0] && client.available)
    void selectReport(state.reports[0].id, true);
  // The selector emits no change for the entry already selected: a content read which
  // the worker never answered is repeated once it answers again.
  else if (selectedId && contentUnanswered && selected() && client.available)
    void selectReport(selectedId, true, false);
  render();
  schedulePoll();
}

function selected(): DiagnosticReportSummary | undefined {
  return client.state?.reports.find((item) => item.id === selectedId);
}

function resetSelection(): void {
  ++selectionRevision;
  selectedId = null;
  content = null;
  contentFailure = false;
  contentUnanswered = false;
  elements.consent.checked = false;
  element<HTMLDetailsElement>("jsonDetails").open = false;
}

async function selectReport(id: string, automatic = false, canRetry = true): Promise<void> {
  // The new report may already have been selected by its state broadcast.
  if (selectedId === id && !contentFailure && !contentUnanswered) return;
  resetSelection();
  if (!client.state?.reports.some((item) => item.id === id)) {
    render();
    return;
  }
  selectedId = id;
  const revision = selectionRevision;
  const previous = client.state;
  render();
  const request = { type: "diagnostics_report", reportId: id } as const;
  const response = await (automatic ? client.refresh(request) : client.request(request));
  if (revision !== selectionRevision || selectedId !== id || !selected()) return;

  function readSelectedReport(): DiagnosticReport {
    if (!response?.ok || !response.report) throw new Error("diagnostics_content_unavailable");
    const report = parseDiagnosticReport(response.report);
    if (report.report_id !== id) throw new Error("diagnostics_content_unavailable");
    return report;
  }

  try {
    content = readSelectedReport();
    contentFailure = false;
  } catch {
    content = null;
    contentFailure = true;
    contentUnanswered = canRetry && !response;
    // The new view may have arrived before the old read failed. In this
    // order changed() could not schedule the single recovery read.
    if (
      contentUnanswered &&
      client.available &&
      (previous.workerId !== client.state.workerId ||
        previous.accountEpoch !== client.state.accountEpoch)
    )
      return selectReport(id, true, false);
  }
  render();
}

async function send(request: DiagnosticRequest): Promise<DiagnosticResponse | null> {
  const automatic = request.type === "diagnostics_set_auto";
  if (request.type === "diagnostics_send" || (automatic && request.enabled))
    return client.requestWithDataConsent(request, requestDiagnosticsConsent);
  const worker = client.state?.workerId;
  const response = await client.request(request);
  // A worker which replaced the one of the page refuses a withdrawal, at times before it has
  // read the account, and the box is ticked again. Nothing was done: send it once more.
  if (!automatic || response?.ok || client.state?.workerId === worker) return response;
  await client.refresh({ type: "diagnostics_state" });
  return client.available && client.state?.signedIn ? client.request(request) : response;
}

async function command(request: DiagnosticRequest): Promise<void> {
  if (busy || !client.available) return;
  const previous = client.state;
  const restoreFocus = holdFocus();
  let succeeded = false;
  busy = true;
  // Avoid starting a redundant read while the command fetches a new state.
  clearTimeout(poll);
  localFailure = null;
  render();
  try {
    const response = await send(request);
    succeeded = response?.ok === true;
    if (
      response?.ok &&
      request.type === "diagnostics_run" &&
      response.reportId &&
      client.state?.reports.some((item) => item.id === response.reportId)
    )
      void selectReport(response.reportId, true);
    // The selector is disabled while deleting. A transient publication can
    // select the next report before storage rejects the deletion. Restore the
    // original target so that retrying cannot delete its neighbour.
    if (request.type === "diagnostics_delete" && !response?.ok) {
      if (
        !client.hasSameOwner(previous) ||
        !client.state?.reports.some((item) => item.id === request.reportId)
      ) {
        // Another page may still be deleting this draft. Until it commits
        // or rolls back, the neighbouring draft is never a safe default.
        resetSelection();
        selectedId = "";
      } else void selectReport(request.reportId, true);
    }
  } finally {
    busy = false;
    render();
    restoreFocus(
      [...focusReplacements(request.type), elements.reload],
      // The same button now deletes the next report: a key held down would go on.
      succeeded && request.type === "diagnostics_delete",
    );
    schedulePoll();
  }
}

function schedulePoll(visibilityChanged = false): void {
  clearTimeout(poll);
  const state = client.state;
  if (!client.available || !state || document.visibilityState !== "visible" || busy) return;
  // Broadcasts remain authoritative. Keep a bounded fallback for a missed update,
  // using the earliest retry across all reports, not just the selected one.
  const active = 5_000;
  const fallback = 5 * 60_000;
  const now = Date.now();
  let delay = state.preparing ? active : Infinity;
  for (const item of state.reports) {
    if (item.status === "sending") delay = active;
    if (item.status === "pending") {
      const wait = item.nextAttemptAt === null ? active : item.nextAttemptAt - now;
      delay = Math.min(delay, fallback, Math.max(active, wait));
    }
  }
  if (!Number.isFinite(delay)) return;
  poll = setTimeout(
    () => {
      void client.refresh({ type: "diagnostics_state" }).then(() => schedulePoll());
    },
    visibilityChanged ? 0 : delay,
  );
}

interface PageView {
  state: DiagnosticUiState | null;
  unavailable: boolean;
  exportable: boolean;
  dates?: Intl.DateTimeFormat;
}

function date(value: string | number, view: PageView): string {
  // Share one formatter across the entire list, picking up locale or time zone changes next render.
  view.dates ??= new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  return view.dates.format(new Date(value));
}

// Avoid re-announcing unchanged live regions on every poll.
function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

function renderLanguage(): void {
  configureLegalLinks(language);
  document.documentElement.lang = language;
  document.documentElement.dir = languageDirection(language);
  document.title = `FuzeVPN — ${message("diagnosticsTitle")}`;
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((node) => {
    setText(node, message(node.dataset.i18n ?? ""));
  });
}

function errorKey(
  view: PageView,
  error: DiagnosticUiError,
  forSelectedReport = false,
): string | null {
  // The session quota can be used up by drafts that belong to other accounts.
  if (error === "draft_limit" && !view.state?.reports.some((item) => item.status === "ready"))
    return "diagnosticsDraftLimitReached";
  const key = diagnosticErrorKey(error);
  if (key !== "diagnosticsContentUnavailable") return key;
  if (contentFailure) return null;
  // A command may have failed for a different report before selection changed.
  if (!forSelectedReport) return "diagnosticsFailure";
  return view.exportable ? key : "diagnosticsReadError";
}

function pageErrorKey(view: PageView, settingUnknown: boolean): string | null {
  if (localFailure || languageCatalogFailed) return "diagnosticsFailure";
  // A live worker can refuse a command with the same code as a lost connection.
  if (client.error === "unavailable" && !view.unavailable) return "diagnosticsFailure";
  if (client.error) return errorKey(view, client.error);
  if (settingUnknown || view.state?.historyClearPending || view.state?.draftsUnavailable)
    return "diagnosticsFailure";
  return null;
}

function renderPageControls(view: PageView): void {
  const { state, unavailable } = view;
  const historyCount = (state?.historyCount ?? 0) + (state?.connectionHistoryCount ?? 0);
  const workerLost = client.error === "unavailable" && unavailable;
  const settingUnknown = state?.signedIn === true && state.autoReportingUnavailable === true;
  const error = pageErrorKey(view, settingUnknown);
  const banner = element("pageError");
  banner.hidden = error === null;
  setText(banner, error ? message(error) : "");
  elements.reload.hidden = !workerLost && !settingUnknown && !state?.draftsUnavailable;
  renderAutoReportingControl(state, unavailable, settingUnknown);
  renderCollectionControls(state, unavailable, historyCount);
  renderAutoReportingHelp(state, settingUnknown);
  setText(
    element("historyCount"),
    state
      ? message("diagnosticsHistoryCount", [new Intl.NumberFormat(language).format(historyCount)])
      : "",
  );
  element("preparing").hidden = state?.preparing !== true;
}

function renderAutoReportingControl(
  state: DiagnosticUiState | null,
  unavailable: boolean,
  settingUnknown: boolean,
): void {
  elements.auto.indeterminate = !state || settingUnknown;
  elements.auto.checked = state?.signedIn === true && !settingUnknown && state.autoReporting;
  elements.auto.disabled = unavailable || busy || !state?.signedIn || settingUnknown;
}

function renderCollectionControls(
  state: DiagnosticUiState | null,
  unavailable: boolean,
  historyCount: number,
): void {
  elements.run.disabled =
    unavailable || busy || state?.accountEpoch === undefined || state.preparing;
  elements.clear.disabled =
    unavailable ||
    busy ||
    state?.accountEpoch === undefined ||
    (historyCount === 0 && !state.historyClearPending);
  elements.connectionLog.disabled = exportingConnectionLog;
}

function renderAutoReportingHelp(state: DiagnosticUiState | null, settingUnknown: boolean): void {
  element("accountRequired").hidden = state?.signedIn !== false;
  const description = settingUnknown
    ? "autoHelp pageError"
    : state?.signedIn !== false
      ? "autoHelp"
      : "autoHelp accountRequired";
  if (elements.auto.getAttribute("aria-describedby") !== description)
    elements.auto.setAttribute("aria-describedby", description);
}

function reportTags(reports: DiagnosticReportSummary[]): (id: string) => string {
  // Reports can have identical timestamps. Keep the same identifier in the
  // selector and summary, expanding collisions and isolating it in RTL text.
  const suffixes = new Map<string, number>();
  for (const { id } of reports) {
    const suffix = id.slice(-8);
    suffixes.set(suffix, (suffixes.get(suffix) ?? 0) + 1);
  }
  const reportTag = (id: string) => {
    const suffix = id.slice(-8);
    return `\u2066#${suffixes.get(suffix) === 1 ? suffix : id}\u2069`;
  };
  return reportTag;
}

function renderReportSelector(view: PageView, reportTag: (id: string) => string): void {
  const { state, unavailable } = view;
  const reports = state?.reports ?? [];
  element("emptyReports").hidden = !state || !!state.draftsUnavailable || reports.length !== 0;
  element("reportLabel").hidden = reports.length === 0;
  elements.select.hidden = reports.length === 0;
  elements.select.disabled = unavailable || busy;
  const reportLabels = reports.map(
    (item) =>
      `${reportTag(item.id)} · ` +
      message("diagnosticsReportLabel", [
        message(item.type === "full" ? "diagnosticsTypeFull" : "diagnosticsTypeSimple"),
        date(item.createdAt, view),
        message(item.temporary ? "diagnosticsTemporaryLabel" : `diagnosticsStatus_${item.status}`),
      ]),
  );
  const options = elements.select.options;
  if (
    options.length !== reports.length ||
    reports.some((item, index) => {
      const option = options[index];
      return option?.value !== item.id || option.textContent !== reportLabels[index];
    })
  )
    elements.select.replaceChildren(
      ...reports.map((item, index) => new Option(reportLabels[index], item.id)),
    );
  if (selectedId !== null && elements.select.value !== selectedId)
    elements.select.value = selectedId;
}

function renderReportStatus(view: PageView, summary: DiagnosticReportSummary | undefined): void {
  element("reportView").hidden = !summary;
  const status = element("reportStatus");
  const statusValue = summary?.temporary ? "temporary" : (summary?.status ?? "");
  if (status.dataset.status !== statusValue) status.dataset.status = statusValue;
  let statusText = "";
  if (summary?.temporary) {
    if (view.exportable) statusText = message("diagnosticsStatusTemporary");
  } else if (summary) {
    statusText = message(`diagnosticsStatus_${summary.status}`);
    if (summary.status === "received" && summary.receipt)
      statusText += ` · ${message("diagnosticsReceivedAt", [date(summary.receipt.received_at, view)])}`;
    else if (
      summary.status === "pending" &&
      summary.nextAttemptAt !== null &&
      summary.nextAttemptAt > Date.now()
    )
      statusText += ` · ${message("diagnosticsRetryAt", [date(summary.nextAttemptAt, view)])}`;
  }
  status.hidden = !statusText;
  setText(status, statusText);
}

function renderReportFailure(view: PageView, summary: DiagnosticReportSummary | undefined): void {
  const { unavailable } = view;
  const failure =
    summary?.error && !(summary.status === "pending" && summary.error === "delivery_failed")
      ? errorKey(view, summary.error, true)
      : null;
  const failureNode = element("reportFailure");
  failureNode.hidden = !failure;
  setText(failureNode, failure ? message(failure) : "");
  element("reportContentError").hidden = !contentFailure;
  const retryReport = element<HTMLButtonElement>("retryReportButton");
  retryReport.hidden = !contentFailure || unavailable;
  retryReport.disabled = unavailable || busy;
  setText(element("reportContentError"), contentFailure ? message("diagnosticsReadError") : "");
}

function renderReportContent(view: PageView, reportTag: (id: string) => string): void {
  // The vocabulary of the service names a policy for a missing access to sites or to private
  // windows too. Only the level which the browser reported tells them apart.
  const unattested =
    content?.error?.code === "proxy_controlled_by_policy" &&
    content.chrome?.controlled_by !== "policy";
  const reportError = unattested
    ? message("diagnosticsCheckLine", [
        message("diagnosticsProxy"),
        message("diagnosticsResult_failed"),
      ])
    : content?.error
      ? message(`error_${content.error.code}`)
      : "";
  setText(
    element("reportSummary"),
    content
      ? `${reportTag(content.report_id)} · ` +
          message("diagnosticsSummary", [date(content.created_at, view), content.app_version]) +
          (reportError ? ` ${reportError}` : "")
      : "",
  );
  renderChecks();
  element("jsonDetails").hidden = content === null;
  setText(element("reportJson"), content ? JSON.stringify(content, null, 2) : "");
}

function renderChecks(): void {
  const checks = content?.checks ?? [];
  element("checksSection").hidden = checks.length === 0;
  const labels: Record<string, string> = {
    proxy_settings: "diagnosticsProxy",
    secure_storage: "diagnosticsStorage",
    connectivity: "diagnosticsNetwork",
    api_reachability: "diagnosticsNetwork",
    kill_switch: "killSwitch",
    webrtc: "webRtcProtection",
    cleanup: "diagnosticsCleanup",
  };
  element("checkList").replaceChildren(
    ...checks.map((check) => {
      const li = document.createElement("li");
      li.dataset.result = check.result;
      const label = labels[check.id];
      const name = label ? message(label) : message("diagnosticsCheckFallback", [check.id]);
      li.textContent = message("diagnosticsCheckLine", [
        name,
        message(`diagnosticsResult_${check.result}`),
      ]);
      return li;
    }),
  );
}

function renderReportActions(view: PageView, summary: DiagnosticReportSummary | undefined): void {
  const { state, unavailable, exportable } = view;
  elements.export.disabled = !exportable;
  elements.delete.disabled = unavailable || busy || !summary;
  const canSend =
    !unavailable &&
    !busy &&
    state?.signedIn === true &&
    summary?.canSend === true &&
    content !== null;
  elements.consent.disabled = !canSend;
  elements.send.disabled = !canSend || !elements.consent.checked;
  const canCancel = summary && ["pending", "sending", "session_required"].includes(summary.status);
  elements.cancel.hidden = !canCancel;
  elements.cancel.disabled = unavailable || busy || !canCancel;
}

function render(): void {
  renderLanguage();
  const state = client.state;
  const unavailable = !client.available;
  const view: PageView = { state, unavailable, exportable: !unavailable && content !== null };
  renderPageControls(view);
  const reportTag = reportTags(state?.reports ?? []);
  renderReportSelector(view, reportTag);
  const summary = selected();
  renderReportStatus(view, summary);
  renderReportFailure(view, summary);
  renderReportContent(view, reportTag);
  renderReportActions(view, summary);
}
