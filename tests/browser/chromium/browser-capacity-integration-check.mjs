import { installSyntheticWebAuth, assertSyntheticTokenRequest } from "./synthetic-web-auth.mjs";
// SPDX-License-Identifier: MPL-2.0

// Built extension worker and native browser APIs; all server data is synthetic.
// Requires PLAYWRIGHT_MODULE_PATH. Optional: CHROME_EXTENSION_DIR, CHROMIUM_EXECUTABLE,
// CAPACITY_INTEGRATION_OUTPUT. No production connection or credentials are used.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createChromiumProfile, nativeTool } from "../../../scripts/validation-common.mjs";
import { sendChromiumCommand } from "../account-context.mjs";
import { assertNoApiRequests } from "../observations.mjs";
import { waitForRead } from "../../../scripts/browser-wait.mjs";
import { reportErrorEvents } from "./page-error-events.mjs";

const root = resolve(import.meta.dirname, "../../..");
const { chromium } = await import(pathToFileURL(nativeTool("PLAYWRIGHT_MODULE_PATH")).href);
const output = resolve(
  process.env.CAPACITY_INTEGRATION_OUTPUT ?? (await mkdtemp(join(tmpdir(), "capacity-"))),
);
await mkdir(output, { recursive: true });
const extension = resolve(process.env.CHROME_EXTENSION_DIR ?? join(root, "dist/chrome"));
const report = {
  timestamp: new Date().toISOString(),
  scope: "Built worker and popup; isolated Chromium profile; intercepted synthetic API only",
  limitations: ["No production capacity measurement or traffic tunnel is validated."],
  checks: [],
  pageErrors: [],
};
const france = {
  id: "capacity-fr",
  city: "Paris",
  country_code: "FR",
  display_name: "Paris capacity fixture",
  supported_protocols: ["browser_proxy"],
};
const germany = {
  ...france,
  id: "capacity-de",
  city: "Frankfurt",
  country_code: "DE",
  display_name: "Frankfurt capacity fixture",
};
const HOUR = 3_600_000;
const requests = [];
/** How far from the time of the server the proof of each accepted or misdated request was. */
const proofOffsets = [];
const enrollmentKeys = [];
const createdDevices = [];
let catalog = [france, germany];
let mode = "server_full";
let failRefreshAfterRefusal = false;
let failNextCatalog = false;
let sessionSequence = 0;
/** How far the synthetic server is ahead of this machine. */
let serverOffset = 0;
/** The network is cut: no request reaches the synthetic server. */
let offline = false;
let context;
let workerUrl;

function count(path, method = "GET") {
  return requests.filter((request) => request.path === path && request.method === method).length;
}
function counts() {
  return {
    locations: count("/v1/locations"),
    profiles: count("/v1/me"),
    subscriptions: count("/v1/billing/subscription"),
    creations: count("/v1/proxy/sessions", "POST"),
    enrollments: enrollmentKeys.length,
  };
}
function record(name) {
  report.checks.push({ name, passed: true });
  process.stdout.write(`PASS ${name}\n`);
}
async function command(page, request) {
  if (request.type === "web_login") await installSyntheticWebAuth(context);
  return sendChromiumCommand(page, request);
}
async function snapshot(page) {
  return (await command(page, { type: "get_snapshot" })).snapshot;
}
async function security(page) {
  return page.evaluate(async () => ({
    state: (await chrome.storage.local.get("fuzevpnSecurityState")).fuzevpnSecurityState,
    alarms: (await chrome.alarms.getAll()).map(({ name }) => name),
  }));
}
async function reply(route, status, body, headers = {}) {
  await route.fulfill({
    status,
    headers,
    ...(body === undefined ? {} : { contentType: "application/json", body: JSON.stringify(body) }),
  });
}
async function restartWorker(page) {
  await stopWorker(page);
  return snapshot(page);
}
/** Stops the worker as the browser does when it is idle; nothing starts it again here. */
async function stopWorker(page) {
  const cdp = await context.newCDPSession(page);
  const versions = new Map();
  // The open popup can start the worker again a millisecond after it stopped: the stop
  // is noted when the browser reports it, not read from the latest state afterwards.
  const stopped = new Set();
  cdp.on("ServiceWorker.workerVersionUpdated", ({ versions: changed }) => {
    for (const version of changed) {
      versions.set(version.versionId, version);
      if (version.runningStatus === "stopped") stopped.add(version.versionId);
    }
  });
  try {
    await cdp.send("ServiceWorker.enable");
    const version = await waitForRead(
      () =>
        [...versions.values()].find(
          (value) => value.scriptURL === workerUrl && value.runningStatus === "running",
        ),
      Boolean,
      { message: "Running worker was not discovered", timeoutMs: 5000 },
    );
    stopped.clear();
    await cdp.send("ServiceWorker.stopWorker", { versionId: version.versionId });
    await waitForRead(() => stopped.has(version.versionId), Boolean, {
      message: "Worker did not stop",
      timeoutMs: 5000,
    });
  } finally {
    await cdp.detach();
  }
}
async function openPopup() {
  const page = await context.newPage();
  page.on("pageerror", (error) => report.pageErrors.push(String(error)));
  await reportErrorEvents(page, (message) => report.pageErrors.push(message));
  await page.goto(`chrome-extension://${workerUrl.split("/")[2]}/popup/popup.html`);
  return page;
}
/**
 * Imitates an alarm which stays silent: since Chrome 153, one which is set again once the
 * clock was set back may not be delivered before the previous time comes round again.
 */
async function silenceReconnection(quiet) {
  await quiet.evaluate(async (delay) => {
    const name = "fuzevpn-proxy-reconnect";
    const alarm = await chrome.alarms.get(name);
    await chrome.alarms.create(name, { when: alarm.scheduledTime + delay });
  }, 2 * HOUR);
}
/**
 * What a stopped worker finds after its clock was set back: the time of its retry is later
 * by as much. Neither clock of the browser is touched. The worker takes Date.now when it
 * starts, so changing that function in a worker which runs would not reach it.
 */
async function setBackStoredRetry(quiet, milliseconds) {
  await quiet.evaluate(async (back) => {
    const key = "fuzevpnSecurityState";
    const { [key]: state } = await chrome.storage.local.get(key);
    await chrome.storage.local.set({ [key]: { ...state, nextRetryAt: state.nextRetryAt + back } });
  }, milliseconds);
}
const pageLoads = (webPage, path) =>
  webPage.evaluate(
    (url) =>
      fetch(url, { cache: "no-store" }).then(
        (response) => response.ok,
        () => false,
      ),
    path,
  );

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
  await context.route("https://probe.capacity.test/**", (route) =>
    route.fulfill({
      status: 200,
      headers: { "cache-control": "no-store" },
      contentType: new URL(route.request().url()).pathname === "/" ? "text/html" : "text/plain",
      body: "<!doctype html><title>probe</title>",
    }),
  );
  await context.route("https://api.fuzevpn.com/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (offline) return route.abort("internetdisconnected");
    requests.push({ path, method });
    if (path === "/v1/auth/extension/token") {
      await assertSyntheticTokenRequest(context, route.request());
      return reply(route, 201, {
        access_token: "synthetic-capacity-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (path === "/v1/me")
      return reply(route, 200, {
        user_id: "capacity-user",
        email: "capacity@example.invalid",
        first_name: "Capacity",
        last_name: "Fixture",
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
    if (path === "/v1/locations") {
      if (failNextCatalog) {
        failNextCatalog = false;
        return reply(route, 503, { error: "server_error" });
      }
      return reply(route, 200, { locations: catalog });
    }
    if (path === "/v1/devices/browser") {
      const body = route.request().postDataJSON();
      enrollmentKeys.push(body.public_key);
      const device = {
        device_id: "capacity-browser-device",
        name: body.name,
        kind: "browser_extension",
        created_at: new Date().toISOString(),
      };
      createdDevices.push({ ...device, profiles: [] });
      return reply(route, 201, device);
    }
    if (path === "/v1/devices") return reply(route, 200, { limit: 5, devices: createdDevices });
    if (path === "/v1/proxy/sessions" && method === "POST") {
      const locationId = route.request().postDataJSON().location_id;
      if (mode === "server_full") {
        catalog = catalog.filter(({ id }) => id !== locationId);
        if (failRefreshAfterRefusal) failNextCatalog = true;
        return reply(route, 409, { error: "server_full" });
      }
      if (mode === "capacity_unavailable")
        return reply(route, 503, { error: "capacity_unavailable" }, { "Retry-After": "120" });
      const serverNow = Date.now() + serverOffset;
      const proofOffset = route.request().postDataJSON().device_timestamp * 1000 - serverNow;
      proofOffsets.push(proofOffset);
      // The service accepts two minutes either way, and dates each answer.
      if (Math.abs(proofOffset) > 120_000)
        return reply(
          route,
          403,
          { error: "device_proof_invalid" },
          { Date: new Date(serverNow).toUTCString() },
        );
      const id = `capacity-session-${++sessionSequence}`;
      return reply(route, 201, {
        id,
        location_id: locationId,
        scheme: "https",
        host: "synthetic.capacity.proxy.invalid",
        port: 443,
        username: id,
        password: "synthetic-proxy-password",
        issued_at: new Date(serverNow).toISOString(),
        expires_at: new Date(serverNow + 1_200_000).toISOString(),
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
  workerUrl = worker.url();
  let page = await openPopup();
  assert.equal((await command(page, { type: "web_login", disconnectFirst: false })).ok, true);
  await page.locator("#mainView").waitFor({ state: "visible" });
  await page.waitForFunction(
    () => document.getElementById("refreshSubscriptionButton").getAttribute("aria-busy") !== "true",
  );
  const beforeRefresh = counts();
  assert.equal((await command(page, { type: "refresh_locations" })).ok, true);
  assert.deepEqual(counts(), { ...beforeRefresh, locations: beforeRefresh.locations + 1 });
  record(
    "Manual catalog refresh makes one locations request without reloading account or subscription",
  );

  assert.equal((await command(page, { type: "select_location", locationId: france.id })).ok, true);
  await command(page, { type: "set_location_favorite", locationId: france.id, favorite: true });
  const beforeFull = counts();
  const full = await command(page, { type: "connect", locationId: france.id });
  assert.equal(full.ok, false);
  assert.equal(full.commandError, "server_full");
  assert.equal(full.snapshot.error, "server_full");
  assert.equal(full.snapshot.protected, false);
  assert.equal(full.snapshot.selectedLocationId, france.id);
  assert.deepEqual(
    full.snapshot.locations.map(({ id }) => id),
    [germany.id],
  );
  assert.equal(counts().creations, beforeFull.creations + 1);
  assert.equal(counts().locations, beforeFull.locations + 2);
  assert.equal(counts().profiles, beforeFull.profiles + 1);
  assert.equal(counts().subscriptions, beforeFull.subscriptions + 1);
  const deviceId = full.snapshot.currentDeviceId;
  assert.equal(deviceId, "capacity-browser-device");
  record(
    "Capacity becoming full after listing causes one refused POST and one additional catalog refresh",
  );

  const blocked = await security(page);
  assert.equal(blocked.state.capacityBlockedLocationId, france.id);
  assert.equal(blocked.state.proxyCreationUncertain, false);
  assert.equal(blocked.state.retrySuspended, true);
  assert(!blocked.alarms.includes("fuzevpn-proxy-reconnect"));
  assert(!blocked.alarms.includes("fuzevpn-proxy-refresh"));
  const creationsBeforeRestart = counts().creations;
  const restarted = await restartWorker(page);
  assert.equal(restarted.error, "server_full");
  assert.equal(restarted.currentDeviceId, deviceId);
  assert.equal(counts().creations, creationsBeforeRestart);
  assert.equal((await security(page)).state.capacityBlockedLocationId, france.id);
  record(
    "A real worker restart preserves the full target suspension without recreating the device or session",
  );

  catalog = [];
  const empty = await command(page, { type: "refresh_locations" });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.snapshot.locations, []);
  assert.equal(empty.snapshot.selectedLocationId, france.id);
  assert.equal(empty.snapshot.error, "server_full");
  catalog = [france, germany];
  const returned = await command(page, { type: "refresh_locations" });
  assert.equal(returned.snapshot.selectedLocationId, france.id);
  assert(returned.snapshot.locationPreferences.favoriteIds.includes(france.id));
  assert.equal(counts().creations, creationsBeforeRestart);
  record(
    "An empty then restored catalog preserves manual selection and favorites without connecting elsewhere",
  );

  failRefreshAfterRefusal = true;
  const failedRefresh = await command(page, { type: "retry_connection" });
  failRefreshAfterRefusal = false;
  assert.equal(failedRefresh.commandError, "server_full");
  assert.equal(failedRefresh.snapshot.error, "server_full");
  assert.deepEqual(
    failedRefresh.snapshot.locations.map(({ id }) => id),
    [germany.id],
  );
  assert.equal(failedRefresh.snapshot.currentDeviceId, deviceId);
  assert.equal(enrollmentKeys.length, 1);
  record(
    "A failed catalog reload retains the capacity refusal and other locations while hiding the full target",
  );

  await command(page, { type: "disconnect" });
  catalog = [france, germany];
  await command(page, { type: "refresh_locations" });
  mode = "capacity_unavailable";
  const beforeCapacity = counts();
  const capacity = await command(page, { type: "connect", locationId: france.id });
  assert.equal(capacity.commandError, "capacity_unavailable");
  assert.equal(capacity.snapshot.error, "capacity_unavailable");
  assert.equal(capacity.snapshot.currentDeviceId, deviceId);
  assert.equal(capacity.commandRetryAfterSeconds, 120);
  assert(capacity.snapshot.nextRetryAt >= Date.now() + 115_000);
  assert.equal(counts().creations, beforeCapacity.creations + 1);
  assert.equal(counts().locations, beforeCapacity.locations + 2);
  const capacitySecurity = await security(page);
  assert.equal(capacitySecurity.state.proxyCreationUncertain, false);
  assert.equal(capacitySecurity.state.capacityBlockedLocationId, null);
  assert(capacitySecurity.alarms.includes("fuzevpn-proxy-reconnect"));
  record(
    "HTTP 503 capacity refusal refreshes the catalog, preserves identity and honors Retry-After without creation uncertainty",
  );

  assert.equal((await command(page, { type: "disconnect" })).ok, true);
  mode = "healthy";
  const beforeRetry = counts().creations;
  const stopped = await security(page);
  assert(!stopped.alarms.includes("fuzevpn-proxy-reconnect"));
  assert(stopped.state.retryNotBefore >= Date.now() + 110_000);
  assert(stopped.state.retryNotBefore <= Date.now() + 121_000);
  await command(page, { type: "connect", locationId: france.id });
  assert.equal(counts().creations, beforeRetry);
  // A second stop cancels any retry requested by that early click. Wait out
  // the real server deadline without touching either clock or the stored value.
  assert.equal((await command(page, { type: "disconnect" })).ok, true);
  await new Promise((resolve) =>
    setTimeout(resolve, stopped.state.retryNotBefore - Date.now() + 500),
  );
  assert.equal(counts().creations, beforeRetry);
  const connected = await command(page, { type: "connect", locationId: france.id });
  assert.equal(counts().creations, beforeRetry + 1);
  assert.equal(connected.ok, true);
  assert.equal(connected.snapshot.protected, true);
  mode = "server_full";
  const beforeChange = counts();
  const changed = await command(page, { type: "change_location", locationId: germany.id });
  assert.equal(changed.commandError, "server_full");
  assert.equal(changed.snapshot.protected, true);
  assert.equal(changed.snapshot.activeLocationId, france.id);
  assert.equal(changed.snapshot.activeLocation.id, france.id);
  assert.deepEqual(
    changed.snapshot.locations.map(({ id }) => id),
    [france.id],
  );
  assert.equal(counts().creations, beforeChange.creations + 1);
  assert.equal(counts().locations, beforeChange.locations + 2);
  assert.equal(enrollmentKeys.length, 1);
  record(
    "Changing to a full location preserves the valid preceding session and never switches to another target",
  );

  assert.equal(changed.snapshot.selectedLocationId, germany.id);
  assert.equal(
    await page.evaluate(
      async () => (await chrome.storage.local.get("fuzevpnState")).fuzevpnState.selectedLocationId,
    ),
    germany.id,
  );
  const creationsBeforeChangeRestart = counts().creations;
  const beforeChangeRestart = requests.length;
  const restartedChange = await restartWorker(page);
  // Count every method and route intercepted at the API origin, including devices.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assertNoApiRequests(requests.slice(beforeChangeRestart));
  assert.notEqual(
    restartedChange.snapshotVersion.workerId,
    changed.snapshot.snapshotVersion.workerId,
  );
  assert.equal(restartedChange.protected, true);
  assert.equal(restartedChange.profile.userId, "capacity-user");
  assert.equal(restartedChange.locationsStatus, "ready");
  assert.deepEqual(
    restartedChange.locations.map(({ id }) => id),
    [france.id],
  );
  record(
    "A fresh worker restores the cached account and catalogue without any API request through 1.5 s after restart",
  );

  const technicalHistory = () =>
    page.evaluate(async () => {
      const stored = await chrome.storage.session.get("fuzevpnDiagnosticHistory");
      return stored.fuzevpnDiagnosticHistory?.items?.length ?? 0;
    });
  const historyBeforePolls = await technicalHistory();
  for (let poll = 0; poll < 5; poll++)
    assert.equal((await command(page, { type: "refresh_network" })).ok, true);
  // Each poll used to be written to the technical history well within this delay.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(await technicalHistory(), historyBeforePolls);
  record("The network state the popup polls for is not written to the technical history");

  // An ordinary page whose requests start the stopped worker, over the live connection.
  const webPage = await context.newPage();
  await webPage.goto("https://probe.capacity.test/");
  await stopWorker(page);
  const pageRequests = await webPage.evaluate(async () => {
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const pending = [];
    // Long enough for the worker to start meanwhile. A slow machine sends fewer of them in
    // that time: it goes on until there are enough to tell.
    while (elapsed() < 1500 || (pending.length <= 50 && elapsed() < 20_000)) {
      pending.push(
        fetch(`/ping?${pending.length}-${Math.random()}`, { cache: "no-store" }).then(
          (response) => response.ok,
          () => false,
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return Promise.all(pending);
  });
  await webPage.close();
  assert(pageRequests.length > 50, `Only ${String(pageRequests.length)} requests were sent`);
  // The start-up used to close the traffic guard for a moment, failing those sent then.
  assert.equal(pageRequests.filter((ok) => !ok).length, 0);
  const afterPageRequests = await snapshot(page);
  assert.equal(afterPageRequests.protected, true);
  assert.equal(afterPageRequests.activeLocationId, france.id);
  record(
    "Web requests which start the worker over a protected connection all pass: its start-up does not close the traffic guard",
  );
  const restoredChange = await command(page, { type: "refresh_account" });
  assert.equal(restoredChange.snapshot.selectedLocationId, germany.id);
  assert.equal(restoredChange.snapshot.activeLocationId, france.id);
  assert.equal(restoredChange.snapshot.activeLocation.id, france.id);
  assert.equal(restoredChange.snapshot.protected, true);
  assert.equal(restoredChange.snapshot.error, "server_full");
  assert.equal(counts().creations, creationsBeforeChangeRestart);
  assert.equal((await security(page)).state.capacityBlockedLocationId, germany.id);
  record(
    "Restart and account refresh preserve the refused manual target independently of the retained active session",
  );

  await command(page, { type: "disconnect" });

  // The clock of this machine is hours away from the server, in either direction.
  mode = "healthy";
  for (const offset of [3 * HOUR, -3 * HOUR]) {
    serverOffset = offset;
    const beforeRefusal = counts().creations;
    const dated = await command(page, { type: "connect", locationId: france.id });
    assert.equal(dated.ok, true, JSON.stringify(dated.commandError));
    assert.equal(dated.snapshot.protected, true);
    assert.equal(counts().creations, beforeRefusal + 2);
    const [refused, accepted] = proofOffsets.slice(-2);
    assert(Math.abs(refused + offset) < 60_000, String(refused));
    // Without the Date header of the refusal, nothing could have dated the second proof.
    assert(Math.abs(accepted) < 60_000, String(accepted));
    assert.equal((await command(page, { type: "disconnect" })).ok, true);
  }
  serverOffset = 0;
  record("The Date header of a refused proof is readable and dates the next one, once");

  // No window of the extension is open from here on: a page is all that asks for anything.
  const quiet = await context.newPage();
  await quiet.goto(`chrome-extension://${workerUrl.split("/")[2]}/privacy-page/privacy.html`);
  const waitingPage = await context.newPage();
  await waitingPage.goto("https://probe.capacity.test/");
  for (const stopped of [false, true]) {
    offline = true;
    const down = await command(page, { type: "connect", locationId: france.id });
    assert.equal(down.commandError, "network_error");
    assert.equal(down.snapshot.trafficBlocked, true);
    assert(down.snapshot.nextRetryAt > Date.now());
    await page.close();
    if (stopped) {
      await stopWorker(quiet);
      await setBackStoredRetry(quiet, 2 * HOUR);
    }
    await silenceReconnection(quiet);
    offline = false;
    const beforePage = counts().creations;
    if (!stopped) {
      // A page asked for before the delay has passed is blocked, and hastens nothing.
      assert.equal(await pageLoads(waitingPage, "/early"), false);
      await new Promise((resolve) =>
        setTimeout(resolve, down.snapshot.nextRetryAt - Date.now() + 1000),
      );
      assert.equal(counts().creations, beforePage);
    }
    assert.equal(await pageLoads(waitingPage, "/blocked"), false);
    await waitForRead(
      () => counts().creations,
      (creations) => creations === beforePage + 1,
      {
        message: "The page which was blocked did not bring the connection back",
      },
    );
    await waitForRead(() => pageLoads(waitingPage, "/again"), Boolean, {
      message: "Pages did not open again",
      intervalMs: 250,
    });
    assert.equal(counts().creations, beforePage + 1);
    page = await openPopup();
    assert.equal((await snapshot(page)).protected, true);
    assert.equal((await command(page, { type: "disconnect" })).ok, true);
    record(
      stopped
        ? "A blocked page starts a stopped worker whose clock was set back, and the connection returns"
        : "A blocked page makes a reconnection which is due although its alarm stays silent",
    );
  }
  await waitingPage.close();
  await quiet.close();

  mode = "healthy";
  assert.equal((await command(page, { type: "connect", locationId: france.id })).ok, true);
  mode = "capacity_unavailable";
  const beforeRenewal = counts();
  const renewal = await command(page, { type: "retry_connection" });
  assert.equal(renewal.commandError, "capacity_unavailable");
  assert.equal(renewal.snapshot.protected, true);
  assert.equal(renewal.snapshot.activeLocationId, france.id);
  assert.equal(counts().creations, beforeRenewal.creations + 1);
  // Once to check that the network answers, once for the catalogue after the refusal.
  assert.equal(counts().locations, beforeRenewal.locations + 2);
  assert.equal(counts().profiles, beforeRenewal.profiles);
  assert.equal(counts().subscriptions, beforeRenewal.subscriptions);
  assert.equal(enrollmentKeys.length, 1);
  record(
    "Renewal capacity refusal refreshes only locations and keeps the verified previous session",
  );
  await command(page, { type: "disconnect" });
  assert.equal((await snapshot(page)).protectionRequested, false);
  assert.equal(count("/v1/locations/availability"), 0);
  assert.deepEqual(report.pageErrors, []);
  record(
    "Capacity flows use no availability endpoint and finish without uncaught popup exceptions",
  );
  report.completed = true;
  report.requestCounts = counts();
} catch (error) {
  report.failure = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  if (context) await context.close();
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`Report: ${join(output, "report.json")}\n`);
}
