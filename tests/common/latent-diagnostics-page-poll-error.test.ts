// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  parseDiagnosticReport,
  type DiagnosticReport,
} from "../../src/core/shared/diagnostic-report";
import type {
  DiagnosticRequest,
  DiagnosticResponse,
  DiagnosticUiError,
  DiagnosticUiState,
  DiagnosticWorkerRequest,
} from "../../src/core/shared/diagnostics-ui";
import { DiagnosticConnection } from "../../src/ui/diagnostics-page/client";
import { withReadDeadline } from "../../src/core/shared/read-deadline";

interface Subject {
  busy: boolean;
  document: { visibilityState: string };
  schedulePoll(visibilityChanged?: boolean): void;
  selectedId: string | null;
  selectReport(id: string): void;
  content: DiagnosticReport | null;
  exportingConnectionLog: boolean;
  localFailure: string | null;
  exportConnectionLog(): Promise<void>;
  changed(): void;
  command(request: DiagnosticRequest): Promise<void>;
}

const source = readFileSync(
  new URL("../../src/ui/diagnostics-page/diagnostics.ts", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile("diagnostics.ts", source, ts.ScriptTarget.Latest, true);
const functionNames = new Set([
  "changed",
  "selected",
  "resetSelection",
  "selectReport",
  "send",
  "command",
  "exportConnectionLog",
  "holdFocus",
  "focusReplacements",
  "schedulePoll",
]);
const declarations = ast.statements
  .filter(ts.isFunctionDeclaration)
  .filter((node) => functionNames.has(node.name?.text ?? ""))
  .map((node) => node.getText(ast));
if (declarations.length !== functionNames.size) throw new Error("missing_page_function");
const executable = ts.transpileModule(declarations.join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const NOW = Date.parse("2026-09-16T12:00:00Z");
const REPORT_ID = "a1000000-0000-4000-8000-000000000001";
const REPORT: DiagnosticReport = {
  schema_version: 1,
  report_id: REPORT_ID,
  report_type: "simple",
  platform: "chrome_extension",
  app_version: "0.9.3",
  created_at: new Date(NOW).toISOString(),
  consent: { mode: "manual", notice_version: 1 },
  protocol: "browser_proxy",
  state: "error",
  occurrences: 1,
  error: {
    domain: "proxy",
    code: "proxy_unavailable",
    operation: "connect",
    stage: "proxy_configuration",
  },
  truncated: false,
  dropped_events: 0,
};
// The next upload attempt is already due.
const STATE: DiagnosticUiState = {
  version: 1,
  workerId: "worker-1",
  revision: 1,
  accountEpoch: 1,
  language: "fr",
  signedIn: true,
  autoReporting: false,
  preparing: false,
  historyCount: 0,
  reports: [
    {
      id: REPORT_ID,
      type: "simple",
      createdAt: REPORT.created_at,
      status: "pending",
      attempts: 1,
      nextAttemptAt: NOW,
      canSend: false,
    },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function reply(error?: DiagnosticUiError): DiagnosticResponse {
  return { diagnosticsVersion: 1, ok: !error, state: STATE, ...(error ? { error } : {}) };
}

/** The production page controller and client, against a scripted worker and prompt. */
function setup() {
  const prompt = deferred<boolean>();
  const refusal = deferred<DiagnosticResponse>();
  // State reads and report contents are served at once; only the command is held.
  const send = vi.fn((request: DiagnosticWorkerRequest): Promise<DiagnosticResponse> => {
    if (request.type === "diagnostics_state") return Promise.resolve(reply());
    if (request.type === "diagnostics_report")
      return Promise.resolve({ ...reply(), report: REPORT });
    return refusal.promise;
  });
  const client = new DiagnosticConnection(() => subject.changed(), send);
  const context = {
    Date,
    busy: false,
    localFailure: null,
    exportingConnectionLog: false,
    withReadDeadline,
    poll: undefined,
    selectedId: null,
    content: null,
    contentFailure: false,
    contentUnanswered: false,
    selectionRevision: 0,
    client,
    languageLoader: { request: () => undefined },
    elements: { consent: { checked: false } },
    element: () => ({ open: false }),
    document: { visibilityState: "visible" },
    render: () => undefined,
    requestDiagnosticsConsent: () => prompt.promise,
    parseDiagnosticReport,
    setTimeout: (handler: () => void, delay: number) => setTimeout(handler, delay),
    clearTimeout: (timer: ReturnType<typeof setTimeout> | undefined) => clearTimeout(timer),
  };
  // Execute the production functions, with only the document and rendering replaced.
  runInNewContext(executable, context);
  const subject = context as unknown as Subject;
  return { subject, client, send, prompt, refusal };
}

const refusals = [
  { name: "a refused data-collection prompt", granted: false, shown: "data_collection_required" },
  { name: "a storage refusal from the worker", granted: true, shown: "storage_unavailable" },
] as const;

/** Enable automatic reporting `elapsed` ms after the last poll was armed, then be refused. */
async function refusedCommand(elapsed: number, refusal: (typeof refusals)[number]) {
  const f = setup();
  f.client.receive({ type: "diagnostics_changed", state: STATE });
  await vi.advanceTimersByTimeAsync(0);
  // The page is idle on its selected report; only the five-second poll is armed.
  expect(f.subject.content).toMatchObject({ report_id: REPORT_ID });
  expect(f.client.error).toBeNull();
  expect(vi.getTimerCount()).toBe(1);

  await vi.advanceTimersByTimeAsync(elapsed);
  const running = f.subject.command({ type: "diagnostics_set_auto", enabled: true });
  expect(f.subject.busy).toBe(true);
  // The browser prompt, then the worker, keep the command pending for two seconds.
  await vi.advanceTimersByTimeAsync(1_000);
  f.prompt.resolve(refusal.granted);
  await vi.advanceTimersByTimeAsync(1_000);
  if (refusal.granted) f.refusal.resolve(reply(refusal.shown));
  await running;
  expect(f.subject.busy).toBe(false);
  return f;
}

describe("diagnostics page polling", () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  async function waiting() {
    const f = setup();
    const state = structuredClone(STATE);
    state.reports[0]!.nextAttemptAt = NOW + 3_600_000;
    f.send.mockImplementation(async (request) => ({
      ...reply(),
      state,
      ...(request.type === "diagnostics_report" ? { report: REPORT } : {}),
    }));
    const publish = () => f.client.receive({ type: "diagnostics_changed", state });
    const reads = () => f.send.mock.calls.filter(([r]) => r.type === "diagnostics_state").length;
    publish();
    await vi.advanceTimersByTimeAsync(0);
    return { ...f, state, publish, reads };
  }

  it("OK DG109 limits the fallback to twelve reads during a one-hour retry delay", async () => {
    const { reads } = await waiting();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(reads()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_300_000);
    expect(reads()).toBe(11);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toBe(12);
  });

  it("polls at the earliest deadline and resumes promptly on visibility and active work", async () => {
    const { subject, state, publish, reads } = await waiting();
    state.reports.push({
      ...state.reports[0]!,
      id: "a1000000-0000-4000-8000-000000000002",
      nextAttemptAt: NOW + 66_000,
    });
    state.revision++;
    publish();
    await vi.advanceTimersByTimeAsync(65_999);
    expect(reads()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toBe(1);
    subject.document.visibilityState = "hidden";
    subject.schedulePoll(true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(reads()).toBe(1);
    subject.document.visibilityState = "visible";
    subject.schedulePoll(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(2);
    state.reports[1]!.status = "sending";
    state.revision++;
    publish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads()).toBe(3);
  });
});

describe("the diagnostics page while a command is refused", () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  it("releases the journal export after the deadline and discards a late download", async () => {
    const f = setup();
    const held = deferred<unknown>();
    const sendMessage = vi.fn<() => Promise<unknown>>().mockReturnValueOnce(held.promise);
    const downloadJson = vi.fn();
    Object.assign(f.subject, { extensionApi: { runtime: { sendMessage } }, downloadJson });
    const exporting = f.subject.exportConnectionLog();
    await f.subject.exportConnectionLog();
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(f.subject.exportingConnectionLog).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    await exporting;
    expect(f.subject.exportingConnectionLog).toBe(false);
    expect(f.subject.localFailure).toBe("diagnosticsFailure");
    const journal = { schemaVersion: 1, extensionVersion: "1.0", events: [] };
    sendMessage.mockResolvedValueOnce({ ok: true, journal });
    await f.subject.exportConnectionLog();
    expect(f.subject.localFailure).toBeNull();
    held.resolve({ ok: true, journal: { ...journal, extensionVersion: "old" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(downloadJson).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(journal, null, 2),
      "fuzevpn-connection-journal.json",
    );
  });

  it.each([true, false])(
    "reads the first report once, including a broadcast before the reply (%s)",
    async (broadcastFirst) => {
      const f = setup();
      const initial = { ...STATE, revision: 0, reports: [] };
      f.client.receive({ type: "diagnostics_changed", state: initial });
      const running = f.subject.command({ type: "diagnostics_run" });
      if (broadcastFirst) {
        f.client.receive({ type: "diagnostics_changed", state: STATE });
        await vi.advanceTimersByTimeAsync(0);
        expect(f.subject.content?.report_id).toBe(REPORT_ID);
      }
      f.refusal.resolve({ ...reply(), reportId: REPORT_ID });
      await running;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.send).toHaveBeenNthCalledWith(1, {
        type: "diagnostics_run",
        workerId: initial.workerId,
        accountEpoch: initial.accountEpoch,
      });
      expect(f.send.mock.calls.map(([r]) => r.type)).toEqual([
        "diagnostics_run",
        "diagnostics_report",
      ]);
      expect(f.subject.content?.report_id).toBe(REPORT_ID);
      expect(f.client.available).toBe(true);
    },
  );

  it("restores the original deletion target if the draft returns after a refusal", async () => {
    const f = setup();
    const second = "a1000000-0000-4000-8000-000000000002";
    const before = { ...STATE, reports: [...STATE.reports, { ...STATE.reports[0]!, id: second }] };
    const during = { ...before, revision: 2, reports: [before.reports[1]!] };
    const restored = { ...before, revision: 3 };
    let state = before;
    f.send.mockImplementation(async (request) => {
      if (request.type === "diagnostics_delete") return f.refusal.promise;
      if (request.type === "diagnostics_report")
        return { ...reply(), state, report: { ...REPORT, report_id: request.reportId } };
      return { ...reply(), state };
    });
    f.client.receive({ type: "diagnostics_changed", state });
    await vi.advanceTimersByTimeAsync(0);
    const deleting = f.subject.command({ type: "diagnostics_delete", reportId: REPORT_ID });
    state = during;
    f.client.receive({ type: "diagnostics_changed", state });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.subject.content?.report_id).toBe(second);
    state = restored;
    f.refusal.resolve({ ...reply("storage_unavailable"), state });
    await deleting;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.subject.content?.report_id).toBe(REPORT_ID);
    expect(f.client.error).toBe("storage_unavailable");
  });

  it.each([true, false])(
    "retains a failed deletion when the next report is selected before its reply (%s)",
    async (broadcastFirst) => {
      const f = setup();
      const second = "a1000000-0000-4000-8000-000000000002";
      const before = {
        ...STATE,
        reports: [...STATE.reports, { ...STATE.reports[0]!, id: second }],
      };
      const after = { ...before, revision: 2, reports: [before.reports[1]!] };
      f.send.mockImplementation(async (request) => {
        if (request.type === "diagnostics_delete") return f.refusal.promise;
        if (request.type === "diagnostics_report" && request.reportId === REPORT_ID)
          return { ...reply(), state: before, report: REPORT };
        return { ...reply(), state: after, report: { ...REPORT, report_id: second } };
      });
      f.client.receive({ type: "diagnostics_changed", state: before });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.subject.content?.report_id).toBe(REPORT_ID);
      const deletion = f.subject.command({ type: "diagnostics_delete", reportId: REPORT_ID });
      if (broadcastFirst) {
        f.client.receive({ type: "diagnostics_changed", state: after });
        await vi.advanceTimersByTimeAsync(0);
        expect(f.subject.busy).toBe(true);
        expect(f.subject.selectedId).toBe(second);
        expect(f.subject.content?.report_id).toBe(second);
      }
      f.refusal.resolve({ ...reply("storage_unavailable"), state: after });
      await deletion;
      expect(f.subject.busy).toBe(false);
      expect(f.client.error).toBe("storage_unavailable");
      expect(f.subject.selectedId).toBe("");
      expect(f.subject.content).toBeNull();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.send).toHaveBeenLastCalledWith({ type: "diagnostics_state" });
      expect(f.client.error).toBe("storage_unavailable");
      expect(f.subject.selectedId).toBe("");
      expect(f.subject.content).toBeNull();
      // The next report only becomes actionable after an explicit selection.
      f.subject.selectReport(second);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.subject.selectedId).toBe(second);
      expect(f.subject.content?.report_id).toBe(second);
    },
  );

  it.each(refusals)("displays $name when no poll is due", async (refusal) => {
    const f = await refusedCommand(1_000, refusal);
    expect(f.client.error).toBe(refusal.shown);
  });

  it.each(refusals)(
    "still displays $name when the poll falls due during the command",
    async (refusal) => {
      const f = await refusedCommand(4_000, refusal);
      expect(f.client.error).toBe(refusal.shown);
    },
  );
});
