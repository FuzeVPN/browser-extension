// SPDX-License-Identifier: MPL-2.0

// Built extension beside a second extension which really takes the proxy and WebRTC settings
// of the browser, then gives them back, is disabled or removed; all server data is synthetic.
// Requires PLAYWRIGHT_MODULE_PATH. Optional: CHROME_EXTENSION_DIR, CHROMIUM_EXECUTABLE,
// PROXY_CONFLICT_OUTPUT. No production connection or credentials are used.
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
const temporary = await mkdtemp(join(tmpdir(), "proxy-conflict-"));
const output = resolve(process.env.PROXY_CONFLICT_OUTPUT ?? temporary);
await mkdir(output, { recursive: true });
const extension = resolve(process.env.CHROME_EXTENSION_DIR ?? join(root, "dist/chrome"));
const french = JSON.parse(await readFile(join(extension, "_locales/fr/messages.json"), "utf8"));
const report = {
  timestamp: new Date().toISOString(),
  scope:
    "Built worker and popup beside a second extension which sets the proxy; isolated Chromium profile; intercepted synthetic API only",
  limitations: [
    "No production account or traffic tunnel is validated.",
    "Which of two extensions the browser lets set the proxy is the browser's rule: the suite observes that the second one holds it here, and does not establish that rule.",
  ],
  checks: [],
  pageErrors: [],
};
const location = {
  id: "conflict-fr",
  city: "Paris",
  country_code: "FR",
  display_name: "Paris conflict fixture",
  supported_protocols: ["browser_proxy"],
};
const secondLocation = {
  ...location,
  id: "conflict-de",
  city: "Frankfurt",
  country_code: "DE",
  display_name: "Frankfurt conflict fixture",
};
const profile = createChromiumProfile();
let sessions = 0;
let accountReads = 0;
let context;
let page;
let rivalPage;

function record(name, details) {
  report.checks.push({ name, passed: true, ...(details === undefined ? {} : { details }) });
  process.stdout.write(`PASS ${name}\n`);
}
async function reply(route, status, body) {
  await route.fulfill({
    status,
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
/** The state as the popup polls it, which asks the service for nothing about the account. */
async function polled(page) {
  return (await command(page, { type: "refresh_network" })).snapshot;
}
const pause = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));
/** Who the browser says holds its proxy, read from the extension itself. */
function controlLevel(page) {
  return page.evaluate(
    () =>
      new Promise((done) =>
        chrome.proxy.settings.get({}, (details) => done(details.levelOfControl)),
      ),
  );
}
function blockingRules(page) {
  return page.evaluate(async () =>
    [
      ...(await chrome.declarativeNetRequest.getDynamicRules()),
      ...(await chrome.declarativeNetRequest.getSessionRules()),
    ]
      .filter((rule) => rule.action.type === "block")
      .map((rule) => rule.id),
  );
}
/** What the popup shows of the recovery panel. */
function view(page) {
  return page.evaluate(() => {
    const at = (id) => document.getElementById(id);
    const shown = (node) => node.getClientRects().length > 0;
    const why = at("recoveryWhy");
    const summary = why.querySelector("summary");
    const answer = why.querySelector("p");
    return {
      panel: shown(at("recoveryPanel")),
      banner: shown(at("errorBanner")),
      title: at("recoveryStatus").textContent,
      help: at("recoveryHelp").textContent,
      why: shown(why),
      open: why.open,
      question: summary.textContent,
      answer: answer.textContent,
      // A closed disclosure keeps the boxes of its text: only `checkVisibility` tells it hidden.
      answerShown: answer.checkVisibility(),
      fit: document.querySelector(".shell").dataset.fit ?? "0",
      added: why.getBoundingClientRect().height - summary.getBoundingClientRect().height,
      // The block which holds the actions: a button under the pointer rises by a pixel.
      actionsTop: at("retryButton").parentElement.getBoundingClientRect().top + scrollY,
    };
  });
}
const held = (value) => value.error === "proxy_controlled_by_extension" && !value.protected;
const restored = (value) => value.status === "connected" && value.protected && value.error === null;

/** Starts the browser on the profile of this run; the extension loaded last is the newest. */
async function launch(extensions) {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 360, height: 600 },
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: [
      `--disable-extensions-except=${extensions.join(",")}`,
      `--load-extension=${extensions.join(",")}`,
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]",
      "--disable-background-networking",
    ],
  });
  context.setDefaultTimeout(15000);
  await context.route(/^https?:\/\//, (route) => route.abort("blockedbyclient"));
  await context.route(/^https:\/\/api(?:64)?\.ipify\.org\//, (route) =>
    reply(route, 200, { ip: "203.0.113.8" }),
  );
  await context.route("https://api.fuzevpn.com/**", serve);
}
/** The browser dates each extension when it loads it, and compares the dates at its start. */
async function launchNewest(extensions) {
  await launch(extensions);
  await context.close();
  await launch(extensions);
}
async function serve(route) {
  const path = new URL(route.request().url()).pathname;
  const method = route.request().method();
  if (path === "/v1/auth/extension/token") {
    await assertSyntheticTokenRequest(context, route.request());
    return reply(route, 201, {
      access_token: "synthetic-conflict-token",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }
  if (path === "/v1/me") {
    accountReads += 1;
    return reply(route, 200, {
      user_id: "conflict-user",
      email: "conflict@example.invalid",
      first_name: "Conflict",
      last_name: "Fixture",
      country_code: "FR",
    });
  }
  if (path === "/v1/billing/subscription")
    return reply(route, 200, {
      status: "active",
      has_access: true,
      offer_id: "synthetic",
      started_at: null,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      renews_automatically: false,
    });
  if (path === "/v1/locations") return reply(route, 200, { locations: [location, secondLocation] });
  if (path === "/v1/devices/browser") {
    const body = route.request().postDataJSON();
    return reply(route, 201, {
      device_id: "conflict-device",
      name: body.name,
      kind: "browser_extension",
      created_at: new Date().toISOString(),
    });
  }
  if (path === "/v1/devices") return reply(route, 200, { limit: 5, devices: [] });
  if (path === "/v1/proxy/sessions" && method === "POST") {
    const id = `conflict-session-${String(++sessions)}`;
    return reply(route, 201, {
      id,
      location_id: route.request().postDataJSON().location_id,
      scheme: "https",
      host: "synthetic.conflict.proxy.invalid",
      port: 443,
      username: id,
      password: "synthetic-proxy-password",
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 1_200_000).toISOString(),
      refresh_after_seconds: 900,
    });
  }
  if (path === "/v1/auth/logout" || (path.startsWith("/v1/proxy/sessions/") && method === "DELETE"))
    return reply(route, 204);
  return reply(route, 404, { error: "not_found" });
}

try {
  const rival = join(temporary, "rival");
  await mkdir(rival, { recursive: true });
  await writeFile(
    join(rival, "manifest.json"),
    `${JSON.stringify(
      {
        manifest_version: 3,
        name: "Proxy rival (validation fixture)",
        version: "1.0.0",
        permissions: ["proxy", "privacy", "storage"],
        background: { service_worker: "worker.js" },
      },
      null,
      2,
    )}\n`,
  );
  // The proxy of the other extension: its pages leave without FuzeVPN.
  const rivalProxy = {
    value: {
      mode: "pac_script",
      pacScript: { data: "function FindProxyForURL(url, host) { return 'DIRECT'; }" },
    },
    scope: "regular",
  };
  // With what its page asked for, it takes the proxy by itself when the browser opens.
  await writeFile(
    join(rival, "worker.js"),
    `const start = async () => {
  const { takes } = await chrome.storage.local.get("takes");
  if (takes) await chrome.proxy.settings.set(${JSON.stringify(rivalProxy)});
};
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
`,
  );
  await writeFile(join(rival, "page.html"), "<!doctype html><title>Proxy rival</title>\n");

  await launch([extension, rival]);
  report.chromium = context.browser().version();

  const workers = await waitForRead(
    () => context.serviceWorkers().map((worker) => worker.url()),
    (urls) => urls.length === 2,
    { message: "the workers of the two extensions" },
  );
  const own = workers.find((url) => url.endsWith("/background/service-worker.js"));
  const other = workers.find((url) => url.endsWith("/worker.js"));
  assert(own && other, JSON.stringify(workers));
  // The address of an extension has no origin a URL parser tells: its first three parts.
  const home = (url) => url.split("/").slice(0, 3).join("/");
  const openPopup = async () => {
    page = await context.newPage();
    page.on("pageerror", (error) => report.pageErrors.push(error.message));
    await reportErrorEvents(page, (message) => report.pageErrors.push(message));
    await page.goto(`${home(own)}/popup/popup.html`);
  };
  const openRival = async () => {
    rivalPage = await context.newPage();
    await rivalPage.goto(`${home(other)}/page.html`);
  };
  await openPopup();
  await openRival();
  const rivalTakes = () =>
    rivalPage.evaluate(
      (proxy) =>
        new Promise((done) =>
          chrome.proxy.settings.set(proxy, () => done(chrome.runtime.lastError?.message ?? null)),
        ),
      rivalProxy,
    );
  const rivalGivesBack = () =>
    rivalPage.evaluate(
      () =>
        new Promise((done) =>
          chrome.proxy.settings.clear({ scope: "regular" }, () =>
            done(chrome.runtime.lastError?.message ?? null),
          ),
        ),
    );

  assert.equal((await command(page, { type: "web_login", disconnectFirst: false })).ok, true);
  await page.locator("#mainView").waitFor({ state: "visible" });
  assert.equal(
    (await command(page, { type: "set_language_preference", preference: "fr" })).ok,
    true,
  );
  await page.waitForFunction(() => document.documentElement.lang === "fr");
  const connected = await command(page, { type: "connect", locationId: location.id });
  assert.equal(connected.ok, true, JSON.stringify(connected));
  assert.equal(connected.snapshot.protected, true);
  assert.equal(await controlLevel(page), "controlled_by_this_extension");
  assert.equal((await view(page)).panel, false);
  record("Connected beside another extension which sets no proxy");

  // The other extension sets a proxy of its own: the browser gives it the setting.
  assert.equal(await rivalTakes(), null);
  const lost = await waitForRead(() => snapshot(page), held, {
    message: "the proxy another extension took is reported",
  });
  assert.equal(await controlLevel(page), "controlled_by_other_extensions");
  assert.notDeepEqual(await blockingRules(page), [], "No rule blocks the traffic left unprotected");
  record("A proxy which another extension takes is reported as such, the traffic staying blocked", {
    status: lost.status,
    blockingScope: lost.blockingScope,
    blockingRules: await blockingRules(page),
  });

  await page.locator("#recoveryWhy summary").waitFor({ state: "visible" });
  const closed = await view(page);
  assert.equal(closed.panel, true);
  assert.equal(closed.title, french.proxyConflictTitle.message);
  assert.equal(
    closed.help,
    french.proxyConflictHelp.message.replace("$1", french.disconnect.message),
  );
  assert.equal(closed.question, french.proxyConflictWhy.message);
  assert.equal(closed.open, false);
  assert.equal(closed.answerShown, false);
  // The panel says it, with what to do: the banner would repeat it in fewer words.
  assert.equal(closed.banner, false);
  await page.screenshot({ path: join(output, "conflict.png"), animations: "disabled" });
  await page.locator("#recoveryWhy summary").click();
  const opened = await waitForRead(
    () => view(page),
    (value) => value.open && value.answerShown,
    { message: "the explanation opened" },
  );
  assert.equal(opened.answer, french.proxyConflictWhyText.message);
  assert.equal(opened.fit, closed.fit);
  assert(
    Math.abs(opened.actionsTop - closed.actionsTop - opened.added) < 0.5,
    JSON.stringify({ closed, opened }),
  );
  await page.screenshot({ path: join(output, "conflict-explained.png"), animations: "disabled" });
  record(
    "The popup says that another extension holds the proxy and what to do, and explains on request why it shows now",
  );

  // For as long as the other extension holds the proxy, trying again changes nothing.
  const { revision } = (await snapshot(page)).snapshotVersion;
  await page.locator("#retryButton").click();
  await waitForRead(
    () => snapshot(page),
    (value) => value.snapshotVersion.revision > revision && held(value) && value.status === "error",
    { message: "a retry under the other extension fails the same way" },
  );
  const again = await view(page);
  assert.equal(again.panel, true);
  assert.equal(again.title, french.proxyConflictTitle.message);
  assert.equal(await controlLevel(page), "controlled_by_other_extensions");
  record("A retry while the other extension holds the proxy shows the same warning");

  /** The connection which follows the setting given back: one session, and no click. */
  const resumesAlone = async (name, giveBack, expectedLocation = location.id) => {
    const before = sessions;
    await giveBack();
    const resumed = await waitForRead(() => polled(page), restored, {
      message: `${name}: the protection resumed by itself`,
      intervalMs: 100,
    });
    assert.equal(resumed.activeLocationId, expectedLocation);
    assert.equal(await controlLevel(page), "controlled_by_this_extension");
    const after = await waitForRead(
      () => view(page),
      (value) => !value.panel,
      { message: `${name}: the warning withdrawn` },
    );
    assert.equal(after.why, false);
    assert.equal(after.open, false);
    // Nothing which was still waiting may ask for a second one.
    await pause(3000);
    assert(restored(await polled(page)));
    assert.equal(sessions, before + 1, `${name}: one session only`);
    record(`${name}, the protection resumes without a click and with one session`);
  };
  await resumesAlone("The proxy given back", async () => {
    assert.equal(await rivalGivesBack(), null);
    assert.notDeepEqual(
      await blockingRules(page),
      [],
      "No rule blocks the traffic left unprotected",
    );
  });

  assert.equal((await command(page, { type: "disconnect" })).ok, true);

  const webRtc = () =>
    page.evaluate(async () => {
      const { levelOfControl, value } = await chrome.privacy.network.webRTCIPHandlingPolicy.get({});
      return { levelOfControl, value };
    });
  const rivalTakesWebRtc = async (policy) => {
    await rivalPage.evaluate(
      (value) => chrome.privacy.network.webRTCIPHandlingPolicy.set({ scope: "regular", value }),
      policy,
    );
    await waitForRead(
      webRtc,
      ({ levelOfControl, value }) =>
        levelOfControl === "controlled_by_other_extensions" && value === policy,
      { message: `the rival holds WebRTC at ${policy}` },
    );
  };

  // The other extension now holds only WebRTC, less strictly. No protection was requested,
  // so a refused change must not leave the browser behind a transaction guard.
  await rivalTakesWebRtc("default_public_interface_only");
  const before = (await snapshot(page)).siteExclusions;
  const change = await command(page, {
    type: "update_site_exclusions",
    expectedRevision: before.saved.revision,
    enabled: true,
    entries: [{ domain: "excluded.example.com", includeSubdomains: true }],
  });
  assert.equal(change.ok, false);
  assert.equal(change.commandError, "webrtc_control_unavailable");
  assert.deepEqual(change.snapshot.siteExclusions, before);
  assert.equal(change.snapshot.blockingScope, "none");
  assert.equal(await controlLevel(page), "controllable_by_this_extension");
  assert.deepEqual(await blockingRules(page), []);
  record("A rival holding WebRTC prevents an exclusion change without blocking the browser");

  // The policy which protection asks for suits it, whichever extension keeps it.
  const strict = "disable_non_proxied_udp";
  await rivalTakesWebRtc(strict);
  const beside = await command(page, { type: "connect", locationId: location.id });
  assert.equal(beside.ok, true, JSON.stringify(beside));
  assert.equal(beside.snapshot.protected, true);
  assert.equal(beside.snapshot.webRtcProtected, true);
  await rivalPage.evaluate(() =>
    chrome.privacy.network.webRTCIPHandlingPolicy.clear({ scope: "regular" }),
  );
  await waitForRead(
    webRtc,
    ({ levelOfControl, value }) =>
      levelOfControl === "controlled_by_this_extension" && value === strict,
    { message: "our WebRTC request takes over" },
  );
  assert.equal((await snapshot(page)).protected, true);
  assert.equal((await command(page, { type: "disconnect" })).ok, true);
  assert.equal((await webRtc()).levelOfControl, "controllable_by_this_extension");
  record("A rival which already keeps the same WebRTC policy leaves the connection available");

  /** The other extension takes settings of a connection which the user has just asked for. */
  const takenFromConnection = async (take, isHeld = held) => {
    await command(page, { type: "disconnect" });
    const asked = await command(page, { type: "connect", locationId: location.id });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    await take();
    await waitForRead(() => polled(page), isHeld, { message: "the setting taken is reported" });
  };
  const rivalGivesWebRtcBack = () =>
    rivalPage.evaluate(() =>
      chrome.privacy.network.webRTCIPHandlingPolicy.clear({ scope: "regular" }),
    );
  const rivalHoldsBoth = async () => {
    assert.equal(await rivalTakes(), null);
    await rivalTakesWebRtc("default_public_interface_only");
  };
  await takenFromConnection(
    () => rivalTakesWebRtc("default_public_interface_only"),
    (value) => value.error === "webrtc_control_unavailable" && !value.protected,
  );
  await resumesAlone("The WebRTC setting given back", rivalGivesWebRtcBack);

  /** What the user does in the page of the extensions of the browser. */
  const setEnabled = async (worker, enabled) => {
    const extensions = await context.newPage();
    await extensions.goto("chrome://extensions/");
    await extensions.evaluate(
      ([id, value]) => new Promise((done) => chrome.management.setEnabled(id, value, done)),
      [new URL(worker).hostname, enabled],
    );
    await extensions.close();
  };
  /** This extension starts from nothing, on the proxy which the other one took meanwhile. */
  const startsAfterRival = async () => {
    await setEnabled(own, false);
    assert.equal(await rivalTakes(), null);
    await waitForRead(
      () => controlLevel(rivalPage),
      (level) => level === "controlled_by_this_extension",
      { message: "the other extension holds the proxy before the start" },
    );
    accountReads = 0;
    created = sessions;
    await setEnabled(own, true);
  };
  let created = 0;
  await takenFromConnection(rivalHoldsBoth);
  await resumesAlone("The other extension disabled", () => setEnabled(other, false));
  // Enabled again, it takes back what it had set.
  await setEnabled(other, true);
  await openRival();
  assert.equal(await rivalGivesBack(), null);
  await rivalGivesWebRtcBack();

  // A start under the other extension, as when the browser opens. Chromium forgets what an
  // extension of a test profile had set once it is closed, so this extension alone starts
  // again. What its session kept is gone, the list of the locations included.
  await takenFromConnection(async () => {
    assert.equal(await rivalTakes(), null);
  });
  await startsAfterRival();
  await pause(2000);
  assert.equal(accountReads, 0, "The account is read before the popup is opened");
  await openPopup();
  const reopened = await waitForRead(
    () => polled(page),
    (value) => held(value) && value.locationsStatus === "ready" && value.locations.length === 2,
    { message: "the cause and the locations after the start" },
  );
  assert.equal(reopened.protectionRequested, true);
  assert.notDeepEqual(await blockingRules(page), [], "No rule blocks the traffic left unprotected");
  record("A start under the other extension shows the cause and the locations", {
    status: reopened.status,
    accountReads,
  });

  // A new attempt of the start-up is made every half-minute for the popup which polls.
  await page.locator("#recoveryWhy summary").click();
  for (const until = performance.now() + 36_000; performance.now() < until; await pause(250)) {
    const reading = await view(page);
    assert(reading.panel && reading.why && reading.open, JSON.stringify(reading));
  }
  await page.locator("#recoveryWhy summary").click();
  record("The explanation being read stays open for more than half a minute");

  assert.equal(
    (
      await command(page, {
        type: "set_location_favorite",
        locationId: secondLocation.id,
        favorite: true,
      })
    ).ok,
    true,
  );
  const chosen = await command(page, { type: "select_location", locationId: secondLocation.id });
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(chosen.snapshot.selectedLocationId, secondLocation.id);
  assert.equal(chosen.snapshot.locations.length, 2);
  assert.equal(chosen.snapshot.protected, false);
  assert.equal(sessions, created);
  record("A favorite and a location are chosen while the other extension holds the proxy");
  await resumesAlone(
    "The proxy given back after that start",
    async () => {
      assert.equal(await rivalGivesBack(), null);
    },
    secondLocation.id,
  );

  // An update of this extension gives it the priority over a VPN which the user went on
  // with, while the kill switch is off: that VPN keeps the pages.
  const settings = { type: "update_security_preferences", webRtcProtectionEnabled: true };
  assert.equal((await command(page, { ...settings, killSwitchEnabled: false })).ok, true);
  await takenFromConnection(async () => {
    assert.equal(await rivalTakes(), null);
  });
  const rivalTakesAtStart = (takes) =>
    rivalPage.evaluate((value) => chrome.storage.local.set({ takes: value }), takes);
  await rivalTakesAtStart(true);
  await context.close();
  created = sessions;
  await launchNewest([rival, extension]);
  await openRival();
  await waitForRead(
    () => controlLevel(rivalPage),
    (level) => level === "controlled_by_this_extension",
    { message: "the other extension serves the pages once the browser is open" },
  );
  await openPopup();
  await pause(8000);
  assert.equal(
    await controlLevel(page),
    "controllable_by_this_extension",
    "The update did not give this extension the priority, or the other VPN lost the pages",
  );
  const besideVpn = await polled(page);
  assert.equal(besideVpn.protected, false);
  assert.equal(sessions, created, "A session is created beside the VPN in service");
  record("Given the priority by an update, this extension leaves the pages to the other VPN", {
    status: besideVpn.status,
    error: besideVpn.error,
  });
  await resumesAlone(
    "The other VPN stopped after the update",
    async () => {
      assert.equal(await rivalGivesBack(), null);
    },
    location.id,
  );

  // Last, since this browser has no other extension left afterwards. The other extension can
  // take nothing while this one has the priority: it is loaded last again.
  assert.equal((await command(page, { ...settings, killSwitchEnabled: true })).ok, true);
  assert.equal((await command(page, { type: "disconnect" })).ok, true);
  await rivalTakesAtStart(false);
  await context.close();
  await launchNewest([extension, rival]);
  await openRival();
  await openPopup();
  await takenFromConnection(rivalHoldsBoth);
  await resumesAlone("The other extension removed", () =>
    // The page which asks for it is closed before it is answered.
    rivalPage.evaluate(() => chrome.management.uninstallSelf()).catch(() => undefined),
  );
  assert.equal((await command(page, { type: "disconnect" })).ok, true);

  assert.deepEqual(report.pageErrors, []);
  record("The conflict and its recovery finish without an error reported by the popup");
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
