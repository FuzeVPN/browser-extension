// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { DiagnosticService } from "../../src/core/diagnostics/service";
import type { DiagnosticAccount } from "../../src/core/diagnostics/delivery";
import type { DiagnosticReadModel } from "../../src/core/diagnostics/collector";
import type {
  DiagnosticRequest,
  DiagnosticResponse,
  DiagnosticUiState,
  DiagnosticWorkerRequest,
} from "../../src/core/shared/diagnostics-ui";
import { EMPTY_SNAPSHOT } from "../../src/core/shared/state";
import { EMPTY_NETWORK_OBSERVATION } from "../../src/core/shared/network";
import type { DiagnosticReport } from "../../src/core/shared/diagnostic-report";
import { LANGUAGE_NAMES, localeDirectory, type Language } from "../../src/core/shared/language";
import { interpolate, type Catalog } from "../../src/core/shared/translator";
import { DiagnosticConnection, diagnosticErrorKey } from "../../src/ui/diagnostics-page/client";

const source = readFileSync(
  new URL("../../src/ui/diagnostics-page/diagnostics.ts", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile("diagnostics.ts", source, ts.ScriptTarget.Latest, true);
const functionNames = new Set([
  "render",
  "selected",
  "date",
  "command",
  "holdFocus",
  "focusReplacements",
  "schedulePoll",
]);
// Use the full functions, including rendering helpers. The fixture supplies the DOM lookup.
const declarations = ast.statements
  .filter(ts.isFunctionDeclaration)
  .filter((node) => node.name?.text !== "element");
if ([...functionNames].some((name) => !declarations.some((node) => node.name?.text === name)))
  throw new Error("missing_page_function");
const executable = ts.transpileModule(declarations.map((node) => node.getText(ast)).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const NOW = Date.parse("2026-10-27T12:00:00Z");
const ACCOUNT: DiagnosticAccount = {
  ownerId: "owner-a",
  token: "synthetic-token",
  generation: 1,
  expiresAt: NOW + 3_600_000,
};

interface PageOption {
  textContent: string;
  value: string;
}

interface PageNode {
  ownerDocument: { body: object; activeElement: object };
  focus(): void;
  matches(selector: string): boolean;
  closest(selector: string): unknown;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  indeterminate: boolean;
  value: string;
  textContent: string;
  dataset: Record<string, string>;
  options: PageOption[];
  replaceChildren(...options: PageOption[]): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

interface PageActions {
  render(): void;
  command(request: Extract<DiagnosticRequest, { type: "diagnostics_set_auto" }>): Promise<void>;
}

function isPageContext(context: object): context is PageActions {
  return (
    "render" in context &&
    typeof context.render === "function" &&
    "command" in context &&
    typeof context.command === "function"
  );
}

/** The production render of the page over a document reduced to the fields it writes. */
function page(send: (request: DiagnosticWorkerRequest) => Promise<unknown>) {
  const body: object = {};
  const document = {
    body,
    activeElement: body,
    documentElement: { lang: "", dir: "" },
    title: "",
    visibilityState: "visible",
    querySelectorAll: () => [],
  };
  const nodes = new Map<string, PageNode>();
  const node = (id: string): PageNode => {
    const existing = nodes.get(id);
    if (existing) return existing;
    const attributes = new Map<string, string>();
    let disabled = false;
    const created: PageNode = {
      ownerDocument: document,
      focus() {
        if (!disabled) document.activeElement = this;
      },
      matches: (selector) => selector === ":focus-visible",
      closest(selector) {
        return selector === ":disabled, [hidden]" && (disabled || this.hidden) ? this : null;
      },
      hidden: false,
      get disabled() {
        return disabled;
      },
      set disabled(value: boolean) {
        disabled = value;
        // Same loss of focus as the popup's keyboard tests model.
        if (value && document.activeElement === this) document.activeElement = document.body;
      },
      checked: false,
      indeterminate: false,
      value: "",
      textContent: "",
      dataset: {},
      options: [],
      replaceChildren(...options) {
        this.options = options;
      },
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, value),
    };
    nodes.set(id, created);
    return created;
  };
  const client = new DiagnosticConnection(() => undefined, send);
  const context = {
    language: "en",
    languageCatalogFailed: false,
    localFailure: null,
    busy: false,
    exportingConnectionLog: false,
    selectedId: null as string | null,
    content: null as Pick<DiagnosticReport, "report_id" | "created_at" | "app_version"> | null,
    contentFailure: false,
    client,
    diagnosticErrorKey,
    // Message keys stand for their translations.
    message: (key: string, _substitutions?: string[]) => key,
    configureLegalLinks: () => undefined,
    languageDirection: () => "ltr",
    document,
    clearTimeout,
    setTimeout,
    poll: undefined,
    element: node,
    elements: {
      auto: node("autoReporting"),
      run: node("runButton"),
      clear: node("clearHistoryButton"),
      connectionLog: node("connectionLogButton"),
      reload: node("reloadButton"),
      select: node("reportSelect"),
      consent: node("sendConsent"),
      send: node("sendButton"),
      cancel: node("cancelButton"),
      delete: node("deleteButton"),
      export: node("exportButton"),
    },
    Option: class {
      get textContent() {
        return this.text;
      }

      constructor(
        readonly text: string,
        readonly value: string,
      ) {}
    },
  };
  runInNewContext(executable, context);
  if (!isPageContext(context)) throw new Error("missing_page_actions");
  const { render } = context;
  return {
    client,
    context,
    node,
    /** The page-level feedback and whether its commands can still be used. */
    shown() {
      render();
      return {
        banner: node("pageError").hidden ? null : node("pageError").textContent,
        reloadOffered: !node("reloadButton").hidden,
        commandsEnabled: !node("runButton").disabled,
      };
    },
  };
}

async function worker() {
  const outage = { session: false };
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  vi.stubGlobal("browser", {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: structuredClone(local[key]) }),
        set: async (value: Record<string, unknown>) => {
          Object.assign(local, structuredClone(value));
        },
      },
      session: {
        get: async (key: string) => ({ [key]: structuredClone(session[key]) }),
        set: async (value: Record<string, unknown>) => {
          if (outage.session) throw new Error("session storage unavailable");
          Object.assign(session, structuredClone(value));
        },
      },
    },
    alarms: (() => {
      const alarms = new Map<string, { when: number }>();
      return {
        create: async (name: string, value: { when: number }) => alarms.set(name, value),
        get: async (name: string) => alarms.get(name),
        clear: async (name: string) => alarms.delete(name),
      };
    })(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 503 })),
  );
  const pages: DiagnosticConnection[] = [];
  const service = new DiagnosticService({
    getAccount: () => ACCOUNT,
    read: (): DiagnosticReadModel => ({
      snapshot: {
        ...structuredClone(EMPTY_SNAPSHOT),
        status: "disconnected",
        profile: {
          userId: ACCOUNT.ownerId,
          email: "synthetic@example.invalid",
          firstName: "Synthetic",
          lastName: "User",
          countryCode: "FR",
        },
      },
      safety: {
        blockingScope: "none",
        trafficBlocked: false,
        filterActive: false,
        webRtcProtected: false,
      },
      reconnectAttempts: 0,
      proxyCreationUncertain: false,
      proxyCleanupUncertain: false,
    }),
    inspectSafety: async () => ({
      blockingScope: "none" as const,
      trafficBlocked: false,
      filterActive: false,
      webRtcProtected: false,
    }),
    inspectWebRtc: async () => false,
    getProxyControl: async () => "controllable_by_this_extension" as const,
    verifyProxy: async () => null,
    probe: async () => ({ ...EMPTY_NETWORK_OBSERVATION }),
    canSendDiagnostics: async () => true,
    now: () => NOW,
    language: () => "fr" as const,
    version: () => "0.9.3",
    environment: async () => ({ browser_name: "chrome" as const }),
    // The worker broadcasts every state change to the open diagnostics pages.
    onChanged: (state: DiagnosticUiState) => {
      for (const client of pages)
        client.receive({ type: "diagnostics_changed", state: structuredClone(state) });
    },
  });
  await service.initialize();
  await service.delivery.pump();
  return {
    service,
    outage,
    open() {
      const opened = page((request) => service.handle(request));
      pages.push(opened.client);
      return opened;
    },
  };
}

describe("the diagnostics page feedback when a command cannot be completed", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows a temporarily unreadable automatic preference as unknown until confirmed", async () => {
    const state = {
      ...(await worker()).service.state(),
      signedIn: true,
      autoReporting: false,
      autoReportingUnavailable: true,
    };
    const opened = page(async () => ({
      diagnosticsVersion: 1,
      ok: false,
      error: "storage_unavailable",
      state,
    }));
    await opened.client.request({ type: "diagnostics_state" });
    expect(opened.shown()).toMatchObject({ banner: "diagnosticsFailure", reloadOffered: true });
    expect(opened.context.elements.auto).toMatchObject({ indeterminate: true, disabled: true });
    opened.client.receive({
      type: "diagnostics_changed",
      state: {
        ...state,
        revision: state.revision + 1,
        autoReporting: true,
        autoReportingUnavailable: false,
      },
    });
    expect(opened.shown()).toMatchObject({ banner: null, reloadOffered: false });
    expect(opened.context.elements.auto).toMatchObject({
      indeterminate: false,
      checked: true,
      disabled: false,
    });
  });

  it("OK DG2 an unreadable draft list is reported and never shown as empty", async () => {
    const state = { ...(await worker()).service.state(), signedIn: true, reports: [] };
    const opened = page(async () => undefined);
    opened.client.receive({
      type: "diagnostics_changed",
      state: { ...state, draftsUnavailable: true },
    });
    expect(opened.shown()).toMatchObject({ banner: "diagnosticsFailure", reloadOffered: true });
    expect(opened.node("emptyReports").hidden).toBe(true);
    opened.client.receive({
      type: "diagnostics_changed",
      state: { ...state, revision: state.revision + 1 },
    });
    expect(opened.shown()).toMatchObject({ banner: null, reloadOffered: false });
    expect(opened.node("emptyReports").hidden).toBe(false);
  });

  it("keeps a failed history deletion visible and retryable when both counts are zero", async () => {
    const state = {
      ...(await worker()).service.state(),
      ownerEpoch: 1,
      accountEpoch: 1,
      historyCount: 1,
    };
    const pending = {
      ...state,
      historyCount: 0,
      connectionHistoryCount: 0,
      historyClearPending: true,
      accountEpoch: 2,
      revision: state.revision + 1,
    };
    const opened = page(async () => ({
      diagnosticsVersion: 1,
      ok: false,
      error: "storage_unavailable",
      state: pending,
    }));
    opened.client.receive({ type: "diagnostics_changed", state });
    await opened.client.request({ type: "diagnostics_clear_history" });
    expect(opened.shown().banner).not.toBeNull();
    expect(opened.context.elements.clear.disabled).toBe(false);
    const other = page(async () => undefined);
    other.client.receive({ type: "diagnostics_changed", state: pending });
    expect(other.shown().banner).not.toBeNull();
    expect(other.context.elements.clear.disabled).toBe(false);
    other.client.receive({
      type: "diagnostics_changed",
      state: { ...pending, revision: pending.revision + 1, historyClearPending: false },
    });
    expect(other.shown().banner).toBeNull();
    expect(other.context.elements.clear.disabled).toBe(true);
  });

  it("asks to reload the extension when the worker does not answer", async () => {
    const opened = page(async () => {
      throw new Error("message channel closed");
    });
    expect(await opened.client.request({ type: "diagnostics_state" })).toBeNull();
    expect(opened.client.available).toBe(false);
    expect(opened.shown()).toEqual({
      banner: "diagnosticsUnavailable",
      reloadOffered: true,
      commandsEnabled: false,
    });
  });

  it("does not ask to reload the extension when a live worker refuses the command", async () => {
    const f = await worker();
    const opened = f.open();
    expect(await opened.client.request({ type: "diagnostics_state" })).toMatchObject({ ok: true });
    const prepared = await opened.client.request({ type: "diagnostics_run" });
    expect(prepared).toMatchObject({ ok: true, state: { reports: [{ status: "ready" }] } });
    expect(opened.shown()).toEqual({ banner: null, reloadOffered: false, commandsEnabled: true });

    // The deletion cannot be recorded while the worker's session storage is failing.
    f.outage.session = true;
    expect(
      await opened.client.request({ type: "diagnostics_delete", reportId: prepared!.reportId! }),
    ).toMatchObject({ ok: false });
    // The worker answered: it is alive, and the page keeps its commands enabled.
    expect(opened.client.available).toBe(true);
    const refused = opened.shown();
    expect(refused.commandsEnabled).toBe(true);
    expect(refused.banner).not.toBeNull();

    // Once storage works again the next request succeeds: nothing had to be reloaded.
    f.outage.session = false;
    expect(await opened.client.request({ type: "diagnostics_state" })).toMatchObject({ ok: true });
    expect(opened.shown()).toEqual({ banner: null, reloadOffered: false, commandsEnabled: true });

    expect({
      deadWorkerNotice: refused.banner === "diagnosticsUnavailable",
      reloadOffered: refused.reloadOffered,
    }).toEqual({ deadWorkerNotice: false, reloadOffered: false });
  });
});

describe("diagnostics page announcements and report selection", () => {
  const first = "a1000000-0000-4000-8000-000000000001";
  const second = "a1000000-0000-4000-8000-000000000002";
  const sameSuffix = "a1000000-0000-4000-8001-000000000001";
  const createdAt = new Date(NOW).toISOString();
  function open(ids: string[]) {
    const opened = page(async () => undefined);
    const state: DiagnosticUiState = {
      version: 1,
      workerId: "worker",
      revision: 1,
      language: "en",
      signedIn: true,
      autoReporting: false,
      preparing: false,
      historyCount: 0,
      reports: ids.map((id) => ({
        id,
        type: "simple",
        createdAt,
        status: "pending",
        attempts: 1,
        nextAttemptAt: null,
        canSend: false,
      })),
    };
    const publish = () => opened.client.receive({ type: "diagnostics_changed", state });
    publish();
    opened.context.selectedId = ids[0] ?? null;
    return { ...opened, state, publish };
  }

  it("distinguishes simultaneous reports even with matching short identifiers in every locale", () => {
    const { context, shown, node } = open([first, second, sameSuffix]);
    context.content = { report_id: first, created_at: createdAt, app_version: "1.0.0" };
    for (const language of Object.keys(LANGUAGE_NAMES) as Language[]) {
      const path = new URL(
        `../../assets/_locales/${localeDirectory(language)}/messages.json`,
        import.meta.url,
      );
      const catalog = JSON.parse(readFileSync(path, "utf8")) as Catalog;
      context.language = language;
      context.message = (key, substitutions = []) => interpolate(catalog[key]!, substitutions);
      shown();
      const labels = context.elements.select.options.map((option) => option.textContent);
      expect(new Set(labels).size, language).toBe(3);
      expect(labels[0]).toContain(first);
      expect(labels[1]).toContain(second.slice(-8));
      expect(node("reportSummary").textContent).toContain(first);
    }
  });

  it("keeps unchanged option nodes and announces a status change only once", () => {
    const { context, node, shown, state, publish } = open([first, second]);
    context.message = (key, substitutions = []) => [key, ...substitutions].join(" ");
    const writes: string[] = [];
    Object.defineProperty(node("reportStatus"), "textContent", {
      get: () => writes.at(-1),
      set: (value: string) => writes.push(value),
    });
    shown();
    const initial = context.elements.select.options;
    state.revision++;
    publish();
    shown();
    expect(context.elements.select.options).toBe(initial);
    expect(writes).toEqual(["diagnosticsStatus_pending"]);
    state.revision++;
    state.reports[0]!.status = "sending";
    publish();
    shown();
    shown();
    expect(writes).toEqual(["diagnosticsStatus_pending", "diagnosticsStatus_sending"]);
    expect(context.elements.select.options[0]?.textContent).toContain("diagnosticsStatus_sending");
    expect(context.elements.select.value).toBe(first);
  });

  it("labels temporary drafts but only suggests export after a successful read", () => {
    const { context, node, shown, state, publish } = open([first]);
    context.message = (key, substitutions = []) => [key, ...substitutions].join(" ");
    const report = state.reports[0]!;
    report.type = "full";
    report.status = "ready";
    report.temporary = true;
    state.revision++;
    publish();
    shown();
    expect(context.elements.select.options[0]?.textContent).toContain("diagnosticsTemporaryLabel");
    expect(node("reportStatus").hidden).toBe(true);
    context.contentFailure = true;
    shown();
    expect(node("reportStatus").textContent).toBe("");
    expect(node("reportContentError").textContent).toBe("diagnosticsReadError");
    expect(node("retryReportButton").hidden).toBe(false);
    expect(context.elements.export.disabled).toBe(true);
    context.contentFailure = false;
    context.content = { report_id: first, created_at: createdAt, app_version: "1.0.0" };
    shown();
    expect(node("reportStatus").textContent).toBe("diagnosticsStatusTemporary");
    expect(node("reportStatus").hidden).toBe(false);
    expect(context.elements.export.disabled).toBe(false);
    delete report.temporary;
    state.revision++;
    publish();
    shown();
    expect(node("reportStatus").textContent).toBe("diagnosticsStatus_ready");
    expect(context.elements.select.options[0]?.textContent).toContain("diagnosticsStatus_ready");
  });

  it("localizes retry times and counts, reserving failure alerts for terminal delivery errors", () => {
    const { context, node, shown, state, publish } = open([first]);
    context.message = (key, substitutions = []) => [key, ...substitutions].join(" ");
    context.language = "fa";
    state.historyCount = 3;
    state.connectionHistoryCount = 1;
    const report = state.reports[0]!;
    report.nextAttemptAt = Date.now() + 3_600_000;
    report.error = "delivery_failed";
    state.revision++;
    publish();
    shown();
    const retry = new Intl.DateTimeFormat("fa", { dateStyle: "medium", timeStyle: "short" }).format(
      report.nextAttemptAt,
    );
    expect(node("historyCount").textContent).toBe("diagnosticsHistoryCount ۴");
    expect(node("reportStatus").textContent).toBe(
      `diagnosticsStatus_pending · diagnosticsRetryAt ${retry}`,
    );
    expect(node("reportFailure").hidden).toBe(true);
    report.status = "failed";
    state.revision++;
    publish();
    shown();
    expect(node("reportStatus").textContent).toBe("diagnosticsStatus_failed");
    expect(node("reportFailure").hidden).toBe(false);
  });

  it("OK DG108 only suggests exporting an unavailable delivery when there is a readable local copy", () => {
    const { client, context, node, shown, state, publish } = open([first]);
    Object.assign(state.reports[0]!, { status: "failed", error: "content_unavailable" });
    state.revision++;
    publish();
    client.error = "content_unavailable";
    context.contentFailure = true;
    expect(shown().banner).toBeNull();
    expect(node("reportFailure").hidden).toBe(true);
    expect(node("reportContentError").textContent).toBe("diagnosticsReadError");
    expect(context.elements.export.disabled).toBe(true);
    client.error = null;
    context.contentFailure = false;
    context.content = { report_id: first, created_at: createdAt, app_version: "1.0.0" };
    shown();
    expect(node("reportContentError").hidden).toBe(true);
    expect(node("reportFailure").textContent).toBe("diagnosticsContentUnavailable");
    expect(context.elements.export.disabled).toBe(false);
  });

  it("does not suggest deleting inaccessible drafts or exporting a different report", () => {
    const empty = open([]);
    empty.client.error = "draft_limit";
    expect(empty.shown().banner).toBe("diagnosticsDraftLimitReached");
    const { client, context, shown } = open([first]);
    context.content = { report_id: first, created_at: createdAt, app_version: "1.0.0" };
    client.error = "not_found";
    expect(shown().banner).toBe("diagnosticsFailure");
    expect(context.elements.export.disabled).toBe(false);
  });

  it("describes the account requirement only when signed out", () => {
    const { context, node, shown, state, publish } = open([]);
    for (const signedIn of [true, false, true]) {
      state.signedIn = signedIn;
      state.revision++;
      publish();
      shown();
      expect(node("accountRequired").hidden).toBe(signedIn);
      expect(context.elements.auto.getAttribute("aria-describedby")).toBe(
        signedIn ? "autoHelp" : "autoHelp accountRequired",
      );
    }
  });
});

it("OK AC1 La page ne déclare ni liste vide ni déconnexion avant la première réponse valide", async () => {
  try {
    const f = await worker();
    // Prepare a real report from a separate view. The page under test has no state yet.
    const preparer = f.open().client;
    expect(await preparer.request({ type: "diagnostics_state" })).toMatchObject({ ok: true });
    const created = await preparer.request({ type: "diagnostics_run" });
    if (!created?.reportId) throw new Error("missing_fixture_report");
    expect(created.ok).toBe(true);
    const initial = f.service.state();
    expect(initial.signedIn).toBe(true);
    expect(initial.reports).toHaveLength(1);
    let unavailable = true;
    const p = page(async (request) => {
      if (unavailable) throw new Error("worker unavailable");
      return f.service.handle(request);
    });
    await p.client.request({ type: "diagnostics_state" });
    expect(p.shown()).toMatchObject({ banner: "diagnosticsUnavailable", reloadOffered: true });
    expect(p.client.state).toBeNull();
    expect
      .soft(p.node("emptyReports").hidden, "Un rapport existe sans que sa liste ait pu être lue")
      .toBe(true);
    expect
      .soft(p.node("accountRequired").hidden, "Le service n’a confirmé aucune déconnexion")
      .toBe(true);
    const auto = p.node("autoReporting");
    const description = auto.getAttribute("aria-describedby") ?? "";
    expect.soft(description.split(/\s+/)).not.toContain("accountRequired");
    expect
      .soft(
        auto.indeterminate || auto.hidden,
        "Le choix inconnu ne doit pas être présenté comme décoché",
      )
      .toBe(true);
    expect(auto.disabled).toBe(true);
    unavailable = false;
    await p.client.request({ type: "diagnostics_state" });
    expect(p.shown().banner).toBe(null);
    expect(p.node("emptyReports").hidden).toBe(true);
    expect(p.node("accountRequired").hidden).toBe(true);
    const recovered = p.client.state;
    if (!recovered) throw new Error("missing_recovered_state");
    expect(recovered.reports[0]?.id).toBe(created.reportId);
    expect(auto.indeterminate).toBe(false);
    expect(auto.disabled).toBe(false);
    expect(auto.hidden).toBe(false);
    p.client.receive({
      type: "diagnostics_changed",
      state: {
        ...recovered,
        revision: recovered.revision + 1,
        signedIn: false,
        autoReporting: false,
        reports: [],
      },
    });
    p.shown();
    expect(p.node("emptyReports").hidden).toBe(false);
    expect(p.node("accountRequired").hidden).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("OK AC4 La page rend le focus à la case après confirmation sauf si l’utilisateur l’a déplacé", async () => {
  async function checkFocus(moveFocus: boolean) {
    let answer!: (response: DiagnosticResponse) => void;
    const pending = new Promise<DiagnosticResponse>((resolve) => {
      answer = resolve;
    });
    const { client, context, shown } = page(() => pending);
    const state: DiagnosticUiState = {
      version: 1,
      workerId: "test",
      revision: 1,
      accountEpoch: 1,
      language: "fr",
      signedIn: true,
      autoReporting: true,
      preparing: false,
      historyCount: 0,
      reports: [],
    };
    client.receive({ type: "diagnostics_changed", state });
    shown();
    const { auto, connectionLog } = context.elements;
    const { document } = context;
    expect(auto.checked).toBe(true);
    expect(auto.disabled).toBe(false);
    auto.focus();
    expect(document.activeElement).toBe(auto);
    auto.checked = false;
    const command = context.command({ type: "diagnostics_set_auto", enabled: false });
    expect(auto.disabled).toBe(true);
    expect(document.activeElement).toBe(document.body);
    if (moveFocus) {
      expect(connectionLog.disabled).toBe(false);
      connectionLog.focus();
      expect(document.activeElement).toBe(connectionLog);
    }
    answer({
      diagnosticsVersion: 1,
      ok: true,
      state: { ...state, revision: 2, accountEpoch: 2, autoReporting: false },
    });
    await command;
    expect(auto.checked).toBe(false);
    expect(auto.disabled).toBe(false);
    expect(document.activeElement).toBe(moveFocus ? connectionLog : auto);
  }
  await checkFocus(true);
  await checkFocus(false);
});
