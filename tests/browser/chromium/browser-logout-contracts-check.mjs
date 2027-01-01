// SPDX-License-Identifier: MPL-2.0

// Run after npm run build. Real extension/Chrome APIs, synthetic server contracts only.
// Requires PLAYWRIGHT_MODULE_PATH. Optional: CHROME_EXTENSION_DIR, CHROMIUM_EXECUTABLE,
// LOGOUT_CONTRACTS_OUTPUT. No production request is allowed; no access data is logged.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createChromiumProfile, nativeTool } from "../../../scripts/validation-common.mjs";
import { sendChromiumCommand } from "../account-context.mjs";
import { waitForPopupSignIn, waitForRead } from "../../../scripts/browser-wait.mjs";
import { reportErrorEvents } from "./page-error-events.mjs";

const root = resolve(import.meta.dirname, "../../..");
const { chromium } = await import(pathToFileURL(nativeTool("PLAYWRIGHT_MODULE_PATH")).href);
const output = resolve(
  process.env.LOGOUT_CONTRACTS_OUTPUT ?? (await mkdtemp(join(tmpdir(), "logout-"))),
);
await mkdir(output, { recursive: true });
const extension = resolve(process.env.CHROME_EXTENSION_DIR ?? join(root, "dist/chrome"));
const report = {
  timestamp: new Date().toISOString(),
  scope:
    "Built worker and popup; temporary Chromium profile; synthetic API; every other HTTP(S) request aborted",
  limitations: [
    "No production session or tunnel checked. Confirmed cleanup means successful requests for known synthetic sessions.",
  ],
  checks: [],
  pageErrors: [],
  unexpectedRequests: 0,
};
const validTokens = new Set();
const sessions = new Map();
const order = [];
let account = 0;
let sequence = 0;
let createStatus = 201;
let logoutStatus = 204;
let revokeStatus = 204;
let failedRevocations = 0;
let held = null;
let context;
let worker;
const location = {
  id: "contract-fixture",
  city: "Local fixture",
  country_code: "FR",
  display_name: "Synthetic contract check",
  supported_protocols: ["browser_proxy"],
};

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function hold(kind) {
  assert.equal(held, null);
  const arrived = deferred();
  const release = deferred();
  held = { kind, arrived, release };
  return { arrived: arrived.promise, release: release.resolve };
}
async function pause(kind) {
  if (held?.kind !== kind) return;
  const gate = held;
  held = null;
  gate.arrived.resolve();
  await gate.release.promise;
}
function record(name, details) {
  report.checks.push({ name, passed: true, ...(details ? { details } : {}) });
  process.stdout.write(`PASS ${name}\n`);
}
async function command(page, value) {
  let timer;
  try {
    return await Promise.race([
      sendChromiumCommand(page, value),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Worker command timed out: ${value.type}`)),
          30000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function snapshot(page) {
  return (await command(page, { type: "get_snapshot" })).snapshot;
}
async function waitLocalLogout(page) {
  await waitForRead(
    () => snapshot(page),
    (current) => current.profile === null && current.logoutOutcome !== null,
    { message: "Local logout did not publish its account cleanup outcome" },
  );
  await page.locator("#loginView").waitFor({ state: "visible" });
}
async function login(page) {
  await page.locator("#loginView").waitFor({ state: "visible" });
  await page.locator("#loginButton").click();
  await page.locator("#mainView").waitFor({ state: "visible" });
  const current = await waitForPopupSignIn(() => snapshot(page));
  assert.equal(current.logoutOutcome, null);
}
async function connect(page) {
  const result = await command(page, { type: "connect", locationId: location.id });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.protected, true);
}
async function waitUntil(condition, failure) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(failure);
    await new Promise((done) => setTimeout(done, 25));
  }
}
async function disconnectWithFailedRevocation(page) {
  const before = failedRevocations;
  revokeStatus = 500;
  const result = await command(page, { type: "disconnect" });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.protected, false);
  assert.equal(result.snapshot.protectionRequested, false);
  await waitUntil(() => failedRevocations > before, "Synthetic proxy revocation did not fail");
}
async function reply(route, status, body) {
  await route.fulfill({
    status,
    ...(body === undefined
      ? {}
      : {
          contentType: "application/json",
          body: JSON.stringify(body),
        }),
  });
}

async function installSyntheticAuth() {
  await worker.evaluate(() => {
    globalThis.authFixtureGrants = new Map();
    chrome.identity.launchWebAuthFlow = async (details) => {
      const authorization = new URL(details.url);
      if (authorization.origin !== "https://app.fuzevpn.com" || details.interactive !== true)
        throw new Error("Unexpected synthetic authentication origin or mode");
      if (authorization.searchParams.get("code_challenge_method") !== "S256")
        throw new Error("Synthetic authorization requires S256 PKCE");
      const redirectUri = authorization.searchParams.get("redirect_uri");
      const callback = new URL(redirectUri);
      if (callback.origin !== new URL(chrome.identity.getRedirectURL()).origin)
        throw new Error("Unexpected synthetic authentication callback");
      const code = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      globalThis.authFixtureGrants.set(code, {
        clientId: authorization.searchParams.get("client_id"),
        redirectUri,
        challenge: authorization.searchParams.get("code_challenge"),
      });
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", authorization.searchParams.get("state"));
      return callback.href;
    };
  });
}

try {
  context = await chromium.launchPersistentContext(createChromiumProfile(), {
    channel: "chromium",
    headless: true,
    viewport: { width: 360, height: 680 },
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]",
      "--disable-background-networking",
    ],
  });
  report.chromium = context.browser().version();
  context.setDefaultTimeout(15000);
  await context.route(/^https?:\/\//, async (route) => {
    report.unexpectedRequests++;
    await route.abort("blockedbyclient");
  });
  await context.route(/^https:\/\/api(?:64)?\.ipify\.org\//, (route) =>
    reply(route, 200, { ip: "203.0.113.8" }),
  );
  await context.route("https://ipv4.icanhazip.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/plain", body: "203.0.113.8" }),
  );
  await context.route("https://api.fuzevpn.com/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const token = (route.request().headers().authorization ?? "").replace(/^Bearer /, "");
    if (path === "/v1/auth/extension/token") {
      assert.equal(method, "POST");
      const request = route.request().postDataJSON();
      assert.deepEqual(Object.keys(request).sort(), [
        "client_id",
        "code",
        "code_verifier",
        "redirect_uri",
      ]);
      assert.match(request.code_verifier, /^[A-Za-z0-9_-]{43,128}$/);
      const grant = await worker.evaluate((code) => {
        const result = globalThis.authFixtureGrants.get(code);
        globalThis.authFixtureGrants.delete(code);
        return result;
      }, request.code);
      assert(grant, "Only a one-use grant created by this synthetic web flow can issue a session");
      assert.equal(request.client_id, grant.clientId);
      assert.equal(request.redirect_uri, grant.redirectUri);
      assert.equal(
        createHash("sha256").update(request.code_verifier).digest("base64url"),
        grant.challenge,
      );
      const issued = `synthetic-contract-token-${++account}`;
      validTokens.add(issued);
      return reply(route, 201, {
        access_token: issued,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }
    if (path === "/v1/locations") return reply(route, 200, { locations: [location] });
    if (!validTokens.has(token)) {
      if (path.startsWith("/v1/proxy/sessions/")) order.push("proxy_revoke_rejected_401");
      return reply(route, 401, { error: "unauthorized" });
    }
    if (path === "/v1/me")
      return reply(route, 200, {
        user_id: `synthetic-contract-account-${account}`,
        email: "fixture@example.invalid",
        first_name: "Synthetic",
        last_name: "Contract",
        country_code: "FR",
      });
    if (path === "/v1/billing/subscription")
      return reply(route, 200, {
        status: "active",
        has_access: true,
        offer_id: "synthetic",
        started_at: null,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
        renews_automatically: false,
      });
    if (path === "/v1/devices") return reply(route, 200, { limit: 5, devices: [] });
    if (path === "/v1/devices/browser")
      return reply(route, 201, {
        device_id: `synthetic-contract-device-${account}`,
        name: "Synthetic browser",
        kind: "browser_extension",
        created_at: new Date().toISOString(),
      });
    if (path === "/v1/proxy/sessions" && method === "GET") {
      // This service does not list its sessions.
      order.push("sessions_requested");
      return reply(route, 404, { error: "not_found" });
    }
    if (path === "/v1/proxy/sessions" && method === "POST") {
      order.push("creation_requested");
      const status = createStatus;
      if (status !== 201) return reply(route, status, { error: "server_error" });
      const id = `synthetic-contract-session-${++sequence}`;
      sessions.set(id, token);
      await pause("creation");
      order.push("creation_response");
      return reply(route, 201, {
        id,
        location_id: location.id,
        scheme: "https",
        host: "unavailable.proxy.audit.invalid",
        port: 443,
        username: "synthetic",
        password: "synthetic",
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 600000).toISOString(),
        refresh_after_seconds: 510,
      });
    }
    if (path.startsWith("/v1/proxy/sessions/") && method === "DELETE") {
      order.push("proxy_revoke");
      const id = decodeURIComponent(path.slice("/v1/proxy/sessions/".length));
      if (revokeStatus === 204) {
        if (sessions.get(id) === token) sessions.delete(id);
        return reply(route, 204);
      }
      await reply(route, revokeStatus, { error: "server_error" });
      failedRevocations++;
      return;
    }
    if (path === "/v1/auth/logout") {
      const status = logoutStatus;
      order.push("auth_logout_requested");
      await pause("logout");
      if (status === 204) {
        validTokens.delete(token);
        order.push("auth_logout_confirmed");
        return reply(route, 204);
      }
      order.push("auth_logout_failed");
      return reply(route, status, { error: "server_error" });
    }
    return reply(route, 404, { error: "not_found" });
  });
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  await installSyntheticAuth();
  const page = await context.newPage();
  page.on("pageerror", (error) => report.pageErrors.push(error.name));
  await reportErrorEvents(page, (message) => report.pageErrors.push(message));
  await page.goto(`chrome-extension://${worker.url().split("/")[2]}/popup/popup.html`);

  await login(page);
  const creation = hold("creation");
  const creating = command(page, { type: "connect", locationId: location.id });
  await Promise.race([
    creation.arrived,
    creating.then(async (result) => {
      if (order.includes("creation_requested")) return;
      report.identityStorageOnUnexpectedConnect = await page.evaluate(
        () =>
          new Promise((done) => {
            const request = indexedDB.open("fuzevpn-device-identity");
            request.onsuccess = () => {
              request.result.close();
              done({ available: true });
            };
            request.onerror = () => done({ available: false, error: request.error?.name });
          }),
      );
      throw new Error(
        `Connect completed before the held synthetic POST: ${result.commandError ?? result.snapshot.error ?? result.ok}, superseded=${!!result.superseded}, status=${result.snapshot.status}`,
      );
    }),
  ]);
  const loggingOut = command(page, { type: "logout" });
  await waitLocalLogout(page);
  const pending = await snapshot(page);
  assert.equal(pending.logoutOutcome.proxySessions, "pending");
  assert(!order.includes("auth_logout_requested"));
  creation.release();
  await Promise.all([creating, loggingOut]);
  const drained = await snapshot(page);
  assert.deepEqual(drained.logoutOutcome, { apiSession: "confirmed", proxySessions: "confirmed" });
  assert.equal(sessions.size, 0);
  assert(order.indexOf("proxy_revoke") < order.indexOf("auth_logout_requested"));
  assert(!order.includes("proxy_revoke_rejected_401"));
  record("In-flight creation is collected and revoked before API logout invalidates its token", {
    order: [...order],
  });
  await page.screenshot({ path: join(output, "logout-confirmed.png"), fullPage: true });

  await login(page);
  await connect(page);
  logoutStatus = 500;
  await command(page, { type: "logout" });
  const failed = await snapshot(page);
  assert.equal(failed.profile, null);
  assert.equal(failed.protected, false);
  assert.deepEqual(failed.logoutOutcome, { apiSession: "unconfirmed", proxySessions: "confirmed" });
  record("HTTP 500 logout clears the local account and exposes the unconfirmed remote API result");
  await page.screenshot({ path: join(output, "logout-api-unconfirmed.png"), fullPage: true });

  logoutStatus = 204;
  await login(page);
  await connect(page);
  const retainedId = [...sessions.keys()].at(-1);
  assert(retainedId);
  await disconnectWithFailedRevocation(page);
  const retained = await page.evaluate(
    async () =>
      (await chrome.storage.local.get("fuzevpnPendingProxyRevocations"))
        .fuzevpnPendingProxyRevocations,
  );
  assert.equal(retained.version, 1);
  assert.deepEqual(
    retained.sessions.map((session) => session.sessionId),
    [retainedId],
  );
  assert.deepEqual(Object.keys(retained.sessions[0]).sort(), ["expiresAt", "sessionId", "userId"]);
  const restoredCleanup = await restartWorker();
  assert.equal(restoredCleanup.protected, false);
  assert.notEqual(restoredCleanup.profile, null);
  const cleanupOrderStart = order.length;
  revokeStatus = 204;
  const cleanupLogout = await command(page, { type: "logout" });
  assert.equal(cleanupLogout.ok, true);
  assert.deepEqual(cleanupLogout.snapshot.logoutOutcome, {
    apiSession: "confirmed",
    proxySessions: "confirmed",
  });
  const cleanupOrder = order.slice(cleanupOrderStart);
  assert(cleanupOrder.indexOf("proxy_revoke") >= 0);
  assert(cleanupOrder.indexOf("proxy_revoke") < cleanupOrder.indexOf("auth_logout_requested"));
  assert.equal(sessions.has(retainedId), false);
  assert.deepEqual(
    await page.evaluate(
      async () =>
        (await chrome.storage.local.get("fuzevpnPendingProxyRevocations"))
          .fuzevpnPendingProxyRevocations.sessions,
    ),
    [],
  );
  record("Failed disconnect cleanup survives a real worker restart and is revoked before logout", {
    order: cleanupOrder,
    retainedFields: Object.keys(retained.sessions[0]).sort(),
  });

  await login(page);
  await connect(page);
  const corruptExclusions = {
    version: 1,
    saved: {
      revision: 5,
      enabled: true,
      entries: [{ domain: "example.com", includeSubdomains: false }],
    },
    applied: null,
    pending: false,
  };
  await page.evaluate(
    (record) => chrome.storage.local.set({ fuzevpnSiteExclusions: record }),
    corruptExclusions,
  );
  const corruptStartup = await restartWorker();
  assert.equal(corruptStartup.protected, false);
  assert.equal(corruptStartup.protectionRequested, true);
  assert.equal(corruptStartup.trafficBlocked, true);
  assert.equal(corruptStartup.siteExclusions.pending, true);
  assert.equal(corruptStartup.siteExclusions.error, true);
  const retainedGuard = await page.evaluate(async () => ({
    stored: await chrome.storage.local.get([
      "fuzevpnSiteExclusions",
      "fuzevpnSiteExclusionRecovery",
    ]),
    rules: await chrome.declarativeNetRequest.getDynamicRules(),
  }));
  assert.deepEqual(retainedGuard.stored.fuzevpnSiteExclusions, corruptExclusions);
  assert.equal(retainedGuard.stored.fuzevpnSiteExclusionRecovery, undefined);
  assert.equal(retainedGuard.rules.find((rule) => rule.id === 2000)?.action.type, "block");
  assert(!retainedGuard.rules.some((rule) => rule.id === 2001));
  record(
    "A corrupt exclusion journal retains Chrome's traffic guard after automatic worker restart",
  );

  const recovered = await command(page, { type: "disconnect" });
  assert.equal(
    recovered.ok,
    true,
    JSON.stringify({
      commandError: recovered.commandError,
      superseded: recovered.superseded,
      status: recovered.snapshot.status,
      error: recovered.snapshot.error,
    }),
  );
  assert.equal(recovered.snapshot.protectionRequested, false);
  assert.equal(recovered.snapshot.trafficBlocked, false);
  assert.equal(recovered.snapshot.siteExclusions.pending, false);
  assert.equal(recovered.snapshot.siteExclusions.error, false);
  assert.equal(recovered.snapshot.siteExclusions.recoveryNotice, "preferences_reset");
  assert.equal(recovered.snapshot.siteExclusions.saved.enabled, false);
  assert.deepEqual(recovered.snapshot.siteExclusions.saved.entries, []);
  const nativeRecovery = await page.evaluate(async () => ({
    stored: await chrome.storage.local.get([
      "fuzevpnSiteExclusions",
      "fuzevpnSiteExclusionRecovery",
    ]),
    rules: await chrome.declarativeNetRequest.getDynamicRules(),
    proxy: await chrome.proxy.settings.get({ incognito: false }),
  }));
  assert.deepEqual(nativeRecovery.rules, []);
  assert.notEqual(nativeRecovery.proxy.levelOfControl, "controlled_by_this_extension");
  assert.equal(nativeRecovery.stored.fuzevpnSiteExclusions.recoveryNotice, "preferences_reset");
  assert.equal(
    nativeRecovery.stored.fuzevpnSiteExclusionRecovery.reason,
    "invalid_site_exclusion_storage",
  );
  assert(JSON.stringify(nativeRecovery.stored.fuzevpnSiteExclusionRecovery).length < 1024);
  const recoveredRestart = await restartWorker();
  assert.equal(recoveredRestart.protectionRequested, false);
  assert.equal(recoveredRestart.trafficBlocked, false);
  assert.equal(recoveredRestart.siteExclusions.recoveryNotice, "preferences_reset");
  assert.equal(recoveredRestart.siteExclusions.error, false);
  record("Explicit disconnect repairs a corrupt journal durably and reports the preference reset", {
    recoveryNotice: recoveredRestart.siteExclusions.recoveryNotice,
  });
  await command(page, { type: "logout" });

  await login(page);
  await connect(page);
  await disconnectWithFailedRevocation(page);
  await restartWorker();
  const failuresBeforeRetry = failedRevocations;
  await command(page, { type: "logout" });
  const partial = await snapshot(page);
  assert.equal(partial.profile, null);
  assert.deepEqual(partial.logoutOutcome, {
    apiSession: "confirmed",
    proxySessions: "unconfirmed",
  });
  assert(failedRevocations > failuresBeforeRetry);
  record("A proxy revocation that fails again after worker restart stays unconfirmed at logout");
  revokeStatus = 204;

  await login(page);
  const delayed = hold("logout");
  logoutStatus = 500;
  const oldLogout = command(page, { type: "logout" });
  await delayed.arrived;
  await waitLocalLogout(page);
  await login(page);
  const next = await snapshot(page);
  delayed.release();
  await oldLogout;
  const afterOldLogout = await snapshot(page);
  assert.equal(afterOldLogout.profile.userId, next.profile.userId);
  assert.equal(afterOldLogout.logoutOutcome, null);
  assert.equal(afterOldLogout.error, null);
  record(
    "An older failed logout cannot overwrite a newer login or display its outcome on that account",
  );
  logoutStatus = 204;
  await command(page, { type: "logout" });

  await login(page);
  createStatus = 503;
  // Deadlines are read against the clock of the browser: that of Node differs by some milliseconds.
  const browserNow = () => page.evaluate(() => Date.now());
  const ambiguousSentAt = await browserNow();
  const ambiguous = await command(page, { type: "connect", locationId: location.id });
  assert.equal(ambiguous.snapshot.error, "proxy_creation_uncertain");
  const security = await page.evaluate(async () => ({
    settings: (await chrome.storage.local.get("fuzevpnSecurityState")).fuzevpnSecurityState,
    alarms: (await chrome.alarms.getAll()).map(({ name, scheduledTime }) => ({
      name,
      scheduledTime,
    })),
  }));
  assert.equal(security.settings.proxyCreationUncertain, true);
  assert.equal(security.settings.retrySuspended, true);
  // The marker ends with its deadline at the latest. A session lasts ten minutes: one
  // which this request created has expired by then.
  const uncertainUntil = security.settings.proxyCreationUncertainUntil;
  assert(Number.isSafeInteger(uncertainUntil));
  assert(uncertainUntil > ambiguousSentAt + 10 * 60_000);
  assert(uncertainUntil <= (await browserNow()) + 11 * 60_000);
  // Well before, the service is asked what became of that request.
  const askedAt = ambiguous.snapshot.nextRetryAt;
  assert(askedAt >= ambiguousSentAt + 15_000);
  assert(askedAt <= (await browserNow()) + 15_000);
  assert.deepEqual(
    security.alarms.filter((alarm) => alarm.name === "fuzevpn-proxy-reconnect"),
    [{ name: "fuzevpn-proxy-reconnect", scheduledTime: askedAt }],
  );
  assert(!security.alarms.some((alarm) => alarm.name === "fuzevpn-proxy-refresh"));
  record(
    "A JSON 503 from session creation leaves a durable uncertainty marker and has the service asked about it soon",
  );
  async function restartWorker() {
    const cdp = await context.newCDPSession(page);
    const versions = new Map();
    // The worker can start again a moment after it stopped: a stop is noted when the
    // browser reports it, not read from the latest state of the worker afterwards.
    const stopped = new Set();
    cdp.on("ServiceWorker.workerVersionUpdated", ({ versions: changed }) => {
      for (const version of changed) {
        versions.set(version.versionId, version);
        if (version.runningStatus === "stopped") stopped.add(version.versionId);
      }
    });
    await cdp.send("ServiceWorker.enable");
    async function waitForVersion(condition) {
      const deadline = Date.now() + 5000;
      while (!condition()) {
        if (Date.now() >= deadline) throw new Error("Worker lifecycle event missing");
        await new Promise((done) => setTimeout(done, 25));
      }
    }
    await waitForVersion(() =>
      [...versions.values()].some(
        (version) => version.scriptURL === worker.url() && version.runningStatus === "running",
      ),
    );
    const version = [...versions.values()].find(
      (value) => value.scriptURL === worker.url() && value.runningStatus === "running",
    );
    stopped.delete(version.versionId);
    await cdp.send("ServiceWorker.stopWorker", { versionId: version.versionId });
    await waitForVersion(() => stopped.has(version.versionId));
    const current = await snapshot(page);
    const workerUrl = worker.url();
    worker =
      context.serviceWorkers().find((candidate) => candidate.url() === workerUrl) ??
      (await context.waitForEvent("serviceworker", {
        predicate: (candidate) => candidate.url() === workerUrl,
      }));
    await installSyntheticAuth();
    await cdp.detach();
    return current;
  }
  const requestsBeforeRestart = order.filter((event) => event === "creation_requested").length;
  const restarted = await restartWorker();
  assert.equal(restarted.error, "proxy_creation_uncertain");
  // A slow machine may already have asked.
  assert([askedAt, uncertainUntil].includes(restarted.nextRetryAt));
  assert.equal(
    order.filter((event) => event === "creation_requested").length,
    requestsBeforeRestart,
  );
  record("A real worker restart preserves creation uncertainty without sending another POST");
  // Only the alarm asks: a snapshot of a connection which waits does nothing by itself.
  const answerDeadline = Date.now() + 60_000;
  let waiting = restarted;
  while (waiting.nextRetryAt !== uncertainUntil) {
    assert(Date.now() < answerDeadline, "The service was not asked about the lost request");
    await new Promise((done) => setTimeout(done, 500));
    waiting = await snapshot(page);
  }
  assert.equal(waiting.error, "proxy_creation_uncertain");
  assert(order.includes("sessions_requested"));
  assert.deepEqual(
    await page.evaluate(
      async () => (await chrome.alarms.get("fuzevpn-proxy-reconnect"))?.scheduledTime ?? null,
    ),
    uncertainUntil,
  );
  assert.equal(
    order.filter((event) => event === "creation_requested").length,
    requestsBeforeRestart,
  );
  record("A service which cannot tell leaves the retry to the deadline, without another POST");
  createStatus = 201;
  const retried = await command(page, { type: "retry_connection" });
  assert.equal(retried.snapshot.protected, true);
  record("An explicit user retry can establish a verified connection after ambiguous creation");
  await restartWorker();
  await command(page, { type: "logout" });
  const historical = await snapshot(page);
  assert.deepEqual(historical.logoutOutcome, {
    apiSession: "confirmed",
    proxySessions: "unconfirmed",
  });
  record(
    "Unknown earlier cleanup stays unconfirmed after a successful manual connection and worker restart",
  );

  // Every sign-in of this fixture is another account.
  await login(page);
  const owner = await snapshot(page);
  const favorite = await command(page, {
    type: "set_location_favorite",
    locationId: location.id,
    favorite: true,
  });
  assert.equal(favorite.ok, true);
  const excluded = await command(page, {
    type: "update_site_exclusions",
    expectedRevision: owner.siteExclusions.saved.revision,
    enabled: true,
    entries: [{ domain: "example.com", includeSubdomains: true }],
  });
  assert.equal(excluded.ok, true);
  const chosen = await snapshot(page);
  assert.deepEqual(chosen.locationPreferences.favoriteIds, [location.id]);
  assert.equal(chosen.siteExclusions.saved.enabled, true);
  assert.equal(chosen.siteExclusions.saved.entries.length, 1);
  await command(page, { type: "logout" });
  await waitLocalLogout(page);
  // Signed out, the preferences stay in the profile for the account which set them.
  const kept = await page.evaluate(() =>
    chrome.storage.local.get([
      "fuzevpnSiteExclusions",
      "fuzevpnLocationPreferences",
      "fuzevpnPreferenceOwner",
    ]),
  );
  assert.equal(kept.fuzevpnSiteExclusions.saved.entries.length, 1);
  assert.deepEqual(kept.fuzevpnLocationPreferences.favoriteIds, [location.id]);
  assert.match(kept.fuzevpnPreferenceOwner.owner, /^[0-9a-f]{64}$/);
  assert.equal(kept.fuzevpnPreferenceOwner.pending, undefined);
  assert.equal(JSON.stringify(kept.fuzevpnPreferenceOwner).includes(owner.profile.userId), false);
  await login(page);
  const successor = await waitForRead(
    () => snapshot(page),
    (current) =>
      current.profile !== null &&
      !current.siteExclusions.pending &&
      current.siteExclusions.saved.entries.length === 0 &&
      current.locationPreferences.favoriteIds.length === 0,
    { message: "Another account kept the previous account's exclusions or favourites" },
  );
  assert.notEqual(successor.profile.userId, owner.profile.userId);
  assert.equal(typeof owner.accountContext, "string");
  assert.notEqual(successor.accountContext, owner.accountContext);
  // The commands of a page which missed the account change must leave its successor intact.
  for (const stale of [
    { type: "set_location_favorite", locationId: location.id, favorite: true },
    { type: "logout" },
  ]) {
    const rejected = await command(page, { ...stale, accountContext: owner.accountContext });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.superseded, true);
    assert.equal(rejected.snapshot.profile?.userId, successor.profile.userId);
    assert.deepEqual(rejected.snapshot.locationPreferences.favoriteIds, []);
  }
  assert.equal(successor.siteExclusions.saved.enabled, false);
  assert.equal(successor.siteExclusions.error, false);
  assert.deepEqual(successor.locationPreferences.recentIds, []);
  const replaced = await waitForRead(
    () => page.evaluate(() => chrome.storage.local.get("fuzevpnPreferenceOwner")),
    (stored) =>
      stored.fuzevpnPreferenceOwner.owner !== kept.fuzevpnPreferenceOwner.owner &&
      stored.fuzevpnPreferenceOwner.pending === undefined,
    { message: "The new account was not recorded as the owner of the preferences" },
  );
  assert.match(replaced.fuzevpnPreferenceOwner.owner, /^[0-9a-f]{64}$/);
  record(
    "Another account signing in starts without the previous account's exclusions and favourites",
  );
  await command(page, { type: "logout" });
  await waitLocalLogout(page);

  // Exercise the real popup path. Sending logout directly keeps the panel closed
  // and used to miss the automatic read of the outgoing account's settings.
  await login(page);
  await connect(page);
  const creationsBeforeClick = order.filter((event) => event === "creation_requested").length;
  await page.locator("#settingsButton").click();
  await page.locator('#adBlockingEnabled[aria-busy="false"]').waitFor({ state: "attached" });
  await page.locator("#logoutButton").click();
  await waitLocalLogout(page);
  const signedOut = await waitForRead(
    () => snapshot(page),
    (s) => s.logoutOutcome?.apiSession === "confirmed",
    { message: "Settings logout did not complete" },
  );
  const assertStopped = (state) => {
    assert.equal(state.profile, null);
    assert.equal(state.status, "logged_out");
    assert.equal(state.protectionRequested, false);
    assert.equal(state.protected, false);
    assert.equal(state.trafficBlocked, false);
  };
  assertStopped(signedOut);
  await page.locator("#recoveryPanel").waitFor({ state: "hidden" });
  await page.screenshot({ path: join(output, "settings-logout.png"), fullPage: true });
  const restoredAfterClick = await restartWorker();
  assert.notEqual(restoredAfterClick.snapshotVersion.workerId, signedOut.snapshotVersion.workerId);
  assertStopped(restoredAfterClick);
  assert.equal(
    order.filter((event) => event === "creation_requested").length,
    creationsBeforeClick,
  );
  record("Settings logout clears protection before and after worker restart");

  assert.equal(report.pageErrors.length, 0);
  report.result = "PASS";
} catch (error) {
  report.result = "FAIL";
  report.failure = { name: error.name, message: error.message };
  throw error;
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await context?.close();
}
