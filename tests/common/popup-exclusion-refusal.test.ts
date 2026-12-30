// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type { ExtensionRequest } from "../../src/core/shared/messages";
import type { SiteExclusion, SiteExclusionsState } from "../../src/core/shared/site-exclusions";
import { EMPTY_SITE_EXCLUSIONS } from "../../src/core/shared/site-exclusions";
import { EMPTY_SNAPSHOT, type AppErrorCode } from "../../src/core/shared/state";
import { exclusionRefusal, exclusionRetry } from "../../src/ui/popup/exclusion-retry";
import { popupDom } from "./popup-dom";

interface Subject {
  snapshot: ReturnType<typeof snapshot>;
  exclusionConflict: boolean;
  exclusionRequestFailed: boolean;
  exclusionCommandError: AppErrorCode | null;
  elements: {
    exclusionsError: { hidden: boolean };
    exclusionsErrorMessage: { textContent: string };
  };
  updateSiteExclusions(enabled: boolean, entries: SiteExclusion[]): Promise<boolean>;
  renderSiteExclusions(next: ReturnType<typeof snapshot>): void;
}

const source = readFileSync(new URL("../../src/ui/popup/popup.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("popup.ts", source, ts.ScriptTarget.Latest, true);
const functionNames = new Set([
  "updateSiteExclusions",
  "sendExclusionsUpdate",
  "completeExclusionIntent",
  "renderSiteExclusions",
  "exclusionTrouble",
  "errorMessage",
]);
const declarations = ast.statements
  .filter(ts.isFunctionDeclaration)
  .filter((node) => functionNames.has(node.name?.text ?? ""))
  .map((node) => node.getText(ast));
if (declarations.length !== functionNames.size) throw new Error("missing_popup_function");
const executable = ts.transpileModule(declarations.join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const ENTRY: SiteExclusion = { domain: "example.com", includeSubdomains: true };
const CLEAN: SiteExclusionsState = structuredClone(EMPTY_SITE_EXCLUSIONS);
// A change which began and stopped: its journal is pending and its guard stays.
const INTERRUPTED: SiteExclusionsState = {
  ...structuredClone(CLEAN),
  saved: { ...structuredClone(CLEAN.saved), revision: 1 },
  pending: true,
  error: true,
};

function snapshot(siteExclusions: SiteExclusionsState) {
  return {
    ...structuredClone(EMPTY_SNAPSHOT),
    status: "disconnected" as const,
    siteExclusionsAvailable: true,
    siteExclusions: structuredClone(siteExclusions),
  };
}

/** A stand-in for an element: what the exclusion panel reads and writes of it. */
function standIn() {
  const node = {
    hidden: false,
    textContent: "",
    disabled: false,
    checked: false,
    value: "",
    open: false,
    classList: {
      toggle(name: string, force: boolean) {
        if (name === "hidden") node.hidden = force;
      },
    },
    setAttribute: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
  };
  return node;
}

/**
 * The production exclusion commands and panel of the popup, against a worker which
 * answers one change with `reply`.
 */
function setup(reply: {
  ok: boolean;
  commandError?: AppErrorCode;
  exclusions: SiteExclusionsState;
}) {
  const known: Record<string, ReturnType<typeof standIn>> = {};
  const elements = new Proxy(known, {
    get: (target, name: string) => (target[name] ??= standIn()),
  });
  const context = {
    snapshot: snapshot(CLEAN),
    accountEpoch: 1,
    locale: "en",
    exclusionRequestPending: false,
    exclusionRequestFailed: false,
    exclusionConflict: false,
    exclusionCommandError: null as AppErrorCode | null,
    failedExclusionIntent: null,
    submittedExclusionDraft: null,
    // The list itself is not under test: it is shown as already rendered.
    renderedExclusions: JSON.stringify(["en", [], false]),
    elements,
    exclusionRetry,
    exclusionRefusal,
    structuredClone,
    queueMicrotask,
    // A catalogue which has every key: a text names the key it was read from.
    message: (key: string) => `«${key}»`,
    renderExclusionPreview: vi.fn(),
    replaceListChildren: vi.fn(),
    renderSnapshot(value: ReturnType<typeof snapshot>) {
      context.snapshot = value;
    },
    async request(message: ExtensionRequest, replied?: () => void) {
      replied?.();
      if (message.type !== "update_site_exclusions")
        return { ok: true, snapshot: context.snapshot };
      return {
        ok: reply.ok,
        ...(reply.commandError ? { commandError: reply.commandError } : {}),
        snapshot: snapshot(reply.exclusions),
      };
    },
  };
  runInNewContext(executable, Object.assign(context, popupDom));
  return context as unknown as Subject;
}

describe("the cause of a refused exclusion change", () => {
  it("is kept for the refusals which say what to change, and for no other failure", () => {
    for (const code of [
      "private_browsing_required",
      "host_permissions_required",
      "proxy_controlled_by_extension",
      "proxy_controlled_by_policy",
      "webrtc_control_unavailable",
    ] as const)
      expect(exclusionRefusal(code)).toBe(code);
    for (const code of ["traffic_guard_failed", "storage_unavailable", "unknown_error"] as const)
      expect(exclusionRefusal(code)).toBeNull();
    expect(exclusionRefusal(undefined)).toBeNull();
    expect(exclusionRefusal(null)).toBeNull();
  });

  it("replaces the generic message when Firefox lacks its private-window permission", async () => {
    const subject = setup({
      ok: false,
      commandError: "private_browsing_required",
      exclusions: CLEAN,
    });

    expect(await subject.updateSiteExclusions(true, [ENTRY])).toBe(false);

    expect(subject.exclusionRequestFailed).toBe(true);
    expect(subject.exclusionCommandError).toBe("private_browsing_required");
    expect(subject.elements.exclusionsError.hidden).toBe(false);
    expect(subject.elements.exclusionsErrorMessage.textContent).toBe(
      "«error_private_browsing_required»",
    );
  });

  it("is shown beside an interrupted change as well", async () => {
    const subject = setup({
      ok: false,
      commandError: "webrtc_control_unavailable",
      exclusions: INTERRUPTED,
    });

    expect(await subject.updateSiteExclusions(true, [ENTRY])).toBe(false);

    expect(subject.elements.exclusionsErrorMessage.textContent).toBe(
      "«error_webrtc_control_unavailable»",
    );
  });

  it("leaves the generic message to a failure which names nothing to change", async () => {
    const subject = setup({
      ok: false,
      commandError: "traffic_guard_failed",
      exclusions: INTERRUPTED,
    });

    expect(await subject.updateSiteExclusions(true, [ENTRY])).toBe(false);

    expect(subject.exclusionCommandError).toBe("traffic_guard_failed");
    expect(subject.elements.exclusionsErrorMessage.textContent).toBe("«siteExclusionsSaveError»");
  });

  it("yields to a conflict, whose own message says what to review", async () => {
    const subject = setup({
      ok: false,
      commandError: "private_browsing_required",
      exclusions: CLEAN,
    });
    await subject.updateSiteExclusions(true, [ENTRY]);

    subject.exclusionConflict = true;
    subject.renderSiteExclusions(subject.snapshot);

    expect(subject.elements.exclusionsErrorMessage.textContent).toBe("«siteExclusionsConflict»");
  });

  it("is forgotten by the next change", async () => {
    const reply: Parameters<typeof setup>[0] = {
      ok: false,
      commandError: "private_browsing_required",
      exclusions: CLEAN,
    };
    const subject = setup(reply);
    await subject.updateSiteExclusions(true, [ENTRY]);
    expect(subject.exclusionCommandError).toBe("private_browsing_required");

    // The permission was granted meanwhile: a change is applied. It leaves the list
    // empty, so that the rows, which are not under test, are not built.
    reply.ok = true;
    delete reply.commandError;
    reply.exclusions = {
      ...structuredClone(CLEAN),
      saved: { revision: 1, enabled: false, entries: [] },
      applied: { revision: 1, enabled: false, entries: [] },
    };
    expect(await subject.updateSiteExclusions(false, [])).toBe(true);

    expect(subject.exclusionCommandError).toBeNull();
    expect(subject.exclusionRequestFailed).toBe(false);
    expect(subject.elements.exclusionsError.hidden).toBe(true);
  });
});
