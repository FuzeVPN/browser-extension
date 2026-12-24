// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { popupDom } from "./popup-dom";
import ts from "typescript";
import { ApiError } from "../../src/core/api/client";
import type { AppSnapshot } from "../../src/core/shared/state";
import { NOW, authenticatedState, createHarness } from "./helpers";
import { deferred, openAuditPopup, signedIn } from "./popup-communication-fixture";

interface Subject {
  renderVerification(next: AppSnapshot): void;
}

const source = readFileSync(new URL("../../src/ui/popup/popup.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("popup.ts", source, ts.ScriptTarget.Latest, true);
const functionNames = new Set(["renderVerification", "resetVerificationFeedback"]);
const declarations = ast.statements
  .filter(ts.isFunctionDeclaration)
  .filter((node) => functionNames.has(node.name?.text ?? ""))
  .map((node) => node.getText(ast));
if (declarations.length !== functionNames.size) throw new Error("missing_popup_function");
const executable = ts.transpileModule(declarations.join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const COOLDOWN_SECONDS = 60;
const ELAPSED_SECONDS = 40;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A worker whose account was just refused another verification email. */
async function workerInCooldown() {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  vi.spyOn(h.api, "resendVerification").mockRejectedValue(
    new ApiError("verification_email_cooldown", 429, COOLDOWN_SECONDS),
  );
  expect(await h.controller.resendVerification()).toEqual({
    ok: false,
    commandError: "verification_email_cooldown",
    commandRetryAfterSeconds: COOLDOWN_SECONDS,
  });
  const clock = { now: NOW };
  return {
    controller: h.controller,
    clock,
    advanceBy(ms: number, rollback = 0) {
      // Only wall time is subject to clock corrections.
      vi.advanceTimersByTime(ms);
      clock.now += ms - rollback;
      h.setNow(clock.now);
    },
  };
}

/** The verification panel of a popup opened at the given time. */
function openPopup(clock: { now: number }) {
  const heard: string[] = [];
  const elements = {
    verificationPanel: { classList: { toggle: vi.fn() } },
    verificationStatus: { textContent: "" },
    // Each text written in the region which a screen reader follows.
    verificationAnnouncement: {
      get textContent() {
        return heard.at(-1) ?? "";
      },
      set textContent(text: string) {
        heard.push(text);
      },
    },
    resendButton: { disabled: false, setAttribute: vi.fn() },
  };
  const context = {
    snapshot: null,
    verificationPending: false,
    verificationRequest: 0,
    verificationSent: false,
    verificationAvailable: false,
    verificationCooldownUntil: 0,
    verificationObservedCooldown: null,
    verificationFailure: null,
    verificationTimer: undefined,
    Date: { now: () => clock.now },
    performance: globalThis.performance,
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
    message: (key: string, substitutions: string[] = []) => [key, ...substitutions].join(":"),
    errorMessage: (code: string) => code,
    elements,
  };
  // Execute the production rendering, with only the clock and the DOM replaced.
  runInNewContext(executable, Object.assign(context, popupDom));
  const subject = context as unknown as Subject;
  return {
    render: (snapshot: AppSnapshot) => subject.renderVerification(snapshot),
    remainingSeconds() {
      const [key, seconds] = elements.verificationStatus.textContent.split(":");
      return key === "errorVerificationCooldown" ? Number(seconds) : 0;
    },
    resendDisabled: () => elements.resendButton.disabled,
    heard,
  };
}

describe("the verification email cooldown across popup openings", () => {
  it("is published by the worker as what remains of the delay it received", async () => {
    const h = await workerInCooldown();
    expect(h.controller.getSnapshot()).toMatchObject({
      error: "verification_email_cooldown",
      retryAfterSeconds: COOLDOWN_SECONDS,
    });
    h.advanceBy(ELAPSED_SECONDS * 1000);
    expect(h.controller.getSnapshot().retryAfterSeconds).toBe(COOLDOWN_SECONDS - ELAPSED_SECONDS);
    h.advanceBy((COOLDOWN_SECONDS + 5 - ELAPSED_SECONDS) * 1000);
    expect(h.controller.getSnapshot().retryAfterSeconds).toBe(0);
  });

  it("counts down in a popup that stays open", async () => {
    const h = await workerInCooldown();
    const popup = openPopup(h.clock);
    popup.render(h.controller.getSnapshot());
    expect(popup.remainingSeconds()).toBe(COOLDOWN_SECONDS);
    expect(popup.resendDisabled()).toBe(true);

    h.advanceBy(ELAPSED_SECONDS * 1000);
    popup.render(h.controller.getSnapshot());
    expect(popup.remainingSeconds()).toBe(COOLDOWN_SECONDS - ELAPSED_SECONDS);

    h.advanceBy((COOLDOWN_SECONDS - ELAPSED_SECONDS) * 1000);
    popup.render(h.controller.getSnapshot());
    expect(popup.resendDisabled()).toBe(false);
  });

  it("counts down locally after a clock rollback without needing another worker update", async () => {
    const h = await workerInCooldown();
    const popup = openPopup(h.clock);
    // The local timer re-renders the last published value until the worker sends a new one.
    const published = h.controller.getSnapshot();
    popup.render(published);
    expect(popup.remainingSeconds()).toBe(COOLDOWN_SECONDS);

    h.advanceBy(55_000, 3_600_000);
    popup.render(published);
    expect(popup.remainingSeconds()).toBe(5);
    expect(popup.resendDisabled()).toBe(true);

    h.advanceBy(5_000);
    popup.render(published);
    expect(popup.remainingSeconds()).toBe(0);
    expect(popup.resendDisabled()).toBe(false);
  });

  it("restarts the same delay for a second refusal after the clock jumps forward", async () => {
    const h = await workerInCooldown();
    const popup = openPopup(h.clock);
    const first = h.controller.getSnapshot();
    popup.render(first);
    expect(popup.remainingSeconds()).toBe(COOLDOWN_SECONDS);
    expect(popup.resendDisabled()).toBe(true);

    h.advanceBy(60_000, -3_600_000);
    popup.render(first);
    expect(popup.remainingSeconds()).toBe(0);
    expect(popup.resendDisabled()).toBe(false);

    expect(await h.controller.resendVerification()).toEqual({
      ok: false,
      commandError: "verification_email_cooldown",
      commandRetryAfterSeconds: COOLDOWN_SECONDS,
    });
    const second = h.controller.getSnapshot();
    expect(second.verificationCooldownId).not.toBe(first.verificationCooldownId);
    popup.render(second);
    expect(popup.remainingSeconds()).toBe(COOLDOWN_SECONDS);
    expect(popup.resendDisabled()).toBe(true);
  });

  it("resumes where it stood in a popup reopened before its end", async () => {
    const h = await workerInCooldown();
    const first = openPopup(h.clock);
    first.render(h.controller.getSnapshot());
    expect(first.remainingSeconds()).toBe(COOLDOWN_SECONDS);

    // The popup is closed, then opened again against the same running worker.
    h.advanceBy(ELAPSED_SECONDS * 1000);
    const reopened = openPopup(h.clock);
    reopened.render(h.controller.getSnapshot());
    expect(reopened.resendDisabled()).toBe(true);
    expect(reopened.remainingSeconds()).toBeLessThanOrEqual(COOLDOWN_SECONDS - ELAPSED_SECONDS);
  });
});

it("OK PU4 Le délai de renvoi s’écoule en une minute malgré un recul de l’horloge et la réouverture du popup", async () => {
  const read = (page: ReturnType<typeof openPopup>) => ({
    seconds: page.remainingSeconds(),
    disabled: page.resendDisabled(),
  });
  const initial = { seconds: COOLDOWN_SECONDS, disabled: true };
  const finished = { seconds: 0, disabled: false };
  const observe = async (rollback: number) => {
    const h = await workerInCooldown();
    const page = openPopup(h.clock);
    page.render(h.controller.getSnapshot());
    expect(read(page)).toEqual(initial);
    h.advanceBy(0, rollback);
    const values = [];
    for (let elapsed = 5_000; elapsed <= 60_000; elapsed += 5_000) {
      h.advanceBy(5_000);
      const state = h.controller.getSnapshot();
      page.render(state);
      const reopened = openPopup(h.clock);
      reopened.render(state);
      values.push({ elapsed, open: read(page), reopened: read(reopened) });
    }
    return values;
  };

  // Sans correction d’heure, le compte à rebours continue et interdit un renvoi anticipé.
  const ordinary = await observe(0);
  expect(ordinary[0]!.open).toEqual({ seconds: 55, disabled: true });
  expect(ordinary[10]!.open).toEqual({ seconds: 5, disabled: true });
  expect(ordinary[11]).toEqual({ elapsed: 60_000, open: finished, reopened: finished });
  // Un recul d’une heure ne doit ni raccourcir ni allonger ce même délai.
  const shifted = await observe(3_600_000);
  expect(shifted, "À durée égale, les deux fenêtres doivent suivre le décompte témoin").toEqual(
    ordinary,
  );
});

it("OK IFC1 a screen reader hears the wait when it starts and when it ends, not each second", async () => {
  const h = await workerInCooldown();
  const popup = openPopup(h.clock);
  popup.render(h.controller.getSnapshot());
  const start = `errorVerificationCooldown:${String(COOLDOWN_SECONDS)}`;
  for (let second = 1; second < COOLDOWN_SECONDS; second += 1) {
    h.advanceBy(1000);
    popup.render(h.controller.getSnapshot());
    expect(popup.remainingSeconds()).toBe(COOLDOWN_SECONDS - second);
  }
  expect(popup.heard).toEqual([start]);
  h.advanceBy(1000);
  popup.render(h.controller.getSnapshot());
  popup.render(h.controller.getSnapshot());
  expect(popup.remainingSeconds()).toBe(0);
  expect(popup.resendDisabled()).toBe(false);
  // What can be done again is named as its button is.
  expect(popup.heard).toEqual([start, "resendVerification"]);

  // The visible count is outside the region which is read out.
  const page = readFileSync(new URL("../../src/ui/popup/popup.html", import.meta.url), "utf8");
  const tag = (id: string) => new RegExp(`<p[^>]*id="${id}"[^>]*>`).exec(page)?.[0];
  expect(tag("verificationStatus")).not.toMatch(/role=|aria-live=/);
  expect(tag("verificationAnnouncement")).toContain('role="status"');
  expect(tag("verificationAnnouncement")).toContain("sr-only");
});

describe("the wait told to a screen reader when the texts of the popup are replaced", () => {
  function openWaiting() {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const p = openAuditPopup();
    const heard: string[] = [];
    Object.defineProperty(p.elements.verificationAnnouncement, "textContent", {
      get: () => heard.at(-1) ?? "",
      set: (text: string) => heard.push(text),
    });
    const catalog = deferred<unknown>();
    let shown = "en";
    p.subject.message = (key, substitutions = []) => [shown, key, ...substitutions].join(":");
    Object.assign(p.subject, {
      translator: { forLanguage: () => catalog.promise },
      localizeDocument: () => {
        shown = p.subject.snapshot!.effectiveLanguage;
      },
    });
    const render = (revision: number, seconds: number, effectiveLanguage: "en" | "fr") =>
      p.subject.render(
        {
          ...signedIn(revision),
          error: "verification_email_cooldown",
          retryAfterSeconds: seconds,
          verificationCooldownId: 1,
          effectiveLanguage,
        } satisfies AppSnapshot,
        true,
      );
    return { ...p, heard, catalog, render, pass: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
  }
  const visible = (p: ReturnType<typeof openWaiting>) => p.elements.verificationStatus!.textContent;

  it("is told again, once, in the language which is chosen meanwhile", async () => {
    const p = openWaiting();
    p.render(1, 60, "en");
    await p.pass(5_000);
    expect(p.heard).toEqual(["en:errorVerificationCooldown:60"]);
    p.render(2, 55, "fr");
    p.catalog.resolve(p.subject.translate);
    await p.pass(0);
    expect(visible(p)).toBe("fr:errorVerificationCooldown:55");
    expect(p.heard.slice(1)).toEqual(["fr:errorVerificationCooldown:55"]);
    await p.pass(54_000);
    expect(visible(p)).toBe("fr:errorVerificationCooldown:1");
    expect(p.heard).toHaveLength(2);
    await p.pass(1_000);
    expect(p.heard.slice(2)).toEqual(["fr:resendVerification"]);
  });

  it("is not told again when the texts of the same language arrive", async () => {
    const p = openWaiting();
    Object.assign(p.subject, { loadedLocale: null });
    p.render(1, 60, "en");
    await p.pass(1_000);
    p.catalog.resolve(p.subject.translate);
    await p.pass(0);
    expect(visible(p)).toBe("en:errorVerificationCooldown:59");
    expect(p.heard).toEqual(["en:errorVerificationCooldown:60"]);
  });
});
