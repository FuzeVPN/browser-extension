// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { LanguageController } from "../../src/core/background/language-controller";
import {
  localeDirectory,
  type Language,
  type LanguagePreference,
} from "../../src/core/shared/language";
import type { AppSnapshot } from "../../src/core/shared/state";
import { Translator, type Catalog } from "../../src/core/shared/translator";
import { ACTIVE_SUBSCRIPTION, INACTIVE_SUBSCRIPTION } from "./helpers";
import {
  deferred,
  type FakeElement,
  openAuditPopup,
  openNetworkPopup,
  setup,
  settle,
  signedIn,
  signedOut,
  version,
} from "./popup-communication-fixture";

async function openWithoutWorker() {
  const popup = setup();
  void popup.subject.initializePopup();
  popup.pending[0]!.reject(new Error("worker_unreachable"));
  await settle();
  const { subject, elements } = popup;
  expect(popup.sent()).toEqual(["get_snapshot"]);
  expect(subject.communicationFailed).toBe(true);
  expect(subject.snapshot?.profile).toBeNull();
  expect(elements.loginErrorBanner!.visible).toBe(true);
  expect(elements.loginErrorMessage!.textContent).toBe("extensionCommunicationError");
  // The failure is shown: a popup which stayed empty would hide it.
  expect(popup.endBoot).toHaveBeenCalled();
  return popup;
}

it("OK PU103 keeps unavailable billing distinct from inactive billing until refresh restores the date", async () => {
  const { subject, elements, pending } = setup();
  const show = (revision: number, subscription: AppSnapshot["subscription"]) =>
    subject.render({ ...signedIn(revision), subscription }, true);
  expect(show(1, INACTIVE_SUBSCRIPTION)).toBe(true);
  expect(elements.subscriptionStatus!.textContent).toBe("subscriptionInactive");
  expect(elements.subscriptionExpiry!.textContent).toBe("noExpiry");
  expect(elements.subscriptionExpiry!.visible).toBe(true);

  expect(show(2, null)).toBe(true);
  expect(elements.subscriptionStatus!.textContent).toBe("subscriptionUnavailable");
  expect(elements.subscriptionExpiry!.textContent).toBe("");
  expect(elements.subscriptionExpiry!.visible).toBe(false);
  expect(elements.refreshSubscriptionButton!.disabled).toBe(false);
  elements.refreshSubscriptionButton!.click();
  expect(pending[0]!.message.type).toBe("refresh_account");
  pending[0]!.resolve({
    ok: true,
    snapshot: { ...signedIn(3), subscription: ACTIVE_SUBSCRIPTION },
  });
  await settle();
  expect(elements.subscriptionStatus!.textContent).toBe("subscriptionActive");
  expect(elements.subscriptionExpiry!.visible).toBe(true);
  expect(elements.subscriptionExpiry!.textContent).toMatch(/^expiresOn\[.+\]$/);
});

it.each(["en", "fa", "bn"] as const)("formats all exclusion counts in %s", (locale) => {
  const { subject, elements } = setup();
  Object.assign(subject, { locale, loadedLocale: locale });
  const state = { ...signedIn(1), effectiveLanguage: locale };
  const policy = {
    revision: 1,
    enabled: true,
    entries: [{ domain: "example.com", includeSubdomains: true }],
  };
  state.siteExclusions = { ...state.siteExclusions, saved: policy, applied: policy };
  expect(subject.render(state, true)).toBe(true);
  const number = new Intl.NumberFormat(locale);
  expect(elements.statusLabel!.textContent).toBe(`statusProtectedExceptions[${number.format(1)}]`);
  expect(elements.exclusionsSummary!.textContent).toBe(
    `siteExclusionsSummary[${number.format(1)}]`,
  );
  expect(elements.exclusionsCount!.textContent).toBe(
    `siteExclusionsCount[${number.format(1)},${number.format(100)}]`,
  );
});

describe("rendering while waiting for a language catalog", () => {
  it.each(["ready", "unavailable"])(
    "requires a fresh click after the disconnect warning translation is %s",
    async (outcome) => {
      const { subject, elements, pending, sent, pressSignIn } = setup();
      const catalog = deferred<Catalog>();
      const translator = new Translator((language) =>
        language === "en" ? Promise.resolve({}) : catalog.promise,
      );
      Object.assign(subject, { translator, localizeDocument: vi.fn() });
      subject.render(signedOut(1), true);
      subject.render(
        {
          ...signedOut(2),
          trafficBlocked: true,
          protectionRequested: true,
          languagePreference: "ar",
          effectiveLanguage: "ar",
        },
        true,
      );
      expect(elements.loginForm!.dataset.disconnect).toBe("true");
      expect(elements.loginButton!.attributes.get("aria-busy")).toBe("true");
      pressSignIn();
      expect(sent()).toEqual([]);
      if (outcome === "ready") catalog.resolve({});
      else catalog.reject(new Error("unavailable"));
      await settle();
      expect(sent()).toEqual([]);
      expect(elements.loginButton!.attributes.get("aria-busy")).toBe("false");
      pressSignIn();
      expect(pending[0]!.message).toEqual({ type: "web_login", disconnectFirst: true });
    },
  );

  it("reveals the first confirmed state and retries a stalled catalog on the next state", async () => {
    const { subject, endBoot, elements } = setup();
    const first = deferred<Catalog>();
    const loader = vi
      .fn<() => Promise<Catalog>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({});
    const translator = new Translator(loader);
    const localizeDocument = vi.fn();
    Object.assign(subject, { translator, loadedLocale: null, localizeDocument });
    vi.useFakeTimers();
    try {
      translator.preload("en");
      expect(subject.render(signedIn(1), true)).toBe(true);
      expect(endBoot).toHaveBeenCalled();
      expect(elements.mainView!.visible).toBe(true);
      expect(elements.statusLabel!.textContent).toBe("statusProtected");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(elements.languageError!.visible).toBe(true);
      expect(subject.communicationFailed).toBe(false);
      subject.render(signedIn(2), true);
      await vi.advanceTimersByTimeAsync(1);
      expect(loader).toHaveBeenCalledTimes(2);
      expect(elements.languageError!.visible).toBe(false);
      expect(localizeDocument).toHaveBeenCalledOnce();
      first.resolve({});
      await vi.advanceTimersByTimeAsync(1);
      expect(localizeDocument).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes the previous account before a language change finishes", async () => {
    const { subject, elements } = setup();
    const catalog = deferred<Catalog>();
    const translator = new Translator((language) =>
      language === "en" ? Promise.resolve({}) : catalog.promise,
    );
    const localizeDocument = vi.fn();
    Object.assign(subject, { translator, localizeDocument });
    subject.render(signedIn(1), true);
    expect(elements.accountEmail!.textContent).toBe("user@example.invalid");
    const language = { languagePreference: "fr", effectiveLanguage: "fr" };
    subject.render({ ...signedIn(2), ...language }, true);
    subject.render({ ...signedOut(3), ...language }, true);
    expect(elements.mainView!.visible).toBe(false);
    expect(elements.accountEmail!.textContent).toBe("");
    expect(elements.statusLabel!.textContent).toBe("");
    catalog.resolve({});
    await settle();
    expect(localizeDocument).toHaveBeenCalledOnce();
    expect(elements.mainView!.visible).toBe(false);
    expect(elements.accountEmail!.textContent).toBe("");
  });
});

describe("web sign-in after the native window returns", () => {
  it.each([false, true])(
    "hides cancellation while finalizing and restores sign-in after an error (reopened=%s)",
    async (reopened) => {
      const p = setup();
      if (!reopened) {
        p.subject.render(signedOut(1), true);
        p.pressSignIn();
        p.subject.render({ ...signedOut(2), webLoginPending: true }, true);
        expect(p.elements.webLoginCancelButton!.visible).toBe(true);
        expect(p.elements.webLoginCancelButton!.disabled).toBe(false);
        expect(p.elements.webLoginStatus!.textContent).toBe("webSignInStatus");
      }
      p.subject.render({ ...signedOut(3), webLoginPending: true, webLoginFinalizing: true }, true);
      expect(p.elements.loginButton!.disabled).toBe(true);
      expect(p.elements.webLoginStatus!.textContent).toBe("signingIn");
      expect(p.elements.webLoginHelp!.textContent).toBe("");
      expect(p.elements.webLoginCancelButton!.visible).toBe(false);
      expect(p.elements.webLoginCancelButton!.disabled).toBe(true);
      p.elements.webLoginCancelButton!.click();
      expect(p.sent()).toEqual(reopened ? [] : ["web_login"]);
      const ended = { ...signedOut(4), error: "web_login_denied" };
      p.subject.render(ended, true);
      expect(p.elements.loginButton!.disabled).toBe(false);
      expect(p.elements.webLoginStatus!.visible).toBe(false);
      expect(p.elements.webLoginHelp!.textContent).toBe("webSignInHelp");
      if (!reopened) {
        p.pressSignIn();
        p.pending[0]!.resolve({ ok: false, snapshot: ended });
        await settle();
        expect(p.sent()).toEqual(["web_login", "web_login"]);
        expect(p.elements.webLoginCancelButton!.visible).toBe(true);
        expect(p.elements.loginButton!.disabled).toBe(true);
      }
    },
  );
});

describe("a signed-out popup whose first snapshot request failed", () => {
  it("uses the displayed account context and disables account settings after a lost reply", async () => {
    const { subject, elements, pending, sent } = setup();
    const view = {
      ...signedIn(1),
      accountContext: "first-view",
      adBlocking: { enabled: false, level: "light" as const, available: true },
    };
    expect(subject.render(view, true)).toBe(true);
    elements.protectButton!.click();
    elements.settingsButton!.click();
    expect(sent()).toEqual(["disconnect", "refresh_ad_blocking"]);
    pending[1]!.resolve({
      ok: true,
      snapshot: {
        ...signedIn(2),
        accountContext: view.accountContext,
        adBlocking: view.adBlocking,
      },
    });
    await settle();
    pending[0]!.reject(new Error("worker_unreachable"));
    await settle();
    expect(elements.adBlockingEnabled!.disabled).toBe(true);
    expect(elements.logoutButton!.disabled).toBe(true);
    elements.adBlockingEnabled!.dispatch("change");
    elements.logoutButton!.click();
    expect(sent()).toEqual(["disconnect", "refresh_ad_blocking"]);
    subject.render(
      { ...signedIn(3), accountContext: "second-view", adBlocking: view.adBlocking },
      true,
    );
    expect(pending[2]!.message.type).toBe("refresh_ad_blocking");
    pending[2]!.resolve({
      ok: true,
      snapshot: { ...signedIn(4), accountContext: "second-view", adBlocking: view.adBlocking },
    });
    await settle();
    elements.adBlockingEnabled!.checked = true;
    elements.adBlockingEnabled!.dispatch("change");
    elements.logoutButton!.click();
    expect(pending.slice(3).map((p) => p.message)).toEqual([
      { type: "set_ad_blocking", enabled: true, accountContext: "second-view" },
      { type: "logout", accountContext: "second-view" },
    ]);
  });
  it("keeps settings open when a worker change refuses the logout click twice", async () => {
    const { subject, elements, pending, sent } = setup();
    const view = {
      ...signedIn(1),
      accountContext: "first-view",
      adBlocking: { enabled: false, level: "light" as const, available: true },
    };
    subject.render(view, true);
    elements.settingsButton!.click();
    pending[0]!.resolve({ ok: true, snapshot: { ...view, snapshotVersion: version(2) } });
    await settle();
    elements.logoutButton!.click();
    const next = {
      ...view,
      accountContext: "second-view",
      snapshotVersion: { workerId: "worker-b", revision: 1 },
    };
    pending[1]!.resolve({ ok: false, superseded: true, snapshot: next });
    await settle();
    expect(sent()).toEqual(["refresh_ad_blocking", "logout", "refresh_ad_blocking", "logout"]);
    expect(pending[3]!.message).toEqual({ type: "logout", accountContext: "second-view" });
    expect(elements.settingsError!.visible).toBe(false);
    const last = {
      ...view,
      accountContext: "third-view",
      snapshotVersion: { workerId: "worker-c", revision: 1 },
    };
    pending[3]!.resolve({ ok: false, superseded: true, snapshot: last });
    await settle();
    expect(sent().filter((type) => type === "logout")).toHaveLength(2);
    expect(elements.settingsPanel!.open).toBe(true);
    expect(elements.settingsError!.visible).toBe(true);
    expect(elements.settingsError!.textContent).toBe("error_not_found");
    elements.logoutButton!.click();
    expect(pending.at(-1)!.message).toEqual({ type: "logout", accountContext: "third-view" });
    expect(elements.settingsError!.visible).toBe(false);
  });

  it("keeps the account unknown when changing language also fails", async () => {
    const { subject, elements, pending, sent } = await openWithoutWorker();
    elements.settingsButton!.click();
    elements.languageSelect!.value = "fr";
    elements.languageSelect!.dispatch("change");
    expect(sent()).toEqual(["get_snapshot", "set_language_preference"]);
    pending[1]!.reject(new Error("worker_unreachable"));
    await settle();
    expect(subject.accountKnown).toBe(false);
    expect(subject.communicationFailed).toBe(true);
    expect(elements.loginButton!.disabled).toBe(true);
    expect(elements.languageError!.visible).toBe(true);
    expect(elements.languageError!.textContent).toBe("languageSaveUnconfirmed");
  });

  it("does not consume the initial refresh on a partial publication without the profile", async () => {
    const { subject, pending, sent } = setup();
    void subject.initializePopup();
    subject.render(signedOut(1), true);
    await settle();
    subject.render(signedIn(2), true);
    pending[0]!.resolve({ ok: true, snapshot: signedOut(1) });
    await settle();
    expect(sent()).toEqual(["get_snapshot", "refresh_account"]);
    pending[1]!.resolve({ ok: true, snapshot: signedIn(3) });
    await settle();
    expect(sent()).toEqual(["get_snapshot", "refresh_account"]);
  });

  it("does not refresh a later login after a completed signed-out boot", async () => {
    const { subject, pending, sent } = setup();
    const boot = subject.initializePopup();
    pending[0]!.resolve({ ok: true, snapshot: signedOut(1) });
    await boot;
    subject.render(signedIn(2), true);
    await settle();
    expect(sent()).toEqual(["get_snapshot"]);
  });

  it("performs the initial account refresh once after recovery by publication", async () => {
    const { subject, pending, sent } = await openWithoutWorker();
    subject.render(signedIn(1), true);
    await settle();
    expect(sent()).toEqual(["get_snapshot", "refresh_account"]);
    pending[1]!.resolve({ ok: true, snapshot: signedIn(2) });
    await settle();
    subject.render(signedIn(3), true);
    await settle();
    expect(sent()).toEqual(["get_snapshot", "refresh_account"]);
  });

  it("leaves automatic connection in progress alone when retry opens the popup", async () => {
    const { elements, pending, sent } = await openWithoutWorker();
    elements.retryButton!.click();
    pending[1]!.resolve({
      ok: true,
      snapshot: { ...signedIn(1), autoConnect: true, protected: false },
    });
    await settle();
    expect(sent()).toEqual(["get_snapshot", "get_snapshot"]);
  });

  it("releases a silent retry and ignores its late answer while the next read is pending", async () => {
    const { subject, elements, pending, sent } = await openWithoutWorker();
    vi.useFakeTimers();
    try {
      elements.retryButton!.click();
      expect(elements.retryButton!.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(elements.retryButton!.disabled).toBe(false);
      expect(subject.stateReadPending).toBe(false);
      elements.retryButton!.click();
      expect(sent()).toEqual(["get_snapshot", "get_snapshot", "get_snapshot"]);
      pending[1]!.resolve({ ok: true, snapshot: signedOut(8) });
      await vi.advanceTimersByTimeAsync(0);
      expect(subject.accountKnown).toBe(false);
      expect(elements.retryButton!.disabled).toBe(true);
      pending[2]!.resolve({ ok: true, snapshot: signedIn(1) });
      await vi.advanceTimersByTimeAsync(0);
      expect(elements.mainView!.visible).toBe(true);
      expect(subject.communicationFailed).toBe(false);
      expect(subject.stateReadPending).toBe(false);
      // The first account view now starts its own bounded refresh after a successful retry.
      expect(sent().slice(3)).toEqual(["refresh_account"]);
      pending[3]!.resolve({ ok: true, snapshot: signedIn(2) });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requests one due profile retry from the visible popup and stops after the answer", async () => {
    const { subject, sent, pending } = setup();
    const document = { visibilityState: "visible", activeElement: null };
    Object.assign(subject, { document, diagnostics: { available: true } });
    const waiting = { ...signedOut(1), status: "error", error: "storage_unavailable" };
    expect(subject.render({ ...waiting, profileRetryAt: Number.MAX_SAFE_INTEGER }, true)).toBe(
      true,
    );
    subject.pollVisiblePopup();
    expect(
      subject.render({ ...waiting, snapshotVersion: version(2), profileRetryAt: 0 }, true),
    ).toBe(true);
    document.visibilityState = "hidden";
    subject.pollVisiblePopup();
    expect(sent()).toEqual([]);
    document.visibilityState = "visible";
    subject.pollVisiblePopup();
    subject.pollVisiblePopup();
    expect(sent()).toEqual(["get_snapshot"]);
    pending[0]!.resolve({ ok: true, snapshot: { ...waiting, snapshotVersion: version(3) } });
    await settle();
    subject.pollVisiblePopup();
    expect(sent()).toEqual(["get_snapshot"]);
  });

  it("offers a state retry for a profile awaiting storage without starting another login", async () => {
    const { subject, elements, pending, sent, pressSignIn } = setup();
    subject.render({ ...signedOut(1), status: "error", error: "storage_unavailable" }, true);
    expect(elements.loginErrorBanner!.visible).toBe(true);
    expect(elements.loginButton!.disabled).toBe(true);
    expect(elements.recoveryPanel!.visible).toBe(true);
    expect(elements.recoveryDisconnectButton!.visible).toBe(false);
    expect(elements.recoveryHelp!.visible).toBe(false);
    expect(elements.retryButton).toMatchObject({ textContent: "retryConnection", disabled: false });
    pressSignIn();
    elements.retryButton!.click();
    elements.retryButton!.click();
    expect(sent()).toEqual(["get_snapshot"]);
    pending[0]!.resolve({ ok: true, snapshot: signedIn(2) });
    await settle();
    expect(elements.mainView!.visible).toBe(true);
    expect(elements.recoveryPanel!.visible).toBe(false);
    expect(elements.loginErrorBanner!.visible).toBe(false);
    subject.render({ ...signedOut(3), trafficBlocked: true, blockingScope: "all" }, true);
    expect(elements.recoveryDisconnectButton!.visible).toBe(true);
    expect(elements.recoveryHelp!.visible).toBe(true);
  });

  it("shows the recovery panel with one enabled button, which says that it tries again", async () => {
    const { subject, elements } = await openWithoutWorker();
    expect(elements.recoveryPanel!.visible).toBe(true);
    // Nothing says that nobody is signed in: the button does not invite to sign in.
    expect(elements.retryButton).toMatchObject({ textContent: "retryConnection", disabled: false });
    expect(elements.loginButton!.disabled).toBe(true);
    expect(subject.accountKnown).toBe(false);
  });

  it("reads the state again from that button, and shows the account it finds", async () => {
    const { subject, elements, sent, pending } = await openWithoutWorker();
    elements.retryButton!.click();
    expect(sent()).toEqual(["get_snapshot", "get_snapshot"]);

    pending[1]!.resolve({ ok: true, snapshot: signedIn(1) });
    await settle();
    expect(sent()).toEqual(["get_snapshot", "get_snapshot", "refresh_account"]);
    expect(subject.communicationFailed).toBe(false);
    expect(subject.accountKnown).toBe(true);
    expect(elements.mainView!.visible).toBe(true);
    expect(elements.loginView!.visible).toBe(false);
  });

  it("invites to sign in once a state says that nobody is", async () => {
    const { subject, elements } = await openWithoutWorker();
    expect(subject.render(signedOut(1), true)).toBe(true);
    expect(subject.accountKnown).toBe(true);
    expect(elements.loginView!.visible).toBe(true);
    expect(elements.loginButton!.disabled).toBe(false);
  });

  it("lets the user sign in as soon as the worker publishes again", async () => {
    const { subject, elements, sent, pressSignIn } = await openWithoutWorker();
    expect(subject.render(signedOut(1), true)).toBe(true);
    expect(subject.communicationFailed).toBe(false);
    expect(elements.loginButton!.disabled).toBe(false);
    pressSignIn();
    expect(sent()).toEqual(["get_snapshot", "web_login"]);
  });

  it("gives that button a way to reach the worker again", async () => {
    const { elements, sent, pressSignIn } = await openWithoutWorker();
    elements.retryButton!.click();
    // The sign-in button stays disabled while the worker does not answer.
    pressSignIn();
    await settle();
    expect(sent().slice(1), "messages sent by the recovery button").toEqual(["get_snapshot"]);
  });
});

describe("verification feedback", () => {
  it("announces one countdown and removes the delay as soon as the button is available", async () => {
    vi.useFakeTimers();
    try {
      const { subject, elements } = setup();
      subject.render(
        {
          ...signedIn(1),
          status: "error",
          protected: false,
          error: "verification_email_cooldown",
          retryAfterSeconds: 3,
        },
        true,
      );
      expect(elements.errorBanner!.visible).toBe(false);
      expect(elements.settingsError!.visible).toBe(false);
      expect(elements.verificationStatus!.textContent).toBe("errorVerificationCooldown[3]");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(elements.verificationStatus!.textContent).toBe("errorVerificationCooldown[1]");
      expect(elements.resendButton!.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(elements.resendButton!.disabled).toBe(false);
      expect(elements.verificationStatus!.textContent).toBe("");
      expect(elements.errorMessage!.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a popup whose proxy another extension holds", () => {
  const conflict = (patch: Partial<AppSnapshot> = {}): AppSnapshot => ({
    ...signedIn(1),
    status: "error",
    protected: false,
    protectionRequested: true,
    activeLocationId: null,
    blockingScope: "unverified",
    error: "proxy_controlled_by_extension",
    ...patch,
  });

  it("says in the recovery panel what happens and what to do, in place of the error banner", () => {
    const { subject, elements } = setup();
    expect(subject.render(conflict(), true)).toBe(true);

    expect(elements.recoveryPanel!.visible).toBe(true);
    expect(elements.recoveryStatus!.textContent).toBe("proxyConflictTitle");
    // The instruction names the button which gives protection up by its own label.
    expect(elements.recoveryHelp!.textContent).toBe("proxyConflictHelp[disconnect]");
    // Said once: the banner would repeat it in fewer words.
    expect(elements.errorBanner!.visible).toBe(false);
    // Why it shows now, after days without it, is offered and not imposed.
    expect(elements.recoveryWhy!.visible).toBe(true);
    expect(elements.recoveryWhy!.open).toBe(false);
    expect(elements.retryButton).toMatchObject({ textContent: "retryConnection", disabled: false });
    expect(elements.recoveryDisconnectButton).toMatchObject({ visible: true, disabled: false });
  });

  it("returns to the usual recovery text for any other failure", () => {
    const { subject, elements } = setup();
    subject.render(conflict(), true);
    // The reader opened the explanation: it does not stay open for another failure.
    elements.recoveryWhy!.open = true;
    subject.render({ ...conflict({ error: "network_error" }), snapshotVersion: version(2) }, true);

    expect(elements.recoveryStatus!.textContent).toBe("securityBlockUnverified");
    expect(elements.recoveryHelp!.textContent).toBe("recoveryHelp");
    expect(elements.recoveryWhy!.visible).toBe(false);
    expect(elements.recoveryWhy!.open).toBe(false);
    expect(elements.errorBanner!.visible).toBe(true);
    // This stand-in translates no error code: the banner falls back to its generic text.
    expect(elements.errorMessage!.textContent).toBe("error_unknown_error");
  });

  it("keeps the usual recovery text when nothing failed", () => {
    const { subject, elements } = setup();
    subject.render(
      conflict({ error: null, blockingScope: "all", trafficBlocked: true, status: "blocked" }),
      true,
    );
    expect(elements.recoveryHelp!.textContent).toBe("recoveryHelp");
    expect(elements.errorBanner!.visible).toBe(false);
  });

  it("keeps the banner when the recovery panel is not shown", () => {
    const { subject, elements } = setup();
    // The protection is no longer asked for: the status card is back, the error is still said.
    subject.render(
      conflict({ protectionRequested: false, blockingScope: "none", status: "disconnected" }),
      true,
    );
    expect(elements.recoveryPanel!.visible).toBe(false);
    expect(elements.errorBanner!.visible).toBe(true);
    expect(elements.errorMessage!.textContent).not.toBe("");
  });

  it("keeps the banner of the sign-in view, where no recovery panel shows", () => {
    const { subject, elements } = setup();
    subject.render(
      {
        ...signedOut(1),
        protectionRequested: true,
        blockingScope: "unverified",
        error: "proxy_controlled_by_extension",
      },
      true,
    );
    expect(elements.loginView!.visible).toBe(true);
    expect(elements.recoveryWhy!.visible).toBe(false);
    expect(elements.loginErrorBanner!.visible).toBe(true);
    expect(elements.errorBanner!.visible).toBe(false);
  });

  it("says that the worker does not answer rather than what its last state said", async () => {
    const popup = setup();
    popup.subject.render(conflict(), true);
    void popup.subject.initializePopup();
    popup.pending[0]!.reject(new Error("worker_unreachable"));
    await settle();
    expect(popup.elements.recoveryStatus!.textContent).toBe("securityBlockUnverified");
    expect(popup.elements.recoveryHelp!.textContent).toBe("recoveryHelp");
    expect(popup.elements.errorMessage!.textContent).toBe("extensionCommunicationError");
  });
});

describe("a signed-in popup whose worker stops answering", () => {
  async function lostWorker(patch: Partial<AppSnapshot> = {}) {
    const popup = setup();
    expect(popup.subject.render({ ...signedIn(1), ...patch }, true)).toBe(true);
    void popup.subject.initializePopup();
    popup.pending
      .find(({ message }) => message.type === "get_snapshot")!
      .reject(new Error("worker_unreachable"));
    await settle();
    expect(popup.subject.communicationFailed).toBe(true);
    // What the popup asks about the state or the connection, among its other requests.
    const asked = () =>
      popup.sent().filter((type) => type === "get_snapshot" || type === "retry_connection");
    return { ...popup, asked };
  }

  it("keeps the account it knew, and offers to try again", async () => {
    const { subject, elements } = await lostWorker();
    expect(subject.accountKnown).toBe(true);
    expect(elements.mainView!.visible).toBe(true);
    expect(elements.recoveryPanel!.visible).toBe(true);
    expect(elements.retryButton).toMatchObject({ textContent: "retryConnection", disabled: false });
  });

  it("reads the state again: a connection which may be fine is not made again", async () => {
    const { elements, asked } = await lostWorker();
    elements.retryButton!.click();
    expect(asked()).toEqual(["get_snapshot", "get_snapshot"]);
  });

  it.each([
    ["no location is selected", { selectedLocationId: null }],
    ["the last state was in progress", { status: "connecting" as const }],
  ])("can try again when %s", async (_name, patch) => {
    const { elements, asked } = await lostWorker(patch);
    expect(elements.retryButton!.disabled).toBe(false);
    elements.retryButton!.click();
    expect(asked()).toEqual(["get_snapshot", "get_snapshot"]);
  });

  it("asks once while its reading is on its way", async () => {
    const { elements, asked } = await lostWorker();
    elements.retryButton!.click();
    expect(elements.retryButton!.disabled).toBe(true);
    elements.retryButton!.click();
    expect(asked()).toEqual(["get_snapshot", "get_snapshot"]);
  });
});

describe("the exclusion editor when a popup stays open", () => {
  const otherAccount = (revision: number) => {
    const other = signedIn(revision);
    return { ...other, profile: { ...other.profile!, userId: "other" } };
  };
  function startEdit() {
    const popup = setup();
    const { subject, elements } = popup;
    subject.render(signedIn(1), true);
    elements.exclusionInput!.value = "example.org";
    elements.exclusionSubdomains!.checked = false;
    elements.exclusionInput!.dispatch("input");
    elements.exclusionForm!.dispatch("submit");
    expect(popup.sent()).toEqual(["update_site_exclusions"]);
    return popup;
  }

  it.each([true, false])("preserves focus after an addition (user moved %s)", async (moved) => {
    const { elements, pending, page, subject } = startEdit();
    elements.exclusionsDialog!.showModal();
    if (moved) page.activeElement = elements.closeExclusionsButton!;
    const command = pending[0]!.message;
    if (command.type !== "update_site_exclusions") throw new Error("wrong_command");
    const policy = { revision: 1, enabled: true, entries: command.entries };
    const next = signedIn(2);
    next.siteExclusions = { ...next.siteExclusions, saved: policy, applied: policy };
    pending[0]!.resolve({ ok: true, snapshot: next });
    await settle();
    expect(subject.communicationFailed).toBe(false);
    expect(elements.exclusionInput!.value).toBe("");
    expect(elements.exclusionInput!.focus).toHaveBeenCalledTimes(moved ? 0 : 1);
  });

  it("never replays an earlier account's refusal on an identical empty policy", async () => {
    const { subject, elements, pending, sent } = startEdit();
    pending[0]!.resolve({ ok: false, commandError: "storage_unavailable", snapshot: signedIn(2) });
    await settle();
    expect(subject.exclusionRequestFailed).toBe(true);
    subject.render(signedOut(3), true);
    subject.render(otherAccount(4), true);
    expect(elements.exclusionInput!.value).toBe("");
    expect(elements.exclusionSubdomains!.checked).toBe(true);
    expect(elements.exclusionsError!.visible).toBe(false);
    expect(subject.failedExclusionIntent).toBeNull();
    expect(subject.submittedExclusionDraft).toBeNull();
    // Even a retry dispatched after the error panel disappeared can only resume the journal.
    elements.retryExclusionsButton!.click();
    pending[1]!.resolve({ ok: true, snapshot: otherAccount(5) });
    await settle();
    expect(sent()).toEqual(["update_site_exclusions", "get_snapshot", "retry_site_exclusions"]);
    pending[2]!.resolve({ ok: true, snapshot: otherAccount(6) });
    await settle();
  });

  it("does not submit the old intent when the retry read establishes another account", async () => {
    const { subject, elements, pending, sent } = startEdit();
    pending[0]!.resolve({ ok: false, snapshot: signedIn(2) });
    await settle();
    elements.retryExclusionsButton!.click();
    pending[1]!.resolve({ ok: true, snapshot: otherAccount(3) });
    await settle();
    expect(sent()).toEqual(["update_site_exclusions", "get_snapshot"]);
    expect(subject.exclusionRequestPending).toBe(false);
    expect(subject.exclusionRequestFailed).toBe(false);
  });

  it("keeps a new edit pending when an old account's answer arrives", async () => {
    const { subject, elements, pending, sent } = startEdit();
    subject.render(otherAccount(2), true);
    elements.exclusionInput!.value = "example.net";
    elements.exclusionInput!.dispatch("input");
    elements.exclusionForm!.dispatch("submit");
    expect(sent()).toEqual(["update_site_exclusions", "update_site_exclusions"]);
    pending[0]!.resolve({ ok: false, snapshot: signedIn(3) });
    await settle();
    expect(subject.exclusionRequestPending).toBe(true);
    expect(subject.exclusionRequestFailed).toBe(false);
    expect(elements.exclusionInput!.value).toBe("example.net");
    pending[1]!.resolve({ ok: false, snapshot: otherAccount(4) });
    await settle();
    expect(subject.exclusionRequestPending).toBe(false);
    expect(subject.exclusionRequestFailed).toBe(true);
  });

  it("OK C7 a site typed again is said to be on the list, even one which can no longer be added", () => {
    const { subject, elements } = setup();
    const policy = {
      revision: 1,
      enabled: true,
      entries: [
        { domain: "github.io", includeSubdomains: true },
        { domain: "example.org", includeSubdomains: false },
      ],
    };
    const listed = signedIn(1);
    listed.siteExclusions = { ...listed.siteExclusions, saved: policy, applied: policy };
    subject.render(listed, true);
    const typed = (value: string, includeSubdomains: boolean) => {
      elements.exclusionInput!.value = value;
      elements.exclusionSubdomains!.checked = includeSubdomains;
      elements.exclusionInput!.dispatch("input");
      const { visible, textContent } = elements.exclusionInputError!;
      return [visible ? textContent : "", elements.addExclusionButton!.disabled];
    };
    for (const includeSubdomains of [true, false])
      for (const value of ["github.io", "https://GitHub.io/a", "example.org"])
        expect(typed(value, includeSubdomains)).toEqual(["siteExclusionDuplicate", true]);
    // Another suffix is refused with its subdomains, and accepted by its exact address.
    expect(typed("co.uk", true)).toEqual(["siteExclusionInvalid", true]);
    expect(typed("co.uk", false)).toEqual(["", false]);
    expect(typed("not a site", true)).toEqual(["siteExclusionInvalid", true]);
    expect(typed("", true)).toEqual(["", true]);
    // Without it in the list, it is refused as any other suffix.
    subject.render(signedIn(2), true);
    expect(typed("github.io", true)).toEqual(["siteExclusionInvalid", true]);
    expect(typed("github.io", false)).toEqual(["", false]);
  });

  it("writes the live preview only when the displayed domain changes", () => {
    const { elements, subject } = setup();
    subject.render(signedIn(1), true);
    const preview = elements.exclusionPreview!.replaceChildren;
    preview.mockClear();
    elements.exclusionInput!.value = "https://example.org/a";
    elements.exclusionInput!.dispatch("input");
    subject.render(signedIn(2), true);
    elements.exclusionInput!.value = "example.org";
    elements.exclusionInput!.dispatch("input");
    expect(preview).toHaveBeenCalledTimes(1);
    elements.exclusionInput!.value = "example.net";
    elements.exclusionInput!.dispatch("input");
    expect(preview).toHaveBeenCalledTimes(2);
  });
});

describe("the ad blocker of the account", () => {
  const choice = (
    revision: number,
    adBlocking: NonNullable<AppSnapshot["adBlocking"]>,
  ): AppSnapshot => ({ ...signedIn(revision), adBlocking });
  const off = { enabled: false, level: "light" as const, available: true };
  const on = { enabled: true, level: "light" as const, available: true };

  it("waits for the first account before logout or reading the already open settings", async () => {
    const popup = setup();
    void popup.subject.initializePopup();
    popup.elements.settingsButton!.click();
    popup.elements.logoutButton!.click();
    expect(popup.elements.accountSettings!.visible).toBe(false);
    expect(popup.sent()).toEqual(["get_snapshot"]);
    await answer(popup, 0, { ok: true, snapshot: signedIn(1) });
    expect(popup.elements.accountSettings!.visible).toBe(true);
    expect(popup.sent()).toEqual(["get_snapshot", "refresh_ad_blocking", "refresh_account"]);
    await answer(popup, 1, { ok: true, snapshot: choice(2, on) });
    await answer(popup, 2, { ok: true, snapshot: choice(3, on) });
    expect(shown(popup)).toEqual({ checked: true, disabled: false, busy: "false", note: null });
  });

  function shown(popup: ReturnType<typeof setup>) {
    const control = popup.elements.adBlockingEnabled!;
    const note = popup.elements.adBlockingNote!;
    return {
      checked: control.checked,
      disabled: control.disabled,
      busy: control.attributes.get("aria-busy"),
      note: note.visible ? note.textContent : null,
    };
  }
  /** The reader flips the control, as a click does. */
  function flip(popup: ReturnType<typeof setup>) {
    const control = popup.elements.adBlockingEnabled!;
    control.checked = !control.checked;
    control.dispatch("change");
  }
  async function answer(popup: ReturnType<typeof setup>, index: number, reply: unknown) {
    popup.pending[index]!.resolve(reply);
    await settle();
  }

  it("is not offered without an account", () => {
    const popup = setup();
    popup.subject.render(signedOut(1), true);
    expect(popup.elements.adBlockingRow!.visible).toBe(false);
  });

  it("cannot be changed before the choice of the account has been read", () => {
    const popup = setup();
    popup.subject.render(signedIn(1), true);
    expect(popup.elements.adBlockingRow!.visible).toBe(true);
    expect(shown(popup)).toEqual({ checked: false, disabled: true, busy: "false", note: null });
  });

  it("reads the choice when the settings open", async () => {
    const popup = setup();
    popup.subject.render(signedIn(1), true);
    popup.elements.settingsButton!.click();
    expect(popup.sent()).toEqual(["refresh_ad_blocking"]);
    expect(shown(popup)).toEqual({ checked: false, disabled: true, busy: "true", note: null });

    await answer(popup, 0, { ok: true, snapshot: choice(2, on) });
    expect(shown(popup)).toEqual({ checked: true, disabled: false, busy: "false", note: null });
  });

  it("reads the choice when settings first open during a VPN stop and keeps it usable afterwards", async () => {
    const popup = setup();
    const stopping: AppSnapshot = {
      ...signedIn(1),
      accountContext: "current-account",
      status: "disconnecting",
      protectionRequested: false,
      logoutOutcome: null,
    };
    expect(popup.subject.render(stopping, true)).toBe(true);
    popup.elements.settingsButton!.click();
    expect(popup.sent()).toEqual(["refresh_ad_blocking"]);
    await answer(popup, 0, {
      ok: true,
      snapshot: { ...stopping, snapshotVersion: version(2), adBlocking: off },
    });
    expect(popup.subject.snapshot?.adBlocking).toEqual(off);
    const stopped: AppSnapshot = {
      ...stopping,
      snapshotVersion: version(3),
      status: "disconnected",
      protected: false,
      activeLocationId: null,
      adBlocking: off,
    };
    expect(popup.subject.render(stopped)).toBe(true);
    expect(popup.elements.settingsPanel!.open).toBe(true);
    expect(shown(popup)).toEqual({ checked: false, disabled: false, busy: "false", note: null });
    flip(popup);
    expect(popup.sent()).toEqual(["refresh_ad_blocking", "set_ad_blocking"]);
    expect(popup.pending[1]!.message).toEqual({
      type: "set_ad_blocking",
      enabled: true,
      accountContext: "current-account",
    });
    await answer(popup, 1, {
      ok: true,
      snapshot: { ...stopped, snapshotVersion: version(4), adBlocking: on },
    });
    expect(shown(popup).checked).toBe(true);
  });

  it.each(["before", "during"])(
    "does not refresh the outgoing account during logout (settings opened %s logout)",
    async (when) => {
      const popup = setup();
      const view = { ...signedIn(1), accountContext: "current-account" };
      popup.subject.render(view, true);
      if (when === "before") {
        popup.elements.settingsButton!.click();
        await answer(popup, 0, {
          ok: true,
          snapshot: { ...view, snapshotVersion: version(2), adBlocking: off },
        });
      }
      const previous = popup.sent();
      expect(previous).toEqual(when === "before" ? ["refresh_ad_blocking"] : []);
      const leaving: AppSnapshot = {
        ...view,
        accountContext: "outgoing-account",
        snapshotVersion: version(3),
        status: "disconnecting",
        protectionRequested: false,
        logoutOutcome: { apiSession: "pending", proxySessions: "pending" },
      };
      expect(popup.subject.render(leaving)).toBe(true);
      expect(popup.subject.snapshot?.profile).toEqual(view.profile);
      if (when === "during") popup.elements.settingsButton!.click();
      await settle();
      expect(popup.elements.settingsPanel!.open).toBe(true);
      expect(popup.sent()).toEqual(previous);
      expect(popup.subject.render(signedOut(4))).toBe(true);
      await settle();
      expect(popup.sent()).toEqual(previous);
    },
  );

  it("shows the choice asked for while it is recorded, then what the service holds", async () => {
    const popup = setup();
    popup.subject.render(choice(1, off), true);
    flip(popup);
    expect(popup.pending[0]!.message).toEqual({ type: "set_ad_blocking", enabled: true });
    expect(shown(popup)).toEqual({ checked: true, disabled: true, busy: "true", note: null });

    // A state published meanwhile still says the earlier choice.
    popup.subject.render(choice(2, off));
    expect(shown(popup).checked).toBe(true);

    await answer(popup, 0, { ok: true, snapshot: choice(3, on) });
    expect(shown(popup)).toEqual({ checked: true, disabled: false, busy: "false", note: null });
  });

  it("returns to the recorded choice and says so when the change fails", async () => {
    const popup = setup();
    popup.subject.render(choice(1, off), true);
    flip(popup);
    await answer(popup, 0, { ok: false, commandError: "rate_limited", snapshot: choice(2, off) });
    expect(shown(popup)).toEqual({
      checked: false,
      disabled: false,
      busy: "false",
      note: "adBlockerFailed",
    });
    // The failure is that of the ad blocker: nothing is said of the connection.
    expect(popup.elements.errorBanner!.visible).toBe(false);

    flip(popup);
    await answer(popup, 1, { ok: true, snapshot: choice(3, on) });
    expect(shown(popup)).toEqual({ checked: true, disabled: false, busy: "false", note: null });
  });

  it("takes the outcome of a reply whose state was published before it", async () => {
    const popup = setup();
    popup.subject.render(choice(1, off), true);
    flip(popup);
    await answer(popup, 0, { ok: false, commandError: "rate_limited", snapshot: choice(2, off) });
    expect(shown(popup).note).toBe("adBlockerFailed");

    // The worker publishes the recorded choice, then answers with that same state.
    flip(popup);
    popup.subject.render(choice(3, on));
    await answer(popup, 1, { ok: true, snapshot: choice(3, on) });
    expect(shown(popup)).toEqual({ checked: true, disabled: false, busy: "false", note: null });

    // And the other way round: a refusal whose unchanged state was already displayed.
    flip(popup);
    popup.subject.render(choice(4, on));
    await answer(popup, 2, { ok: false, commandError: "rate_limited", snapshot: choice(4, on) });
    expect(shown(popup)).toEqual({
      checked: true,
      disabled: false,
      busy: "false",
      note: "adBlockerFailed",
    });
  });

  it("says when the choice could not be read, and leaves the control alone", async () => {
    const popup = setup();
    popup.subject.render(signedIn(1), true);
    popup.elements.settingsButton!.click();
    await answer(popup, 0, { ok: false, commandError: "network_error", snapshot: signedIn(2) });
    expect(shown(popup)).toEqual({
      checked: false,
      disabled: true,
      busy: "false",
      note: "adBlockerFailed",
    });

    // Opening the settings again reads it again.
    popup.elements.settingsButton!.click();
    await answer(popup, 1, { ok: true, snapshot: choice(3, on) });
    expect(shown(popup)).toEqual({ checked: true, disabled: false, busy: "false", note: null });
  });

  it("says when the service has turned the blocker off, the choice staying changeable", () => {
    const popup = setup();
    popup.subject.render(choice(1, { ...on, available: false }), true);
    expect(shown(popup)).toEqual({
      checked: true,
      disabled: false,
      busy: "false",
      note: "adBlockerPaused",
    });
  });

  it("asks the service what it holds when the worker abandoned a change", async () => {
    const popup = setup();
    popup.subject.render(choice(1, off), true);
    flip(popup);
    await answer(popup, 0, { ok: false, superseded: true, snapshot: choice(2, off) });
    expect(popup.sent()).toEqual(["set_ad_blocking", "refresh_ad_blocking"]);
    // Abandoned is not failed: the reading which follows says what was recorded.
    expect(shown(popup).note).toBeNull();
    await answer(popup, 1, { ok: true, snapshot: choice(3, on) });
    expect(shown(popup)).toEqual({ checked: true, disabled: false, busy: "false", note: null });
  });

  it("asks once while a request is on its way", () => {
    const popup = setup();
    popup.subject.render(choice(1, off), true);
    popup.elements.settingsButton!.click();
    popup.elements.settingsButton!.click();
    // A change which reached the page all the same is not sent, and is not shown.
    flip(popup);
    expect(popup.sent()).toEqual(["refresh_ad_blocking"]);
    expect(shown(popup).checked).toBe(false);
  });

  it("forgets the request and the failure of a previous account", async () => {
    const popup = setup();
    popup.subject.render(choice(1, off), true);
    flip(popup);
    await answer(popup, 0, { ok: false, commandError: "network_error", snapshot: choice(2, off) });
    expect(shown(popup).note).toBe("adBlockerFailed");
    flip(popup);
    expect(shown(popup).busy).toBe("true");

    const other = signedIn(3);
    popup.subject.render({ ...other, profile: { ...other.profile!, userId: "other" } }, true);
    expect(shown(popup)).toEqual({ checked: false, disabled: true, busy: "false", note: null });
    // The reply owed to the previous account changes nothing for this one.
    await answer(popup, 1, { ok: true, snapshot: choice(4, on) });
    expect(shown(popup).checked).toBe(false);
  });

  describe("its level", () => {
    const hard = { ...on, level: "hard" as const };
    const medium = { ...on, level: "medium" as const };
    const OPTIONS = {
      light: "adBlockingLightOption",
      medium: "adBlockingMediumOption",
      hard: "adBlockingHardOption",
    } as const;
    type Level = keyof typeof OPTIONS;
    const levels = Object.keys(OPTIONS) as Level[];

    /** The reader chooses an option, as a click or an arrow key does. */
    function pick(popup: ReturnType<typeof setup>, level: Level) {
      for (const each of levels) popup.elements[OPTIONS[each]]!.checked = each === level;
      popup.elements[OPTIONS[level]]!.dispatch("change");
    }
    function offered(popup: ReturnType<typeof setup>) {
      const note = popup.elements.adBlockingLevelNote!;
      return {
        row: popup.elements.adBlockingLevelRow!.visible,
        value: popup.elements.adBlockingLevelValue!.textContent,
        chosen: levels.filter((each) => popup.elements[OPTIONS[each]]!.checked),
        disabled: levels.some((each) => popup.elements[OPTIONS[each]]!.disabled),
        note: note.visible ? note.textContent : null,
      };
    }
    function openLevels(popup: ReturnType<typeof setup>) {
      popup.elements.settingsPanel!.open = true;
      popup.elements.adBlockingLevelButton!.click();
    }
    function closeLevels(popup: ReturnType<typeof setup>) {
      popup.elements.adBlockingLevelDialog!.open = false;
      popup.elements.adBlockingLevelDialog!.dispatch("close");
    }

    it("is offered while the blocker is on, and only then", () => {
      const popup = setup();
      popup.subject.render(signedOut(1), true);
      expect(offered(popup).row).toBe(false);
      popup.subject.render(signedIn(2), true);
      expect(offered(popup)).toMatchObject({ row: false, chosen: [], disabled: true });
      popup.subject.render(choice(3, { ...hard, enabled: false }));
      expect(offered(popup).row).toBe(false);
      popup.subject.render(choice(4, hard));
      expect(offered(popup)).toEqual({
        row: true,
        value: "adBlockerHard",
        chosen: ["hard"],
        disabled: false,
        note: null,
      });
      // A worker of an earlier version knows the switch alone.
      popup.subject.render(choice(5, { ...on, level: null }));
      expect(offered(popup)).toMatchObject({ row: false, disabled: true });
      expect(shown(popup)).toMatchObject({ checked: true, disabled: false });
    });

    it("appears as soon as the blocker is turned on, and leaves with it", async () => {
      const popup = setup();
      popup.subject.render(choice(1, off), true);
      flip(popup);
      expect(offered(popup)).toMatchObject({ row: true, value: "adBlockerLight" });
      await answer(popup, 0, {
        ok: false,
        commandError: "network_error",
        snapshot: choice(2, off),
      });
      expect(offered(popup).row).toBe(false);
    });

    it("opens on the level in use and returns to its row in the settings", () => {
      const popup = setup();
      popup.subject.render(choice(1, medium), true);
      openLevels(popup);
      expect(popup.elements.settingsPanel!.open).toBe(false);
      expect(popup.elements.adBlockingLevelDialog!.open).toBe(true);
      expect(popup.elements.adBlockingMediumOption!.focus).toHaveBeenCalledOnce();
      popup.elements.closeAdBlockingLevelButton!.click();
      expect(popup.elements.adBlockingLevelDialog!.open).toBe(false);
      closeLevels(popup);
      expect(popup.elements.settingsPanel!.open).toBe(true);
      expect(popup.elements.adBlockingLevelButton!.focus).toHaveBeenCalledOnce();
      // Nothing failed: what the settings read when they opened still holds.
      expect(popup.sent()).toEqual([]);
    });

    it("shows the level asked for while it is recorded, then what the service holds", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      openLevels(popup);
      pick(popup, "hard");
      expect(popup.pending[0]!.message).toEqual({ type: "set_ad_blocking_level", level: "hard" });
      popup.subject.render(choice(2, on));
      // The options stay usable: a disabled one would lose the focus of the keyboard.
      expect(offered(popup)).toMatchObject({ chosen: ["hard"], disabled: false });
      await answer(popup, 0, { ok: true, snapshot: choice(3, hard) });
      expect(offered(popup)).toMatchObject({
        value: "adBlockerHard",
        chosen: ["hard"],
        note: null,
      });
      expect(popup.elements.adBlockingLevelDialog!.open).toBe(true);
      expect(popup.sent()).toEqual(["set_ad_blocking_level"]);
    });

    it("sends every level at once, as the popup may close, and shows the last one", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      popup.elements.settingsButton!.click();
      pick(popup, "medium");
      pick(popup, "hard");
      expect(popup.pending.map((each) => each.message)).toEqual([
        { type: "refresh_ad_blocking" },
        { type: "set_ad_blocking_level", level: "medium" },
        { type: "set_ad_blocking_level", level: "hard" },
      ]);
      // Neither the earlier replies nor their failures take the place of the last choice.
      await answer(popup, 0, { ok: false, commandError: "network_error", snapshot: choice(2, on) });
      expect(offered(popup)).toMatchObject({
        chosen: ["hard"],
        value: "adBlockerHard",
        note: null,
      });
      await answer(popup, 1, { ok: false, superseded: true, snapshot: choice(3, on) });
      expect(offered(popup)).toMatchObject({ chosen: ["hard"], note: null });
      expect(shown(popup).busy).toBe("true");
      await answer(popup, 2, { ok: true, snapshot: choice(4, hard) });
      expect(offered(popup)).toMatchObject({ chosen: ["hard"], note: null });
      expect(shown(popup)).toMatchObject({ busy: "false", disabled: false });
      expect(popup.sent()).toHaveLength(3);
    });

    it("cannot be opened while the switch is on its way", async () => {
      const popup = setup();
      popup.subject.render(choice(1, off), true);
      flip(popup);
      expect(popup.elements.adBlockingLevelButton!.disabled).toBe(true);
      await answer(popup, 0, { ok: true, snapshot: choice(2, on) });
      expect(popup.elements.adBlockingLevelButton!.disabled).toBe(false);
    });

    it("ends on a level whose reply was lost but whose state was published", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      pick(popup, "hard");
      popup.subject.render(choice(2, hard), true);
      popup.pending[0]!.reject(new Error("worker_unreachable"));
      await settle();
      expect(offered(popup)).toMatchObject({ chosen: ["hard"], disabled: false, note: null });
    });

    it("cannot be used while the worker does not answer, and the dialog says why", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      openLevels(popup);
      popup.elements.logoutButton!.click();
      popup.pending[0]!.reject(new Error("worker_unreachable"));
      await settle();
      expect(popup.elements.adBlockingLevelButton!.disabled).toBe(true);
      expect(offered(popup)).toMatchObject({
        chosen: ["light"],
        disabled: true,
        note: "extensionCommunicationError",
      });
      popup.subject.render(choice(2, on), true);
      expect(offered(popup)).toMatchObject({ disabled: false, note: null });
    });

    it("returns to the recorded level and says so in the dialog when the change fails", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      openLevels(popup);
      pick(popup, "hard");
      await answer(popup, 0, { ok: false, commandError: "rate_limited", snapshot: choice(2, on) });
      expect(offered(popup)).toEqual({
        row: true,
        value: "adBlockerLight",
        chosen: ["light"],
        disabled: false,
        note: "adBlockerFailed",
      });
      expect(popup.elements.errorBanner!.visible).toBe(false);
      // The note says that the settings, opened again, try again.
      closeLevels(popup);
      expect(popup.sent()).toEqual(["set_ad_blocking_level", "refresh_ad_blocking"]);
      await answer(popup, 1, { ok: true, snapshot: choice(3, on) });
      expect(offered(popup).note).toBeNull();
    });

    it("says in the dialog that the service has turned the blocker off for everyone", async () => {
      const popup = setup();
      popup.subject.render(choice(1, { ...on, available: false }), true);
      expect(offered(popup)).toMatchObject({ row: true, disabled: false, note: "adBlockerPaused" });
      pick(popup, "hard");
      await answer(popup, 0, { ok: true, snapshot: choice(2, { ...hard, available: false }) });
      expect(offered(popup)).toMatchObject({ chosen: ["hard"], note: "adBlockerPaused" });
    });

    it("asks the service what it holds when the worker abandoned a change", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      pick(popup, "hard");
      await answer(popup, 0, { ok: false, superseded: true, snapshot: choice(2, on) });
      expect(popup.sent()).toEqual(["set_ad_blocking_level", "refresh_ad_blocking"]);
      expect(offered(popup).note).toBeNull();
      await answer(popup, 1, { ok: true, snapshot: choice(3, on) });
      // The change did not happen: the dialog which asked for it says so.
      expect(offered(popup)).toMatchObject({ chosen: ["light"], note: "commandInterrupted" });
    });

    it("says nothing of an abandoned change which the service recorded all the same", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      pick(popup, "hard");
      await answer(popup, 0, { ok: false, superseded: true, snapshot: choice(2, on) });
      await answer(popup, 1, { ok: true, snapshot: choice(3, hard) });
      expect(offered(popup)).toMatchObject({ chosen: ["hard"], note: null });
    });

    it("closes when another device turned the blocker off, and returns to its switch", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      openLevels(popup);
      popup.subject.render(choice(2, off));
      expect(popup.elements.adBlockingLevelDialog!.open).toBe(false);
      closeLevels(popup);
      expect(popup.elements.settingsPanel!.open).toBe(true);
      expect(popup.elements.adBlockingEnabled!.focus).toHaveBeenCalledOnce();
      await settle();
    });

    it("stays open while a new worker reads the choice again", async () => {
      const popup = setup();
      popup.subject.render({ ...choice(1, hard), accountContext: "first-view" }, true);
      openLevels(popup);
      const restarted = {
        ...signedIn(1),
        accountContext: "second-view",
        snapshotVersion: { workerId: "worker-b", revision: 1 },
      };
      popup.subject.render(restarted, true);
      expect(popup.elements.adBlockingLevelDialog!.open).toBe(true);
      expect(offered(popup)).toMatchObject({ chosen: [], disabled: true });
      expect(popup.sent()).toEqual(["refresh_ad_blocking"]);
      await answer(popup, 0, {
        ok: true,
        snapshot: {
          ...restarted,
          snapshotVersion: { workerId: "worker-b", revision: 2 },
          adBlocking: hard,
        },
      });
      expect(offered(popup)).toMatchObject({ chosen: ["hard"], disabled: false });
    });

    it("shows another account its own level, and never sends it the choice of the first", async () => {
      const popup = setup();
      popup.subject.render({ ...choice(1, on), accountContext: "first-view" }, true);
      openLevels(popup);
      pick(popup, "hard");
      const other = (revision: number, adBlocking?: typeof on) => ({
        ...signedIn(revision),
        accountContext: "second-view",
        profile: { ...signedIn(1).profile!, userId: "other" },
        ...(adBlocking ? { adBlocking } : {}),
      });
      popup.subject.render(other(2), true);
      expect(offered(popup)).toMatchObject({ chosen: [], disabled: true });
      expect(popup.sent()).toEqual(["set_ad_blocking_level", "refresh_ad_blocking"]);
      await answer(popup, 0, { ok: false, superseded: true, snapshot: other(3) });
      await answer(popup, 1, { ok: true, snapshot: other(4, on) });
      expect(offered(popup).chosen).toEqual(["light"]);
      expect(popup.sent()).toEqual(["set_ad_blocking_level", "refresh_ad_blocking"]);
    });

    it("does not reopen the settings when the account has left", async () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      openLevels(popup);
      popup.subject.render(signedOut(2), true);
      expect(popup.elements.adBlockingLevelDialog!.open).toBe(false);
      closeLevels(popup);
      expect(popup.elements.settingsPanel!.open).toBe(false);
      await settle();
    });

    it("ignores the second click of a double-click on its row", () => {
      const popup = setup();
      popup.subject.render(choice(1, on), true);
      const prevented = (detail: number) => {
        const preventDefault = vi.fn();
        popup.elements.adBlockingLevelOptions!.dispatch("click", detail, preventDefault);
        return preventDefault.mock.calls.length > 0;
      };
      expect(prevented(2)).toBe(true);
      expect(prevented(1)).toBe(false);
      // The keyboard, and the click which a label passes on to its option.
      expect(prevented(0)).toBe(false);
    });
  });
});

async function logoutBeforeWorkerChange() {
  const { subject, elements, pending, sent } = setup();
  const previous = {
    ...signedIn(1),
    accountContext: "worker-a:1",
    adBlocking: { enabled: false, level: "light" as const, available: true },
  };
  const next = (revision: number, workerId = "worker-b") => ({
    ...previous,
    accountContext: `${workerId}:1`,
    snapshotVersion: { workerId, revision },
  });
  subject.render(previous, true);
  elements.settingsButton!.click();
  pending[0]!.resolve({ ok: true, snapshot: { ...previous, snapshotVersion: version(2) } });
  await settle();
  elements.logoutButton!.click();
  expect(pending[1]!.message).toEqual({ type: "logout", accountContext: "worker-a:1" });
  return { subject, elements, pending, sent, previous, next };
}

it("OK PU2 Le refus de fermeture reste visible dans les deux ordres de publication", async () => {
  for (const publicationFirst of [false, true]) {
    const { subject, elements, pending, sent, previous, next } = await logoutBeforeWorkerChange();
    if (publicationFirst) subject.render(next(1), true);
    pending[1]!.resolve({ ok: false, superseded: true, snapshot: next(2) });
    await settle();
    // The click is sent once more to the new worker, whose view shows the same account.
    expect(sent()).toEqual(["refresh_ad_blocking", "logout", "refresh_ad_blocking", "logout"]);
    expect(pending[3]!.message).toEqual({ type: "logout", accountContext: "worker-b:1" });
    pending[3]!.resolve({ ok: false, superseded: true, snapshot: next(1, "worker-c") });
    await settle();
    expect(sent().filter((type) => type === "logout")).toHaveLength(2);
    pending.at(-1)!.resolve({ ok: true, snapshot: next(2, "worker-c") });
    await settle();
    expect(subject.snapshot!.profile).toEqual(previous.profile);
    expect(elements.settingsPanel!.open).toBe(true);
    expect(elements.logoutButton!.disabled).toBe(false);
    expect(elements.settingsError!.visible).toBe(true);
    expect(elements.settingsError!.textContent.trim()).not.toBe("");
  }
});

it.each(["un autre compte", "un second clic traité"])(
  "PU2 Le refus du premier clic ne déborde pas sur %s",
  async (kind) => {
    const { subject, elements, pending, previous, next } = await logoutBeforeWorkerChange();
    const otherAccount = kind === "un autre compte";
    const current = otherAccount
      ? { ...next(2), profile: { ...previous.profile!, userId: "different" } }
      : next(2);
    expect(subject.render(current, true)).toBe(true);
    if (!otherAccount) {
      elements.logoutButton!.click();
      const last = pending.at(-1)!;
      expect(last.message).toEqual({ type: "logout", accountContext: "worker-b:1" });
      last.resolve({
        ok: true,
        snapshot: {
          ...signedOut(3),
          accountContext: "worker-b:2",
          snapshotVersion: { workerId: "worker-b", revision: 3 },
        },
      });
      await settle();
    }
    pending[1]!.resolve({ ok: false, superseded: true, snapshot: next(1) });
    await settle();
    expect(elements.settingsError!.visible).toBe(false);
    expect(subject.snapshot!.profile?.userId ?? null).toBe(otherAccount ? "different" : null);
    // The automatic settings read was still in flight when the earlier logout was refused.
    expect(pending[2]!.message.type).toBe("refresh_ad_blocking");
    pending[2]!.resolve({ ok: true, snapshot: current });
    await settle();
    expect(elements.settingsError!.visible).toBe(false);
    expect(subject.snapshot!.profile?.userId ?? null).toBe(otherAccount ? "different" : null);
  },
);

it.each(["refresh_account", "refresh_ad_blocking", "update_site_exclusions"])(
  "OK PU3 Après douze états confirmés, la réponse manquante de %s ne verrouille plus le contrôle",
  async (type) => {
    const { subject, elements, pending, sent } = openAuditPopup();
    const view = (revision: number) => ({
      ...signedIn(revision),
      accountContext: "worker-a:1",
      adBlocking: { enabled: false, level: "light" as const, available: true },
    });
    subject.render(view(1), true);
    vi.useFakeTimers();
    try {
      let control: FakeElement;
      if (type === "refresh_account") {
        elements.refreshSubscriptionButton!.click();
        control = elements.refreshSubscriptionButton!;
      } else {
        elements.settingsButton!.click();
        control = elements.adBlockingEnabled!;
        if (type === "update_site_exclusions") {
          pending[0]!.resolve({ ok: true, snapshot: view(2) });
          await vi.advanceTimersByTimeAsync(0);
          elements.manageExclusionsButton!.click();
          elements.exclusionInput!.value = "example.org";
          elements.exclusionInput!.dispatch("input");
          expect(elements.addExclusionButton!.disabled).toBe(false);
          elements.exclusionForm!.dispatch("submit");
          control = elements.exclusionInput!;
        }
      }
      expect(sent().at(-1)).toBe(type);
      const msg = pending.at(-1)!;
      expect(control.disabled).toBe(true);
      const answered = new Set<(typeof pending)[number]>();
      for (let i = 3; i < 15; i++) {
        await vi.advanceTimersByTimeAsync(5000);
        // Une relecture volontaire de l'état est autorisée et reçoit la vue courante.
        for (const q of pending) {
          if (q.message.type !== "get_snapshot" || answered.has(q)) continue;
          answered.add(q);
          q.resolve({ ok: true, snapshot: view(i) });
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(subject.render(view(i), true)).toBe(true);
      }
      if (type === "update_site_exclusions")
        expect(sent().filter((t) => t === type)).toHaveLength(1);
      const retryAvailable =
        type === "update_site_exclusions" &&
        elements.exclusionsError!.visible &&
        !elements.retryExclusionsButton!.disabled;
      expect(!control.disabled || retryAvailable, "Le contrôle doit permettre une reprise").toBe(
        true,
      );
      msg.resolve({ ok: false, commandError: "network_error", snapshot: view(15) });
      await vi.advanceTimersByTimeAsync(0);
      expect(control.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  },
);

describe("PU3 Actualisation du compte sans réponse", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const view = (revision: number): AppSnapshot => ({
    ...signedIn(revision),
    accountContext: "worker-a:1",
  });

  async function refreshUntilStateRead(snapshot: AppSnapshot) {
    const p = openAuditPopup();
    const button = p.elements.refreshSubscriptionButton!;
    expect(p.subject.render(view(1), true)).toBe(true);
    button.click();
    expect(button.disabled).toBe(true);
    expect(button.attributes.get("aria-busy")).toBe("true");
    await vi.advanceTimersByTimeAsync(44_999);
    expect(p.sent()).toEqual(["refresh_account"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.sent()).toEqual(["refresh_account", "get_snapshot"]);
    p.pending[1]!.resolve({ ok: true, snapshot });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.subject.communicationFailed).toBe(false);
    expect(p.subject.snapshot?.snapshotVersion).toEqual(version(2));
    return { ...p, button };
  }

  it.each(["connecting", "refreshing"] as const)(
    "attend la fin de l’état %s après la relecture, sans annoncer de panne",
    async (status) => {
      const { subject, button, elements, sent } = await refreshUntilStateRead({
        ...view(2),
        status,
        protected: status === "refreshing",
      });
      expect(subject.snapshot?.status).toBe(status);
      expect(button.disabled).toBe(true);
      expect(elements.errorBanner!.visible).toBe(false);
      button.click();
      expect(sent()).toEqual(["refresh_account", "get_snapshot"]);
      expect(subject.render(view(3), true)).toBe(true);
      expect(button.disabled).toBe(false);
      expect(button.attributes.get("aria-busy")).toBe("false");
      expect(elements.errorBanner!.visible).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("ignore la réponse tardive de la première demande pendant la suivante", async () => {
    const { subject, button, elements, pending, sent } = await refreshUntilStateRead(view(2));
    expect(button.disabled).toBe(false);
    button.click();
    expect(sent()).toEqual(["refresh_account", "get_snapshot", "refresh_account"]);
    expect(button.attributes.get("aria-busy")).toBe("true");
    // A newer revision rules out the snapshot order alone hiding a stale command response.
    pending[0]!.resolve({
      ok: false,
      commandError: "network_error",
      snapshot: { ...view(4), error: "network_error" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(subject.snapshot?.snapshotVersion).toEqual(version(2));
    expect(subject.communicationFailed).toBe(false);
    expect(elements.errorBanner!.visible).toBe(false);
    expect(button.disabled).toBe(true);
    expect(button.attributes.get("aria-busy")).toBe("true");
    pending[2]!.resolve({ ok: true, snapshot: view(3) });
    await vi.advanceTimersByTimeAsync(0);
    expect(subject.snapshot?.snapshotVersion).toEqual(version(3));
    expect(button.disabled).toBe(false);
    expect(button.attributes.get("aria-busy")).toBe("false");
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("OK AC2 Gérer les appareils indique son indisponibilité puis ouvre la liste après reprise", async () => {
  const { subject, elements, pending, sent } = setup();
  expect(subject.render(signedIn(1), true)).toBe(true);
  elements.settingsButton!.click();
  expect(elements.settingsPanel!.open).toBe(true);
  expect(sent()).toEqual(["refresh_ad_blocking"]);
  const bouton = elements.manageDevicesButton!;
  expect(bouton.visible).toBe(true);
  expect(bouton.disabled).toBe(false);
  pending[0]!.reject(new Error("worker unavailable"));
  await settle();
  expect(subject.communicationFailed).toBe(true);
  expect(elements.settingsError!.visible).toBe(true);
  expect(elements.accountSettings!.visible).toBe(true);
  expect(elements.logoutButton!.disabled).toBe(true);
  const indisponible =
    bouton.disabled ||
    bouton.hidden ||
    !bouton.visible ||
    bouton.attributes.get("aria-disabled") === "true";
  bouton.click();
  expect(elements.settingsPanel!.open).toBe(true);
  expect(elements.devicesDialog!.open).toBe(false);
  expect(sent()).toEqual(["refresh_ad_blocking"]);
  expect(subject.refreshDevices).not.toHaveBeenCalled();
  // La même fenêtre et le même compte reprennent, sans recréer les réglages.
  expect(subject.render(signedIn(2), true)).toBe(true);
  expect(subject.communicationFailed).toBe(false);
  expect(bouton.visible).toBe(true);
  expect(bouton.hidden || bouton.disabled).toBe(false);
  expect(bouton.attributes.get("aria-disabled")).not.toBe("true");
  bouton.click();
  expect(elements.settingsPanel!.open).toBe(false);
  expect(elements.devicesDialog!.open).toBe(true);
  expect(subject.refreshDevices).toHaveBeenCalledOnce();
  expect(
    indisponible,
    "Pendant la panne, la commande sans effet doit être signalée comme indisponible",
  ).toBe(true);
});

it.each(["ready", "checking"])(
  "OK IP4 le popup signale la mesure indisponible après les refus du canal (%s) et se rétablit",
  async (status) => {
    vi.useFakeTimers();
    try {
      const p = openNetworkPopup();
      p.page.visibilityState = "visible";
      p.subject.diagnostics = { available: true };
      const line = p.elements.publicIp!;
      line.replaceChildren.mockImplementation((...parts) => {
        line.textContent = parts.map((x) => (typeof x === "string" ? x : x.textContent)).join("");
      });
      const checkedAt = Date.now();
      expect(
        p.subject.render(
          {
            ...signedIn(1),
            network: {
              status,
              mode: "vpn",
              locationId: "fr",
              ip: "8.8.4.4",
              checkedAt: status === "ready" ? checkedAt : null,
              latencyMs: status === "ready" ? 11 : null,
            },
          },
          true,
        ),
      ).toBe(true);
      expect(line.textContent).toBe("vpnIp · 8.8.4.4");
      for (let i = 0; i <= 12; i++) {
        if (i) {
          await vi.advanceTimersByTimeAsync(5000);
          p.subject.pollVisiblePopup();
        }
        expect(p.pending[i]!.message.type).toBe("refresh_network");
        p.pending[i]!.reject(new Error("worker_unavailable"));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(Date.now() - checkedAt).toBe(60_000);
      expect(p.pending).toHaveLength(13);
      expect(p.subject.communicationFailed).toBe(false);
      expect(p.elements.protectButton!.disabled).toBe(false);
      const expiredLine = { text: line.textContent, busy: line.attributes.get("aria-busy") };
      // Le retour du worker et une réponse valide débloquent l'affichage.
      await vi.advanceTimersByTimeAsync(5000);
      p.subject.pollVisiblePopup();
      p.pending[13]!.resolve({
        ok: true,
        snapshot: {
          ...signedIn(2),
          network: {
            status: "ready",
            mode: "vpn",
            locationId: "fr",
            ip: "8.8.8.8",
            checkedAt: Date.now(),
            latencyMs: 12,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(line.textContent).toBe("vpnIp · 8.8.8.8");
      expect(line.attributes.get("aria-busy")).toBe("false");
      expect(p.subject.communicationFailed).toBe(false);
      expect(p.elements.protectButton!.disabled).toBe(false);
      expect(
        expiredLine,
        "L’indisponibilité doit rester propre à la ligne IP avant la reprise",
      ).toEqual({ text: "vpnIp · ipUnavailable", busy: "false" });
    } finally {
      vi.useRealTimers();
    }
  },
);

describe("Reprise d’une lecture du compte au repos", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    ["getProfile", "refreshAccount"],
    ["getDevices", "refreshDevices"],
  ] as const)(
    "OK PF1 après un échec puis un succès de %s, la carte retrouve le statut déconnecté",
    async (fetch, action) => {
      const { createHarness, authenticatedState } = await import("./helpers");
      const { NetworkError } = await import("../../src/core/api/client");
      const h = createHarness({ persisted: authenticatedState() });
      await h.controller.initialize();
      await settle();
      const p = setup();
      const show = () => {
        const snapshot = h.controller.getSnapshot();
        expect(p.subject.render(snapshot, true)).toBe(true);
        return snapshot;
      };
      const card = (snapshot: AppSnapshot) => ({
        status: snapshot.status,
        label: p.elements.statusLabel!.textContent,
        style: p.elements.statusOrb!.className,
        visible: p.elements.statusCard!.visible,
      });
      const initial = card(show());
      expect(initial).toMatchObject({
        status: "disconnected",
        label: "statusDisconnected",
        visible: true,
      });
      const read = vi.spyOn(h.api, fetch).mockRejectedValueOnce(new NetworkError("network"));
      expect(await h.controller[action]()).toMatchObject({
        ok: false,
        commandError: "network_error",
      });
      expect(show()).toMatchObject({ protected: false, protectionRequested: false });
      expect(p.elements.errorBanner!.visible).toBe(true);
      expect(await h.controller[action]()).toEqual({ ok: true });
      const after = show();
      expect(read).toHaveBeenCalledTimes(2);
      expect(after).toMatchObject({
        error: null,
        protected: false,
        protectionRequested: false,
        trafficBlocked: false,
        nextRetryAt: null,
        profile: h.api.profile,
      });
      expect(p.elements.errorBanner!.visible).toBe(false);
      expect(h.api.proofs).toHaveLength(0);
      expect(h.proxy.active).toBeNull();
      expect(card(after)).toEqual(initial);
    },
  );
});

function trRead(lang: Language): Catalog {
  return JSON.parse(
    readFileSync("assets/_locales/" + localeDirectory(lang) + "/messages.json", "utf8"),
  ) as Catalog;
}

it.each(["ru", "fil"] as const)(
  "OK TR6 L’aide de reprise en %s reste cohérente avec le bouton traduit",
  async (locale) => {
    const message = await new Translator(async (lang) => trRead(lang)).forLanguage(locale);
    const p = setup();
    Object.assign(p.subject, { locale, loadedLocale: locale, message });
    const html = readFileSync("src/ui/popup/popup.html", "utf8");
    const key = /id="recoveryDisconnectButton"[^>]+data-i18n="([^"]+)"/.exec(html)?.[1];
    assert.isDefined(key);
    p.elements.recoveryDisconnectButton!.textContent = message(key);
    const snapshot = {
      ...signedIn(1),
      status: "blocked",
      trafficBlocked: true,
      blockingScope: "all",
      error: "network_error",
      effectiveLanguage: locale,
      languagePreference: locale,
      protected: false,
      activeLocationId: null,
      protectionRequested: true,
    };
    expect(p.subject.render(snapshot, true)).toBe(true);
    expect(p.elements.recoveryPanel!.visible).toBe(true);
    expect(p.elements.recoveryHelp!.visible).toBe(true);
    expect(p.elements.recoveryDisconnectButton!.visible).toBe(true);
    const button = p.elements.recoveryDisconnectButton!.textContent.trim();
    const help = p.elements.recoveryHelp!.textContent.trim();
    expect(p.elements.recoveryDisconnectButton!.disabled).toBe(false);
    expect(button).toBe(trRead(locale).disconnect!.message.trim());
    expect(button.length).toBeGreaterThan(0);
    expect(button).not.toBe(trRead("en").disconnect!.message);
    expect(help.length).toBeGreaterThan(0);
    expect(help).not.toBe("recoveryHelp");
    expect(help).not.toMatch(/\$[1-9]/);
    // Une paraphrase idiomatique peut éviter de citer le bouton. Relire le sens dans les deux langues.
    expect(help, "Ne pas renvoyer à une commande anglaise absente du panneau").not.toMatch(
      /\bDisconnect\b/i,
    );
  },
);

async function openLanguageSettings(translator: Translator, initial: AppSnapshot) {
  const p = setup();
  Object.assign(p.subject, {
    translator,
    translate: await translator.forLanguage("en"),
    message: (key: string, values?: string[]) => p.subject.translate(key, values),
    localizeDocument: vi.fn(),
  });
  expect(p.subject.render(initial, true)).toBe(true);
  p.elements.settingsButton!.click();
  return p;
}

it.each(["catalogue local", "réponse perdue"])(
  "OK TR1 Un choix confirmé ne déclenche pas d’alerte de sauvegarde malgré une panne de %s",
  async (failure) => {
    let saved: LanguagePreference = "en";
    const freshWorker = () =>
      new LanguageController(
        {
          read: async () => saved,
          write: async (value) => {
            saved = value;
          },
        },
        () => "en",
        new Translator(async (lang) => trRead(lang)),
      );
    const worker = freshWorker();
    await worker.initialize();
    let available = failure !== "catalogue local";
    const translator = new Translator(async (lang) => {
      if (lang === "fr" && !available) throw new Error("local_catalog_unavailable");
      return trRead(lang);
    });
    const p = await openLanguageSettings(translator, { ...signedOut(1), ...worker.getState() });
    p.elements.languageSelect!.value = "fr";
    p.elements.languageSelect!.dispatch("change");
    const request = p.pending[0]!.message;
    expect(request).toEqual({ type: "set_language_preference", preference: "fr" });
    assert(request.type === "set_language_preference");
    await worker.setPreference(request.preference);
    const restarted = freshWorker();
    await restarted.initialize();
    expect(restarted.getState()).toEqual({ languagePreference: "fr", effectiveLanguage: "fr" });
    const snapshot = { ...signedOut(2), ...worker.getState() };
    if (available) {
      p.subject.render(snapshot, true);
      await settle();
      p.pending[0]!.reject(new Error("reply_lost"));
    } else p.pending[0]!.resolve({ ok: true, snapshot });
    await settle();
    const display = available ? "fr" : "en";
    expect(p.subject.communicationFailed).toBe(false);
    expect(p.subject.loadedLocale).toBe(display);
    expect(p.subject.snapshot!.languagePreference).toBe("fr");
    expect(p.elements.languageSelect!.value).toBe("fr");
    const notice = () =>
      p.elements.languageError!.visible ? p.elements.languageError!.textContent.trim() : "";
    const first = notice();
    const localFailure = !available;
    if (localFailure) {
      expect(first.length, "Signaler le catalogue indisponible").toBeGreaterThan(0);
      expect(first).toBe(trRead("en").languageLoadError!.message);
    }
    available = true;
    expect(p.subject.render({ ...signedOut(3), ...restarted.getState() }, true)).toBe(true);
    await settle();
    expect(p.subject.loadedLocale).toBe("fr");
    expect(p.elements.languageSelect!.value).toBe("fr");
    const after = notice();
    // Témoin négatif. Un refus explicite doit toujours rétablir le réglage et afficher une erreur.
    p.elements.languageSelect!.value = "de";
    p.elements.languageSelect!.dispatch("change");
    const rejected = p.pending.at(-1)!;
    expect(rejected.message).toEqual({ type: "set_language_preference", preference: "de" });
    rejected.resolve({
      ok: false,
      commandError: "storage_unavailable",
      snapshot: { ...signedOut(4), ...restarted.getState() },
    });
    await settle();
    expect(p.elements.languageSelect!.value).toBe("fr");
    expect(p.subject.loadedLocale).toBe("fr");
    expect(notice().length).toBeGreaterThan(0);
    expect(notice()).toBe(trRead("fr").languageSaveError!.message);
    const oldMessage = /your previous choice is kept|votre choix précédent est conservé/iu;
    // Le rendu français déjà confirmé doit se suffire à lui-même, même sans réponse directe.
    expect({
      refusAnnonce: oldMessage.test(first) || first === trRead(display).languageSaveError!.message,
      alerteMalgreTraduction: !localFailure && first.length > 0,
      apresReprise: after,
    }).toEqual({ refusAnnonce: false, alerteMalgreTraduction: false, apresReprise: "" });
  },
);

it.each(["en avance", "à la relecture", "plus tard"])(
  "TR1 Le changement de langue confirmé %s ne laisse aucune alerte après expiration du délai de réponse",
  async (when) => {
    const view = (revision: number, language: Language): AppSnapshot => ({
      ...signedOut(revision),
      languagePreference: language,
      effectiveLanguage: language,
    });
    const translator = new Translator(async (lang) => trRead(lang));
    const p = await openLanguageSettings(translator, view(1, "en"));
    vi.useFakeTimers();
    try {
      p.elements.languageSelect!.value = "fr";
      p.elements.languageSelect!.dispatch("change");
      expect(p.sent()).toEqual(["set_language_preference"]);
      if (when === "en avance") expect(p.subject.render(view(2, "fr"), true)).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(p.sent()).toEqual(["set_language_preference", "get_snapshot"]);
      p.pending[1]!.resolve({ ok: true, snapshot: view(3, when === "plus tard" ? "en" : "fr") });
      await vi.advanceTimersByTimeAsync(0);
      if (when === "plus tard") {
        expect(p.elements.languageError!.visible).toBe(true);
        expect(p.subject.render(view(4, "fr"), true)).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(p.subject.loadedLocale).toBe("fr");
      expect(p.elements.languageSelect!.value).toBe("fr");
      expect(p.subject.communicationFailed).toBe(false);
      expect(p.elements.languageError!.visible).toBe(false);
      expect(p.elements.settingsError!.textContent).toBe("");
      expect(p.elements.loginErrorMessage!.textContent).toBe("");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  ["ja", /秒\s*以内/u],
  ["ko", /초\s*안에/u],
  ["zh-CN", /秒\s*内/u],
  ["zh-TW", /秒\s*內/u],
  ["th", /ภายใน\s*[0-9๐-๙]+\s*วินาที/u],
  ["tr", /saniye\s+içinde/iu],
] as const)(
  "OK TR3 Le décompte en %s indique le temps restant avant la prochaine demande",
  checkVerificationCountdown,
);

it.each([
  ["fil", /sa loob ng/iu],
  ["fa", /در\s+\p{Nd}+\s+ثانیه/u],
  ["hi", /सेकंड में/u],
  ["gu", /સેકન્ડમાં/u],
  ["id", /\bdalam\b/iu],
  ["ms", /\bdalam\b/iu],
  ["ur", /سیکنڈ میں/u],
  ["km", /ក្នុងរយៈពេល/u],
] as const)(
  "Le décompte en %s impose d’attendre la fin du délai avant le renvoi",
  checkVerificationCountdown,
);

async function checkVerificationCountdown(locale: Language, misleading: RegExp) {
  const message = await new Translator(async (lang) => trRead(lang)).forLanguage(locale);
  vi.useFakeTimers();
  try {
    const p = setup();
    Object.assign(p.subject, { locale, loadedLocale: locale, message });
    const snapshot = {
      ...signedIn(1),
      status: "error",
      protected: false,
      activeLocationId: null,
      protectionRequested: false,
      effectiveLanguage: locale,
      languagePreference: locale,
      error: "verification_email_cooldown",
      retryAfterSeconds: 3,
    };
    expect(p.subject.render(snapshot, true)).toBe(true);
    expect(p.elements.verificationPanel!.visible).toBe(true);
    const samples = [];
    for (const seconds of [3, 2, 1]) {
      const shown = p.elements.verificationStatus!.textContent;
      const nativeDigits = new Intl.NumberFormat(locale).format(seconds);
      expect(shown.includes(String(seconds)) || shown.includes(nativeDigits)).toBe(true);
      expect(shown).not.toMatch(/\$[1-9]/);
      expect(shown).not.toBe(String(seconds));
      expect(p.elements.resendButton!.disabled).toBe(true);
      samples.push(shown);
      await vi.advanceTimersByTimeAsync(seconds === 1 ? 999 : 1000);
    }
    expect(p.elements.resendButton!.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.elements.resendButton!.disabled).toBe(false);
    expect(p.elements.verificationStatus!.textContent).toBe("");
    // Les tournures observées décrivent un intervalle permis. Faire relire toute nouvelle formulation.
    expect(
      samples.filter((s) => misleading.test(s)),
      "Ne pas inviter à cliquer pendant le délai",
    ).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
}
