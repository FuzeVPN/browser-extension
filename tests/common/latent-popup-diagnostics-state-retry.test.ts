// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { popupDom } from "./popup-dom";
import ts from "typescript";
import type {
  DiagnosticUiState,
  DiagnosticWorkerRequest,
} from "../../src/core/shared/diagnostics-ui";
import { DiagnosticConnection, diagnosticErrorKey } from "../../src/ui/diagnostics-page/client";

interface Subject {
  pollVisiblePopup(): void;
  refreshDiagnosticsState(): void;
}

const source = readFileSync(new URL("../../src/ui/popup/popup.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("popup.ts", source, ts.ScriptTarget.Latest, true);
const functionNames = new Set(["pollVisiblePopup", "refreshDiagnosticsState", "renderDiagnostics"]);
const declarations = ast.statements
  .filter(ts.isFunctionDeclaration)
  .filter((node) => functionNames.has(node.name?.text ?? ""))
  .map((node) => node.getText(ast));
if (declarations.length !== functionNames.size) throw new Error("missing_popup_function");
const executable = ts.transpileModule(declarations.join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const STATE: DiagnosticUiState = {
  version: 1,
  workerId: "worker-a",
  revision: 1,
  accountEpoch: 1,
  language: "fr",
  signedIn: true,
  autoReporting: true,
  preparing: false,
  historyCount: 0,
  reports: [],
};

/** The diagnostics control of the popup, against a worker which may not answer. */
function setup(snapshot: { profile: { userId: string } } | null = null) {
  const worker = { reachable: false, requests: [] as string[], state: STATE };
  const send = async (request: DiagnosticWorkerRequest) => {
    worker.requests.push(request.type);
    if (!worker.reachable) throw new Error("message channel closed");
    if (worker.state.autoReportingUnavailable)
      return {
        diagnosticsVersion: 1,
        ok: false,
        error: "storage_unavailable",
        state: worker.state,
      };
    return { diagnosticsVersion: 1, ok: true, state: worker.state };
  };
  const attributes = new Map<string, string>();
  const toggle = {
    checked: false,
    disabled: true,
    hidden: false,
    indeterminate: false,
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: vi.fn((name: string, value: string) => attributes.set(name, value)),
  };
  const error = { hidden: true, textContent: "" };
  const hiddenClass = (node: { hidden: boolean }) => ({
    toggle: (_name: string, force: boolean) => {
      node.hidden = force;
    },
  });
  const accountRequired = { hidden: false };
  const context = {
    snapshot,
    diagnosticsPending: false,
    diagnosticsStateRequest: null,
    document: { visibilityState: "visible" },
    diagnostics: new DiagnosticConnection(() => subject.renderDiagnostics(), send),
    diagnosticErrorKey,
    message: (key: string) => key,
    refreshNetwork: vi.fn(),
    elements: {
      diagnosticsAuto: toggle,
      diagnosticsAccountRequired: { classList: hiddenClass(accountRequired) },
      diagnosticsError: {
        classList: hiddenClass(error),
        set textContent(value: string) {
          error.textContent = value;
        },
      },
    },
  };
  // Execute the production functions, with only messaging and the document replaced.
  runInNewContext(executable, Object.assign(context, popupDom));
  const subject = context as unknown as Subject & { renderDiagnostics(): void };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    subject,
    worker,
    diagnostics: context.diagnostics,
    toggle,
    accountRequired,
    publish(state: DiagnosticUiState) {
      context.diagnostics.receive({ type: "diagnostics_changed", state });
    },
    settle,
    document: context.document,
    shown: () => ({
      toggleDisabled: toggle.disabled,
      error: error.hidden ? null : error.textContent,
    }),
  };
}

describe("the automatic-reporting control of a popup opened while the worker starts", () => {
  it("only describes the login requirement while signed out", () => {
    const { publish, toggle, accountRequired } = setup();
    publish(STATE);
    expect(accountRequired.hidden).toBe(true);
    expect(toggle.setAttribute).toHaveBeenLastCalledWith(
      "aria-describedby",
      "diagnosticsAutoHelp diagnosticsError",
    );
    publish(STATE);
    expect(toggle.setAttribute).toHaveBeenCalledOnce();
    publish({ ...STATE, revision: 2, signedIn: false, autoReporting: false });
    expect(accountRequired.hidden).toBe(false);
    expect(toggle.setAttribute).toHaveBeenLastCalledWith(
      "aria-describedby",
      "diagnosticsAutoHelp diagnosticsAccountRequired diagnosticsError",
    );
  });

  it("clears an unavailable-choice warning when a broadcast recovers the choice", async () => {
    const { subject, publish, worker, toggle, shown, settle } = setup();
    worker.state = { ...STATE, autoReporting: false, autoReportingUnavailable: true };
    worker.reachable = true;
    subject.refreshDiagnosticsState();
    await settle();
    expect(toggle.indeterminate).toBe(true);
    expect(shown().error).toBe(diagnosticErrorKey("storage_unavailable"));
    publish({ ...STATE, revision: 2 });
    expect(toggle.indeterminate).toBe(false);
    expect(toggle.checked).toBe(true);
    expect(shown()).toEqual({ toggleDisabled: false, error: null });
  });

  it("shows an unreadable choice as unknown and polls until the saved choice returns", async () => {
    const { subject, publish, worker, toggle, shown, settle } = setup();
    publish({ ...STATE, autoReporting: false, autoReportingUnavailable: true });
    expect(toggle.indeterminate).toBe(true);
    expect(shown()).toEqual({
      toggleDisabled: true,
      error: diagnosticErrorKey("storage_unavailable"),
    });
    worker.state = { ...STATE, revision: 2 };
    worker.reachable = true;
    subject.pollVisiblePopup();
    await settle();
    expect(toggle.indeterminate).toBe(false);
    expect(toggle.checked).toBe(true);
    expect(shown()).toEqual({ toggleDisabled: false, error: null });
    subject.pollVisiblePopup();
    expect(worker.requests).toEqual(["diagnostics_state"]);
  });

  it("is disabled, with its reason, after the first read found no worker", async () => {
    const { subject, worker, settle, shown } = setup();
    subject.refreshDiagnosticsState();
    await settle();
    expect(worker.requests).toEqual(["diagnostics_state"]);
    expect(shown()).toEqual({ toggleDisabled: true, error: "diagnosticsUnavailable" });
  });

  it("is enabled again by the next poll once the worker answers", async () => {
    const { subject, worker, settle, shown } = setup();
    subject.refreshDiagnosticsState();
    await settle();
    expect(shown().toggleDisabled).toBe(true);

    // No diagnostics broadcast arrives: only the popup asking again can recover.
    worker.reachable = true;
    subject.pollVisiblePopup();
    await settle();
    expect(worker.requests).toEqual(["diagnostics_state", "diagnostics_state"]);
    expect(shown()).toEqual({ toggleDisabled: false, error: null });

    // An available connection is not read again by later polls.
    subject.pollVisiblePopup();
    await settle();
    expect(worker.requests).toHaveLength(2);
  });

  it("sends one read at a time, and none while the popup is hidden", async () => {
    const { subject, worker, settle, document } = setup();
    subject.refreshDiagnosticsState();
    subject.pollVisiblePopup();
    subject.pollVisiblePopup();
    expect(worker.requests).toEqual(["diagnostics_state"]);
    await settle();

    document.visibilityState = "hidden";
    subject.pollVisiblePopup();
    await settle();
    expect(worker.requests).toEqual(["diagnostics_state"]);
  });
});

it("OK AC1 Une lecture de diagnostic impossible ne vaut ni déconnexion ni choix désactivé dans le popup", async () => {
  // The account is already visible while its separate diagnostics channel is still starting.
  const f = setup({ profile: { userId: "a" } });
  f.subject.renderDiagnostics();
  f.subject.refreshDiagnosticsState();
  await f.settle();
  expect(f.shown()).toEqual({ toggleDisabled: true, error: "diagnosticsUnavailable" });
  expect(f.diagnostics.state).toBeNull();
  const description = f.toggle.getAttribute("aria-describedby") ?? "";
  expect.soft(f.accountRequired.hidden, "Aucune déconnexion confirmée").toBe(true);
  expect.soft(description.split(/\s+/)).not.toContain("diagnosticsAccountRequired");
  expect
    .soft(
      f.toggle.indeterminate || f.toggle.hidden,
      "Le choix inconnu ne doit pas être présenté comme décoché",
    )
    .toBe(true);
  f.worker.reachable = true;
  f.subject.pollVisiblePopup();
  await f.settle();
  expect(f.shown()).toEqual({ toggleDisabled: false, error: null });
  expect(f.accountRequired.hidden).toBe(true);
  expect(f.toggle.checked).toBe(true);
  expect(f.toggle.indeterminate).toBe(false);
  expect(f.toggle.hidden).toBe(false);
  f.publish({ ...STATE, revision: 2, signedIn: false, autoReporting: false });
  expect(f.accountRequired.hidden).toBe(false);
  expect(f.toggle.disabled).toBe(true);
});
