// SPDX-License-Identifier: MPL-2.0

// Built extension worker and popup against a synthetic account API which holds the
// choice of the account for the ad blocker; no filtering is exercised.
// Requires PLAYWRIGHT_MODULE_PATH. Optional: CHROME_EXTENSION_DIR, CHROMIUM_EXECUTABLE,
// AD_BLOCKER_OUTPUT. No production connection or credentials are used.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createChromiumProfile, nativeTool } from "../../../scripts/validation-common.mjs";
import { sendChromiumCommand } from "../account-context.mjs";
import { waitForRead } from "../../../scripts/browser-wait.mjs";
import { reportErrorEvents } from "./page-error-events.mjs";
import { installSyntheticWebAuth, assertSyntheticTokenRequest } from "./synthetic-web-auth.mjs";

const root = resolve(import.meta.dirname, "../../..");
const { chromium } = await import(pathToFileURL(nativeTool("PLAYWRIGHT_MODULE_PATH")).href);
const output = resolve(
  process.env.AD_BLOCKER_OUTPUT ?? (await mkdtemp(join(tmpdir(), "ad-blocker-"))),
);
await mkdir(output, { recursive: true });
const extension = resolve(process.env.CHROME_EXTENSION_DIR ?? join(root, "dist/chrome"));
const french = JSON.parse(await readFile(join(extension, "_locales/fr/messages.json"), "utf8"));
const report = {
  timestamp: new Date().toISOString(),
  scope:
    "Built worker and popup; isolated Chromium profile; intercepted synthetic API which records the choice of the account",
  limitations: [
    "No production account is used, and no advertising domain is resolved or blocked: the suite covers the setting, not the filtering which the service applies.",
  ],
  checks: [],
  pageErrors: [],
};
const token = "synthetic-ad-blocker-token";
const location = {
  id: "ad-blocker-fr",
  city: "Paris",
  country_code: "FR",
  display_name: "Paris ad blocker fixture",
  supported_protocols: ["browser_proxy"],
};
/** What the synthetic service holds for the account, and how it answers next. */
const service = {
  adBlocking: false,
  level: "light",
  available: true,
  updatedAt: null,
  mode: "normal",
  /** Milliseconds which the service takes to answer a change. */
  delay: 0,
};
/** Every request about the ad blocker: its method, credential and body. */
const filterRequests = [];
const UNREAD = { enabled: null, level: null, available: true };
let sessions = 0;
let context;

function record(name, details) {
  report.checks.push({ name, passed: true, ...(details === undefined ? {} : { details }) });
  process.stdout.write(`PASS ${name}\n`);
}
async function reply(route, status, body, headers = {}) {
  await route.fulfill({
    status,
    headers: { "cache-control": "no-store", ...headers },
    ...(body === undefined ? {} : { contentType: "application/json", body: JSON.stringify(body) }),
  });
}
async function command(page, request) {
  if (request.type === "web_login") await installSyntheticWebAuth(context);
  return sendChromiumCommand(page, request);
}
async function snapshot(page) {
  return (await command(page, { type: "get_snapshot" })).snapshot;
}
/** What the settings show of the ad blocker. */
function view(page) {
  return page.evaluate(() => {
    const at = (id) => document.getElementById(id);
    const shown = (node) => node.getClientRects().length > 0;
    const control = at("adBlockingEnabled");
    return {
      row: shown(at("adBlockingRow")),
      checked: control.checked,
      disabled: control.disabled,
      busy: control.getAttribute("aria-busy"),
      note: shown(at("adBlockingNote")) ? at("adBlockingNote").textContent : null,
      banner: shown(at("errorBanner")),
    };
  });
}
/** What the row and the dialog of the levels show. */
function levels(page) {
  return page.evaluate(() => {
    const at = (id) => document.getElementById(id);
    const shown = (node) => node.getClientRects().length > 0;
    return {
      row: shown(at("adBlockingLevelRow")),
      value: at("adBlockingLevelValue").textContent,
      open: at("adBlockingLevelDialog").open,
      chosen: document.querySelector("input[name=adBlockingLevel]:checked")?.value ?? null,
      note: shown(at("adBlockingLevelNote")) ? at("adBlockingLevelNote").textContent : null,
      focus: document.activeElement?.id ?? null,
    };
  });
}
const levelsWhen = (page, matches, message) =>
  waitForRead(() => levels(page), matches, { message: `the levels ${message}` });
/** The control once no request about it is on its way. */
function settled(page, matches = () => true) {
  return waitForRead(
    () => view(page),
    (value) => value.busy === "false" && matches(value),
    { message: "the ad blocker settled" },
  );
}
const sent = (from = 0) => filterRequests.slice(from).map(({ method, body }) => body ?? method);

try {
  context = await chromium.launchPersistentContext(createChromiumProfile(), {
    channel: "chromium",
    headless: true,
    viewport: { width: 360, height: 600 },
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]",
      "--disable-background-networking",
    ],
  });
  context.setDefaultTimeout(15000);
  report.chromium = context.browser().version();
  await context.route(/^https?:\/\//, (route) => route.abort("blockedbyclient"));
  await context.route(/^https:\/\/api(?:64)?\.ipify\.org\//, (route) =>
    reply(route, 200, { ip: "203.0.113.8" }),
  );
  await context.route("https://api.fuzevpn.com/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/v1/me/dns-filter/profile") {
      const body = method === "PUT" ? request.postData() : null;
      filterRequests.push({
        method,
        authorization: (await request.allHeaders()).authorization ?? null,
        body,
      });
      if (service.mode === "limited" && method === "PUT")
        return reply(route, 429, { error: "rate_limited" }, { "retry-after": "30" });
      if (service.mode === "missing") return reply(route, 404, { error: "not_found" });
      if (method === "PUT") {
        // The contract of the route: the whole choice, and nothing else.
        const choice = JSON.parse(body);
        if (
          new URL(request.url()).search !== "" ||
          Object.keys(choice).sort().join() !== "ad_blocking,level" ||
          typeof choice.ad_blocking !== "boolean" ||
          !["light", "medium", "hard"].includes(choice.level)
        )
          return reply(route, 400, { error: "invalid_request" });
        if (service.delay) await new Promise((done) => setTimeout(done, service.delay));
        service.adBlocking = choice.ad_blocking;
        service.level = choice.level;
        service.updatedAt = new Date().toISOString();
      } else if (method !== "GET") return reply(route, 404, { error: "not_found" });
      return reply(route, 200, {
        ad_blocking: service.adBlocking,
        available: service.available,
        updated_at: service.updatedAt,
        level: service.level,
      });
    }
    if (path === "/v1/auth/extension/token") {
      await assertSyntheticTokenRequest(context, request);
      return reply(route, 201, {
        access_token: token,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (path === "/v1/me")
      return reply(route, 200, {
        user_id: "ad-blocker-user",
        email: "ad-blocker@example.invalid",
        first_name: "Ad",
        last_name: "Blocker",
        country_code: "FR",
      });
    if (path === "/v1/billing/subscription")
      return reply(route, 200, {
        status: "active",
        has_access: true,
        offer_id: "synthetic",
        started_at: null,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        renews_automatically: false,
      });
    if (path === "/v1/locations") return reply(route, 200, { locations: [location] });
    if (path === "/v1/devices/browser") {
      const body = request.postDataJSON();
      return reply(route, 201, {
        device_id: "ad-blocker-device",
        name: body.name,
        kind: "browser_extension",
        created_at: new Date().toISOString(),
      });
    }
    if (path === "/v1/devices") return reply(route, 200, { limit: 5, devices: [] });
    if (path === "/v1/proxy/sessions" && method === "POST") {
      const id = `ad-blocker-session-${String(++sessions)}`;
      return reply(route, 201, {
        id,
        location_id: location.id,
        scheme: "https",
        host: "synthetic.ad-blocker.proxy.invalid",
        port: 443,
        username: id,
        password: "synthetic-proxy-password",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 1_200_000).toISOString(),
        refresh_after_seconds: 900,
      });
    }
    if (
      path === "/v1/auth/logout" ||
      (path.startsWith("/v1/proxy/sessions/") && method === "DELETE")
    )
      return reply(route, 204);
    return reply(route, 404, { error: "not_found" });
  });

  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 15000 }));
  const url = `chrome-extension://${worker.url().split("/")[2]}/popup/popup.html`;
  const open = async () => {
    const page = await context.newPage();
    page.on("pageerror", (error) => report.pageErrors.push(error.message));
    await reportErrorEvents(page, (message) => report.pageErrors.push(message));
    await page.goto(url);
    return page;
  };
  let page = await open();
  assert.equal((await command(page, { type: "web_login", disconnectFirst: false })).ok, true);
  await page.locator("#mainView").waitFor({ state: "visible" });
  assert.equal(
    (await command(page, { type: "set_language_preference", preference: "fr" })).ok,
    true,
  );
  await page.waitForFunction(() => document.documentElement.lang === "fr");
  const connected = await command(page, { type: "connect", locationId: location.id });
  assert.equal(connected.ok, true, JSON.stringify(connected));

  // Signing in, connecting and showing the main view ask nothing about the ad blocker.
  assert.deepEqual(sent(), []);
  assert.deepEqual((await snapshot(page)).adBlocking, UNREAD);
  await page.locator("#settingsButton").click();
  let shown = await settled(page, (value) => !value.disabled);
  assert.deepEqual(sent(), ["GET"]);
  assert.equal(filterRequests[0].authorization, `Bearer ${token}`);
  assert.deepEqual(shown, {
    row: true,
    checked: false,
    disabled: false,
    busy: "false",
    note: null,
    banner: false,
  });
  record("The choice of the account is read with its credential when the settings open");

  // One click records the choice: the body is the whole choice, with the level which the
  // service holds, and the connection is left alone, with the session it had.
  assert.equal((await levels(page)).row, false);
  await page.locator("#adBlockingEnabled").click();
  shown = await settled(page, (value) => value.checked);
  assert.deepEqual(sent(1), ["GET", '{"ad_blocking":true,"level":"light"}']);
  assert.equal(filterRequests[2].authorization, `Bearer ${token}`);
  assert.equal(service.adBlocking, true);
  assert.equal(shown.note, null);
  let state = await snapshot(page);
  assert.deepEqual(state.adBlocking, { enabled: true, level: "light", available: true });
  assert.equal(state.protected, true);
  assert.equal(state.error, null);
  assert.equal(sessions, 1);
  await page.screenshot({ path: join(output, "ad-blocker-on.png"), animations: "disabled" });
  record("A click records the choice with the service and leaves the connection as it was", {
    proxySessionsCreated: sessions,
  });

  // The row of the levels comes with the blocker. Its dialog opens on the level in use,
  // says what each one costs, and records a choice at once.
  assert.deepEqual(await levels(page), {
    row: true,
    value: french.adBlockerLight.message,
    open: false,
    chosen: "light",
    note: null,
    focus: "adBlockingEnabled",
  });
  await page.locator("#adBlockingLevelButton").click();
  let offered = await levels(page);
  assert.equal(offered.open, true);
  assert.equal(offered.focus, "adBlockingLightOption");
  const dialog = page.locator("#adBlockingLevelDialog");
  const texts = await dialog.innerText();
  for (const key of [
    "adBlockerLevel",
    "adBlockerLight",
    "adBlockerMedium",
    "adBlockerHard",
    "adBlockerRecommended",
    "adBlockerLightHelp",
    "adBlockerMediumHelp",
    "adBlockerHardHelp",
    "adBlockerLevelTip",
    "adBlockerAccountWide",
  ])
    assert.ok(texts.includes(french[key].message), key);
  await page.screenshot({ path: join(output, "ad-blocker-levels.png"), animations: "disabled" });
  let from = filterRequests.length;
  await dialog.getByText(french.adBlockerHardHelp.message).click();
  await waitForRead(
    () => service.level,
    (level) => level === "hard",
    { message: "the level recorded" },
  );
  offered = await levelsWhen(page, (value) => value.chosen === "hard", "show the choice");
  assert.deepEqual(sent(from), ["GET", '{"ad_blocking":true,"level":"hard"}']);
  assert.equal(offered.open, true);
  assert.equal(offered.note, null);
  await page.screenshot({ path: join(output, "ad-blocker-hard.png"), animations: "disabled" });
  record("The dialog of the levels says what each one costs and records a click at once");

  // The arrow keys pass through every level: the service receives the one where they
  // stopped, and at most the first one before it. The focus never leaves the options.
  service.delay = 400;
  from = filterRequests.length;
  for (let press = 0; press < 5; press += 1) await page.keyboard.press("ArrowDown");
  offered = await levelsWhen(page, (value) => value.chosen === "medium", "settled");
  assert.equal(offered.focus, "adBlockingMediumOption");
  await waitForRead(
    () => snapshot(page),
    (value) => value.adBlocking.level === "medium",
    { message: "the last level recorded" },
  );
  service.delay = 0;
  await new Promise((done) => setTimeout(done, 300));
  const written = sent(from).filter((entry) => entry !== "GET");
  assert.equal(written.at(-1), '{"ad_blocking":true,"level":"medium"}');
  assert.ok(written.length <= 2 && !written.includes('{"ad_blocking":true,"level":"hard"}'));
  record("The arrow keys record the level where they stop, and keep the focus on the options");

  // Escape returns to the settings, on the row which now says the level.
  await page.keyboard.press("Escape");
  offered = await levelsWhen(page, (value) => !value.open && value.row, "closed");
  assert.equal(offered.value, french.adBlockerMedium.message);
  assert.equal(offered.focus, "adBlockingLevelButton");
  await page.screenshot({ path: join(output, "ad-blocker-row.png"), animations: "disabled" });
  // A double-click on the row opens the dialog, and chooses nothing under the pointer.
  from = filterRequests.length;
  await page.locator("#adBlockingLevelButton").dblclick();
  offered = await levelsWhen(page, (value) => value.open, "opened");
  await new Promise((done) => setTimeout(done, 300));
  assert.deepEqual(sent(from), []);
  assert.equal((await levels(page)).chosen, "medium");
  record("Escape returns to the row of the level, and a double-click on it chooses nothing");

  // A refused level: the dialog returns to the recorded one and says so. Closing it lets
  // the settings read the choice again, as the note promises.
  service.mode = "limited";
  from = filterRequests.length;
  await page.locator("#adBlockingHardOption").click();
  offered = await levelsWhen(page, (value) => value.note !== null, "say the failure");
  assert.deepEqual(sent(from), ["GET", '{"ad_blocking":true,"level":"hard"}']);
  assert.equal(offered.note, french.adBlockerFailed.message);
  assert.equal(offered.chosen, "medium");
  assert.equal(service.level, "medium");
  await page.screenshot({
    path: join(output, "ad-blocker-level-failed.png"),
    animations: "disabled",
  });
  service.mode = "normal";
  await page.locator("#closeAdBlockingLevelButton").click();
  shown = await settled(page, (value) => value.row && value.note === null);
  assert.equal(shown.checked, true);
  record("A level which the service refuses is said in the dialog, and the settings read it again");

  // The popup closes while the settings are still being read: the level chosen just
  // before is recorded all the same.
  await page.close();
  service.delay = 500;
  page = await open();
  await page.locator("#settingsButton").click();
  await page.locator("#adBlockingLevelButton").click();
  await page.locator("#adBlockingLightOption").click();
  await page.locator("#adBlockingHardOption").click();
  await page.close();
  await waitForRead(
    () => service.level,
    (level) => level === "hard",
    { message: "the level chosen just before the popup closed" },
  );
  service.delay = 0;
  page = await open();
  await page.locator("#settingsButton").click();
  await levelsWhen(page, (value) => value.value === french.adBlockerHard.message, "read again");
  await settled(page, (value) => value.checked);
  record("A level chosen just before the popup closes is recorded all the same");

  // Another device chose a level: the switch sends it back unchanged, and the row leaves
  // with the blocker.
  service.level = "medium";
  from = filterRequests.length;
  await page.locator("#adBlockingEnabled").click();
  await settled(page, (value) => !value.checked);
  assert.deepEqual(sent(from), ["GET", '{"ad_blocking":false,"level":"medium"}']);
  assert.equal((await levels(page)).row, false);
  await page.locator("#adBlockingEnabled").click();
  await settled(page, (value) => value.checked);
  assert.equal((await levels(page)).value, french.adBlockerMedium.message);
  record("The switch keeps the level which another device chose");

  // Another popup shows what the worker holds at once, then reads the account again
  // when its settings open: another device may have changed the choice meanwhile.
  await page.close();
  service.adBlocking = false;
  page = await open();
  await page.locator("#mainView").waitFor({ state: "visible" });
  from = filterRequests.length;
  await page.locator("#settingsButton").click();
  shown = await settled(page, (value) => !value.checked);
  assert.deepEqual(sent(from), ["GET"]);
  assert.deepEqual((await snapshot(page)).adBlocking, {
    enabled: false,
    level: "medium",
    available: true,
  });
  record(
    "Each opening of the settings reads the choice again, as another device may have changed it",
  );

  // The service has turned the blocker off for everyone: the popup says so, and the
  // choice can still be changed.
  await page.locator("#closeSettingsButton").click();
  service.available = false;
  await page.locator("#settingsButton").click();
  shown = await settled(page, (value) => value.note !== null);
  assert.equal(shown.note, french.adBlockerPaused.message);
  assert.equal(shown.disabled, false);
  from = filterRequests.length;
  await page.locator("#adBlockingEnabled").click();
  shown = await settled(page, (value) => value.checked);
  assert.deepEqual(sent(from), ["GET", '{"ad_blocking":true,"level":"medium"}']);
  assert.equal(shown.note, french.adBlockerPaused.message);
  await page.locator("#adBlockingLevelButton").click();
  offered = await levels(page);
  assert.equal(offered.note, french.adBlockerPaused.message);
  await page.locator("#adBlockingLightOption").click();
  await waitForRead(
    () => snapshot(page),
    (value) => value.adBlocking.level === "light",
    { message: "a level recorded while the blocker is turned off for everyone" },
  );
  await page.locator("#closeAdBlockingLevelButton").click();
  await levelsWhen(page, (value) => !value.open && value.row, "closed again");
  await page.screenshot({ path: join(output, "ad-blocker-paused.png"), animations: "disabled" });
  service.available = true;
  record(
    "A blocker which the service has turned off for everyone is said so, its choice staying changeable",
  );

  // A refusal of the service: the control returns to the recorded choice, a note says
  // so, and neither the connection nor its error is concerned.
  service.mode = "limited";
  from = filterRequests.length;
  await page.locator("#adBlockingEnabled").click();
  shown = await settled(page, (value) => value.note === french.adBlockerFailed.message);
  assert.deepEqual(sent(from), ["GET", '{"ad_blocking":false,"level":"light"}']);
  assert.equal(shown.checked, true);
  assert.equal(shown.banner, false);
  assert.equal(service.adBlocking, true);
  state = await snapshot(page);
  assert.equal(state.error, null);
  assert.equal(state.protected, true);
  assert.deepEqual(state.adBlocking, { enabled: true, level: "light", available: false });
  await page.screenshot({ path: join(output, "ad-blocker-failed.png"), animations: "disabled" });
  service.mode = "normal";
  await page.locator("#adBlockingEnabled").click();
  shown = await settled(page, (value) => !value.checked);
  assert.equal(shown.note, null);
  assert.equal(service.adBlocking, false);
  record(
    "A change which the service refuses is said beside the setting, and changes nothing of the connection",
  );

  // A service without the route: the reading fails, and is said the same way.
  await page.locator("#closeSettingsButton").click();
  service.mode = "missing";
  await page.locator("#settingsButton").click();
  shown = await settled(page, (value) => value.note !== null);
  assert.equal(shown.note, french.adBlockerFailed.message);
  assert.equal(shown.banner, false);
  assert.equal((await snapshot(page)).error, null);
  service.mode = "normal";
  record("A reading which fails is said beside the setting, without an error of the connection");

  // Signed out, the worker holds no choice, and the next account starts from nothing.
  await page.locator("#closeSettingsButton").click();
  assert.equal((await command(page, { type: "logout" })).ok, true);
  await page.locator("#loginView").waitFor({ state: "visible" });
  assert.deepEqual((await snapshot(page)).adBlocking, UNREAD);
  await page.locator("#settingsButton").click();
  assert.equal((await view(page)).row, false);
  assert.equal((await levels(page)).row, false);
  from = filterRequests.length;
  await new Promise((done) => setTimeout(done, 300));
  assert.deepEqual(sent(from), []);
  assert.deepEqual(report.pageErrors, []);
  record("Signed out, no choice is kept, shown or asked, and the popup reported no error", {
    requests: filterRequests.length,
  });
  report.completed = true;
} catch (error) {
  report.failure = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  if (context) await context.close();
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`Report: ${join(output, "report.json")}\n`);
}
