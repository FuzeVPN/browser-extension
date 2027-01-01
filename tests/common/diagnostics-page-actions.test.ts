// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { diagnosticError } from "../../src/core/diagnostics/collector";
import type { DiagnosticReport } from "../../src/core/shared/diagnostic-report";
import type {
  DiagnosticReportSummary,
  DiagnosticResponse,
  DiagnosticUiError,
  DiagnosticUiState,
  DiagnosticWorkerRequest,
} from "../../src/core/shared/diagnostics-ui";

const read = (path: string) =>
  readFileSync(new URL(`../../src/ui/${path}`, import.meta.url), "utf8");
const html = read("diagnostics-page/diagnostics.html");

const NOW = Date.parse("2026-10-27T12:00:00Z");
const FIRST = "a1000000-0000-4000-8000-000000000001";
const SECOND = "a1000000-0000-4000-8000-000000000002";
const FOCUSABLE = new Set(["a", "button", "input", "select", "summary"]);
const VOID = new Set(["circle", "img", "input", "link", "meta", "path", "script", "!doctype"]);

/** The part of an element which the page and the keyboard use. */
class PageElement {
  textContent = "";
  checked = false;
  indeterminate = false;
  open = false;
  options: { value: string; textContent: string }[] = [];
  readonly dataset: Record<string, string> = {};
  private readonly listeners = new Map<string, ((event: object) => void)[]>();
  private isDisabled: boolean;
  private isHidden: boolean;
  private chosen = "";

  constructor(
    private readonly page: PageDocument,
    readonly tag: string,
    private readonly attributes: Map<string, string>,
    private readonly parent: PageElement | null,
  ) {
    this.isDisabled = attributes.has("disabled");
    this.isHidden = attributes.has("hidden");
  }

  get id() {
    return this.attributes.get("id") ?? "";
  }

  get disabled() {
    return this.isDisabled;
  }
  set disabled(value: boolean) {
    this.isDisabled = value;
    this.page.releaseFocus();
  }

  get hidden() {
    return this.isHidden;
  }
  set hidden(value: boolean) {
    this.isHidden = value;
    this.page.releaseFocus();
  }

  get value() {
    return this.chosen || (this.options[0]?.value ?? "");
  }
  set value(value: string) {
    this.chosen = this.options.some((option) => option.value === value) ? value : "";
  }

  get usable(): boolean {
    return !this.isDisabled && !this.isHidden && (this.parent?.usable ?? true);
  }

  closest(selector: string): PageElement | null {
    if (selector !== ":disabled, [hidden]") throw new Error("unexpected_selector");
    return this.isDisabled || this.isHidden ? this : (this.parent?.closest(selector) ?? null);
  }

  matches(selector: string): boolean {
    if (selector !== ":focus-visible") throw new Error("unexpected_selector");
    return this.page.activeElement === this && this.page.keyboard;
  }

  focus(): void {
    if (this.usable && (FOCUSABLE.has(this.tag) || this.attributes.has("tabindex")))
      this.page.activeElement = this;
  }

  replaceChildren(...options: { value: string; textContent: string }[]): void {
    this.options = options;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  addEventListener(type: string, listener: (event: object) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatch(type: string, event: object = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

/** The production markup, with the focus that a browser takes from an unusable control. */
class PageDocument {
  readonly visibilityState = "visible";
  readonly documentElement = { lang: "", dir: "" };
  title = "";
  keyboard = true;
  activeElement: object;
  readonly body = { append: () => undefined };
  private readonly nodes = new Map<string, PageElement>();

  constructor() {
    this.activeElement = this.body;
    let parent: PageElement | null = null;
    const ancestors: (PageElement | null)[] = [];
    for (const [, closing, tag, source] of html.matchAll(/<(\/?)([a-z!][a-z0-9]*)([^>]*?)\/?>/gi)) {
      if (closing) {
        parent = ancestors.pop() ?? null;
        continue;
      }
      const attributes = new Map(
        [...source!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((match) => [
          match[1]!,
          match[2] ?? "",
        ]),
      );
      const node: PageElement = new PageElement(this, tag!, attributes, parent);
      if (node.id) this.nodes.set(node.id, node);
      if (VOID.has(tag!.toLowerCase())) continue;
      ancestors.push(parent);
      parent = node;
    }
  }

  releaseFocus(): void {
    if (this.activeElement instanceof PageElement && !this.activeElement.usable)
      this.activeElement = this.body;
  }

  getElementById(id: string): PageElement | null {
    return this.nodes.get(id) ?? null;
  }
  querySelectorAll(): never[] {
    return [];
  }
  addEventListener(): void {}
  createElement(): object {
    return { dataset: {}, click: () => undefined, remove: () => undefined };
  }
}

function report(id: string): DiagnosticReport {
  return {
    schema_version: 1,
    report_id: id,
    report_type: "full",
    platform: "chrome_extension",
    app_version: "0.9.3",
    created_at: new Date(NOW).toISOString(),
    consent: { mode: "manual", notice_version: 1 },
    protocol: "browser_proxy",
    state: "disconnected",
    occurrences: 1,
    snapshot: { traffic_blocked: false, webrtc_protected: false },
    chrome: { blocking_scope: "none", probe_result: "passed" },
    checks: [{ id: "proxy_settings", result: "passed" }],
    truncated: false,
    dropped_events: 0,
  };
}

const summary = (id: string): DiagnosticReportSummary => ({
  id,
  type: "full",
  createdAt: new Date(NOW).toISOString(),
  status: "ready",
  attempts: 0,
  nextAttemptAt: null,
  canSend: true,
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The production page module against a scripted worker which holds each command. */
async function openPage(ids: string[], content: Partial<DiagnosticReport> = {}) {
  const document = new PageDocument();
  const state: DiagnosticUiState = {
    version: 1,
    workerId: "worker-1",
    revision: 1,
    accountEpoch: 1,
    language: "en",
    signedIn: true,
    autoReporting: false,
    preparing: false,
    historyCount: 3,
    connectionHistoryCount: 0,
    reports: ids.map(summary),
  };
  const requests: DiagnosticWorkerRequest[] = [];
  const worker = {
    /** The refusal of the next command, or of the next content read. */
    refusal: undefined as DiagnosticUiError | undefined,
    unreadable: false,
    /** What a worker which just started knows once it has read the account. */
    restored: undefined as Partial<DiagnosticUiState> | undefined,
  };
  let held: (() => void) | undefined;
  let deliver: ((message: unknown) => void) | undefined;
  const reply = (fields: Partial<DiagnosticResponse> = {}): DiagnosticResponse => {
    ++state.revision;
    return structuredClone({ diagnosticsVersion: 1, ok: !fields.error, state, ...fields });
  };
  const perform = (request: DiagnosticWorkerRequest): DiagnosticResponse => {
    const error = worker.refusal;
    if (error) return reply({ error });
    const target =
      "reportId" in request
        ? state.reports.find((item) => item.id === request.reportId)
        : undefined;
    if (request.type === "diagnostics_set_auto") state.autoReporting = request.enabled;
    if (request.type === "diagnostics_clear_history") state.historyCount = 0;
    if (request.type === "diagnostics_delete")
      state.reports = state.reports.filter((item) => item !== target);
    if (request.type === "diagnostics_send")
      Object.assign(target!, { status: "pending", canSend: false, nextAttemptAt: NOW + 60_000 });
    if (request.type === "diagnostics_cancel")
      Object.assign(target!, { status: "cancelled", nextAttemptAt: null });
    return reply();
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("location", { reload: () => undefined });
  vi.stubGlobal("window", { addEventListener: () => undefined });
  vi.stubGlobal(
    "Option",
    class {
      constructor(
        readonly textContent: string,
        readonly value: string,
      ) {}
    },
  );
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:synthetic" }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}")),
  );
  vi.stubGlobal("browser", {
    i18n: { getUILanguage: () => "en", getMessage: (key: string) => key },
    permissions: { request: async () => true },
    runtime: {
      getURL: (path: string) => `moz-extension://synthetic/${path}`,
      onMessage: {
        addListener: (listener: (message: unknown) => void) => {
          deliver = listener;
        },
      },
      sendMessage: async (
        request: DiagnosticWorkerRequest | { type: "get_connection_journal" },
      ) => {
        if (request.type === "get_connection_journal") {
          await new Promise<void>((resolve) => {
            held = resolve;
          });
          return { ok: true, journal: { schemaVersion: 1, extensionVersion: "1", events: [] } };
        }
        requests.push(request);
        if (request.type === "diagnostics_state") {
          if (worker.restored) {
            Object.assign(state, worker.restored);
            worker.refusal = undefined;
          }
          return reply();
        }
        if (request.type === "diagnostics_report")
          return worker.unreadable
            ? reply({ error: "not_found" })
            : reply({ report: { ...report(request.reportId), ...content } });
        await new Promise<void>((resolve) => {
          held = resolve;
        });
        return perform(request);
      },
    },
  });
  vi.resetModules();
  await import("../../src/ui/diagnostics-page/diagnostics");
  await settle();
  const node = (id: string) => document.getElementById(id)!;
  return {
    document,
    state,
    worker,
    requests,
    node,
    /** What a user obtains from a control: nothing while it is disabled or hidden. */
    press(id: string, detail = 0) {
      const control = node(id);
      if (!control.usable) return;
      document.keyboard = detail === 0;
      control.focus();
      control.dispatch("click", { detail });
    },
    async answer() {
      // The browser may first have to confirm the user's consent.
      await settle();
      held?.();
      held = undefined;
      await settle();
    },
    async publish(changes: Partial<DiagnosticUiState>) {
      Object.assign(state, changes);
      ++state.revision;
      deliver!({ type: "diagnostics_changed", state: structuredClone(state) });
      await settle();
    },
    focused: () =>
      document.activeElement instanceof PageElement ? document.activeElement.id : null,
    deletions: () =>
      requests.flatMap((request) =>
        request.type === "diagnostics_delete" ? [request.reportId] : [],
      ),
  };
}

describe("the actions of the diagnostics page", () => {
  beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(NOW));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses a single date formatter per render for the list and the selected report", async () => {
    const page = await openPage([FIRST, SECOND]);
    expect(page.node("reportJson").textContent).toContain(FIRST);
    const Original = Intl.DateTimeFormat;
    const formats = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (...args) {
      return new Original(...args);
    });
    page.node("sendConsent").dispatch("change");
    expect(formats).toHaveBeenCalledTimes(1);
    expect(page.node("reportSelect").options).toHaveLength(2);
    formats.mockClear();
    await page.publish({ reports: [] });
    expect(formats).not.toHaveBeenCalled();
    expect(page.node("reportJson").textContent).toBe("");
  });

  it("OK E2 A double click on the delete button of the diagnostics page deletes only one report", async () => {
    const page = await openPage([FIRST, SECOND]);
    expect(page.node("reportSelect").value).toBe(FIRST);

    page.press("deleteButton", 1);
    await page.answer();
    // The worker answered before the second click, on a button which is enabled again.
    expect(page.node("reportSelect").value).toBe(SECOND);
    expect(page.node("deleteButton").usable).toBe(true);
    page.press("deleteButton", 2);
    await page.answer();
    expect(page.deletions()).toEqual([FIRST]);

    // A new click remains a decision about the report which is now shown.
    page.press("deleteButton", 1);
    await page.answer();
    expect(page.deletions()).toEqual([FIRST, SECOND]);
  });

  it("OK IFA1 Every action of the diagnostics page leaves the keyboard focus on a usable control", async () => {
    const page = await openPage([FIRST, SECOND]);
    const act = async (id: string) => {
      page.press(id);
      expect(page.focused()).not.toBe(id);
      await page.answer();
      return page.focused();
    };

    expect(await act("runButton")).toBe("runButton");
    expect(await act("connectionLogButton")).toBe("connectionLogButton");
    // Nothing is left to clear: the button stays disabled.
    expect(await act("clearHistoryButton")).toBe("historyCount");

    page.node("sendConsent").checked = true;
    page.node("sendConsent").dispatch("change");
    expect(await act("sendButton")).toBe("reportStatus");
    expect(await act("cancelButton")).toBe("reportStatus");

    // The next report takes the place of the deleted one: Enter must not reach it.
    expect(await act("deleteButton")).toBe("reportSelect");
    expect(await act("deleteButton")).toBe("emptyReports");
    expect(page.deletions()).toEqual([FIRST, SECOND]);
  });

  it("OK IFA1 A refused action of the diagnostics page gives the keyboard focus back to its control", async () => {
    const page = await openPage([FIRST, SECOND]);
    page.worker.refusal = "storage_unavailable";
    for (const id of ["runButton", "clearHistoryButton", "deleteButton"]) {
      page.press(id);
      expect(page.focused()).toBeNull();
      await page.answer();
      expect(page.focused()).toBe(id);
    }
    // The consent is asked again before another attempt.
    page.node("sendConsent").checked = true;
    page.node("sendConsent").dispatch("change");
    page.press("sendButton");
    await page.answer();
    expect(page.focused()).toBe("sendConsent");
  });

  it("OK IFA1 A new read of a diagnostics report leaves the keyboard focus on the page", async () => {
    const page = await openPage([FIRST, SECOND]);
    page.worker.unreadable = true;
    page.node("reportSelect").value = SECOND;
    page.node("reportSelect").dispatch("change");
    await settle();
    expect(page.node("retryReportButton").usable).toBe(true);

    page.press("retryReportButton");
    await settle();
    expect(page.focused()).toBe("retryReportButton");

    page.worker.unreadable = false;
    page.press("retryReportButton");
    await settle();
    expect(page.node("retryReportButton").usable).toBe(false);
    expect(page.focused()).toBe("reportSelect");
  });

  it("The diagnostics page names a policy only where the browser reported one", async () => {
    // An access to sites which was withdrawn is reported under the code of a policy.
    const error = diagnosticError("host_permissions_required", "connect");
    expect(error).toEqual(diagnosticError("proxy_controlled_by_policy", "connect"));
    for (const [chrome, told] of [
      [{ controlled_by: "self" }, "diagnosticsCheckLine"],
      [{ controlled_by: "unknown" }, "diagnosticsCheckLine"],
      [undefined, "diagnosticsCheckLine"],
      [{ controlled_by: "policy" }, "error_proxy_controlled_by_policy"],
    ] as const) {
      const page = await openPage([FIRST], { error, chrome });
      expect(page.node("reportSummary").textContent.split(" ").at(-1)).toBe(told);
      // The report which is read, exported and sent keeps its code.
      expect(page.node("reportJson").textContent).toContain("proxy_controlled_by_policy");
    }
  });

  it("OK IFA1 The diagnostics page never takes a keyboard focus which the user moved", async () => {
    const page = await openPage([FIRST, SECOND]);
    for (const id of ["clearHistoryButton", "deleteButton"]) {
      page.press(id);
      page.node("connectionLogButton").focus();
      await page.answer();
      expect(page.focused()).toBe("connectionLogButton");
    }
  });

  it("turns automatic reports off in one click after the browser stopped the worker", async () => {
    const page = await openPage([]);
    await page.publish({ autoReporting: true });
    page.requests.length = 0;
    page.node("autoReporting").checked = false;
    page.node("autoReporting").dispatch("change");
    // The new worker refuses the command of the old one before it has read the account.
    page.worker.refusal = "session_required";
    page.worker.restored = { signedIn: true, autoReporting: true };
    Object.assign(page.state, { workerId: "worker-2", signedIn: false, autoReporting: false });
    await page.answer();
    await page.answer();
    expect(page.requests).toMatchObject([
      { type: "diagnostics_set_auto", enabled: false, workerId: "worker-1" },
      { type: "diagnostics_state" },
      { type: "diagnostics_set_auto", enabled: false, workerId: "worker-2" },
    ]);
    expect(page.state.autoReporting).toBe(false);
    expect(page.node("autoReporting")).toMatchObject({ checked: false, disabled: false });
  });

  it.each([
    ["a withdrawal refused by the same worker", false, "worker-1"],
    ["a consent given to the previous worker", true, "worker-2"],
  ])("never sends again %s", async (_, enabled, workerId) => {
    const page = await openPage([]);
    await page.publish({ autoReporting: !enabled });
    page.requests.length = 0;
    page.node("autoReporting").checked = enabled;
    page.node("autoReporting").dispatch("change");
    page.worker.refusal = "invalid_report";
    page.state.workerId = workerId;
    await page.answer();
    await page.answer();
    expect(page.requests.map(({ type }) => type)).toEqual(["diagnostics_set_auto"]);
    expect(page.node("autoReporting").checked).toBe(!enabled);
  });

  it("OK E4 The diagnostics page drops its failure banner once the pending deletion is confirmed", async () => {
    const page = await openPage([FIRST]);
    const banner = () =>
      page.node("pageError").hidden ? null : page.node("pageError").textContent;
    page.worker.refusal = "storage_unavailable";
    page.state.historyClearPending = true;
    page.press("clearHistoryButton");
    await page.answer();
    expect(banner()).toBe("siteExclusionsSaveError");

    // Another publication does not withdraw it while the deletion remains unconfirmed.
    await page.publish({});
    expect(banner()).toBe("siteExclusionsSaveError");

    delete page.state.historyClearPending;
    await page.publish({ historyCount: 0 });
    expect(banner()).toBeNull();
  });
});

/** The declarations which a stylesheet gives to one selector, in and out of forced colours. */
function declarations(path: string, selector: string) {
  const source = read(path).replace(/\/\*[\s\S]*?\*\//g, "");
  const start = source.indexOf("@media (forced-colors: active)");
  let end = start === -1 ? source.length : source.indexOf("{", start) + 1;
  for (let depth = start === -1 ? 0 : 1; depth > 0; ++end)
    depth += source[end] === "{" ? 1 : source[end] === "}" ? -1 : 0;
  const rules = (text: string) =>
    Object.fromEntries(
      [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(([, name]) => name!.trim() === selector)
        .flatMap(([, , body]) => body!.split(";"))
        .filter((line) => line.includes(":"))
        .map((line) => line.split(":").map((part) => part.trim())),
    ) as Record<string, string>;
  const normal = source.slice(0, start === -1 ? source.indexOf("@media") : start);
  const block = start === -1 ? "" : source.slice(source.indexOf("{", start) + 1, end - 1);
  return { normal: rules(normal), forced: { ...rules(normal), ...rules(block) } };
}

describe("the logo of the side pages in forced colours", () => {
  it.each([
    ["diagnostics", "diagnostics-page/diagnostics.css", ".brand-row img"],
    ["privacy", "privacy-page/privacy.css", "header img"],
  ])(
    "OK IFG1 The logo of the %s page keeps a contrasted background in every forced-colours theme",
    (_page, path, selector) => {
      const { normal, forced } = declarations(path, selector);
      // The logo is turned white for the dark page, which forced colours replace.
      expect(normal.filter).toBe("brightness(0) invert(1)");
      expect(forced.filter).toBe("none");
      // A system colour would follow a dark theme, under a logo which stays dark.
      expect(forced.background).toBe("white");
      expect(forced["forced-color-adjust"]).toBe("none");
      expect(Number.parseFloat(forced.padding ?? "0")).toBeGreaterThan(0);
    },
  );
});
