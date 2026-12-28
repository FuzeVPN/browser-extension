// SPDX-License-Identifier: MPL-2.0

// Popup regression checks with an isolated browser and synthetic runtime.
// No production connection, no real Chrome profile. Mock runtime and local dist assets only.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join, extname, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { SUPPORTED_LANGUAGES, localeDirectory } from "../../../scripts/supported-locales.mjs";
import {
  inspectDesign,
  inspectKeyboardFocus,
  inspectReducedMotion,
} from "./browser-design-review.mjs";
import { nativeTool } from "../../../scripts/validation-common.mjs";
import { reportErrorEvents } from "./page-error-events.mjs";
const root = resolve(import.meta.dirname, "../../..");
const output = resolve(
  process.env.POPUP_AUDIT_FIXES_OUTPUT ||
    (await mkdtemp(join(tmpdir(), "fuzevpn-popup-audit-fixes-"))),
);
const extension = resolve(process.env.CHROME_EXTENSION_DIR || join(root, "dist/chrome"));
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const { chromium } = await import(pathToFileURL(nativeTool("PLAYWRIGHT_MODULE_PATH")).href);
const catalog = JSON.parse(await readFile(join(extension, "_locales/fr/messages.json"), "utf8"));
const policy = { revision: 0, enabled: false, entries: [] };
const connected = {
  webLoginPending: false,
  snapshotVersion: { workerId: "fixture-worker", revision: 1 },
  accountContext: "fixture-worker:1",
  network: {
    status: "ready",
    mode: "vpn",
    ip: "203.0.113.7",
    checkedAt: Date.now(),
    latencyMs: 30,
    locationId: "fr",
  },
  locationPreferences: {
    favoriteIds: [],
    recentIds: [],
    automatic: false,
    recommendedLocationId: "fr",
  },
  siteExclusions: { saved: policy, applied: policy, pending: false, error: false },
  blockingScope: "none",
  languagePreference: "fr",
  effectiveLanguage: "fr",
  status: "connected",
  protected: true,
  profile: {
    userId: "synthetic",
    email: "audit@example.invalid",
    firstName: "Audit",
    lastName: "Synthetic",
    countryCode: "FR",
  },
  subscription: {
    status: "active",
    hasAccess: true,
    offerId: "audit",
    startedAt: null,
    expiresAt: "2027-01-01T00:00:00Z",
    renewsAutomatically: false,
  },
  locations: [
    {
      id: "fr",
      displayName: "Paris",
      city: "Paris",
      countryCode: "FR",
      supportedProtocols: ["browser_proxy"],
    },
  ],
  devices: [],
  deviceLimit: 5,
  currentDeviceId: null,
  selectedLocationId: "fr",
  activeLocationId: "fr",
  autoConnect: false,
  error: null,
  retryAfterSeconds: null,
  securityPreferences: { killSwitchEnabled: true, webRtcProtectionEnabled: true },
  protectionRequested: true,
  trafficBlocked: false,
  webRtcProtected: true,
  nextRetryAt: null,
};
const report = {
  scope: "Built popup; Chromium temporary context; synthetic runtime; external requests aborted",
  timestamp: new Date().toISOString(),
  checks: [],
  pageErrors: [],
  blockedRequests: [],
};
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
report.chromium = browser.version();
await mkdir(output, { recursive: true });
const context = await browser.newContext({ viewport: { width: 360, height: 600 } });
await context.route("**/*", async (route) => {
  const url = new URL(route.request().url());
  if (url.origin !== "https://popup.invalid") {
    report.blockedRequests.push(url.origin);
    return route.abort();
  }
  const file = resolve(extension, `.${decodeURIComponent(url.pathname)}`);
  if (relative(extension, file).startsWith("..")) return route.abort();
  const contentType = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
  }[extname(file)];
  try {
    return await route.fulfill({ body: await readFile(file), contentType });
  } catch {
    return route.fulfill({ status: 404, body: "Missing local asset" });
  }
});
await context.addInitScript(
  ({ connected, catalog }) => {
    const listeners = [];
    window.fixture = {
      snapshot: structuredClone(connected),
      accountEpoch: 1,
      commands: [],
      requests: [],
      failTypes: [],
      responsePatches: {},
      commandResults: {},
      applyExclusions: false,
      applyFavorites: false,
      heldType: null,
      held: null,
      diagnosticState() {
        return {
          version: 1,
          workerId: this.snapshot.snapshotVersion.workerId,
          revision: this.snapshot.snapshotVersion.revision,
          accountEpoch: this.accountEpoch,
          language: this.snapshot.effectiveLanguage,
          signedIn: this.snapshot.profile !== null,
          autoReporting: false,
          preparing: false,
          historyCount: 0,
          reports: [],
        };
      },
      apply(patch) {
        const owner = this.snapshot.profile?.userId;
        Object.assign(this.snapshot, patch);
        this.snapshot.snapshotVersion.revision += 1;
        const accountChanged = owner !== this.snapshot.profile?.userId;
        if (accountChanged) this.accountEpoch += 1;
        this.snapshot.accountContext = `${this.snapshot.snapshotVersion.workerId}:${this.accountEpoch}`;
        if (accountChanged) {
          for (const listener of listeners)
            listener({ type: "diagnostics_changed", state: this.diagnosticState() });
        }
      },
      publish(patch) {
        this.apply(patch);
        this.emit(this.snapshot);
      },
      emit(value) {
        for (const listener of listeners)
          listener({ type: "state_changed", snapshot: structuredClone(value) });
      },
    };
    window.chrome = {
      i18n: {
        getUILanguage: () => "fr",
        getMessage: (key, values = []) =>
          (catalog[key]?.message ?? key).replace(/\$([1-9])/g, (_, i) => values[i - 1] ?? ""),
      },
      runtime: {
        getURL: (path) => `https://popup.invalid/${path}`,
        onMessage: { addListener: (listener) => listeners.push(listener) },
        async sendMessage(request) {
          const f = window.fixture;
          f.commands.push(request.type);
          f.requests.push(structuredClone(request));
          if (f.failTypes.includes(request.type)) throw new Error("Synthetic messaging failure");
          if (request.type === "diagnostics_state")
            return { diagnosticsVersion: 1, ok: true, state: f.diagnosticState() };
          if (
            typeof window.favoriteBackend === "function" &&
            ["get_snapshot", "set_location_favorite"].includes(request.type)
          ) {
            const { locationPreferences, ...result } = await window.favoriteBackend(request);
            f.apply({ locationPreferences });
            return { ...result, snapshot: structuredClone(f.snapshot) };
          }
          if (f.applyExclusions && request.type === "update_site_exclusions") {
            const saved = {
              revision: f.snapshot.siteExclusions.saved.revision + 1,
              enabled: request.enabled,
              entries: structuredClone(request.entries),
            };
            f.snapshot.siteExclusions = {
              saved,
              applied: structuredClone(saved),
              pending: false,
              error: false,
            };
          }
          if (f.applyFavorites && request.type === "set_location_favorite") {
            const preferences = f.snapshot.locationPreferences;
            preferences.favoriteIds = preferences.favoriteIds.filter(
              (id) => id !== request.locationId,
            );
            preferences.unavailableFavoriteIds = (preferences.unavailableFavoriteIds ?? []).filter(
              (id) => id !== request.locationId,
            );
            if (request.favorite) preferences.favoriteIds.push(request.locationId);
          }
          if (request.type === "web_login") f.publish({ webLoginPending: true });
          f.apply(f.responsePatches[request.type] ?? {});
          const response = {
            ok: true,
            ...f.commandResults[request.type],
            snapshot: structuredClone(f.snapshot),
          };
          if (request.type === "web_login") response.snapshot.webLoginPending = false;
          if (f.heldType === request.type) {
            f.heldType = null;
            return new Promise((resolve) => {
              f.held = () => {
                if (
                  request.type === "web_login" &&
                  f.snapshot.snapshotVersion.revision === response.snapshot.snapshotVersion.revision
                )
                  f.snapshot.webLoginPending = false;
                resolve(response);
              };
            });
          }
          if (request.type === "web_login") f.snapshot.webLoginPending = false;
          return response;
        },
      },
    };
  },
  { connected, catalog },
);
async function rendered(page) {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}
async function open(beforeLoad = async () => {}) {
  const page = await context.newPage();
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await reportErrorEvents(page, (message) => report.pageErrors.push(message));
  await beforeLoad(page);
  await page.goto("https://popup.invalid/popup/popup.html");
  await page.waitForFunction(
    (expected) =>
      document.getElementById("statusLabel").textContent === expected &&
      document.getElementById("refreshSubscriptionButton").getAttribute("aria-busy") === "false",
    catalog.statusProtected.message,
  );
  await rendered(page);
  return page;
}
/**
 * What `act` writes in the page: the nodes added, removed or rewritten, and the
 * attributes which changed value. An attribute set again to the value it had is none.
 */
async function pageWrites(page, act) {
  await page.evaluate(() => {
    const name = (node) =>
      node instanceof Element
        ? node.id
          ? `#${node.id}`
          : `${name(node.parentNode)} > ${node.localName}`
        : node === document
          ? "document"
          : node?.parentNode
            ? `${name(node.parentNode)} > text`
            : "removed";
    window.pageWritten = [];
    window.pageObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type !== "attributes") window.pageWritten.push(name(record.target));
        else if (record.target.getAttribute(record.attributeName) !== record.oldValue)
          window.pageWritten.push(`${name(record.target)} @${record.attributeName}`);
      }
    });
    window.pageObserver.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeOldValue: true,
    });
  });
  await act();
  await rendered(page);
  return page.evaluate(() => {
    window.pageObserver.disconnect();
    return [...new Set(window.pageWritten)];
  });
}
/** The address is asked again, as every few seconds, and the worker says the same. */
const samePoll = (page) => () =>
  page.evaluate(async () => {
    const asked = window.fixture.commands.length;
    window.dispatchEvent(new Event("online"));
    while (window.fixture.commands.length === asked)
      await new Promise((done) => setTimeout(done, 10));
  });
const samePublication = (page) => () => page.evaluate(() => window.fixture.publish({}));
/**
 * Opens the popup with a worker whose first answers are scripted by `patch`, applied to
 * the fixture before the popup asks anything. Nothing is waited for: the caller does.
 */
async function openWith(patch) {
  const page = await context.newPage();
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await reportErrorEvents(page, (message) => report.pageErrors.push(message));
  await page.addInitScript((patch) => {
    // Init scripts run in no stated order: the fixture may or may not exist yet.
    if (window.fixture) Object.assign(window.fixture, patch);
    else {
      let fixture;
      Object.defineProperty(window, "fixture", {
        configurable: true,
        get: () => fixture,
        set(value) {
          fixture = Object.assign(value, patch);
        },
      });
    }
  }, patch);
  await page.goto("https://popup.invalid/popup/popup.html");
  return page;
}
/** What the popup shows of its start: the views, the failure and the way to try again. */
async function startView(page) {
  return page.evaluate(() => {
    const shown = (selector) => {
      const node = document.querySelector(selector);
      return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
    };
    return {
      boot: document.querySelector("main.shell").getAttribute("data-boot"),
      waiting: shown(".boot-wait"),
      welcome: shown(".login-hero"),
      signInForm: shown("#loginForm"),
      mainView: shown("#mainView"),
      failure: shown("#loginErrorBanner")
        ? document.getElementById("loginErrorMessage").textContent
        : null,
      retry: shown("#retryButton") ? document.getElementById("retryButton").textContent : null,
      retryEnabled: !document.getElementById("retryButton").disabled,
    };
  });
}
async function status(page) {
  return page.evaluate(() => ({
    status: document.getElementById("statusLabel").textContent,
    orb: document.getElementById("statusOrb").className,
    recoveryVisible: !document.getElementById("recoveryPanel").classList.contains("hidden"),
    errorVisible: !document.getElementById("errorBanner").classList.contains("hidden"),
    error: document.getElementById("errorMessage").textContent,
    commands: window.fixture.commands,
  }));
}
/**
 * The row and the dialog of the levels in every language, in both themes: nothing leaves
 * its box, and the name of a level stays on one line, in the row as in the dialog.
 */
async function reviewAdBlockerLevels(page) {
  // The lines of the text itself: the box which holds it is one, however it wraps.
  await page.evaluate(() => {
    window.textLines = (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size;
    };
    // The words which a line break cuts, in the languages which separate them.
    window.cutWords = (element) => {
      const text = element.firstChild;
      return [...text.data.matchAll(/\S+/gu)]
        .filter(({ 0: word, index }) => {
          const range = document.createRange();
          range.setStart(text, index);
          range.setEnd(text, index + word.length);
          return new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size > 1;
        })
        .map(([word]) => word);
    };
  });
  // The room which a classic scrollbar takes, as headless Chromium draws none.
  const classicScrollbar = await page.addStyleTag({
    content: "#settingsPanel { padding-inline-end: 29px; }",
  });
  await page.evaluate(() =>
    window.fixture.publish({ adBlocking: { enabled: true, level: "medium", available: true } }),
  );
  await rendered(page);
  for (const locale of SUPPORTED_LANGUAGES) {
    await page.evaluate((locale) => {
      window.fixture.publish({ languagePreference: locale, effectiveLanguage: locale });
    }, locale);
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
    await rendered(page);
    const translated = JSON.parse(
      await readFile(join(extension, `_locales/${localeDirectory(locale)}/messages.json`), "utf8"),
    );
    const directory = localeDirectory(locale);
    await page.locator("#adBlockingLevelRow").scrollIntoViewIfNeeded();
    const row = await page.locator("#adBlockingLevelRow").evaluate((node) => {
      const box = (id) => document.getElementById(id).getBoundingClientRect();
      const name = node.querySelector(".setting-name").getBoundingClientRect();
      const value = box("adBlockingLevelValue");
      const chevron = node.querySelector("svg").getBoundingClientRect();
      const apart = (a, b) =>
        a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5;
      return {
        name: node.querySelector(".setting-name").textContent,
        value: document.getElementById("adBlockingLevelValue").textContent,
        overflow: node.scrollWidth > node.clientWidth + 1,
        apart: apart(name, value) && apart(value, chevron) && apart(name, chevron),
        height: node.getBoundingClientRect().height,
        cut: [
          ...window.cutWords(node.querySelector(".setting-name")),
          ...window.cutWords(document.getElementById("adBlockingLevelValue")),
        ],
      };
    });
    assert.equal(row.name, translated.adBlockerLevel.message);
    assert.equal(row.value, translated.adBlockerMedium.message);
    assert.deepEqual(
      { overflow: row.overflow, apart: row.apart },
      { overflow: false, apart: true },
    );
    assert.deepEqual(row.cut, [], `Word cut in the row of the level in ${locale}`);
    assert.ok(row.height <= 72, `Level row of ${String(row.height)} pixels in ${locale}`);
    await page.screenshot({
      path: join(output, `ad-blocker-level-row-${directory}.png`),
      animations: "disabled",
    });
    await page.locator("#adBlockingLevelButton").click();
    await page.locator("#adBlockingLevelDialog").waitFor({ state: "visible" });
    await rendered(page);
    const dialog = await page.locator("#adBlockingLevelDialog").evaluate((node) => {
      const bounds = node.getBoundingClientRect();
      const inside = (element) => {
        const box = element.getBoundingClientRect();
        return box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5;
      };
      return {
        texts: [...node.querySelectorAll("[data-i18n]")].map((element) => element.textContent),
        chosen: node.querySelector("input:checked")?.value,
        overflow: node.scrollWidth > node.clientWidth + 1,
        inside: [...node.querySelectorAll("*")]
          .filter((element) => element.getClientRects().length > 0)
          .every(inside),
        // A level name or its badge on two lines would hide which level is which.
        lines: [...node.querySelectorAll(".level-title > span")].map(window.textLines),
        scrolls: node.scrollHeight - node.clientHeight,
      };
    });
    assert.deepEqual(
      dialog.texts,
      [
        "adBlockerLevel",
        "adBlockerLight",
        "adBlockerRecommended",
        "adBlockerLightHelp",
        "adBlockerMedium",
        "adBlockerMediumHelp",
        "adBlockerHard",
        "adBlockerHardHelp",
        "adBlockerLevelTip",
        "adBlockerAccountWide",
      ].map((key) => translated[key].message),
    );
    assert.equal(dialog.chosen, "medium");
    assert.deepEqual(
      { overflow: dialog.overflow, inside: dialog.inside },
      { overflow: false, inside: true },
      `Levels of the ad blocker overflow in ${locale}`,
    );
    assert.deepEqual(new Set(dialog.lines), new Set([1]), `Level name cut in ${locale}`);
    report.adBlockerLevels ??= {};
    report.adBlockerLevels[directory] = { rowHeight: row.height, scrolls: dialog.scrolls };
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
      await page.screenshot({
        path: join(output, `ad-blocker-levels-${directory}-${theme}.png`),
        animations: "disabled",
      });
    }
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await page.keyboard.press("Escape");
    await page.locator("#settingsPanel").waitFor({ state: "visible" });
  }
  await classicScrollbar.evaluate((node) => node.remove());
  report.checks.push({
    passed: true,
    name: "The levels of the ad blocker are explained in seventy languages, without a cut name or horizontal overflow",
  });
}
/**
 * The ad blocker is a choice of the account, read when the settings open and changed by
 * one control, above the kill switch. A note says when the service has turned it off for
 * everyone, or when the last read or change failed.
 */
async function reviewAdBlocker() {
  const page = await open();
  const off = { enabled: false, level: "light", available: true };
  const on = { enabled: true, level: "light", available: true };
  const answers = (type, adBlocking, result) =>
    page.evaluate(
      ({ type, adBlocking, result }) => {
        window.fixture.responsePatches[type] = adBlocking ? { adBlocking } : {};
        window.fixture.commandResults[type] = result ?? {};
      },
      { type, adBlocking, result },
    );
  const view = () =>
    page.evaluate(() => {
      const at = (id) => document.getElementById(id);
      const shown = (node) => node.getClientRects().length > 0;
      const control = at("adBlockingEnabled");
      const row = at("adBlockingRow");
      const box = row.getBoundingClientRect();
      return {
        row: shown(row),
        label: row.querySelector(".setting-label span").textContent,
        help: at("adBlockingHelp").textContent,
        checked: control.checked,
        disabled: control.disabled,
        busy: control.getAttribute("aria-busy"),
        note: shown(at("adBlockingNote")) ? at("adBlockingNote").textContent : null,
        focused: document.activeElement === control,
        aboveKillSwitch:
          row.nextElementSibling === at("adBlockingLevelRow") &&
          at("adBlockingLevelRow").nextElementSibling?.contains(at("killSwitchEnabled")) === true,
        first: row.previousElementSibling === null,
        overflow: row.scrollWidth > row.clientWidth + 1 || box.left < 0 || box.right > innerWidth,
        sent: window.fixture.requests
          .filter(({ type }) => type === "refresh_ad_blocking" || type === "set_ad_blocking")
          .map((request) => (request.type === "set_ad_blocking" ? request.enabled : "read")),
      };
    });
  const settled = async (expected) => {
    await page.waitForFunction((expected) => {
      const control = document.getElementById("adBlockingEnabled");
      return control.getAttribute("aria-busy") === "false" && control.checked === expected;
    }, expected);
    await rendered(page);
    return view();
  };

  // Before the settings open nothing is asked, and the control cannot be used.
  assert.deepEqual((await view()).sent, []);
  await answers("refresh_ad_blocking", off);
  await page.locator("#settingsButton").click();
  let shown = await settled(false);
  assert.deepEqual(shown.sent, ["read"]);
  assert.equal(shown.row, true);
  assert.equal(shown.first && shown.aboveKillSwitch, true, JSON.stringify(shown));
  assert.equal(shown.label, catalog.adBlocker.message);
  assert.equal(shown.help, catalog.adBlockerHelp.message);
  assert.deepEqual({ disabled: shown.disabled, note: shown.note }, { disabled: false, note: null });
  report.checks.push({
    passed: true,
    name: "The ad blocker is the first setting of the protection, read from the account when the settings open",
  });

  // While the change is on its way the control shows the choice asked for, whatever the
  // states published meanwhile say; then what the service answers.
  await answers("set_ad_blocking", on);
  await page.evaluate(() => (window.fixture.heldType = "set_ad_blocking"));
  await page.locator("#adBlockingEnabled").click();
  await page.waitForFunction(() => typeof window.fixture.held === "function");
  await samePublication(page)();
  await rendered(page);
  shown = await view();
  assert.deepEqual(
    { checked: shown.checked, disabled: shown.disabled, busy: shown.busy, sent: shown.sent },
    { checked: true, disabled: true, busy: "true", sent: ["read", true] },
  );
  await page.evaluate(() => window.fixture.held());
  shown = await settled(true);
  assert.deepEqual(
    { disabled: shown.disabled, note: shown.note, focused: shown.focused },
    { disabled: false, note: null, focused: true },
  );
  // From the keyboard, and the focus stays on the control once the service has answered.
  await answers("set_ad_blocking", off);
  await page.locator("#adBlockingEnabled").focus();
  await page.keyboard.press("Space");
  shown = await settled(false);
  assert.deepEqual(
    { sent: shown.sent, focused: shown.focused },
    { sent: ["read", true, false], focused: true },
  );
  // Nothing is rewritten at a poll or a publication which says the same.
  assert.deepEqual(await pageWrites(page, samePoll(page)), []);
  assert.deepEqual(await pageWrites(page, samePublication(page)), []);
  report.checks.push({
    passed: true,
    name: "The ad blocker is changed by its control, pointer or keyboard, which shows the choice asked for until the service answers",
  });

  // The service has turned the blocker off for everyone: the choice stays changeable.
  await page.evaluate(() =>
    window.fixture.publish({ adBlocking: { enabled: false, level: "light", available: false } }),
  );
  await rendered(page);
  shown = await view();
  assert.deepEqual(
    { note: shown.note, disabled: shown.disabled },
    { note: catalog.adBlockerPaused.message, disabled: false },
  );
  await answers("set_ad_blocking", { enabled: true, level: "light", available: false });
  await page.locator("#adBlockingEnabled").click();
  shown = await settled(true);
  assert.equal(shown.note, catalog.adBlockerPaused.message);
  for (const locale of SUPPORTED_LANGUAGES) {
    await page.evaluate((locale) => {
      window.fixture.publish({ languagePreference: locale, effectiveLanguage: locale });
    }, locale);
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
    await rendered(page);
    const translated = JSON.parse(
      await readFile(join(extension, `_locales/${localeDirectory(locale)}/messages.json`), "utf8"),
    );
    shown = await view();
    assert.equal(shown.label, translated.adBlocker.message);
    assert.equal(shown.help, translated.adBlockerHelp.message);
    assert.equal(shown.note, translated.adBlockerPaused.message);
    assert.equal(shown.overflow, false, `Ad blocker overflow in ${locale}`);
    await page.locator("#adBlockingRow").scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(output, `ad-blocker-${localeDirectory(locale)}.png`),
      animations: "disabled",
    });
  }

  // A change which fails: the control returns to the recorded choice and a note says so,
  // without a word about the connection.
  await answers("set_ad_blocking", null, { ok: false, commandError: "rate_limited" });
  await page.locator("#adBlockingEnabled").click();
  shown = await settled(true);
  assert.deepEqual(shown.sent.slice(-2), [true, false]);
  assert.equal(await page.locator("#errorBanner").isVisible(), false);
  assert.equal(await page.locator("#settingsError").isVisible(), false);
  for (const locale of SUPPORTED_LANGUAGES) {
    await page.evaluate((locale) => {
      window.fixture.publish({ languagePreference: locale, effectiveLanguage: locale });
    }, locale);
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
    await rendered(page);
    const translated = JSON.parse(
      await readFile(join(extension, `_locales/${localeDirectory(locale)}/messages.json`), "utf8"),
    );
    shown = await view();
    assert.equal(shown.note, translated.adBlockerFailed.message);
    assert.equal(shown.overflow, false, `Ad blocker failure overflow in ${locale}`);
  }
  await page.evaluate(() =>
    window.fixture.publish({ languagePreference: "fr", effectiveLanguage: "fr" }),
  );
  await page.waitForFunction(() => document.documentElement.lang === "fr");
  // The next change which succeeds withdraws that note.
  await answers("set_ad_blocking", off);
  await page.locator("#adBlockingEnabled").click();
  shown = await settled(false);
  assert.equal(shown.note, null);
  report.checks.push({
    passed: true,
    name: "The ad blocker says in seventy languages when the service has turned it off or a change failed, without horizontal overflow",
  });

  // Without an account there is no choice to show: the row leaves, and separates nothing.
  // The row of the levels, hidden while the blocker is off, takes no separator away.
  const separator = () =>
    page
      .locator("#killSwitchEnabled")
      .evaluate((node) => getComputedStyle(node.closest(".settings-row")).borderTopWidth);
  assert.equal(await page.locator("#adBlockingLevelRow").isVisible(), false);
  assert.notEqual(await separator(), "0px");
  await reviewAdBlockerLevels(page);
  await page.evaluate(() =>
    window.fixture.publish({
      profile: null,
      subscription: null,
      status: "logged_out",
      protected: false,
      protectionRequested: false,
      activeLocationId: null,
      devices: [],
      deviceLimit: null,
      adBlocking: { enabled: null, level: null, available: true },
    }),
  );
  await rendered(page);
  assert.equal(await page.locator("#adBlockingRow").isVisible(), false);
  assert.equal(await separator(), "0px");
  report.checks.push({
    passed: true,
    name: "Signed out, the settings show no ad blocker and the kill switch is their first row",
  });
  await page.close();
}
/** The pages of the popup, signed in and signed out, with the messages they can carry. */
function popupStates() {
  const signedIn = {
    profile: connected.profile,
    subscription: connected.subscription,
    status: "connected",
    protected: true,
    protectionRequested: true,
    activeLocationId: "fr",
    trafficBlocked: false,
    blockingScope: "none",
    webLoginPending: false,
    logoutOutcome: null,
    error: null,
  };
  const failed = { ...signedIn, status: "error", protected: false, activeLocationId: null };
  const signedOut = {
    ...signedIn,
    profile: null,
    subscription: null,
    status: "logged_out",
    protected: false,
    protectionRequested: false,
    activeLocationId: null,
  };
  const outcome = { apiSession: "confirmed", proxySessions: "confirmed" };
  return {
    connected: signedIn,
    disconnected: {
      ...signedIn,
      status: "disconnected",
      protected: false,
      protectionRequested: false,
      activeLocationId: null,
    },
    "connected with an error": { ...signedIn, error: "network_error" },
    "traffic blocked": {
      ...failed,
      trafficBlocked: true,
      blockingScope: "global",
      error: "network_error",
    },
    "proxy conflict": {
      ...failed,
      blockingScope: "unverified",
      error: "proxy_controlled_by_extension",
    },
    "signed out": signedOut,
    "after a logout": { ...signedOut, logoutOutcome: outcome },
    "after an unconfirmed logout": {
      ...signedOut,
      logoutOutcome: { ...outcome, apiSession: "unconfirmed" },
    },
    "waiting for the sign-in": { ...signedOut, webLoginPending: true },
  };
}
/**
 * A system can ask for less motion. The page is fitted to its window by measuring it right
 * after its layout changed: a transition, however short, gives the height it had before, and
 * the page is fitted again at every frame. It then never settles, and a click misses.
 */
async function reviewReducedMotion() {
  const page = await open();
  const states = popupStates();
  /** Each layout which the page takes over a few frames, once it had the time to settle. */
  const layouts = async (state, locale) => {
    await page.evaluate((patch) => window.fixture.publish(patch), {
      ...states[state],
      languagePreference: locale,
      effectiveLanguage: locale,
    });
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
    await rendered(page);
    return page.evaluate(async () => {
      const shell = document.querySelector(".shell");
      const seen = new Set();
      for (let frame = 0; frame < 5; frame++) {
        await new Promise((done) => requestAnimationFrame(done));
        seen.add(`level ${shell.dataset.fit ?? "0"}, ${String(shell.offsetHeight)} px`);
      }
      return [...seen];
    });
  };
  const motion = async (reducedMotion) => {
    await page.emulateMedia({ reducedMotion });
    assert.equal(
      await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
      reducedMotion === "reduce",
    );
  };
  const unsettled = [];
  const usual = new Map();
  for (const reducedMotion of ["no-preference", "reduce"]) {
    await motion(reducedMotion);
    for (const state of Object.keys(states))
      for (const locale of ["fr", "en", "de"]) {
        const seen = await layouts(state, locale);
        const name = `${state}, ${locale}, ${reducedMotion}`;
        if (seen.length !== 1) unsettled.push(`${name}: ${seen.join(" then ")}`);
        if (reducedMotion === "no-preference") usual.set(`${state} ${locale}`, seen);
        else assert.deepEqual(seen, usual.get(`${state} ${locale}`), `Another layout: ${name}`);
      }
    assert.deepEqual(unsettled, [], "The page never settles");
  }
  for (const state of ["connected", "traffic blocked"])
    for (const locale of SUPPORTED_LANGUAGES) {
      const seen = await layouts(state, locale);
      if (seen.length !== 1) unsettled.push(`${state}, ${locale}: ${seen.join(" then ")}`);
    }
  assert.deepEqual(unsettled, [], "The page never settles in some languages");
  // A page which fits without being tightened would settle whatever its style sheet says.
  assert(
    [...usual.values()].some(([layout]) => !layout.startsWith("level 0,")),
    "None of these pages had to be fitted",
  );
  report.checks.push({
    passed: true,
    name: "When the system asks for less motion, the popup settles on the same layout as usual in nine states and three languages, and settles in seventy languages when connected or blocked",
  });
  await page.close();
}
/**
 * Chromium gives a popup 600 px at most, and less once it is zoomed: 480 px at 125 %. No page
 * scrolls in the first, nor the ones which people see every day in the second.
 */
async function reviewPopupHeights() {
  const states = popupStates();
  const daily = ["connected", "disconnected", "connected with an error", "signed out"];
  for (const [height, shown, name] of [
    [
      600,
      Object.keys(states),
      "No page of the popup scrolls in the usual window, in nine states and seventy languages",
    ],
    [
      480,
      daily,
      "The everyday pages of the popup (connected, disconnected, with an error, signed out) do not scroll at a zoom of 125 %, in seventy languages",
    ],
  ]) {
    const page = await open((page) => page.setViewportSize({ width: 360, height }));
    const scrolls = () => document.documentElement.scrollHeight > innerHeight;
    // The page sees its window stop growing below it, then fits that height.
    await page
      .waitForFunction(() => document.documentElement.scrollHeight <= innerHeight, null, {
        timeout: 5_000,
      })
      .catch(() => undefined);
    const scrolling = [];
    const tallest = {};
    for (const state of shown)
      for (const locale of SUPPORTED_LANGUAGES) {
        await page.evaluate((patch) => window.fixture.publish(patch), {
          ...states[state],
          languagePreference: locale,
          effectiveLanguage: locale,
        });
        await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
        const level = await page.evaluate(
          () =>
            new Promise((done) =>
              requestAnimationFrame(() =>
                done(document.querySelector(".shell").dataset.fit ?? "0"),
              ),
            ),
        );
        if (await page.evaluate(scrolls)) scrolling.push(`${state}, ${locale}, level ${level}`);
        if (!(level <= (tallest[state] ?? "0"))) tallest[state] = level;
      }
    assert.deepEqual(scrolling, [], `Pages scroll in ${String(height)} px`);
    report.checks.push({ passed: true, name, details: { height, states: shown, levels: tallest } });
    await page.close();
  }
}
/**
 * Another extension holds the proxy of the browser. The recovery panel says what happens
 * and what to do, in place of its usual text and of the error banner, and explains on
 * request why this shows now.
 */
async function reviewProxyConflict() {
  const page = await open();
  const conflict = {
    status: "error",
    protected: false,
    protectionRequested: true,
    trafficBlocked: false,
    blockingScope: "unverified",
    activeLocationId: null,
    error: "proxy_controlled_by_extension",
  };
  await page.evaluate((conflict) => window.fixture.publish(conflict), conflict);
  await page.locator("#recoveryWhy summary").waitFor({ state: "visible" });
  const view = () =>
    page.evaluate(() => {
      const at = (id) => document.getElementById(id);
      const why = at("recoveryWhy");
      const summary = why.querySelector("summary");
      const answer = why.querySelector("p");
      return {
        title: at("recoveryStatus").textContent,
        help: at("recoveryHelp").textContent,
        retry: at("retryButton").textContent,
        question: summary.textContent,
        answer: answer.textContent,
        // A closed disclosure keeps the boxes of its text: only `checkVisibility` tells it hidden.
        answerShown: answer.checkVisibility(),
        open: why.open,
        banner: at("errorBanner").getClientRects().length > 0,
        statusCard: at("statusCard").getClientRects().length > 0,
        level: Number(document.querySelector(".shell").dataset.fit ?? 0),
        page: document.documentElement.scrollHeight,
        viewport: innerHeight,
        wide: document.documentElement.scrollWidth > innerWidth,
        target: summary.getBoundingClientRect().height,
        added: why.getBoundingClientRect().height - summary.getBoundingClientRect().height,
        // The block which holds the actions: a button under the pointer rises by a pixel.
        actionsTop: at("retryButton").parentElement.getBoundingClientRect().top + scrollY,
        actionsBottom: at("retryButton").parentElement.getBoundingClientRect().bottom + scrollY,
      };
    });
  // The page is fitted again in the frame which follows a change of its size: once that
  // is done, a poll or a publication which says the same writes nothing, its level included.
  await rendered(page);
  await rendered(page);
  assert.deepEqual(await pageWrites(page, samePoll(page)), []);
  assert.deepEqual(await pageWrites(page, samePublication(page)), []);

  const scrolling = [];
  const moved = [];
  for (const locale of SUPPORTED_LANGUAGES) {
    await page.evaluate((locale) => {
      window.fixture.publish({ languagePreference: locale, effectiveLanguage: locale });
    }, locale);
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
    await rendered(page);
    const translated = JSON.parse(
      await readFile(join(extension, `_locales/${localeDirectory(locale)}/messages.json`), "utf8"),
    );
    const closed = await view();
    assert.equal(closed.title, translated.proxyConflictTitle.message);
    // The instruction names the button which keeps the other extension by its label.
    assert.equal(
      closed.help,
      translated.proxyConflictHelp.message.replace("$1", translated.disconnect.message),
    );
    assert.equal(closed.retry, translated.retryConnection.message);
    assert.equal(closed.question, translated.proxyConflictWhy.message);
    assert.equal(closed.open, false);
    assert.equal(closed.answerShown, false);
    assert.equal(closed.banner, false, `The banner repeats the warning in ${locale}`);
    assert.equal(closed.statusCard, false);
    assert.equal(closed.wide, false, `Horizontal overflow in ${locale}`);
    assert(closed.target >= 24, `Small disclosure in ${locale}: ${String(closed.target)}`);
    if (closed.page > closed.viewport) scrolling.push(`${locale}: ${String(closed.page)}`);

    await page.locator("#recoveryWhy summary").click();
    await rendered(page);
    const opened = await view();
    assert.equal(opened.open, true);
    assert.equal(opened.answerShown, true);
    assert.equal(opened.answer, translated.proxyConflictWhyText.message);
    assert.equal(opened.wide, false, `Horizontal overflow of the explanation in ${locale}`);
    // What the reader opened moves nothing else: the layout is the one fitted without
    // it, and the actions are lower by the height of the text, to the fraction of a pixel.
    const shift = opened.actionsTop - closed.actionsTop;
    if (opened.level !== closed.level || Math.abs(shift - opened.added) >= 0.5)
      moved.push(
        `${locale}: level ${String(closed.level)} then ${String(opened.level)}, actions ${String(shift)} px lower for a text of ${String(opened.added)} px`,
      );
    assert(opened.added > 0);
    assert(
      opened.actionsBottom <= opened.viewport,
      `The actions leave the popup in ${locale}: ${JSON.stringify(opened)}`,
    );
    await page.screenshot({
      path: join(output, `conflict-${localeDirectory(locale)}.png`),
      animations: "disabled",
    });
    await page.locator("#recoveryWhy summary").click();
    await rendered(page);
    assert.equal((await view()).open, false);
  }
  assert.deepEqual(scrolling, [], "The warning scrolls in some languages");
  assert.deepEqual(moved, [], "Opening the explanation moves the rest in some languages");
  report.checks.push({
    passed: true,
    name: "A proxy held by another extension is explained in seventy languages without scrolling, and its explanation opens without moving the rest",
  });

  await page.evaluate(() =>
    window.fixture.publish({ languagePreference: "fr", effectiveLanguage: "fr" }),
  );
  await page.waitForFunction(() => document.documentElement.lang === "fr");
  // From the keyboard: the question is reached and opened as any disclosure.
  await page.locator("#recoveryWhy summary").focus();
  await page.keyboard.press("Enter");
  await rendered(page);
  assert.equal((await view()).open, true);
  // Another failure: the usual text and the banner are back, the explanation is closed.
  await page.evaluate(() => window.fixture.publish({ error: "network_error" }));
  await rendered(page);
  assert.equal(await page.locator("#recoveryWhy").isVisible(), false);
  assert.equal(await page.locator("#recoveryWhy").evaluate((node) => node.open), false);
  assert.equal(
    await page.locator("#recoveryStatus").textContent(),
    catalog.securityBlockUnverified.message,
  );
  assert.equal(await page.locator("#recoveryHelp").textContent(), catalog.recoveryHelp.message);
  assert.equal(await page.locator("#errorBanner").isVisible(), true);
  assert.equal(
    await page.locator("#errorMessage").textContent(),
    catalog.error_network_error.message,
  );
  // The conflict again, then the protection given up: the status card is back, and the
  // banner says the error which the panel no longer does.
  await page.evaluate((conflict) => window.fixture.publish(conflict), conflict);
  await rendered(page);
  assert.equal(await page.locator("#errorBanner").isVisible(), false);
  await page.evaluate(() =>
    window.fixture.publish({
      status: "disconnected",
      protectionRequested: false,
      blockingScope: "none",
    }),
  );
  await rendered(page);
  assert.equal(await page.locator("#recoveryPanel").isVisible(), false);
  assert.equal(await page.locator("#errorBanner").isVisible(), true);
  assert.equal(
    await page.locator("#errorMessage").textContent(),
    catalog.error_proxy_controlled_by_extension.message,
  );
  report.checks.push({
    passed: true,
    name: "The warning of a proxy held by another extension opens from the keyboard, and leaves with its explanation for any other state",
  });
  await page.close();
}

/**
 * A disconnection shows at the click, says after four seconds that the browser is slow, and
 * can be asked for again when the extension took nothing up. Its texts fit in every language.
 */
async function reviewSlowStop() {
  const view = (page) =>
    page.evaluate(() => {
      const at = (id) => document.getElementById(id);
      const shown = (id) => at(id).getClientRects().length > 0;
      return {
        label: at("statusLabel").textContent,
        detail: at("statusDetail").textContent,
        orb: at("statusOrb").className,
        button: at("protectButton").textContent,
        usable: !at("protectButton").disabled,
        panel: shown("recoveryPanel"),
        title: at("recoveryStatus").textContent,
        help: shown("recoveryHelp") ? at("recoveryHelp").textContent : "",
      };
    });
  const page = await open();
  const slowDetail = (detail) =>
    page.waitForFunction(
      (detail) => document.getElementById("statusDetail").textContent === detail,
      detail,
    );
  // Read in the same task as the click: nothing which the extension says can have come.
  const atClick = await page.evaluate(() => {
    window.fixture.heldType = "disconnect";
    document.getElementById("protectButton").click();
    window.clickedAt = performance.now();
    return {
      label: document.getElementById("statusLabel").textContent,
      usable: !document.getElementById("protectButton").disabled,
    };
  });
  assert.deepEqual(atClick, { label: catalog.statusDisconnecting.message, usable: false });
  await page.waitForTimeout(3_000);
  const waiting = await view(page);
  assert.equal(waiting.detail, catalog.browserOnlyDetail.message);
  assert.equal(waiting.usable, false);
  await slowDetail(catalog.disconnectSlow.message);
  const elapsed = await page.evaluate(() => performance.now() - window.clickedAt);
  assert(elapsed >= 3_900 && elapsed < 6_000, `Slow message after ${String(elapsed)} ms`);
  const slow = await view(page);
  assert.equal(slow.label, catalog.statusDisconnecting.message);
  assert.equal(slow.button, catalog.disconnect.message);
  assert.equal(slow.usable, true);
  await page.locator("#protectButton").click();
  assert.equal(
    await page.evaluate(
      () => window.fixture.commands.filter((type) => type === "disconnect").length,
    ),
    2,
  );
  // The extension takes it up, then ends it: the usual line is back with the usual button.
  await page.evaluate(() =>
    window.fixture.publish({ status: "disconnecting", protected: false, activeLocationId: null }),
  );
  await rendered(page);
  assert.equal((await view(page)).usable, false);
  await page.evaluate(() => {
    window.fixture.held?.();
    window.fixture.publish({ status: "disconnected", protectionRequested: false });
  });
  await rendered(page);
  const ended = await view(page);
  assert.equal(ended.label, catalog.statusDisconnected.message);
  assert.equal(ended.detail, catalog.browserOnlyDetail.message);
  assert.equal(ended.button, catalog.protectBrowser.message);
  report.checks.push({
    passed: true,
    name: "A disconnection shows at the click, is said to be slow after four seconds and can be asked for again",
  });
  await page.close();

  const stopping = {
    ...connected,
    status: "disconnecting",
    protected: false,
    activeLocationId: null,
  };
  const reopened = await openWith({ snapshot: stopping });
  await reopened.waitForFunction(
    (label) => document.getElementById("statusLabel").textContent === label,
    catalog.statusDisconnecting.message,
  );
  const first = await view(reopened);
  assert.equal(first.detail, catalog.browserOnlyDetail.message);
  assert.equal(first.usable, false);
  await reopened.waitForFunction(
    (detail) => document.getElementById("statusDetail").textContent === detail,
    catalog.disconnectSlow.message,
  );
  assert.equal((await view(reopened)).usable, false);

  const scrolling = [];
  for (const locale of SUPPORTED_LANGUAGES) {
    const translated = JSON.parse(
      await readFile(join(extension, `_locales/${localeDirectory(locale)}/messages.json`), "utf8"),
    );
    // On the status card, then under the title which a block not verified keeps.
    for (const blockingScope of ["none", "unverified"]) {
      await reopened.evaluate(
        ({ locale, blockingScope }) =>
          window.fixture.publish({
            languagePreference: locale,
            effectiveLanguage: locale,
            blockingScope,
          }),
        { locale, blockingScope },
      );
      await reopened.waitForFunction((locale) => document.documentElement.lang === locale, locale);
      // The page is fitted again in the frame which follows a change of its size.
      await rendered(reopened);
      await rendered(reopened);
      const now = await view(reopened);
      const unverified = blockingScope === "unverified";
      assert.equal(now.panel, unverified);
      assert.equal(unverified ? now.help : now.detail, translated.disconnectSlow.message);
      if (unverified) assert.equal(now.title, translated.securityBlockUnverified.message);
      const size = await reopened.evaluate(() => ({
        page: document.documentElement.scrollHeight,
        viewport: innerHeight,
        wide: document.documentElement.scrollWidth > innerWidth,
      }));
      if (size.wide || size.page > size.viewport)
        scrolling.push(`${locale}, ${blockingScope}: ${JSON.stringify(size)}`);
    }
  }
  assert.deepEqual(scrolling, [], "The message of a slow disconnection scrolls in some languages");
  report.checks.push({
    passed: true,
    name: "A popup opened during a disconnection says after four seconds that it is slow, without scrolling in seventy languages",
  });
  await reopened.close();
}

async function reviewSubscriptionRecovery() {
  const page = await open();
  const status = page.locator("#subscriptionStatus");
  const expiry = page.locator("#subscriptionExpiry");
  const refresh = page.locator("#refreshSubscriptionButton");
  const originalExpiry = await expiry.textContent();
  assert.equal(await status.textContent(), catalog.subscriptionActive.message);
  assert.ok(originalExpiry && originalExpiry !== catalog.noExpiry.message);
  await page.evaluate(() => {
    const f = window.fixture;
    f.responsePatches.refresh_account = { subscription: f.snapshot.subscription };
    f.publish({
      status: "disconnected",
      protected: false,
      protectionRequested: false,
      activeLocationId: null,
      subscription: null,
    });
  });
  await rendered(page);
  assert.equal(await status.textContent(), catalog.subscriptionUnavailable.message);
  assert.equal(await status.isVisible(), true);
  assert.equal(await expiry.textContent(), "");
  assert.equal(await expiry.isVisible(), false);
  assert.equal(await page.locator("#protectButton").isDisabled(), true);
  assert.equal(await refresh.isEnabled(), true);
  await refresh.click();
  await page.waitForFunction(
    (expected) => document.getElementById("subscriptionStatus").textContent === expected,
    catalog.subscriptionActive.message,
  );
  assert.equal(await expiry.isVisible(), true);
  assert.equal(await expiry.textContent(), originalExpiry);
  assert.equal(await page.locator("#protectButton").isEnabled(), true);
  await page.evaluate(() => {
    const f = window.fixture;
    f.publish({
      subscription: {
        ...f.snapshot.subscription,
        status: "inactive",
        hasAccess: false,
        expiresAt: null,
      },
    });
  });
  await rendered(page);
  assert.equal(await status.textContent(), catalog.subscriptionInactive.message);
  assert.equal(await expiry.textContent(), catalog.noExpiry.message);
  assert.equal(await page.locator("#protectButton").isDisabled(), true);
  report.checks.push({
    passed: true,
    name: "Missing billing data hides the expiry and allows refresh without reporting an inactive subscription",
  });
  await page.close();
}

async function reviewLocationSearchAndFocus(language) {
  const page = await open();
  const locations = Array.from({ length: 30 }, (_, index) => ({
    ...connected.locations[0],
    id: index ? `paris-${index}` : "fr",
  }));
  await page.evaluate(
    ({ language, locations }) => {
      window.fixture.applyFavorites = true;
      window.fixture.publish({
        languagePreference: language,
        effectiveLanguage: language,
        locations,
      });
    },
    { language, locations },
  );
  await page.waitForFunction((lang) => document.documentElement.lang === lang, language);
  assert.equal(await page.locator("html").getAttribute("dir"), language === "fa" ? "rtl" : "ltr");
  await page.locator("#changeLocationButton").click();
  const search = page.locator("#locationSearch");
  await search.fill("Paris");
  const options = page.locator("#locationList .location-option");
  assert.equal(await options.count(), locations.length);
  const last = options.last();
  assert.equal(await last.getAttribute("data-focus-key"), "paris-29");
  const label = await last.locator(".option-title").textContent();
  assert.notEqual(label, "Paris");
  await search.fill(label);
  for (const rows of [locations, [...locations].reverse()]) {
    await page.evaluate((locations) => window.fixture.publish({ locations }), rows);
    await rendered(page);
    assert.equal(await options.count(), 1);
    assert.equal(await options.getAttribute("data-focus-key"), "paris-29");
  }
  report.checks.push({
    passed: true,
    name: `${language}: the full displayed name finds the same server among homonyms after catalog reordering`,
  });
  await page.evaluate((locations) => window.fixture.publish({ locations }), locations);
  await search.fill("Paris");
  const star = page.locator('.location-favorite[data-focus-key="favorite:paris-29"]');
  await star.scrollIntoViewIfNeeded();
  await star.focus();
  for (const selected of [true, false]) {
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (selected) =>
        window.fixture.snapshot.locationPreferences.favoriteIds.includes("paris-29") === selected,
      selected,
    );
    await rendered(page);
    assert.equal(
      await (selected ? options.first() : options.last()).getAttribute("data-focus-key"),
      "paris-29",
    );
    assert.equal(await star.getAttribute("aria-pressed"), String(selected));
    const visibleFocus = await star.evaluate((button) => {
      const dialog = button.closest("dialog");
      const header = dialog.querySelector(".dialog-head").getBoundingClientRect();
      const bounds = dialog.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      return {
        focused: document.activeElement === button,
        visible:
          rect.top >= Math.max(0, header.bottom, bounds.top) - 1 &&
          rect.bottom <= Math.min(innerHeight, bounds.bottom) + 1,
      };
    });
    assert.deepEqual(visibleFocus, { focused: true, visible: true });
  }
  report.checks.push({
    passed: true,
    name: `${language}: keyboard focus remains visible below the sticky heading when a favorite moves to the first and back to the last row`,
  });

  // Keep the search, list dimensions and focus identical. Only the active filter changes.
  await page.evaluate(() => {
    const f = window.fixture;
    f.publish({
      locationPreferences: {
        ...f.snapshot.locationPreferences,
        favoriteIds: f.snapshot.locations.map((location) => location.id),
      },
    });
  });
  const filters = page.locator(".location-filters");
  for (const forcedColors of ["none", "active"]) {
    await page.emulateMedia({ forcedColors });
    assert.equal(
      await page.evaluate(() => matchMedia("(forced-colors: active)").matches),
      forcedColors === "active",
    );
    const images = [];
    for (const id of ["allLocationsFilter", "favoriteLocationsFilter"]) {
      await page.locator("#" + id).click();
      await search.focus();
      await page.mouse.move(1, 1);
      await rendered(page);
      assert.equal(await filters.locator('[aria-pressed="true"]').getAttribute("id"), id);
      images.push(await filters.screenshot({ animations: "disabled" }));
    }
    assert.equal(
      images[0].equals(images[1]),
      false,
      `${language}: indistinguishable filters with forced colors ${forcedColors}`,
    );
  }
  report.checks.push({
    passed: true,
    name: `${language}: the active filter remains visually distinct with normal and forced colors`,
  });
  await page.close();
}

async function reviewPopupDesign() {
  const design = { screenshots: [], measurements: [] };
  report.design = design;
  const location = (id, city, countryCode) => ({
    id,
    displayName: city,
    city,
    countryCode,
    supportedProtocols: ["browser_proxy"],
  });
  const locations = [
    location("fr", "Paris", "FR"),
    location("de", "Frankfurt", "DE"),
    location("de2", "Frankfurt 2", "DE"),
    location("us", "New York", "US"),
  ];
  for (const language of ["fr", "en", "de", "ar"]) {
    const page = await open();
    await page.evaluate(
      ({ language, locations }) =>
        window.fixture.publish({
          languagePreference: language,
          effectiveLanguage: language,
          locations,
          devices: [
            {
              deviceId: "design-browser",
              name: "FuzeVPN · Desktop",
              kind: "browser",
              createdAt: "2026-09-30T12:00:00Z",
              profiles: [],
            },
            {
              deviceId: "design-phone",
              name: "FuzeVPN · Mobile",
              kind: "vpn",
              createdAt: "2026-09-29T12:00:00Z",
              profiles: [],
            },
          ],
          currentDeviceId: "design-browser",
          locationPreferences: {
            favoriteIds: ["fr"],
            unavailableFavoriteIds: ["unavailable-fixture"],
            recentIds: ["de", "fr"],
            automatic: false,
            recommendedLocationId: "fr",
          },
        }),
      { language, locations },
    );
    await page.waitForFunction((language) => document.documentElement.lang === language, language);
    const capture = async (state, selectors) => {
      await rendered(page);
      await page.evaluate(() => document.fonts.ready);
      const measurement = await inspectDesign(page, selectors);
      assert.equal(measurement.direction, language === "ar" ? "rtl" : "ltr");
      design.measurements.push({ language, state, ...measurement });
      const name = `design-${language}-${state}.png`;
      await page.screenshot({ path: join(output, name), fullPage: true, animations: "disabled" });
      design.screenshots.push(name);
    };
    const main = {
      text: [
        "#statusLabel",
        "#statusDetail",
        "#mainView .card-label",
        "#mainView .card-value",
        "#publicIp",
        "#subscriptionExpiry",
        ".privacy-note",
        "#protectButton",
        "#changeLocationButton",
      ],
      controls: ["#settingsButton", "#changeLocationButton", "#refreshSubscriptionButton"],
      primary: ["#protectButton"],
      inView: ["fr", "en"].includes(language) ? ["#protectButton"] : [],
    };
    await capture("connected", main);
    await page.evaluate(() =>
      window.fixture.publish({
        status: "disconnected",
        protected: false,
        activeLocationId: null,
        protectionRequested: false,
        network: { ...window.fixture.snapshot.network, mode: "direct", locationId: null },
      }),
    );
    await capture("disconnected", main);
    await page.evaluate(() =>
      window.fixture.publish({
        status: "blocked",
        protectionRequested: true,
        trafficBlocked: true,
        blockingScope: "all",
        error: "network_error",
        nextRetryAt: Date.now() + 60_000,
      }),
    );
    await capture("recovery", {
      text: ["#recoveryPanel > p", "#errorMessage", "#retryButton", "#recoveryDisconnectButton"],
      primary: ["#retryButton", "#recoveryDisconnectButton"],
    });
    // Another extension holds the proxy: the panel explains it, and why on request.
    await page.evaluate(() =>
      window.fixture.publish({
        status: "error",
        trafficBlocked: false,
        blockingScope: "unverified",
        error: "proxy_controlled_by_extension",
        nextRetryAt: null,
      }),
    );
    await page.locator("#recoveryWhy summary").waitFor({ state: "visible" });
    const conflict = {
      text: [
        "#recoveryPanel > p",
        "#recoveryWhy summary",
        "#retryButton",
        "#recoveryDisconnectButton",
      ],
      controls: ["#recoveryWhy summary"],
      primary: ["#retryButton", "#recoveryDisconnectButton"],
      inView: ["#retryButton", "#recoveryDisconnectButton"],
    };
    await capture("conflict", conflict);
    await page.locator("#recoveryWhy summary").click();
    const explained = { ...conflict, text: [...conflict.text, "#recoveryWhy p"] };
    await capture("conflict-explained", explained);
    const theme = await page.evaluate(() => {
      const before = document.documentElement.dataset.theme ?? null;
      document.documentElement.dataset.theme = "dark";
      return before;
    });
    await capture("conflict-explained-dark", explained);
    await page.evaluate((theme) => {
      if (theme === null) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = theme;
    }, theme);
    await page.evaluate(() =>
      window.fixture.publish({
        status: "connected",
        protected: true,
        activeLocationId: "fr",
        protectionRequested: true,
        trafficBlocked: false,
        blockingScope: "none",
        error: null,
        nextRetryAt: null,
        network: { ...window.fixture.snapshot.network, mode: "vpn", locationId: "fr" },
      }),
    );
    await page.locator("#settingsButton").click();
    await page.locator("#languageSelect").focus();
    await page.keyboard.press("Tab");
    design.measurements.push({
      language,
      state: "settings-keyboard-focus",
      focus: await inspectKeyboardFocus(page),
    });
    await capture("settings", {
      text: [
        "#settingsTitle",
        "#settingsPanel .settings-section-title",
        "#settingsPanel .muted",
        "#settingsPanel .setting-label span",
      ],
      controls: [
        "#closeSettingsButton",
        "#adBlockingEnabled",
        "#killSwitchEnabled",
        "#webRtcProtectionEnabled",
      ],
    });
    await page.locator("#manageDevicesButton").click();
    await page.locator("#devicesDialog").waitFor({ state: "visible" });
    await capture("devices", {
      text: [
        "#devicesTitle",
        ".device-name",
        ".device-meta",
        ".device-current",
        ".delete-device-button",
      ],
      controls: ["#closeDevicesButton", "#refreshDevicesButton", ".delete-device-button"],
    });
    await page.locator("#closeDevicesButton").click();
    await page.locator("#manageExclusionsButton").click();
    await page.locator("#exclusionsDialog").waitFor({ state: "visible" });
    await capture("exclusions", {
      text: [
        "#exclusionsDialog h2",
        "#exclusionsDialog .muted",
        ".exclusion-help",
        ".exclusion-state",
      ],
      controls: ["#closeExclusionsButton", "#exclusionInput", ".exclusion-subdomains"],
    });
    await page.keyboard.press("Escape");
    await page.locator("#closeSettingsButton").click();
    await page.locator("#changeLocationButton").click();
    await page.locator("#locationSearch").waitFor({ state: "visible" });
    const selector = {
      text: [
        "#locationDialogTitle",
        ".option-title",
        ".option-country",
        "#locationHierarchyHelp",
        ".location-filters button",
      ],
      controls: [
        "#closeLocationButton",
        "#refreshLocationsButton",
        ".location-disclosure",
        ".location-favorite",
      ],
    };
    await capture("locations", selector);
    await page.locator("#favoriteLocationsFilter").click();
    await capture("favorites", {
      ...selector,
      text: [...selector.text, ".location-unavailable-label"],
    });
    await page.locator("#allLocationsFilter").click();
    await page.locator("#locationSearch").fill("No matching destination");
    await capture("locations-search-empty", {
      ...selector,
      text: [...selector.text, "#locationEmpty"],
    });
    await page.locator("#locationSearch").fill("");
    await page.evaluate(() => window.fixture.publish({ locations: [] }));
    await capture("locations-catalog-empty", {
      ...selector,
      text: [...selector.text, "#locationEmpty"],
    });
    await page.locator("#closeLocationButton").click();
    design.reducedMotion = await inspectReducedMotion(page);
    await page.emulateMedia({ forcedColors: "active" });
    await page.locator("#settingsButton").click();
    const switchStyle = await page.locator("#killSwitchEnabled").evaluate((node) => ({
      appearance: getComputedStyle(node).appearance,
      decorativeThumb: getComputedStyle(node, "::before").display,
    }));
    assert.notEqual(switchStyle.appearance, "none");
    assert.equal(switchStyle.decorativeThumb, "none");
    await page.locator("#closeSettingsButton").click();
    await page.emulateMedia({ forcedColors: "none" });
    await page.evaluate(() =>
      window.fixture.publish({
        profile: null,
        subscription: null,
        status: "logged_out",
        protected: false,
        protectionRequested: false,
        webRtcProtected: false,
        activeLocationId: null,
        devices: [],
        error: null,
        logoutOutcome: null,
      }),
    );
    await page.locator("#loginView").waitFor({ state: "visible" });
    await capture("login", {
      text: ["#loginView h1", "#loginView .muted", "#webLoginHelp", "#loginButton", "#loginView a"],
      controls: ["#settingsButton"],
      primary: ["#loginButton"],
      inView: ["fr", "en"].includes(language) ? ["#loginButton"] : [],
    });
    report.checks.push({
      passed: true,
      name: `${language}: design captures cover every popup view with readable contrast, usable targets, no horizontal overflow, reduced motion and system color support`,
    });
    await page.close();
  }
}
try {
  await reviewSubscriptionRecovery();
  for (const language of ["fr", "fa"]) await reviewLocationSearchAndFocus(language);
  let page = await open();
  const unchanged = {};
  const observe = async (view) => {
    unchanged[`${view}, poll`] = await pageWrites(page, samePoll(page));
    unchanged[`${view}, publication`] = await pageWrites(page, samePublication(page));
  };
  await observe("main view");
  await page.locator("#changeLocationButton").click();
  await rendered(page);
  await observe("locations");
  await page.locator("#closeLocationButton").click();
  await page.locator("#settingsButton").click();
  await rendered(page);
  await observe("settings");
  await page.locator("#manageDevicesButton").click();
  await rendered(page);
  await observe("devices");
  await page.locator("#closeDevicesButton").click();
  await page.locator("#manageExclusionsButton").click();
  await rendered(page);
  await observe("exclusions");
  assert.deepEqual(
    Object.fromEntries(Object.entries(unchanged).filter(([, written]) => written.length > 0)),
    {},
  );
  report.checks.push({
    passed: true,
    name: "A reply or a publication which changes nothing writes nothing in the page, in any view",
    actual: Object.keys(unchanged),
  });
  await page.close();

  const protectedStatus = (expected) =>
    document.getElementById("statusLabel").textContent === expected &&
    !document.getElementById("mainView").classList.contains("hidden");

  // The worker does not answer the first read: nothing says whether an account is signed in.
  page = await openWith({ failTypes: ["get_snapshot"] });
  await page.waitForFunction(() => !document.querySelector("main.shell").hasAttribute("data-boot"));
  await rendered(page);
  const unanswered = await startView(page);
  await page.screenshot({ animations: "disabled", path: join(output, "first-read-failed.png") });
  assert.deepEqual(unanswered, {
    boot: null,
    waiting: false,
    welcome: false,
    signInForm: false,
    mainView: false,
    failure: catalog.extensionCommunicationError.message,
    retry: catalog.retryConnection.message,
    retryEnabled: true,
  });
  await page.evaluate(() => {
    window.fixture.failTypes = [];
  });
  await page.locator("#retryButton").click();
  await page.waitForFunction(protectedStatus, catalog.statusProtected.message);
  assert.equal(
    await page
      .locator("main.shell")
      .evaluate((shell) => shell.hasAttribute("data-account-unknown")),
    false,
  );
  assert.equal(
    await page.evaluate(() => window.fixture.commands.includes("retry_connection")),
    false,
  );
  report.checks.push({
    passed: true,
    name: "A first read which fails shows the failure and a button which tries again, not the invitation to sign in; the account found is then shown without a new connection",
    actual: unanswered,
  });
  await page.close();

  // The worker is slow to answer the first read.
  page = await openWith({ heldType: "get_snapshot" });
  await page.waitForFunction(() => Boolean(window.fixture.held));
  const early = await startView(page);
  assert.deepEqual(
    { boot: early.boot, waiting: early.waiting, welcome: early.welcome, mainView: early.mainView },
    { boot: "", waiting: false, welcome: false, mainView: false },
  );
  await page.waitForFunction(
    () => document.querySelector("main.shell").getAttribute("data-boot") === "waiting",
  );
  const slow = await startView(page);
  await page.screenshot({ animations: "disabled", path: join(output, "first-read-slow.png") });
  await page.locator("#settingsButton").click();
  assert.equal(await page.locator("#accountSettings").isVisible(), false);
  assert.equal(await page.locator("#logoutButton").isVisible(), false);
  assert.deepEqual(
    {
      waiting: slow.waiting,
      welcome: slow.welcome,
      signInForm: slow.signInForm,
      mainView: slow.mainView,
      failure: slow.failure,
    },
    { waiting: true, welcome: false, signInForm: false, mainView: false, failure: null },
  );
  await page.evaluate(() => window.fixture.held());
  await page.locator("#accountSettings").waitFor({ state: "visible" });
  await page.waitForFunction(() => window.fixture.commands.includes("refresh_ad_blocking"));
  await page.locator("#closeSettingsButton").click();
  await page.waitForFunction(protectedStatus, catalog.statusProtected.message);
  assert.equal((await startView(page)).waiting, false);
  report.checks.push({
    passed: true,
    name: "A first answer which is slow is waited for in the open: neither view is shown before it, and the main view is shown with it",
    actual: slow,
  });
  await page.close();

  // The worker never answers the first read.
  page = await openWith({ heldType: "get_snapshot" });
  const opened = Date.now();
  await page.waitForFunction(
    () => !document.getElementById("loginErrorBanner").classList.contains("hidden"),
    null,
    { timeout: 20_000 },
  );
  const reportedAfter = Date.now() - opened;
  assert.ok(reportedAfter >= 9_000 && reportedAfter < 15_000, String(reportedAfter));
  const silent = await startView(page);
  assert.deepEqual(silent, unanswered);
  // Its answer, when it comes at last, is shown.
  await page.evaluate(() => window.fixture.held());
  await page.waitForFunction(protectedStatus, catalog.statusProtected.message);
  assert.equal((await startView(page)).failure, null);
  report.checks.push({
    passed: true,
    name: "A worker which says nothing for ten seconds is reported as not answering, and its late answer is still shown",
    actual: { reportedAfterMs: reportedAfter },
  });
  await page.close();

  // A control is disabled while the worker has not answered its own action, and the
  // browser then takes the keyboard focus from it.
  const focusAfter = {};
  const keyboardAction = async (
    name,
    selector,
    key,
    held,
    prepare = async () => {},
    // What the worker publishes while it works, and once it has finished.
    [during, after] = [],
  ) => {
    page = await open();
    await prepare();
    await page.evaluate((type) => {
      window.fixture.heldType = type;
    }, held);
    await page.locator(selector).focus();
    await page.keyboard.press(key);
    await page.waitForFunction(() => Boolean(window.fixture.held));
    if (during) await page.evaluate(during);
    await page.waitForFunction((control) => document.querySelector(control).disabled, selector);
    await page.evaluate(() => window.fixture.held());
    if (after) await page.evaluate(after);
    await page.waitForFunction((control) => !document.querySelector(control).disabled, selector);
    await rendered(page);
    focusAfter[name] = await page.evaluate(() => `#${document.activeElement.id}`);
    assert.equal(focusAfter[name], selector, name);
    await page.close();
  };
  const openSettings = () => page.locator("#settingsButton").click();
  await keyboardAction(
    "subscription refresh",
    "#refreshSubscriptionButton",
    "Enter",
    "refresh_account",
  );
  await keyboardAction("disconnection", "#protectButton", "Enter", "disconnect", undefined, [
    () => window.fixture.publish({ status: "disconnecting" }),
    () =>
      window.fixture.publish({
        status: "disconnected",
        protected: false,
        protectionRequested: false,
        activeLocationId: null,
      }),
  ]);
  await keyboardAction(
    "kill switch",
    "#killSwitchEnabled",
    "Space",
    "update_security_preferences",
    openSettings,
  );
  await keyboardAction(
    "device list refresh",
    "#refreshDevicesButton",
    "Enter",
    "refresh_devices",
    async () => {
      await openSettings();
      await page.locator("#manageDevicesButton").click();
      await page.waitForFunction(() => !document.getElementById("refreshDevicesButton").disabled);
    },
  );
  await keyboardAction(
    "location list refresh",
    "#refreshLocationsButton",
    "Enter",
    "refresh_locations",
    async () => {
      await page.locator("#changeLocationButton").click();
      await page.waitForFunction(() => !document.getElementById("refreshLocationsButton").disabled);
    },
  );
  await keyboardAction(
    "site exclusions switch",
    "#exclusionsEnabled",
    "Space",
    "update_site_exclusions",
    async () => {
      const saved = {
        revision: 3,
        enabled: true,
        entries: [{ domain: "example.com", includeSubdomains: true }],
      };
      await page.evaluate((saved) => {
        window.fixture.applyExclusions = true;
        window.fixture.publish({
          siteExclusions: { saved, applied: saved, pending: false, error: false },
        });
      }, saved);
      await openSettings();
      await page.locator("#manageExclusionsButton").click();
    },
  );
  report.checks.push({
    passed: true,
    name: "A control disabled while its own keyboard action is pending has the focus again once the worker answered",
    actual: focusAfter,
  });
  page = await open();
  await page.evaluate(() => {
    const f = window.fixture;
    f.commands = [];
    f.requests = [];
    f.publish({
      status: "disconnected",
      protected: false,
      protectionRequested: false,
      trafficBlocked: false,
      activeLocationId: null,
      error: null,
      nextRetryAt: null,
      blockingScope: "none",
    });
    f.heldType = "connect";
  });
  await rendered(page);
  await page.locator("#protectButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate(() =>
    window.fixture.publish({
      status: "connecting",
      protected: false,
      protectionRequested: true,
      trafficBlocked: true,
      blockingScope: "all",
    }),
  );
  await rendered(page);
  async function assertProgress(expectedStatus) {
    assert.equal(await page.locator("#recoveryPanel").isVisible(), false);
    assert.equal(await page.locator("#statusCard").isVisible(), true);
    assert.equal(await page.locator("#statusLabel").textContent(), expectedStatus);
    assert.equal((await status(page)).orb, "status-orb reconnecting");
    assert.notEqual(
      await page.locator("#statusLabel").textContent(),
      catalog.statusProtected.message,
    );
    assert.equal(await page.locator("#protectButton").textContent(), catalog.disconnect.message);
    assert.equal(await page.locator("#protectButton").isEnabled(), true);
    assert.equal(await page.locator("#changeLocationButton").isDisabled(), true);
    assert.equal(await page.locator("#retryButton").isVisible(), false);
    assert.equal(await page.locator("#errorBanner").isVisible(), false);
  }
  await assertProgress(catalog.statusConnecting.message);
  const connectionRequests = await page.evaluate(() =>
    window.fixture.requests.filter(({ type }) =>
      ["connect", "retry_connection", "select_location", "change_location"].includes(type),
    ),
  );
  assert.deepEqual(connectionRequests, [
    {
      type: "connect",
      locationId: "fr",
      automatic: false,
      accountContext: connected.accountContext,
    },
  ]);
  await page.screenshot({
    animations: "disabled",
    path: join(output, "POP-connecting-blocked-progress.png"),
  });
  await page.evaluate(() => {
    window.fixture.publish({
      status: "connected",
      protected: true,
      activeLocationId: "fr",
      trafficBlocked: false,
      blockingScope: "none",
    });
    window.fixture.held();
    window.fixture.held = null;
  });
  await rendered(page);
  assert.equal((await status(page)).orb, "status-orb connected");
  assert.equal(await page.locator("#recoveryPanel").isVisible(), false);
  report.checks.push({
    passed: true,
    name: "A held initial connection shows amber progress while traffic is blocked, keeps disconnect available and sends no automatic retry",
  });
  for (const transition of [
    {
      status: "refreshing",
      protected: false,
      trafficBlocked: true,
      blockingScope: "all",
      label: "statusRefreshing",
    },
    {
      status: "refreshing",
      protected: true,
      trafficBlocked: false,
      blockingScope: "none",
      label: "statusRefreshing",
    },
    {
      status: "connecting",
      protected: true,
      trafficBlocked: false,
      blockingScope: "none",
      label: "statusChanging",
    },
  ]) {
    const { label, ...patch } = transition;
    await page.evaluate((patch) => window.fixture.publish(patch), patch);
    await rendered(page);
    await assertProgress(catalog[label].message);
  }
  assert.equal(
    await page.evaluate(
      () => window.fixture.commands.filter((type) => type === "retry_connection").length,
    ),
    0,
  );
  report.checks.push({
    passed: true,
    name: "Session renewal and location changes use their existing progress translations without claiming green protection",
  });
  await page.evaluate(() =>
    window.fixture.publish({
      status: "connecting",
      protected: false,
      trafficBlocked: true,
      blockingScope: "unverified",
      error: null,
    }),
  );
  await rendered(page);
  assert.equal(await page.locator("#recoveryPanel").isVisible(), true);
  assert.equal(
    await page.locator("#recoveryStatus").textContent(),
    catalog.securityBlockUnverified.message,
  );
  await page.evaluate(() =>
    window.fixture.publish({
      status: "refreshing",
      blockingScope: "all",
      error: "proxy_unavailable",
    }),
  );
  await rendered(page);
  assert.equal(await page.locator("#recoveryPanel").isVisible(), true);
  assert.equal(await page.locator("#errorBanner").isVisible(), true);
  await page.evaluate(() =>
    window.fixture.publish({
      status: "blocked",
      protected: false,
      trafficBlocked: true,
      blockingScope: "all",
      error: "proxy_unavailable",
    }),
  );
  await rendered(page);
  assert.equal(await page.locator("#recoveryPanel").isVisible(), true);
  assert.equal(await page.locator("#statusCard").isVisible(), false);
  assert.equal(
    await page.locator("#recoveryStatus").textContent(),
    catalog.statusBlockedAction.message,
  );
  assert.equal(await page.locator("#retryButton").isEnabled(), true);
  assert.equal(await page.locator("#recoveryHelp").textContent(), catalog.recoveryHelp.message);
  assert.equal(await page.locator("#recoveryHelp").isVisible(), true);
  assert.equal(await page.locator("#recoveryWhy").isVisible(), false);
  assert.equal(await page.locator("#errorBanner").isVisible(), true);
  await page.evaluate(() =>
    window.fixture.publish({
      error: "invalid_location",
      selectedLocationId: null,
      activeLocationId: null,
    }),
  );
  await rendered(page);
  assert.equal(
    await page.locator("#errorMessage").textContent(),
    catalog.error_invalid_location.message,
  );
  assert.equal(await page.locator("#recoveryPanel").isVisible(), true);
  assert.equal(await page.locator("#retryButton").isDisabled(), true);
  report.checks.push({
    passed: true,
    name: "An unverified route and actual reconnect errors retain recovery; an invalid-location error stays visible",
  });
  await page.close();
  page = await open();
  await page.evaluate(() => {
    window.fixture.failTypes = ["refresh_network"];
    window.dispatchEvent(new Event("online"));
  });
  await rendered(page);
  const failedObservation = await status(page);
  assert.equal(failedObservation.orb, "status-orb connected");
  assert.equal(failedObservation.errorVisible, false);
  assert.equal(failedObservation.recoveryVisible, false);
  assert.equal(await page.locator("#protectButton").isEnabled(), true);
  assert.equal(await page.locator("#protectButton").isVisible(), true);
  report.checks.push({
    id: "POP-01",
    passed: true,
    name: "An optional IP messaging failure preserves protection display and disconnect controls",
    actual: failedObservation,
  });
  await page.screenshot({
    animations: "disabled",
    path: join(output, "POP-01-optional-ip-failure.png"),
  });
  await page.evaluate(() => {
    window.fixture.failTypes = [];
    window.fixture.responsePatches.refresh_network = { status: "malformed" };
    window.dispatchEvent(new Event("online"));
  });
  await rendered(page);
  assert.equal((await status(page)).orb, "status-orb connected");
  assert.equal((await status(page)).errorVisible, false);
  assert.equal(await page.locator("#protectButton").isEnabled(), true);
  report.checks.push({
    passed: true,
    name: "A malformed optional IP response leaves the confirmed VPN state usable",
  });
  await page.evaluate(() => {
    delete window.fixture.responsePatches.refresh_network;
    window.fixture.publish({
      status: "connected",
      network: { ...window.fixture.snapshot.network, status: "checking" },
    });
  });
  await rendered(page);
  assert.match(await page.locator("#publicIp").textContent(), /203\.0\.113\.7/);
  await page.evaluate(() =>
    window.fixture.publish({
      network: { ...window.fixture.snapshot.network, status: "unavailable", ip: null },
    }),
  );
  await rendered(page);
  assert.equal(
    await page.locator("#publicIp").textContent(),
    `${catalog.vpnIp.message} · ${catalog.ipUnavailable.message}`,
  );
  assert.equal((await status(page)).orb, "status-orb connected");
  report.checks.push({
    passed: true,
    name: "The same-route IPv4 remains visible during refresh and is cleared after both providers fail",
  });
  await page.evaluate(() => {
    delete window.fixture.responsePatches.refresh_network;
    window.fixture.publish({ status: "connected" });
    window.fixture.failTypes = ["refresh_account"];
  });
  await page.locator("#refreshSubscriptionButton").click();
  await page.waitForFunction(
    () => !document.getElementById("errorBanner").classList.contains("hidden"),
  );
  assert.equal((await status(page)).recoveryVisible, true);
  report.checks.push({
    passed: true,
    name: "A failed account command still triggers the existing global communication recovery",
  });
  await page.evaluate(() => {
    window.fixture.failTypes = [];
    window.fixture.publish({});
  });
  await rendered(page);
  assert.equal((await status(page)).orb, "status-orb connected");
  assert.equal((await status(page)).errorVisible, false);
  report.checks.push({
    passed: true,
    name: "A valid broadcast restores verified protection after communication recovers",
  });
  await page.close();

  page = await open();
  await page.evaluate(() => {
    window.fixture.publish({
      status: "disconnected",
      protected: false,
      protectionRequested: false,
      activeLocationId: null,
      network: {
        ...window.fixture.snapshot.network,
        mode: "direct",
        locationId: null,
        ip: "198.51.100.42",
      },
    });
    window.fixture.failTypes = ["update_security_preferences", "refresh_account"];
  });
  await rendered(page);
  assert.match(await page.locator("#publicIp").textContent(), /198\.51\.100\.42/);
  await page.locator("#settingsButton").click();
  await page.locator("#killSwitchEnabled").click();
  await rendered(page);
  assert.equal(
    await page.locator("#recoveryStatus").textContent(),
    catalog.securityBlockUnverified.message,
  );
  await page.locator("#closeSettingsButton").click();
  await page.locator("#refreshSubscriptionButton").click();
  await page.waitForFunction(
    () =>
      document.getElementById("refreshSubscriptionButton").getAttribute("aria-busy") === "false",
  );
  await rendered(page);
  assert.equal(
    await page.locator("#publicIp").textContent(),
    `${catalog.publicIp.message} · ${catalog.ipUnavailable.message}`,
  );
  assert.equal(
    await page.locator("#recoveryStatus").textContent(),
    catalog.securityBlockUnverified.message,
  );
  assert.equal((await status(page)).errorVisible, true);
  report.checks.push({
    passed: true,
    name: "Local rerenders after failed settings and account requests cannot restore an old direct IP or a verified recovery state",
  });
  await page.close();

  page = await open();
  await page.evaluate(() =>
    window.fixture.emit({ ...window.fixture.snapshot, status: "malformed" }),
  );
  await rendered(page);
  const malformed = await status(page);
  assert.equal(malformed.errorVisible, true);
  assert.notEqual(malformed.orb, "status-orb connected");
  assert.equal(malformed.recoveryVisible, true);
  report.checks.push({
    id: "POP-01-related",
    passed: true,
    name: "A malformed broadcast removes the stale green protection state and shows communication recovery",
    actual: malformed,
  });
  await page.screenshot({
    animations: "disabled",
    path: join(output, "POP-01-malformed-state-green.png"),
  });
  await page.close();

  page = await open();
  await page.evaluate(() => {
    window.fixture.heldType = "refresh_account";
  });
  await page.locator("#refreshSubscriptionButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate(() =>
    window.fixture.publish({
      status: "blocked",
      protected: false,
      trafficBlocked: true,
      blockingScope: "all",
      error: "proxy_unavailable",
    }),
  );
  await page.locator("#recoveryPanel").waitFor({ state: "visible" });
  const before = await status(page);
  await page.evaluate(() => window.fixture.held());
  await rendered(page);
  const after = await status(page);
  assert.equal(before.recoveryVisible, true);
  assert.equal(after.recoveryVisible, true);
  assert.notEqual(after.status, catalog.statusProtected.message);
  report.checks.push({
    id: "POP-02",
    passed: true,
    name: "A stale successful response cannot overwrite a newer blocked state",
    before,
    after,
  });
  await page.screenshot({
    animations: "disabled",
    path: join(output, "POP-02-stale-response.png"),
  });
  await page.close();

  page = await open();
  await page.locator("#settingsButton").click();
  await page.locator("#manageExclusionsButton").click();
  await page.locator("#exclusionInput").fill("example.com");
  await page.evaluate(() => {
    window.fixture.heldType = "update_site_exclusions";
  });
  await page.locator("#addExclusionButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate(() => window.fixture.publish({}));
  await rendered(page);
  await page.evaluate(() => window.fixture.held());
  await page.waitForFunction(() => !document.getElementById("exclusionInput").disabled);
  assert.equal(await page.locator("#exclusionsDialog").isVisible(), true);
  assert.equal(await page.locator("#exclusionInput").inputValue(), "example.com");
  report.checks.push({
    passed: true,
    name: "An obsolete successful exclusions response preserves the open dialog and its draft",
  });
  await page.close();

  page = await open();
  const payload = '<img src=x onerror="window.injected=true">';
  await page.evaluate(
    (payload) =>
      window.fixture.publish({
        locations: [
          {
            ...window.fixture.snapshot.locations[0],
            displayName: payload,
            countryCode: "<script>",
          },
        ],
        profile: { ...window.fixture.snapshot.profile, email: payload },
        devices: [
          {
            deviceId: "d",
            name: payload,
            kind: "vpn",
            createdAt: "2026-01-01T00:00:00Z",
            profiles: [],
          },
        ],
      }),
    payload,
  );
  await rendered(page);
  assert.match(await page.locator("#locationName").textContent(), /<img/);
  assert.equal(await page.locator("#locationName img").count(), 1);
  assert.equal(await page.evaluate(() => Boolean(window.injected)), false);
  report.checks.push({
    id: "PASS-DOM",
    passed: true,
    name: "Location, account and device text payloads remain inert text",
  });
  const colors = await page.evaluate(() => ({
    focus: getComputedStyle(document.getElementById("settingsButton")).outlineColor,
    country: getComputedStyle(document.querySelector(".option-country")).color,
  }));
  report.colors = colors;
  await page.locator("#settingsButton").focus();
  await page.keyboard.press("Tab");
  const focused = await inspectKeyboardFocus(page);
  report.keyboardFocus = focused;
  report.checks.push({
    passed: true,
    name: "Keyboard focus is visible, opaque and has at least 3:1 contrast",
  });
  await page.close();

  page = await open();
  await page.evaluate(() => {
    window.fixture.publish({ error: "proxy_creation_uncertain", status: "connected" });
    window.fixture.heldType = "retry_connection";
  });
  await page.locator("#retryUncertainConnectionButton").waitFor({ state: "visible" });
  assert.equal(await page.locator("#retryUncertainConnectionButton").isEnabled(), true);
  assert.equal(await page.locator("#statusLabel").textContent(), catalog.statusProtected.message);
  assert.equal(await page.locator("#recoveryPanel").isVisible(), false);
  await page.locator("#retryUncertainConnectionButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  assert.equal(await page.locator("#retryUncertainConnectionButton").isDisabled(), true);
  await page.locator("#retryUncertainConnectionButton").dispatchEvent("click");
  assert.equal(
    await page.evaluate(
      () => window.fixture.commands.filter((type) => type === "retry_connection").length,
    ),
    1,
  );
  assert.equal(await page.locator("#statusLabel").textContent(), catalog.statusProtected.message);
  await page.evaluate(() => window.fixture.held());
  await page.waitForFunction(
    () => !document.getElementById("retryUncertainConnectionButton").disabled,
  );
  await page.evaluate(() => window.fixture.publish({ error: null }));
  await page.locator("#retryUncertainConnectionButton").waitFor({ state: "hidden" });
  report.checks.push({
    passed: true,
    name: "An uncertain renewal offers one guarded manual retry while preserving the previous protected connection",
  });
  await page.close();

  for (const limit of [1, 5, 12]) {
    const numbers = new Intl.NumberFormat(connected.effectiveLanguage);
    page = await open();
    await page.evaluate((limit) => {
      window.fixture.publish({ deviceLimit: null });
      window.fixture.heldType = "refresh_devices";
      window.fixture.responsePatches.refresh_devices = { deviceLimit: limit };
    }, limit);
    await rendered(page);
    await page.locator("#settingsButton").click();
    await page.locator("#manageDevicesButton").click();
    await page.waitForFunction(() => Boolean(window.fixture.held));
    assert.equal(
      await page.locator("#deviceCount").textContent(),
      catalog.deviceQuotaLoading.message,
    );
    await page.evaluate(() => window.fixture.held());
    await page.waitForFunction(
      (expected) => document.getElementById("deviceCount").textContent === expected,
      catalog.deviceCount.message
        .replace("$1", numbers.format(0))
        .replace("$2", numbers.format(limit)),
    );
    report.checks.push({
      passed: true,
      name: `Unknown device quota stays pending until the server returns limit ${limit}`,
    });
    await page.close();
  }

  const loggedOut = {
    webLoginPending: false,
    profile: null,
    status: "logged_out",
    protected: false,
    protectionRequested: false,
    activeLocationId: null,
    trafficBlocked: false,
    error: null,
    devices: [],
    deviceLimit: null,
  };

  page = await open();
  await page.evaluate((loggedOut) => {
    const f = window.fixture;
    const recovered = structuredClone(f.snapshot);
    delete recovered.snapshotVersion;
    f.publish({
      ...loggedOut,
      status: "blocked",
      error: "storage_unavailable",
      selectedLocationId: null,
      locations: [],
      protectionRequested: true,
      trafficBlocked: true,
      blockingScope: "all",
    });
    f.responsePatches.get_snapshot = recovered;
    f.heldType = "get_snapshot";
    f.commands = [];
  }, loggedOut);
  await page.locator("#recoveryPanel").waitFor({ state: "visible" });
  assert.equal(await page.locator("#retryButton").textContent(), catalog.retryConnection.message);
  await page.locator("#retryButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  assert.equal(await page.locator("#retryButton").isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.fixture.commands), ["get_snapshot"]);
  await page.evaluate(() => window.fixture.held());
  await page.locator("#mainView").waitFor({ state: "visible" });
  assert.equal(await page.locator("#recoveryPanel").isVisible(), false);
  assert.equal(await page.locator("#accountEmail").textContent(), connected.profile.email);
  assert.equal(await page.evaluate(() => window.fixture.commands.includes("web_login")), false);
  report.checks.push({
    passed: true,
    name: "Storage recovery rereads the snapshot once and restores the account without a new login",
  });
  await page.close();

  for (const failure of ["web_login_cancelled", "web_login_denied"]) {
    page = await open();
    await page.evaluate(
      ({ loggedOut, failure }) => {
        const f = window.fixture;
        f.publish(loggedOut);
        f.heldType = "web_login";
        f.commandResults.web_login = { ok: false, commandError: failure };
        f.responsePatches.web_login = { error: failure };
      },
      { loggedOut, failure },
    );
    await page.locator("#loginView").waitFor({ state: "visible" });
    assert.equal(await page.locator("#email, #password").count(), 0);
    await page.locator("#loginButton").click();
    await page.waitForFunction(() => Boolean(window.fixture.held));
    assert.equal(await page.locator("#loginButton").isDisabled(), true);
    assert.equal(await page.locator("#webLoginStatus").isVisible(), true);
    assert.equal(await page.locator("#loginButton").getAttribute("aria-busy"), "true");
    await page.locator("#loginButton").evaluate((button) => button.click());
    assert.equal(
      await page.evaluate(
        () => window.fixture.requests.filter((request) => request.type === "web_login").length,
      ),
      1,
    );
    assert.deepEqual(
      await page.evaluate(() =>
        window.fixture.requests.find((request) => request.type === "web_login"),
      ),
      { type: "web_login", disconnectFirst: false },
    );
    await page.evaluate(() => window.fixture.held());
    await page.waitForFunction(() => !document.getElementById("loginButton").disabled);
    assert.equal(await page.locator("#webLoginStatus").isVisible(), false);
    await page.locator("#loginErrorBanner").waitFor({ state: "visible" });
    assert.equal(
      await page.locator("#loginErrorMessage").textContent(),
      catalog[`error_${failure}`].message,
    );
    report.checks.push({
      passed: true,
      name: `${failure}: one web-auth request without credential inputs, visible pending status and actionable failure`,
    });
    await page.close();
  }

  page = await open();
  await page.evaluate((loggedOut) => {
    const f = window.fixture;
    const signedIn = structuredClone(f.snapshot);
    delete signedIn.snapshotVersion;
    Object.assign(signedIn, {
      status: "disconnected",
      protected: false,
      protectionRequested: false,
      activeLocationId: null,
    });
    f.publish(loggedOut);
    f.responsePatches.web_login = signedIn;
    f.heldType = "web_login";
  }, loggedOut);
  await page.locator("#loginView").waitFor({ state: "visible" });
  await page.locator("#loginButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate(() => window.fixture.held());
  await page.locator("#mainView").waitFor({ state: "visible" });
  assert.equal(await page.locator("#email, #password").count(), 0);
  assert.equal(await page.locator("#accountEmail").textContent(), connected.profile.email);
  assert.equal(await page.evaluate(() => window.fixture.commands.includes("connect")), false);
  report.checks.push({
    passed: true,
    name: "An authoritative web sign-in restores the account without hidden credential fields or implicit VPN connection",
  });
  await page.close();

  page = await open();
  await page.evaluate((loggedOut) => {
    const f = window.fixture;
    f.newAccount = structuredClone(f.snapshot);
    delete f.newAccount.snapshotVersion;
    f.newAccount.profile.userId = "new-account";
    f.publish(loggedOut);
    f.responsePatches.web_login = f.newAccount;
    f.heldType = "web_login";
  }, loggedOut);
  await page.locator("#loginView").waitFor({ state: "visible" });
  await page.locator("#loginButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate((loggedOut) => {
    window.fixture.publish(window.fixture.newAccount);
    window.fixture.publish(loggedOut);
  }, loggedOut);
  await page.locator("#loginView").waitFor({ state: "visible" });
  await page.evaluate(() => window.fixture.held());
  await page.waitForFunction(() => !document.getElementById("loginButton").disabled);
  assert.equal(await page.locator("#loginView").isVisible(), true);
  assert.equal(await page.locator("#mainView").isVisible(), false);
  assert.equal(await page.locator("#loginErrorBanner").isVisible(), false);
  report.checks.push({
    passed: true,
    name: "A stale successful web-auth reply cannot replace the logged-out view after a newer account transition",
  });
  await page.close();

  page = await open();
  await page.evaluate((loggedOut) => {
    const f = window.fixture;
    f.publish({ ...loggedOut, webLoginPending: true });
    f.commands = [];
  }, loggedOut);
  await page.locator("#loginView").waitFor({ state: "visible" });
  assert.equal(await page.locator("#loginButton").isDisabled(), true);
  assert.equal(await page.locator("#webLoginStatus").isVisible(), true);
  await page.locator("#loginButton").evaluate((button) => button.click());
  assert.equal(await page.evaluate(() => window.fixture.commands.includes("web_login")), false);
  await page.evaluate((loggedOut) => window.fixture.publish(loggedOut), loggedOut);
  await page.waitForFunction(() => !document.getElementById("loginButton").disabled);
  report.checks.push({
    passed: true,
    name: "A pending worker authentication disables a reopened popup and releases its control after completion",
  });
  await page.close();

  page = await open();
  await page.evaluate((loggedOut) => {
    const f = window.fixture;
    f.publish({
      ...loggedOut,
      status: "blocked",
      trafficBlocked: true,
      protectionRequested: true,
      blockingScope: "all",
    });
    f.commandResults.web_login = { ok: false, commandError: "web_login_cancelled" };
    f.responsePatches.web_login = {
      error: "web_login_cancelled",
      trafficBlocked: false,
      protectionRequested: false,
      blockingScope: "none",
    };
  }, loggedOut);
  await page.locator("#loginView").waitFor({ state: "visible" });
  assert.equal(
    await page.locator("#webLoginButtonLabel").textContent(),
    catalog.webSignInDisconnect.message,
  );
  assert.equal(
    await page.locator("#webLoginHelp").textContent(),
    catalog.webSignInDisconnectHelp.message,
  );
  await page.locator("#loginButton").click();
  await page.waitForFunction(() => !document.getElementById("loginButton").disabled);
  assert.deepEqual(
    await page.evaluate(() =>
      window.fixture.requests.find((request) => request.type === "web_login"),
    ),
    { type: "web_login", disconnectFirst: true },
  );
  report.checks.push({
    passed: true,
    name: "Guarded reconnection exposes an explicit disconnect warning and sends its authorization only after a user action",
  });
  await page.close();

  for (const outcome of [
    { apiSession: "pending", proxySessions: "pending" },
    { apiSession: "unconfirmed", proxySessions: "confirmed" },
    { apiSession: "confirmed", proxySessions: "unconfirmed" },
    { apiSession: "confirmed", proxySessions: "confirmed" },
  ]) {
    page = await open();
    await page.evaluate(
      ({ loggedOut, outcome }) => window.fixture.publish({ ...loggedOut, logoutOutcome: outcome }),
      { loggedOut, outcome },
    );
    await page.locator("#logoutResult").waitFor({ state: "visible" });
    const labels = {
      pending: catalog.logoutRevocationPending.message,
      confirmed: catalog.logoutRevocationConfirmed.message,
      unconfirmed: catalog.logoutRevocationUnconfirmed.message,
    };
    assert.equal(await page.locator("#logoutApiStatus").textContent(), labels[outcome.apiSession]);
    assert.equal(
      await page.locator("#logoutProxyStatus").textContent(),
      labels[outcome.proxySessions],
    );
    assert.equal(await page.locator("#mainView").isVisible(), false);
    assert.equal(await page.locator("#accountEmail").textContent(), "");
    assert.equal(
      await page.locator("#logoutUnconfirmedHelp").isVisible(),
      Object.values(outcome).includes("unconfirmed"),
    );
    report.checks.push({
      passed: true,
      name: `Local logout distinguishes account ${outcome.apiSession} and proxy ${outcome.proxySessions}`,
    });
    await page.close();
  }

  page = await open();
  await page.evaluate((loggedOut) => {
    window.fixture.newAccount = structuredClone(window.fixture.snapshot);
    window.fixture.publish({
      ...loggedOut,
      logoutOutcome: { apiSession: "unconfirmed", proxySessions: "unconfirmed" },
    });
  }, loggedOut);
  await page.locator("#logoutResult").waitFor({ state: "visible" });
  for (const locale of SUPPORTED_LANGUAGES) {
    await page.evaluate((locale) => {
      window.fixture.publish({ languagePreference: locale, effectiveLanguage: locale });
    }, locale);
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
    await rendered(page);
    const directory = localeDirectory(locale);
    const translated = JSON.parse(
      await readFile(join(extension, `_locales/${directory}/messages.json`), "utf8"),
    );
    assert.equal(
      await page.locator("#logoutApiStatus").textContent(),
      translated.logoutRevocationUnconfirmed.message,
    );
    assert.equal(
      await page.locator("#logoutProxyStatus").textContent(),
      translated.logoutRevocationUnconfirmed.message,
    );
    const overflow = await page.locator("#logoutResult").evaluate((node) => {
      const box = node.getBoundingClientRect();
      return node.scrollWidth > node.clientWidth + 1 || box.left < 0 || box.right > innerWidth;
    });
    assert.equal(overflow, false, `Logout result overflow in ${locale}`);
    await page.screenshot({
      path: join(output, `logout-unconfirmed-${directory}.png`),
      animations: "disabled",
    });
  }
  report.checks.push({
    passed: true,
    name: "Remote logout uncertainty is localized in seventy languages without horizontal overflow",
  });
  await page.evaluate(() => {
    const stale = structuredClone(window.fixture.snapshot);
    const revision = window.fixture.snapshot.snapshotVersion;
    window.fixture.publish({
      ...window.fixture.newAccount,
      snapshotVersion: revision,
      profile: { ...window.fixture.newAccount.profile, userId: "new-account" },
      logoutOutcome: null,
    });
    window.fixture.emit(stale);
  });
  await page.locator("#mainView").waitFor({ state: "visible" });
  assert.equal(await page.locator("#logoutResult").isVisible(), false);
  assert.equal(await page.locator("#logoutApiStatus").textContent(), "");
  assert.equal(await page.locator("#logoutProxyStatus").textContent(), "");
  report.checks.push({
    passed: true,
    name: "A late logout outcome cannot restore an old warning after a newer account snapshot",
  });
  await page.close();

  page = await open();
  await page.evaluate(() =>
    window.fixture.publish({
      currentDeviceId: "current",
      devices: [
        {
          deviceId: "current",
          name: "Current browser",
          kind: "browser_extension",
          profiles: [],
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          deviceId: "remote",
          name: "Google Chrome",
          kind: "browser_extension",
          profiles: [],
          createdAt: "2026-01-02T00:00:00Z",
        },
        {
          deviceId: "phone",
          name: "Travel phone",
          kind: "vpn",
          profiles: [],
          createdAt: "2026-01-03T00:00:00Z",
        },
      ],
    }),
  );
  await page.locator("#settingsButton").click();
  await page.locator("#manageDevicesButton").click();
  const namedDevices = page.locator(".device-item");
  assert.equal(
    await namedDevices.nth(1).locator(".device-meta").first().textContent(),
    catalog.deviceKindBrowser.message,
  );
  for (const name of ["Current browser", "Google Chrome", "Travel phone"]) {
    assert.equal(
      await page
        .getByRole("button", {
          name: `${catalog.deleteDevice.message} — ${name}`,
          exact: true,
        })
        .count(),
      1,
    );
  }
  await page
    .getByRole("button", {
      name: `${catalog.deleteDevice.message} — Google Chrome`,
      exact: true,
    })
    .click();
  assert.match(await page.locator("#confirmationMessage").textContent(), /Google Chrome/);
  await page.locator("#confirmationCancelButton").click();
  assert.equal(await namedDevices.count(), 3);
  report.checks.push({
    passed: true,
    name: "Remote browser metadata remains generic and named delete controls identify the same device as their confirmation",
  });
  await page.close();

  page = await open();
  page.on("dialog", (dialog) => dialog.accept());
  await page.evaluate(() =>
    window.fixture.publish({
      currentDeviceId: "current",
      devices: [
        {
          deviceId: "remote",
          name: "Other browser",
          kind: "browser_extension",
          profiles: [],
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
  );
  await page.locator("#settingsButton").click();
  await page.locator("#manageDevicesButton").click();
  await page.waitForFunction(() => !document.getElementById("refreshDevicesButton").disabled);
  await page.evaluate(() => {
    window.fixture.heldType = "delete_device";
    window.fixture.commandResults.delete_device = { ok: false, commandError: "not_found" };
    window.fixture.responsePatches.delete_device = { error: "not_found" };
  });
  await page.locator(".delete-device-button").click();
  await page.locator("#confirmationAcceptButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate(() => window.fixture.publish({}));
  await rendered(page);
  assert.equal(await page.locator(".delete-device-button").isDisabled(), true);
  await page.locator(".delete-device-button").dispatchEvent("click");
  assert.equal(
    await page.evaluate(
      () => window.fixture.commands.filter((type) => type === "delete_device").length,
    ),
    1,
  );
  await page.evaluate(() => window.fixture.held());
  await page.waitForFunction(() => !document.querySelector(".delete-device-button").disabled);
  assert.equal(await page.locator("#devicesDialog").isVisible(), true);
  assert.equal(await page.locator("#devicesError").textContent(), catalog.error_not_found.message);
  assert.equal(await page.locator("#resetDeviceButton").count(), 0);
  await page.evaluate(() => {
    window.fixture.failTypes = ["refresh_devices", "delete_device"];
  });
  await page.locator("#refreshDevicesButton").click();
  await page.waitForFunction(() => !document.getElementById("refreshDevicesButton").disabled);
  assert.equal(await page.locator("#devicesDialog").isVisible(), true);
  // The refresh which failed says nothing of the refused deletion, whose device is
  // still listed: both are reported, each on its line.
  assert.equal(
    await page.locator("#devicesError").textContent(),
    `${catalog.extensionCommunicationError.message}\n${catalog.error_not_found.message}`,
  );
  assert.equal(
    await page
      .locator("#devicesError")
      .evaluate((banner) => banner.innerText.split("\n").filter(Boolean).length),
    2,
  );
  await page.locator(".delete-device-button").click();
  await page.locator("#confirmationAcceptButton").click();
  // The button is not disabled before the confirmed deletion starts either.
  await page.waitForFunction(
    () =>
      window.fixture.commands.filter((type) => type === "delete_device").length === 2 &&
      !document.querySelector(".delete-device-button").disabled,
  );
  assert.equal(await page.locator("#devicesDialog").isVisible(), true);
  // Asked again, the deletion reports its new failure in place of the previous one.
  assert.equal(
    await page.locator("#devicesError").textContent(),
    catalog.extensionCommunicationError.message,
  );
  report.checks.push({
    passed: true,
    name: "Pending device deletion survives unrelated rerenders, rejects duplicate clicks, and displays business/transport failures inside the modal, a refused deletion beside a failed refresh, without inviting local identity reset",
  });
  await page.close();

  page = await open();
  await page.evaluate(() => {
    const f = window.fixture;
    f.publish({
      locations: [
        ...f.snapshot.locations,
        {
          ...f.snapshot.locations[0],
          id: "de",
          displayName: "Berlin",
          city: "Berlin",
          countryCode: "DE",
        },
      ],
    });
    f.commandResults.change_location = { ok: false, commandError: "proxy_unavailable" };
  });
  await page.locator("#changeLocationButton").click();
  await page.locator("#locationSearch").fill("Berlin");
  await page.locator('button.location-option[data-focus-key="de"]').click();
  await page.locator("#locationPreferenceError").waitFor({ state: "visible" });
  assert.equal(await page.locator("#locationDialog").isVisible(), true);
  assert.match(await page.locator("#locationName").textContent(), /Paris/);
  await page.evaluate(() => {
    window.fixture.commandResults.change_location = { ok: false, superseded: true };
  });
  await page.locator('button.location-option[data-focus-key="de"]').click();
  await rendered(page);
  assert.equal(await page.locator("#locationDialog").isVisible(), true);
  // A choice which another change interrupted is told, without the previous failure.
  assert.equal(
    await page.locator("#locationPreferenceError").textContent(),
    catalog.previousLocationKept.message,
  );
  assert.match(await page.locator("#locationName").textContent(), /Paris/);
  await page.evaluate(() => {
    window.fixture.commandResults.change_location = { ok: true };
    window.fixture.heldType = "change_location";
  });
  await page.locator('button.location-option[data-focus-key="de"]').click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate(() => {
    window.fixture.publish({ error: "proxy_creation_uncertain" });
    window.fixture.held();
  });
  await page.locator("#locationDialog").waitFor({ state: "hidden" });
  assert.equal(
    await page.locator("#errorMessage").textContent(),
    catalog.error_proxy_creation_uncertain_active.message,
  );
  report.checks.push({
    passed: true,
    name: "Location failure keeps the modal and previous proxy, a superseded command says that the location is kept, and a stale snapshot does not erase the command result or newer state",
  });
  await page.close();

  // An ordinary refusal preserves the previous choice. A full server records
  // the requested target and mode while leaving the previous session active.
  for (const [automatic, failure] of [
    [true, "proxy_unavailable"],
    [false, "proxy_unavailable"],
    [true, "server_full"],
    [false, "server_full"],
  ]) {
    page = await open();
    const confirmedMode = failure === "server_full" ? automatic : !automatic;
    const selectedLocationId = failure === "server_full" ? "de" : "fr";
    await page.evaluate(
      ({ automatic, failure }) => {
        const f = window.fixture;
        f.publish({
          locations: [
            ...f.snapshot.locations,
            {
              ...f.snapshot.locations[0],
              id: "de",
              displayName: "Berlin",
              city: "Berlin",
              countryCode: "DE",
            },
          ],
          locationPreferences: {
            ...f.snapshot.locationPreferences,
            automatic: !automatic,
            recommendedLocationId: "de",
          },
        });
        const command = automatic ? "select_automatic_location" : "change_location";
        f.responsePatches[command] = { error: failure };
        if (failure === "server_full")
          Object.assign(f.responsePatches[command], {
            locations: f.snapshot.locations.filter(({ id }) => id !== "de"),
            locationPreferences: {
              ...f.snapshot.locationPreferences,
              automatic,
              recommendedLocationId: "fr",
            },
            selectedLocationId: "de",
          });
        f.commandResults[command] = { ok: false, commandError: failure };
      },
      { automatic, failure },
    );
    await page.locator("#changeLocationButton").click();
    if (!automatic) await page.locator("#locationSearch").fill("Berlin");
    await page
      .locator(
        automatic ? "#automaticLocationButton" : 'button.location-option[data-focus-key="de"]',
      )
      .click();
    await page.locator("#locationPreferenceError").waitFor({ state: "visible" });
    assert.equal(
      await page.locator("#locationPreferenceError").textContent(),
      catalog[`error_${failure}`].message,
    );
    assert.deepEqual(
      await page.evaluate(() =>
        window.fixture.requests.filter(({ type }) =>
          ["select_automatic_location", "change_location", "select_location"].includes(type),
        ),
      ),
      [
        automatic
          ? { type: "select_automatic_location", accountContext: connected.accountContext }
          : { type: "change_location", locationId: "de", accountContext: connected.accountContext },
      ],
    );
    assert.equal(await page.locator("#locationDialog").isVisible(), true);
    assert.equal(
      await page.locator("#automaticLocationButton").getAttribute("aria-pressed"),
      String(confirmedMode),
    );
    assert.match(await page.locator("#locationName").textContent(), /Paris/);
    assert.equal(await page.evaluate(() => window.fixture.snapshot.activeLocationId), "fr");
    assert.equal(
      await page.evaluate(() => window.fixture.snapshot.selectedLocationId),
      selectedLocationId,
    );
    report.checks.push({
      passed: true,
      name: `A request for automatic=${automatic} reports ${failure}, shows confirmed automatic=${confirmedMode} and keeps Paris active`,
    });
    await page.close();
  }

  page = await open();
  await page.evaluate(() => {
    window.fixture.applyFavorites = true;
    window.fixture.heldType = "set_location_favorite";
  });
  await page.locator("#changeLocationButton").click();
  await page.locator("#locationSearch").fill("Paris");
  const pendingFavorite = page.locator('.location-favorite[data-focus-key="favorite:fr"]');
  await pendingFavorite.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => Boolean(window.fixture.held));
  assert.equal(await pendingFavorite.getAttribute("aria-disabled"), "true");
  assert.equal(await pendingFavorite.getAttribute("aria-busy"), "true");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.focusKey), "favorite:fr");
  await page.keyboard.press("Enter");
  const favoriteBox = await pendingFavorite.boundingBox();
  await page.mouse.click(
    favoriteBox.x + favoriteBox.width / 2,
    favoriteBox.y + favoriteBox.height / 2,
  );
  assert.equal(
    await page.evaluate(
      () => window.fixture.commands.filter((type) => type === "set_location_favorite").length,
    ),
    1,
  );
  await page.evaluate(() => {
    window.fixture.publish({});
    window.fixture.held();
  });
  await page.waitForFunction(
    () =>
      document
        .querySelector('.location-favorite[data-focus-key="favorite:fr"]')
        .getAttribute("aria-busy") === "false",
  );
  assert.equal(await page.evaluate(() => document.activeElement.dataset.focusKey), "favorite:fr");
  assert.equal(await pendingFavorite.getAttribute("aria-pressed"), "true");
  report.checks.push({
    passed: true,
    name: "A pending favorite retains keyboard focus across updates and blocks repeated keyboard or pointer activation until its own result arrives",
  });
  await page.close();

  page = await open();
  await page.evaluate(() => {
    window.fixture.applyFavorites = true;
    window.fixture.publish({
      locationPreferences: {
        ...window.fixture.snapshot.locationPreferences,
        unavailableFavoriteIds: ["retired-location"],
      },
    });
  });
  await page.locator("#changeLocationButton").click();
  await page.locator("#favoriteLocationsFilter").click();
  assert.doesNotMatch(await page.locator("#locationList").textContent(), /retired-location/);
  assert.equal(await page.locator("#locationList button.location-option").count(), 0);
  await page.locator("#locationEmpty").waitFor({ state: "visible" });
  assert.equal(
    await page.locator("#locationEmpty").textContent(),
    catalog.noAvailableFavoriteLocations.message,
  );
  assert.deepEqual(
    await page.evaluate(() => window.fixture.snapshot.locationPreferences.unavailableFavoriteIds),
    ["retired-location"],
  );
  const unavailableFavorite = page.locator(
    '.location-unavailable-favorite .location-favorite[data-focus-key="favorite:retired-location"]',
  );
  assert.equal(await unavailableFavorite.count(), 1);
  assert.equal(
    await unavailableFavorite.getAttribute("aria-label"),
    catalog.removeFavorite.message.replace(
      "$1",
      catalog.unavailableFavoriteLocation.message.replace("$1", "1"),
    ),
  );
  await page.locator("#locationSearch").fill("No matching location");
  assert.equal(await page.locator(".location-unavailable-favorite").count(), 0);
  await page.locator("#locationSearch").fill("");
  await unavailableFavorite.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => !window.fixture.snapshot.locationPreferences.unavailableFavoriteIds.length,
  );
  assert.equal(await page.locator(".location-unavailable-favorite").count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), "favoriteLocationsFilter");
  report.checks.push({
    passed: true,
    name: "Unavailable favorites retain their saved identifiers until explicit keyboard removal, with translated labels and focus recovery",
  });
  await page.close();

  // Use the production preference class for the quota and durable-storage contract.
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    entryPoints: [join(root, "src/core/background/location-preferences.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const { LocationPreferences, LocationPreferenceError } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
  );
  let storedFavorites = {
    favoriteIds: Array.from({ length: 100 }, (_, index) => `retired-${index}`),
    recentIds: [],
    automatic: false,
  };
  const favoriteWrites = [];
  const favoriteFailures = [];
  const favoriteStorage = {
    read: async () => structuredClone(storedFavorites),
    write: async (value) => {
      storedFavorites = structuredClone(value);
      favoriteWrites.push(structuredClone(value));
    },
  };
  const openWithSavedFavorites = async () => {
    const preferences = new LocationPreferences({
      storage: favoriteStorage,
      onChanged() {},
    });
    await preferences.initialize();
    return open(async (page) => {
      await page.exposeFunction("favoriteBackend", async (request) => {
        let result = { ok: true };
        if (request.type === "set_location_favorite") {
          try {
            await preferences.setFavorite(request.locationId, request.favorite);
          } catch (error) {
            favoriteFailures.push(error.message);
            result = {
              ok: false,
              commandError: error instanceof LocationPreferenceError ? error.code : "unknown_error",
            };
          }
        }
        return { ...result, locationPreferences: preferences.getState(connected.locations) };
      });
    });
  };
  page = await openWithSavedFavorites();
  await page.locator("#changeLocationButton").click();
  await page.locator("#locationSearch").fill("Paris");
  const availableFavorite = page.locator('.location-favorite[data-focus-key="favorite:fr"]');
  await availableFavorite.click();
  await page.locator("#locationPreferenceError").waitFor({ state: "visible" });
  assert.equal(
    await page.locator("#locationPreferenceError").textContent(),
    catalog.error_location_favorites_limit.message,
  );
  assert.deepEqual(favoriteFailures, ["location_favorites_limit"]);
  assert.equal(favoriteWrites.length, 0);
  await page.locator("#locationSearch").fill("");
  await page.locator("#favoriteLocationsFilter").click();
  assert.equal(await page.locator(".location-unavailable-favorite").count(), 100);
  assert.doesNotMatch(await page.locator("#locationList").textContent(), /retired-/);
  await page.screenshot({
    animations: "disabled",
    path: join(output, "popup-unavailable-favorites-quota.png"),
  });
  await page
    .locator(
      '.location-unavailable-favorite .location-favorite[data-focus-key="favorite:retired-0"]',
    )
    .click();
  await page.waitForFunction(
    () => window.fixture.snapshot.locationPreferences.unavailableFavoriteIds.length === 99,
  );
  assert.equal(storedFavorites.favoriteIds.includes("retired-0"), false);
  assert.equal(storedFavorites.favoriteIds.length, 99);
  await page.locator("#allLocationsFilter").click();
  await page.locator("#locationSearch").fill("Paris");
  await availableFavorite.click();
  await page.waitForFunction(() =>
    window.fixture.snapshot.locationPreferences.favoriteIds.includes("fr"),
  );
  assert.equal(await availableFavorite.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#locationPreferenceError").isVisible(), false);
  assert.equal(storedFavorites.favoriteIds.length, 100);
  assert.equal(favoriteWrites.length, 2);
  await page.close();
  page = await openWithSavedFavorites();
  await page.locator("#changeLocationButton").click();
  await page.locator("#favoriteLocationsFilter").click();
  assert.equal(await page.locator(".location-unavailable-favorite").count(), 99);
  assert.equal(
    await page.locator('.location-favorite[data-focus-key="favorite:retired-0"]').count(),
    0,
  );
  assert.equal(
    await page
      .locator('.location-favorite[data-focus-key="favorite:fr"]')
      .getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(favoriteWrites.length, 2);
  report.checks.push({
    passed: true,
    name: "Removing one of 100 unavailable favorites through the popup frees the production quota; the available favorite and 99 remaining unavailable favorites persist after reopening",
  });
  await page.close();

  page = await open();
  await page.evaluate(() => {
    window.fixture.applyExclusions = true;
    window.fixture.failTypes = ["update_site_exclusions"];
  });
  await page.locator("#settingsButton").click();
  await page.locator("#manageExclusionsButton").click();
  await page.locator("#exclusionInput").fill("example.com");
  await page.locator("#addExclusionButton").click();
  await page.locator("#exclusionsError").waitFor({ state: "visible" });
  assert.equal(await page.locator("#exclusionInput").inputValue(), "example.com");
  await page.evaluate(() => {
    window.fixture.failTypes = [];
  });
  await page.locator("#retryExclusionsButton").click();
  await page.waitForFunction(
    () =>
      document.getElementById("exclusionInput").value === "" &&
      !document.getElementById("exclusionInput").disabled,
  );
  assert.equal(await page.locator(".exclusion-domain").textContent(), "example.com");
  assert.deepEqual(
    await page.evaluate(() =>
      window.fixture.requests.filter((request) => request.type === "update_site_exclusions"),
    ),
    [
      {
        type: "update_site_exclusions",
        expectedUserId: "synthetic",
        expectedRevision: 0,
        enabled: true,
        entries: [{ domain: "example.com", includeSubdomains: true }],
      },
      {
        type: "update_site_exclusions",
        expectedUserId: "synthetic",
        expectedRevision: 0,
        enabled: true,
        entries: [{ domain: "example.com", includeSubdomains: true }],
      },
    ],
  );
  await page.evaluate(() => {
    window.fixture.failTypes = ["update_site_exclusions"];
  });
  await page.locator(".exclusion-remove").click();
  await page.locator("#exclusionsError").waitFor({ state: "visible" });
  await page.evaluate(() => {
    window.fixture.failTypes = [];
  });
  await page.locator("#retryExclusionsButton").click();
  await page.locator("#exclusionsEmpty").waitFor({ state: "visible" });
  assert.equal(await page.locator("#exclusionsError").isVisible(), false);
  report.checks.push({
    passed: true,
    name: "Retry rechecks durable state then reapplies the exact add or remove intent lost before worker receipt",
  });
  await page.close();

  page = await open();
  await page.evaluate(() => {
    window.fixture.publish({
      error: "email_verification_required",
      status: "disconnected",
      protected: false,
      protectionRequested: false,
      activeLocationId: null,
    });
    window.fixture.heldType = "resend_verification";
    window.fixture.responsePatches.resend_verification = { error: null };
  });
  await page.locator("#resendButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  assert.equal(await page.locator("#resendButton").isDisabled(), true);
  assert.equal(
    await page.locator("#verificationStatus").textContent(),
    catalog.verificationSending.message,
  );
  await page.locator("#resendButton").dispatchEvent("click");
  assert.equal(
    await page.evaluate(
      () => window.fixture.commands.filter((type) => type === "resend_verification").length,
    ),
    1,
  );
  await page.evaluate(() => window.fixture.held());
  await page.waitForFunction(() => !document.getElementById("resendButton").disabled);
  assert.equal(
    await page.locator("#verificationStatus").textContent(),
    catalog.verificationSent.message,
  );
  assert.equal(await page.locator("#verificationPanel").isVisible(), true);
  assert.equal(await page.locator("#errorBanner").isVisible(), false);
  await page.evaluate(() => {
    window.fixture.commandResults.resend_verification = {
      ok: false,
      commandError: "verification_email_cooldown",
      commandRetryAfterSeconds: 1,
    };
    window.fixture.responsePatches.resend_verification = {
      error: "verification_email_cooldown",
      retryAfterSeconds: 1,
      verificationCooldownId: 1,
    };
  });
  await page.locator("#resendButton").click();
  await page.waitForFunction(
    (expected) => document.getElementById("verificationStatus").textContent === expected,
    catalog.errorVerificationCooldown.message.replace("$1", "1"),
  );
  assert.equal(await page.locator("#resendButton").isDisabled(), true);
  await page.waitForFunction(() => !document.getElementById("resendButton").disabled, null, {
    timeout: 5000,
  });
  await page.evaluate(() => {
    window.fixture.commandResults.resend_verification = { ok: true };
    window.fixture.responsePatches.resend_verification = { error: null };
    window.fixture.heldType = "resend_verification";
  });
  await page.locator("#resendButton").click();
  await page.waitForFunction(() => Boolean(window.fixture.held));
  await page.evaluate(() => {
    window.fixture.publish({
      status: "connected",
      protected: true,
      protectionRequested: true,
      activeLocationId: "fr",
      error: null,
    });
    window.fixture.held();
  });
  await page.locator("#verificationPanel").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#verificationStatus").textContent(), "");
  report.checks.push({
    passed: true,
    name: "Verification email has one pending request, a visible success after the error clears, and a cooldown that enables another manual attempt",
  });
  await page.close();

  page = await open();
  await page.locator("#settingsButton").click();
  await page.route("**/_locales/de/messages.json", (route) => route.abort());
  await page.evaluate(() =>
    window.fixture.publish({ languagePreference: "de", effectiveLanguage: "de" }),
  );
  await page.locator("#languageError").waitFor({ state: "visible" });
  await page.unroute("**/_locales/de/messages.json");
  await page.evaluate(() => window.fixture.publish({}));
  await page.waitForFunction(() => document.documentElement.lang === "de");
  assert.equal(await page.locator("#languageError").isVisible(), false);
  await page.evaluate(() => {
    window.fixture.commandResults.set_language_preference = {
      ok: false,
      commandError: "unknown_error",
    };
  });
  await page.locator("#languageSelect").selectOption("fr");
  await page.locator("#languageError").waitFor({ state: "visible" });
  await page.evaluate(() => window.fixture.publish({}));
  await rendered(page);
  assert.equal(await page.locator("#languageError").isVisible(), true);
  report.checks.push({
    passed: true,
    name: "Catalog recovery clears only catalog errors; failed preference persistence remains visible",
  });
  await page.close();

  for (const locale of ["fr", "en"]) {
    page = await open();
    await page.evaluate((locale) => {
      window.fixture.publish({
        languagePreference: locale,
        effectiveLanguage: locale,
        error: "future_worker_error",
      });
    }, locale);
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale);
    await rendered(page);
    const translated = JSON.parse(
      await readFile(join(extension, `_locales/${locale}/messages.json`), "utf8"),
    );
    assert.equal(
      await page.locator("#errorMessage").textContent(),
      translated.error_unknown_error.message,
    );
    report.checks.push({
      passed: true,
      name: `An unknown worker error falls back to the localized generic message in ${locale}`,
    });
    await page.close();
  }

  page = await open();
  await page.evaluate(() => {
    const f = window.fixture;
    f.publish({
      locations: [
        ...f.snapshot.locations,
        ...Array.from({ length: 200 }, (_, index) => ({
          ...f.snapshot.locations[0],
          id: `location-${index}`,
          displayName: `Location ${index}`,
        })),
      ],
    });
  });
  await rendered(page);
  await page.locator("#changeLocationButton").click();
  await page.locator("#locationSearch").fill("Paris");
  await page.locator("button.location-option").first().focus();
  const cachedWork = await page.evaluate(() => {
    const original = Intl.DisplayNames.prototype.of;
    let countryLookups = 0;
    const focused = document.activeElement;
    const firstRow = document.querySelector("button.location-option");
    Intl.DisplayNames.prototype.of = function (...args) {
      countryLookups += 1;
      return original.apply(this, args);
    };
    try {
      for (let index = 0; index < 10; index += 1) {
        window.fixture.publish({
          network: { ...window.fixture.snapshot.network, ip: `203.0.113.${index + 10}` },
        });
      }
      return {
        countryLookups,
        focusPreserved: document.activeElement === focused,
        nodePreserved: document.querySelector("button.location-option") === firstRow,
      };
    } finally {
      Intl.DisplayNames.prototype.of = original;
    }
  });
  assert.equal(
    cachedWork.countryLookups,
    10,
    "Only the main location label should be localized again",
  );
  assert.equal(cachedWork.focusPreserved, true);
  assert.equal(cachedWork.nodePreserved, true);
  await page.locator("#locationSearch").fill("Location 199");
  assert.equal(await page.locator("button.location-option").count(), 1);
  assert.equal(
    await page.locator("button.location-option").getAttribute("data-focus-key"),
    "location-199",
  );
  await page.evaluate(() => {
    window.fixture.publish({
      locationPreferences: {
        ...window.fixture.snapshot.locationPreferences,
        favoriteIds: ["location-199"],
      },
    });
  });
  assert.equal(
    await page
      .locator('.location-favorite[data-focus-key="favorite:location-199"]')
      .getAttribute("aria-pressed"),
    "true",
  );
  await page.evaluate(() =>
    window.fixture.publish({ languagePreference: "en", effectiveLanguage: "en" }),
  );
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await rendered(page);
  const english = JSON.parse(await readFile(join(extension, "_locales/en/messages.json"), "utf8"));
  assert.equal(
    await page.locator("#allLocationsFilter").textContent(),
    english.allLocations.message,
  );
  assert.equal(await page.locator("button.location-option").count(), 1);
  report.checks.push({
    passed: true,
    name: "IP-only publications skip all 201 location rows while search, favorites and language invalidate the cache",
    actual: cachedWork,
  });
  await page.close();

  page = await open();
  await page.locator("#changeLocationButton").click();
  await page.locator("#locationSearch").fill("Paris");
  await page.evaluate(() => {
    window.originalLocationNode = document.querySelector("button.location-option");
    window.fixture.publish({});
  });
  await rendered(page);
  assert.equal(
    await page.evaluate(
      () => window.originalLocationNode === document.querySelector("button.location-option"),
    ),
    true,
  );
  await page.locator("button.location-option").focus();
  await page.evaluate(() =>
    window.fixture.publish({ network: { ...window.fixture.snapshot.network, ip: "203.0.113.30" } }),
  );
  await rendered(page);
  assert.equal(
    await page.evaluate(() => window.originalLocationNode === document.activeElement),
    true,
  );
  assert.equal(
    await page.evaluate(
      () => window.originalLocationNode === document.querySelector("button.location-option"),
    ),
    true,
  );
  await page.locator("#closeLocationButton").click();
  for (const patch of [
    { profile: { userId: "broken" } },
    { devices: [{ deviceId: "bad", createdAt: "not-a-date" }] },
  ]) {
    await page.evaluate(
      (patch) => window.fixture.emit({ ...window.fixture.snapshot, ...patch }),
      patch,
    );
    await rendered(page);
    assert.equal((await status(page)).errorVisible, true);
    await page.evaluate(() => window.fixture.publish({}));
    await rendered(page);
  }
  report.checks.push({
    passed: true,
    name: "Unchanged hidden and visible lists retain node identity and keyboard focus; malformed nested snapshots show recovery without breaking the popup",
  });
  await page.close();

  page = await open();
  const settingsLayout = () =>
    page.evaluate(() => {
      const panel = document.getElementById("settingsPanel");
      const shown = (node) => node.getClientRects().length > 0;
      const ids = (selector) =>
        [...panel.querySelectorAll(selector)].filter(shown).map((node) => node.id);
      const group = document.querySelector("#settingsPanel [role=radiogroup]");
      return {
        groups: ids(".settings-section-title"),
        themes: [...group.querySelectorAll("input[type=radio]")].map((node) => ({
          value: node.value,
          name: node.name,
          label: node.labels[0].textContent.trim(),
          checked: node.checked,
        })),
        themeGroupName: document.getElementById(group.getAttribute("aria-labelledby")).textContent,
        theme: document.documentElement.dataset.theme,
        stored: localStorage.getItem("fuzevpnTheme"),
        toggleLabel: document.getElementById("themeToggleButton").getAttribute("aria-label"),
        account: ids("#accountSettings button, #accountSettings a"),
        email: document.getElementById("accountEmail").textContent,
        assistance: ids("section[aria-labelledby=assistanceTitle] a"),
        legal: ids(".legal-links a"),
        rows: [...panel.querySelectorAll(".settings-action-control")].filter(shown).map((node) => {
          const box = node.getBoundingClientRect();
          const card = node.closest(".settings-card").getBoundingClientRect();
          return { id: node.id, height: box.height, spans: box.width >= card.width - 2 };
        }),
      };
    });
  const themeChoice = (layout) => layout.themes.find((option) => option.checked)?.value;
  await page.locator("#settingsButton").click();
  let layout = await settingsLayout();
  assert.deepEqual(layout.groups, [
    "protectionSettingsTitle",
    "accountSettingsTitle",
    "assistanceTitle",
    "legalInformationTitle",
  ]);
  assert.deepEqual(layout.account, ["manageDevicesButton", "dashboardLink", "logoutButton"]);
  assert.equal(layout.email, connected.profile.email);
  assert.equal(await page.locator("#diagnosticsAuto").isEnabled(), true);
  assert.equal(await page.locator("#diagnosticsAccountRequired").isVisible(), false);
  assert.equal(await page.locator("#diagnosticsError").isVisible(), false);
  assert.deepEqual(layout.assistance, [
    "diagnosticsLink",
    "legalContactLink",
    "diagnosticsPrivacyLink",
  ]);
  assert.deepEqual(layout.legal, ["legalPrivacyLink", "legalTermsLink", "legalNoticeLink"]);
  assert.deepEqual(
    layout.rows.map((row) => row.id),
    [
      "manageExclusionsButton",
      "manageDevicesButton",
      "dashboardLink",
      "logoutButton",
      "diagnosticsLink",
      "legalContactLink",
    ],
  );
  for (const row of layout.rows)
    assert(row.height >= 40 && row.spans, `Settings row target: ${JSON.stringify(row)}`);
  report.checks.push({
    passed: true,
    name: "Settings group protection, account, assistance and legal links, and every row which opens something spans its card",
  });

  assert.equal(layout.themeGroupName, catalog.theme.message);
  assert.deepEqual(
    layout.themes.map(({ value, label }) => [value, label]),
    [
      ["system", catalog.themeSystem.message],
      ["light", catalog.themeLight.message],
      ["dark", catalog.themeDark.message],
    ],
  );
  assert.equal(new Set(layout.themes.map((option) => option.name)).size, 1);
  assert.equal(themeChoice(layout), "system");
  assert.equal(layout.theme, "light");
  await page.locator("#themeDarkOption").check();
  layout = await settingsLayout();
  assert.deepEqual(
    [themeChoice(layout), layout.theme, layout.stored, layout.toggleLabel],
    ["dark", "dark", "dark", catalog.switchToLightTheme.message],
  );
  await page.locator("#themeDarkOption").focus();
  await page.keyboard.press("ArrowLeft");
  layout = await settingsLayout();
  assert.equal(await page.evaluate(() => document.activeElement.id), "themeLightOption");
  assert.deepEqual([themeChoice(layout), layout.theme, layout.stored], ["light", "light", "light"]);
  await page.locator("#closeSettingsButton").click();
  await page.locator("#themeToggleButton").click();
  await page.locator("#settingsButton").click();
  layout = await settingsLayout();
  assert.deepEqual([themeChoice(layout), layout.theme, layout.stored], ["dark", "dark", "dark"]);
  await page.locator("#themeSystemOption").check();
  layout = await settingsLayout();
  assert.deepEqual(
    [themeChoice(layout), layout.theme, layout.stored, layout.toggleLabel],
    ["system", "light", "system", catalog.switchToDarkTheme.message],
  );
  report.checks.push({
    passed: true,
    name: "The theme is one choice among three visible options, by pointer and by arrow keys, in step with the toolbar button",
  });

  // Headless Chromium draws no scrollbar. The panel always scrolls, and a classic
  // scrollbar takes its width from the text: the same room is taken here.
  const classicScrollbar = await page.addStyleTag({
    content: "#settingsPanel { padding-inline-end: 29px; }",
  });
  for (const language of SUPPORTED_LANGUAGES) {
    await page.evaluate(
      (language) =>
        window.fixture.publish({ languagePreference: language, effectiveLanguage: language }),
      language,
    );
    await page.waitForFunction((language) => document.documentElement.lang === language, language);
    await page.evaluate(() => document.fonts.ready);
    await rendered(page);
    const translated = JSON.parse(
      await readFile(
        join(extension, `_locales/${localeDirectory(language)}/messages.json`),
        "utf8",
      ),
    );
    const [zero, devices, sites] = await page.evaluate(
      (language) => [0, 5, 100].map(new Intl.NumberFormat(language).format),
      language,
    );
    assert.equal(
      await page.locator("#deviceCount").textContent(),
      translated.deviceCount.message.replace("$1", zero).replace("$2", devices),
      `Device count in ${language}`,
    );
    assert.equal(
      await page.locator("#exclusionsCount").textContent(),
      translated.siteExclusionsCount.message.replace("$1", zero).replace("$2", sites),
      `Excluded site count in ${language}`,
    );
    const fit = await page.evaluate(() => {
      const panel = document.getElementById("settingsPanel");
      const lines = (node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
      };
      return {
        overflow: Math.max(
          panel.scrollWidth - panel.clientWidth,
          document.documentElement.scrollWidth - innerWidth,
        ),
        // A label on more lines than it has words was broken inside a word.
        cut: [...panel.querySelectorAll(".segment span")]
          .filter((node) => lines(node) > node.textContent.trim().split(/\s+/).length)
          .map((node) => node.textContent),
      };
    });
    assert(fit.overflow <= 0 && fit.cut.length === 0, `${language}: ${JSON.stringify(fit)}`);
  }
  await classicScrollbar.evaluate((node) => node.remove());
  await page.evaluate(() =>
    window.fixture.publish({ languagePreference: "fr", effectiveLanguage: "fr" }),
  );
  await page.waitForFunction(() => document.documentElement.lang === "fr");
  report.checks.push({
    passed: true,
    name: "Settings keep their width and whole theme labels in all seventy languages beside a classic scrollbar",
  });
  report.checks.push({
    passed: true,
    name: "Device and site exclusion counts and limits use the selected language's digits in every supported locale",
  });

  await page.evaluate(() =>
    window.fixture.publish({
      profile: null,
      subscription: null,
      status: "logged_out",
      protected: false,
      protectionRequested: false,
      webRtcProtected: false,
      activeLocationId: null,
      devices: [],
      error: null,
      logoutOutcome: null,
    }),
  );
  await page.locator("#loginView").waitFor({ state: "visible" });
  await page.locator("#settingsButton").click();
  layout = await settingsLayout();
  assert.deepEqual(layout.groups, [
    "protectionSettingsTitle",
    "assistanceTitle",
    "legalInformationTitle",
  ]);
  assert.deepEqual(layout.account, []);
  assert.equal(layout.email, "");
  assert.equal(await page.locator("#accountSettings").isHidden(), true);
  assert.equal(await page.locator("#diagnosticsAuto").isDisabled(), true);
  assert.equal(await page.locator("#diagnosticsAccountRequired").isVisible(), true);
  assert.equal(await page.locator("#diagnosticsError").isVisible(), false);
  assert.equal(await page.locator("#manageExclusionsButton").isEnabled(), true);
  assert.equal(await page.locator("#killSwitchEnabled").isEnabled(), true);
  report.checks.push({
    passed: true,
    name: "Signed out, settings show no account group and keep protection, assistance and legal links",
  });
  await page.close();
  await reviewProxyConflict();
  await reviewSlowStop();
  await reviewAdBlocker();
  await reviewReducedMotion();
  await reviewPopupHeights();
  await reviewPopupDesign();
  assert.deepEqual(report.pageErrors, []);
  report.completed = true;
} catch (error) {
  report.failure = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser.close();
  await writeFile(
    join(output, "browser-popup-audit-fixes.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  process.stdout.write(JSON.stringify(report, null, 2));
}
