// SPDX-License-Identifier: MPL-2.0

// Real Firefox integration: the unchanged dist is loaded into a fresh temporary profile.
// The API certificate and forced DNS mapping exist only in that profile. No production login.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { connect as connectTcp } from "node:net";
import { Builder, By, Key, error as webDriverErrors } from "selenium-webdriver";
import sharp from "sharp";
import firefox from "selenium-webdriver/firefox.js";
import { withAccountContext } from "../account-context.mjs";
import { assertNoApiRequests, assertSingleConnection } from "../observations.mjs";
import { waitForFirefox as waitFor } from "../../../scripts/browser-wait.mjs";
import { existingFirefoxToolchain } from "./toolchain.mjs";
import {
  accountEndpoints,
  assertDelayedResponse,
  assertDelayedRestoration,
  restorationHoldMs,
  usableAfterMs,
  assertFirefoxReport,
} from "./qualification.mjs";
import { firefoxDesignReview } from "./browser-firefox-design-review.mjs";
import { firefoxConsentCheck } from "./browser-firefox-consent-check.mjs";
import { firefoxProxyConflictCheck } from "./browser-firefox-proxy-conflict-check.mjs";
import { firefoxAdBlockerCheck } from "./browser-firefox-ad-blocker-check.mjs";
import {
  firefoxWebAuthFixture,
  firefoxWebAuthLogin,
  firefoxWebAuthCheck,
} from "./browser-firefox-web-auth-check.mjs";
import { SUPPORTED_LANGUAGES, localeDirectory } from "../../../scripts/supported-locales.mjs";
import {
  assertInsideProject,
  fileHashes,
  inventorySha256,
  nativeTool,
  projectRoot,
  runDirectory,
  scopedEnvironment,
  sha256,
  writeJson,
} from "../../../scripts/validation-common.mjs";

const environment = scopedEnvironment();
const toolchain = existingFirefoxToolchain(environment);
Object.assign(process.env, environment, toolchain.environment);
const output = runDirectory("firefox", "runtime");
const cache = assertInsideProject(join(projectRoot, "node_modules/.cache/firefox-validation"));
await mkdir(cache, { recursive: true });
const profile = await mkdtemp(join(cache, "f-"));
const executable = toolchain.environment.FIREFOX_EXECUTABLE;
const extensionId = "fuzevpn-firefox@vpn1euro.com";
const uuid = "6fba7d51-b5ea-46e2-b92b-cdb7e5dca602";
const extensionOrigin = `moz-extension://${uuid}`;
const dist = join(projectRoot, "dist/firefox");
const before = fileHashes(dist);
const report = {
  startedAt: new Date().toISOString(),
  mode:
    process.env.FIREFOX_WEB_AUTH_ONLY === "1"
      ? "web-auth-only"
      : process.env.FIREFOX_CONSENT_ONLY === "1"
        ? "consent-only"
        : process.env.FIREFOX_PROXY_CONFLICT_ONLY === "1"
          ? "proxy-conflict-only"
          : process.env.FIREFOX_LEGAL_ONLY === "1"
            ? "legal-only"
            : process.env.FIREFOX_DESIGN_ONLY === "1"
              ? "design-only"
              : process.env.FIREFOX_LOCATION_AUDIT
                ? "location-audit"
                : "full",
  scope:
    "Unchanged packaged Firefox extension, synthetic HTTPS API and authenticated TLS proxy on loopback, isolated Firefox profile",
  distSha256: inventorySha256(before),
  workerSha256: before["background/service-worker.js"],
  checks: [],
  toolchain: toolchain.evidence,
  headless: true,
  limitations: [
    "Legal destinations are synthetic local HTTPS fixtures; public policy content and availability are not checked.",
    "No production account, VPN service, public IPv6, STUN/TURN server or minimum Firefox 140 runtime tested.",
    "DNS confinement is enforced through this test profile's forceResolve preference; OS-wide DNS or packet capture is not collected.",
    "Screenshots load the actual popup page in a browser tab at popup width; toolbar anchoring is not covered.",
  ],
};
const received = {
  api: [],
  proxy: [],
  direct: [],
  deviceEnrollments: [],
  sessionAttempts: [],
  diagnostics: [],
  ip: [],
  ipTunnelRejections: [],
  adBlocker: [],
};
/** The ad blocker choice which the synthetic account API holds, and how it answers. */
const adBlockerService = { enabled: false, level: "light", available: true, mode: "normal" };
let diagnosticResponseMode = "success";
const legalFixtureRequests = [];
const fixtureDevices = new Map([
  [
    "remote-device",
    {
      device_id: "remote-device",
      name: "Ordinateur de test",
      kind: "browser_extension",
      created_at: new Date().toISOString(),
      profiles: [],
    },
  ],
  [
    "retry-device",
    {
      device_id: "retry-device",
      name: "Appareil à réessayer",
      kind: "browser_extension",
      created_at: new Date().toISOString(),
      profiles: [],
    },
  ],
]);
const deviceDeletionModes = new Map();
const apiDelays = new Map();
/** The replies of a path which a check keeps until it has seen the state that awaits them. */
const heldReplies = new Map();
const holdReplies = (path) => heldReplies.set(path, []);
function releaseReplies(path) {
  const replies = heldReplies.get(path);
  heldReplies.delete(path);
  for (const reply of replies) reply();
}
let locationsReplyMode = "normal";
const unavailableLocations = new Map();
const proxyRejections = [];
let enrollmentLimit = false;
let recoveryDeviceSequence = null;
const normalLocations = [
  {
    id: "local-audit",
    city: "Paris",
    country_code: "FR",
    display_name: "France — Paris",
    supported_protocols: ["browser_proxy"],
  },
];
const groupedLocations = [
  { id: "paris-10", city: "Paris", country_code: "FR", display_name: "Paris 10" },
  { id: "frankfurt-2", city: "Frankfurt", country_code: "DE", display_name: "Frankfurt 2" },
  { id: "lyon-1", city: "Lyon", country_code: "FR", display_name: "Lyon 1" },
  { id: "berlin-1", city: "Berlin", country_code: "DE", display_name: "Berlin 1" },
  { id: "paris-2", city: "Paris", country_code: "FR", display_name: "Paris 2" },
  { id: "frankfurt-1", city: "Frankfurt", country_code: "DE", display_name: "Frankfurt 1" },
].map((location) => ({ ...location, supported_protocols: ["browser_proxy"] }));
let heldDeviceDeletion;
let failNextDeviceList = false;
const sockets = new Set();
let directConnections = 0;
let driver;
let geckoProcess;
let api;
let proxy;
let target;
let tlsTarget;
let proxyAvailable = true;
const primaryIpHost = "api.ipify.org";
const fallbackIpHost = "ipv4.icanhazip.com";
const vpnIpModes = { primary: "success", fallback: "success" };
/** Resolved by the request to the first IP service, for a check which expects one to each. */
let primaryIpRequest = null;
let vpnTunnelReadyDelayMs = 0;
let vpnTunnelReadyAt = 0;
/**
 * A new session refuses its tunnels for a while, and until it has refused both IP services:
 * a browser which stalls through that while would otherwise meet a single refusal.
 */
const refusesIpTunnels = () =>
  vpnTunnelReadyDelayMs > 0 &&
  (Date.now() < vpnTunnelReadyAt ||
    new Set(received.ipTunnelRejections.map((entry) => entry.connect)).size < 2);
let sessions = 0;
const sessionCounts = () => ({ attempts: received.sessionAttempts.length, creations: sessions });
let pendingChallenge;
const staleChallenges = new Set();
let proxyPort;
const webAuthFixture = firefoxWebAuthFixture();
const designReview = firefoxDesignReview({
  getDriver: () => driver,
  output,
  report,
  record,
  openPopup,
  send,
  snapshot,
  click,
  waitFor,
  extensionOrigin,
  setLocationsMode: (mode) => {
    locationsReplyMode = mode;
  },
  rejectNextSession: (rejection) => {
    proxyRejections.push(rejection);
  },
});
function record(name, details, id) {
  report.checks.push({ name, passed: true, details, id });
  process.stdout.write(`PASS ${name}\n`);
}
function track(server) {
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return server;
}
function listen(server, port = 0) {
  return new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => done(server.address().port));
  });
}
function ipFixture(request, response, route) {
  const hostname = (request.headers.host || "").replace(/:443$/, "");
  const provider =
    hostname === primaryIpHost ? "primary" : hostname === fallbackIpHost ? "fallback" : null;
  if (!provider) return false;
  const mode = route === "vpn" ? vpnIpModes[provider] : "success";
  received.ip.push({ hostname, provider, route, mode, at: Date.now() });
  if (route === "vpn" && provider === "primary") primaryIpRequest?.resolve();
  if (mode === "hang") return true;
  const reply = () => {
    if (mode === "unavailable") {
      response.writeHead(503, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      response.end("synthetic_unavailable");
      return;
    }
    const ip = mode === "ipv6" ? "2606:4700:4700::1111" : route === "vpn" ? "9.9.9.9" : "8.8.8.8";
    response.writeHead(200, {
      "Content-Type": provider === "primary" ? "application/json" : "text/plain",
      "Cache-Control": "no-store",
    });
    response.end(provider === "primary" ? JSON.stringify({ ip }) : `${ip}\n`);
  };
  // The second service is asked once the first is slow, its connection included. Answered at
  // once, it could end the measurement before the request to the first has arrived here.
  if (route === "vpn" && provider === "fallback" && primaryIpRequest)
    void primaryIpRequest.promise.then(reply);
  else reply();
  return true;
}
function apiReply(path, method, payload = {}) {
  const expires = new Date(Date.now() + 3600000).toISOString();
  if (path === "/v1/diagnostics" && method === "POST")
    return [
      201,
      {
        report_id: randomUUID(),
        client_report_id: payload.report_id,
        received_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        status: "received",
        duplicate: false,
      },
    ];
  if (path === "/v1/me")
    return [
      200,
      {
        user_id: "firefox-audit",
        email: "audit@example.invalid",
        first_name: "Audit",
        last_name: "Firefox",
        country_code: "FR",
      },
    ];
  if (path === "/v1/billing/subscription")
    return [
      200,
      {
        status: "active",
        has_access: true,
        offer_id: "audit",
        started_at: new Date(Date.now() - 60000).toISOString(),
        expires_at: expires,
        renews_automatically: false,
      },
    ];
  if (path === "/v1/locations" && locationsReplyMode === "failure")
    return [503, { error: "network_error" }];
  if (path === "/v1/locations" && locationsReplyMode === "empty") return [200, { locations: [] }];
  if (path === "/v1/locations")
    return [
      200,
      {
        locations: [
          ...normalLocations,
          ...(locationsReplyMode === "grouped" ? groupedLocations : []),
        ].filter((location) => !unavailableLocations.has(location.id)),
      },
    ];
  if (path === "/v1/devices/browser") {
    received.deviceEnrollments.push({
      name: payload.name,
      publicKeySha256: sha256(payload.public_key),
    });
    if (enrollmentLimit) return [409, { error: "device_limit" }];
    const device = {
      device_id:
        recoveryDeviceSequence === null
          ? "firefox-device"
          : `firefox-recovered-${++recoveryDeviceSequence}`,
      name: payload.name,
      kind: "browser_extension",
      created_at: new Date().toISOString(),
      profiles: [],
    };
    fixtureDevices.set(device.device_id, device);
    return [201, device];
  }
  if (path === "/v1/me/dns-filter/profile") {
    if (adBlockerService.mode === "limited" && method === "PUT")
      return [429, { error: "rate_limited" }];
    if (method === "PUT") {
      // The contract of the route: the whole choice, and nothing else.
      if (
        Object.keys(payload).sort().join() !== "ad_blocking,level" ||
        typeof payload.ad_blocking !== "boolean" ||
        !["light", "medium", "hard"].includes(payload.level)
      )
        return [400, { error: "invalid_request" }];
      adBlockerService.enabled = payload.ad_blocking;
      adBlockerService.level = payload.level;
    } else if (method !== "GET") return [404, { error: "not_found" }];
    return [
      200,
      {
        ad_blocking: adBlockerService.enabled,
        available: adBlockerService.available,
        updated_at: null,
        level: adBlockerService.level,
      },
    ];
  }
  if (path === "/v1/devices") {
    if (failNextDeviceList) {
      failNextDeviceList = false;
      return [503, { error: "network_error" }];
    }
    return [200, { limit: 5, devices: [...fixtureDevices.values()] }];
  }
  if (method === "DELETE" && path.startsWith("/v1/devices/")) {
    const deviceId = decodeURIComponent(path.slice("/v1/devices/".length));
    if (deviceDeletionModes.get(deviceId) === "fail") return [503, { error: "network_error" }];
    fixtureDevices.delete(deviceId);
    if (deviceId === "quota-slot") enrollmentLimit = false;
    return [204, null];
  }
  if (path === "/v1/proxy/sessions" && method === "POST") {
    received.sessionAttempts.push({
      locationId: payload.location_id,
      deviceId: payload.device_id,
      signedAt: payload.device_timestamp * 1000,
    });
    const rejection = proxyRejections.shift();
    if (rejection) {
      if (["server_full", "capacity_unavailable"].includes(rejection.code))
        unavailableLocations.set(payload.location_id, rejection.code);
      // The server dates each answer: this one can say another time than this machine.
      const headers = rejection.date ? { Date: new Date(rejection.date).toUTCString() } : {};
      return [rejection.status, { error: rejection.code }, headers];
    }
    if (vpnTunnelReadyDelayMs) vpnTunnelReadyAt = Date.now() + vpnTunnelReadyDelayMs;
    return [
      201,
      {
        id: `firefox-session-${++sessions}`,
        location_id: payload.location_id,
        scheme: "https",
        host: "127.0.0.1",
        port: proxyPort,
        username: "synthetic-user",
        password: "synthetic-password",
        issued_at: new Date().toISOString(),
        expires_at: expires,
        refresh_after_seconds: 900,
      },
    ];
  }
  if (method === "DELETE" || path === "/v1/auth/logout") return [204, null];
  return [404, { error: "not_found" }];
}
async function certificate() {
  const python = nativeTool("PYTHON_EXECUTABLE");
  const generated = spawnSync(
    python,
    [
      "-c",
      `from cryptography import x509
from cryptography.x509.oid import NameOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from datetime import datetime, timedelta, timezone
from pathlib import Path
import ipaddress, sys
k = rsa.generate_private_key(public_exponent=65537, key_size=2048)
n = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "FuzeVPN isolated Firefox validation")])
t = datetime.now(timezone.utc)
ca = (x509.CertificateBuilder().subject_name(n).issuer_name(n).public_key(k.public_key()).serial_number(x509.random_serial_number()).not_valid_before(t-timedelta(minutes=5)).not_valid_after(t+timedelta(days=1)).add_extension(x509.BasicConstraints(ca=True,path_length=None),critical=True).sign(k,hashes.SHA256()))
leafname = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "api.fuzevpn.com")])
c = (x509.CertificateBuilder().subject_name(leafname).issuer_name(n).public_key(k.public_key()).serial_number(x509.random_serial_number()).not_valid_before(t-timedelta(minutes=5)).not_valid_after(t+timedelta(days=1)).add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True).add_extension(x509.SubjectAlternativeName([x509.DNSName("api.fuzevpn.com"),x509.DNSName("app.fuzevpn.com"),x509.DNSName("fuzevpn.com"),x509.DNSName("api.ipify.org"),x509.DNSName("ipv4.icanhazip.com"),x509.DNSName("*.example.com"),x509.DNSName("example.com"),x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),critical=False).sign(k,hashes.SHA256()))
Path(sys.argv[1], "key.pem").write_bytes(k.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
Path(sys.argv[1], "cert.pem").write_bytes(c.public_bytes(serialization.Encoding.PEM))
Path(sys.argv[1], "ca.pem").write_bytes(ca.public_bytes(serialization.Encoding.PEM))
`,
      output,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(generated.status, 0, generated.stderr);
  return {
    key: await readFile(join(output, "key.pem")),
    cert: await readFile(join(output, "cert.pem")),
  };
}
async function privileged(script, ...args) {
  await driver.setContext(firefox.Context.CHROME);
  try {
    return await driver.executeAsyncScript(script, ...args);
  } finally {
    await driver.setContext(firefox.Context.CONTENT);
  }
}
async function extension(script, ...args) {
  return driver.executeAsyncScript(script, ...args);
}
async function dispatch(message) {
  return extension(
    "const done = arguments[arguments.length - 1]; browser.runtime.sendMessage(arguments[0]).then(done, e => done({runtimeError:String(e)}));",
    message,
  );
}
async function send(message) {
  return dispatch(await withAccountContext(message, dispatch));
}
async function openPopup() {
  await driver.get(`${extensionOrigin}/popup/popup.html`);
  await waitFor(
    () => send({ type: "get_snapshot" }),
    (value) => value?.snapshot,
    "Extension background ready",
  );
}
async function snapshot() {
  return (await send({ type: "get_snapshot" })).snapshot;
}
/**
 * A popup which opens refreshes the account by itself, its catalogue and its cache included.
 * What a check changes of these waits for the end of that refresh: a command joins a reading
 * which is under way, and would receive what was read before the change.
 */
async function popupRefreshed() {
  await waitFor(
    () =>
      driver.executeScript(
        "const main=document.getElementById('mainView'); const refresh=document.getElementById('refreshSubscriptionButton'); return !main.classList.contains('hidden') && refresh.getAttribute('aria-busy')==='false' && !refresh.disabled",
      ),
    Boolean,
    "The popup has refreshed the account",
  );
}
/** What the popup shows of its language, and its age, in milliseconds. */
const shownLanguage = () =>
  driver.executeScript(
    "return {lang:document.documentElement.lang, failed:!document.querySelector('#languageError').classList.contains('hidden'), age:performance.now()}",
  );
/** CATALOG_TIMEOUT_MS: how long the extension reads the catalogue of a language. */
const catalogueTimeoutMs = 1500;
/**
 * Past that time the extension gives the catalogue up, says so, and leaves the user to ask again.
 * The report names the language. A sooner failure has another cause, and more than two in a run
 * are no accident: both end the run.
 */
function tolerateSlowCatalogue(language, afterMs, reason = "the popup says so") {
  const failure = `${language} refused after ${Math.round(afterMs)} ms, ${reason}`;
  assert(afterMs >= catalogueTimeoutMs, `${failure}: no catalogue was slow`);
  (report.repeatedLanguages ??= []).push(language);
  assert(report.repeatedLanguages.length <= 2, `${failure}, after ${report.repeatedLanguages}`);
}
/** Asks for a language, once more after a slow catalogue, and waits until the popup shows it. */
async function showLanguage(language) {
  const before = await shownLanguage();
  let repeated = before.failed;
  if (repeated) tolerateSlowCatalogue(language, before.age);
  // A popup reads the catalogue of English as it opens, and any other language waits for it: a
  // reading which may be under way since then is timed from there.
  const readSince = before.age < catalogueTimeoutMs ? 0 : before.age;
  for (; ; repeated = true) {
    const asked = Date.now();
    const reply = await send({ type: "set_language_preference", preference: language });
    const shown =
      reply.ok === true &&
      (await waitFor(
        shownLanguage,
        (value) => value.lang === language || (value.failed && !repeated),
        `Popup shown in ${language}`,
      ));
    if (shown && shown.lang === language) return;
    const reason = reply.commandError ?? reply.runtimeError;
    assert(!repeated, `${language} refused twice: ${reason}`);
    tolerateSlowCatalogue(language, shown ? shown.age - readSince : Date.now() - asked, reason);
  }
}
async function terminateBackground() {
  await driver.get("about:blank");
  await stopBackground();
}
/** Stops the event page as the browser does when it is idle; no extension page may be open. */
async function stopBackground() {
  const result = await privileged(
    `const done=arguments[arguments.length-1]; (async()=>{const {ExtensionParent}=ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs"); const e=ExtensionParent.GlobalManager.getExtension(arguments[0]); await e.terminateBackground({disableResetIdleForTest:true}); done(true);})().catch(e=>done({error:String(e)}));`,
    extensionId,
  );
  assert.equal(result, true);
}
/** STARTUP_PREFLIGHT_TIMEOUT_MS: past it, a start-up closes the guard before it verifies. */
const startupPreflightMs = 1000;
/** Restarts the event page once under the requests of an open page, and tells their fate. */
async function restartUnderPageRequests(protectedUrl) {
  const popupHandle = await driver.getWindowHandle();
  const previous = await snapshot();
  assert.equal(previous.status, "connected");
  assert.equal(previous.protected, true);
  // No extension page stays open, and the page stays in front: Firefox slows the
  // timers of a tab in the background.
  await driver.get("about:blank");
  await driver.switchTo().newWindow("tab");
  await driver.get(`${protectedUrl}/restoration-page`);
  assert.equal(await driver.getTitle(), "Proxied fixture");
  const pageHandle = await driver.getWindowHandle();
  const read = () =>
    driver.executeScript(
      "return {sent:window.ticks.sent,passed:window.ticks.passed,failed:window.ticks.failed.slice()}",
    );
  await driver.executeScript(`window.ticks={sent:0,passed:0,failed:[],settled:[]};
    window.ticking=setInterval(()=>{const tick=window.ticks.sent++; const sentAt=Date.now();
      const settle=passed=>{window.ticks.settled.push({sentAt,at:Date.now()});
        if(passed)window.ticks.passed++;else window.ticks.failed.push(tick)};
      fetch('/restoration-tick-'+tick,{cache:'no-store'}).then(reply=>settle(reply.ok),()=>settle(false))},10);`);
  await waitFor(read, (ticks) => ticks.passed >= 20, "Page requests pass before the restart");
  const before = await read();
  assert.deepEqual(before.failed, [], "Requests must pass while the event page runs");
  const stopping = Date.now();
  await stopBackground();
  const stopped = Date.now();
  // The requests of the page start the event page again; nothing else does.
  await new Promise((done) => setTimeout(done, 2500));
  await driver.switchTo().window(pageHandle);
  await waitFor(
    read,
    (ticks) => ticks.sent - before.sent > 100,
    "The page keeps sending requests through the restart",
  );
  await driver.executeScript("clearInterval(window.ticking)");
  await waitFor(
    read,
    (ticks) => ticks.passed + ticks.failed.length === ticks.sent,
    "Page requests settled",
  );
  const after = await read();
  // Only a request sent since the stop is answered by the event page which starts.
  const firstSettledAt = await driver.executeScript(
    "return window.ticks.settled.find(({sentAt})=>sentAt>=arguments[0])?.at ?? null",
    stopped,
  );
  await driver.close();
  await driver.switchTo().window(popupHandle);
  await openPopup();
  const restored = await snapshot();
  assert.notEqual(restored.snapshotVersion.workerId, previous.snapshotVersion.workerId);
  assert.equal(restored.status, "connected");
  assert.equal(restored.protected, true);
  const details = {
    sentDuringRestart: after.sent - before.sent,
    failed: after.failed,
    firstFailedAfterMs: after.failed.length ? (after.failed[0] - before.sent) * 10 : null,
    firstSettledAfterMs: firstSettledAt === null ? null : firstSettledAt - stopping,
  };
  assert(details.sentDuringRestart > 100, "The page must have kept sending requests");
  assert(
    !received.direct.some((entry) => entry.startsWith("/restoration-tick-")),
    "A request of the page must never leave by a direct route",
  );
  return details;
}
/**
 * A page which is open keeps sending requests while the browser stops the event page
 * and starts it again for the first of them. The connection is found exactly in place:
 * none of these requests may fail, and none may leave by another route.
 */
async function verifyRequestsDuringRestoration(protectedUrl) {
  let details = await restartUnderPageRequests(protectedUrl);
  // A start-up which had no time to verify the connection closes the guard on purpose, and the
  // requests fail: such a restart proves nothing and is made again, once. An answer within that
  // time means that the connection was verified: a failure is then a fault, whenever it comes.
  if (details.failed.length && details.firstSettledAfterMs >= startupPreflightMs)
    details = { ...(await restartUnderPageRequests(protectedUrl)), overran: details };
  assert.deepEqual(details.failed, [], "Requests of an open page failed during the restoration");
  record(
    "Requests of an open page all pass while the event page is restored",
    details,
    "open-page",
  );
}
/**
 * After a renewal the proxy refuses the credentials which the browser remembers, and
 * asks again. The request which meets that challenge may be the one which starts the
 * event page: its page must load all the same.
 */
async function verifyChallengeOfWakingRequest(protectedUrl) {
  const previous = await snapshot();
  assert.equal(previous.protected, true);
  const cacheAgeMs = await prepareAccountCache(false);
  // With the event page running, the challenge is answered.
  assert.equal((await navigate(`${protectedUrl}/stale-auth-running`)).title, "Proxied fixture");
  await driver.get("about:blank");
  await stopBackground();
  const apiStart = received.api.length;
  const waking = await navigate(`${protectedUrl}/stale-auth-waking`);
  // Keep the popup closed: its explicit refresh is independent of the wake.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const accountRequests = received.api
    .slice(apiStart)
    .filter(({ path }) => accountEndpoints.includes(path));
  assertNoApiRequests(accountRequests);
  await openPopup();
  const restored = await snapshot();
  const details = {
    waking,
    requests: received.proxy.filter((entry) => entry.path === "/stale-auth-waking"),
    cacheAgeMs,
    accountRequests,
    protected: restored.protected,
    error: restored.error,
  };
  assert.notEqual(restored.snapshotVersion.workerId, previous.snapshotVersion.workerId);
  assert.equal(waking.title, "Proxied fixture", JSON.stringify(details));
  assert(!received.direct.includes("/stale-auth-waking"));
  assert.equal(restored.protected, true, JSON.stringify(details));
  assert.equal(restored.profile.userId, previous.profile.userId);
  assert(restored.locations.some((location) => location.id === "local-audit"));
  assert.equal(restored.error, null);
  record(
    "A waking request answers the proxy challenge and the fresh account cache avoids startup refresh",
    details,
    "waking-request",
  );
}
async function prepareAccountCache(expire) {
  // Keep the browser's real account owner and catalogue. Only the time of its
  // last refresh changes, so startup itself must request the three account routes.
  // The refresh of the popup writes that time as well, and nothing awaits its last write.
  if (expire) await popupRefreshed();
  const result = await extension(
    `const expire=arguments[0], done=arguments[arguments.length-1];
     (async()=>{
       const key="fuzevpnAccountCache", storage=browser.storage.session;
       const cache=(await storage.get(key))[key];
       if (!cache?.owner || !cache.locations.some(item=>item.id==="local-audit"))
         throw new Error("Missing synthetic Firefox account cache");
       let age;
       for (let write=0; write<3; write+=1) {
         if (expire) await storage.set({[key]:{...cache, refreshedAt:Date.now()-86400000}});
         age=Date.now()-(await storage.get(key))[key].refreshedAt;
         if (!expire || age>=86400000) break;
       }
       done(age);
     })().catch(error=>done(String(error)));`,
    expire,
  );
  assert(Number.isSafeInteger(result) && result >= 0, String(result));
  assert(expire ? result >= 86400000 : result < 3600000, `Unexpected cache age ${result} ms`);
  return result;
}
/** Opens a tab whose navigation is started later, without going back to it. */
async function openNavigationProbe() {
  await driver.switchTo().newWindow("tab");
  // Give the probe a committed document before background termination. Firefox
  // can discard navigation from a new tab's initial about:blank document.
  await driver.get(`data:text/html,${encodeURIComponent("<title>Restoration probe</title>")}`);
  assert.equal(await driver.getTitle(), "Restoration probe");
  await privileged(`const done=arguments[arguments.length-1];
    const win=Services.wm.getMostRecentWindow("navigator:browser");
    win.fuzevpnRestorationProbe=win.gBrowser.selectedBrowser; done(true);`);
  return driver.getWindowHandle();
}
/**
 * Start a browser navigation, as the URL bar does. A content location assignment
 * from the data document can be discarded during the process/background switch, and
 * the timers of a tab in the background are slowed.
 * Keep WebDriver on the popup so it does not wait for the delayed probe to commit.
 */
async function navigateProbe(url) {
  await privileged(
    `const done=arguments[arguments.length-1];
      const tab=Services.wm.getMostRecentWindow("navigator:browser").fuzevpnRestorationProbe;
      tab.loadURI(Services.io.newURI(arguments[0]), {
        triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()
      }); done(true);`,
    url,
  );
}
/** Closes the probe, which WebDriver is on, and goes back to the popup. */
async function closeNavigationProbe(popupHandle) {
  await driver.close();
  await driver.switchTo().window(popupHandle);
  await privileged(`const done=arguments[arguments.length-1];
    delete Services.wm.getMostRecentWindow("navigator:browser").fuzevpnRestorationProbe; done(true);`);
}
async function verifyDelayedAccountRestoration(protectedUrl) {
  await openPopup();
  await showLanguage("fr");
  for (const path of accountEndpoints) {
    const previous = await snapshot();
    assert.equal(previous.status, "connected");
    assert.equal(previous.protected, true);
    assert(previous.locations.some((location) => location.id === "local-audit"));
    const marker = `/delayed-restoration-${path.split("/").at(-1)}`;
    const popupHandle = await driver.getWindowHandle();
    const requestHandle = await openNavigationProbe();
    await driver.switchTo().window(popupHandle);
    const cacheAgeMs = await prepareAccountCache(true);
    await terminateBackground();
    const apiStart = received.api.length;
    apiDelays.set(path, restorationHoldMs);
    const started = Date.now();
    // Unlike openPopup(), this deliberately does not await the background response.
    await driver.get(`${extensionOrigin}/popup/popup.html`);
    await navigateProbe(`${protectedUrl}${marker}`);
    // During restoration the guard may cancel before a new document commits.
    // Both cancellation and proxying are safe; neither permits a direct request.
    const samples = [];
    const details = {
      delayedEndpoint: path,
      delayMs: restorationHoldMs,
      startedAt: started,
      cacheAgeMs,
      samples,
      requestTargetUrl: `${protectedUrl}${marker}`,
    };
    report.locationRestoration ??= [];
    report.locationRestoration.push(details);
    const finalSnapshot = await waitFor(
      async () => {
        // The list is built when its dialog opens: it is opened as a user would, by its
        // button, as soon as the restored popup makes that button usable.
        const readStartedAt = Date.now();
        const ui =
          await driver.executeScript(`const visible=id=>{const e=document.getElementById(id);return Boolean(e && e.getClientRects().length && getComputedStyle(e).visibility!=='hidden')};
        const change=document.querySelector('#changeLocationButton');
        if(change && !change.disabled && visible('mainView') && !document.querySelector('#locationDialog').open) change.click();
        return {
        location:document.querySelector('#locationName')?.textContent,
        locationVisible:visible('locationCard'),mainVisible:visible('mainView'),
        catalogOpen:document.querySelector('#locationDialog').open && visible('locationList'),
        status:document.querySelector('#statusLabel')?.textContent,
        recovery:visible('recoveryPanel')?document.querySelector('#recoveryStatus')?.textContent:null,
        changeDisabled:document.querySelector('#changeLocationButton')?.disabled,
        protectDisabled:document.querySelector('#protectButton')?.disabled,
        protectText:document.querySelector('#protectButton')?.textContent,
        locations:[...document.querySelectorAll('#locationList > .location-country-group > .location-group-row .option-title, #locationList > .location-row .option-title')].map(e=>e.textContent),
        error:visible('errorBanner')?document.querySelector('#errorBanner')?.textContent:null
      }`);
        samples.push({ readStartedAt, ms: Date.now() - started, ...ui });
        const requests = received.api.slice(apiStart).filter((request) => request.path === path);
        if (
          !ui.location?.includes("Paris") ||
          ui.protectText !== "Déconnecter" ||
          !ui.locations.length ||
          Date.now() - started <= restorationHoldMs + 500 ||
          !requests.length ||
          !requests.every((request) => request.releasedAt)
        )
          return null;
        return snapshot();
      },
      (value) =>
        value?.status === "connected" &&
        value.snapshotVersion.workerId !== previous.snapshotVersion.workerId,
      `Restoration with a completed delayed response for ${path}`,
      restorationHoldMs + 10_000,
    ).finally(() => {
      apiDelays.delete(path);
      details.elapsedMs = Date.now() - started;
      details.apiRequests = received.api.slice(apiStart);
    });
    assert.equal(finalSnapshot.status, "connected");
    assert.equal(finalSnapshot.protected, true);
    assert.notEqual(finalSnapshot.snapshotVersion.workerId, previous.snapshotVersion.workerId);
    const misleading = samples.filter(
      (sample) =>
        sample.mainVisible && sample.locationVisible && /aucun emplacement/i.test(sample.location),
    );
    Object.assign(details, {
      falseEmptySamples: misleading.length,
      falseEmptyDurationMs: misleading.length > 1 ? misleading.at(-1).ms - misleading[0].ms : 0,
      firstNamedLocationMs:
        samples.find((sample) => sample.locationVisible && sample.location?.includes("Paris"))
          ?.ms ?? null,
      firstCatalogMs:
        samples.find(
          (sample) =>
            sample.locations.includes("France") || sample.locations.includes("France — Paris"),
        )?.ms ?? null,
      protected: finalSnapshot.protected,
    });
    assertDelayedRestoration(details, path);
    await driver.switchTo().window(requestHandle);
    assert(!received.direct.includes(marker), "Startup probe must not reach its target directly");
    details.requestUrlBeforeRecovery = await driver.getCurrentUrl();
    // Reissue after verified restoration if the conservative startup guard cancelled it.
    await driver.get(`${protectedUrl}${marker}`);
    details.requestUrl = await driver.getCurrentUrl();
    details.requestTitle = await driver.getTitle();
    assert.equal(details.requestTitle, "Proxied fixture");
    await closeNavigationProbe(popupHandle);
    assert(
      !received.direct.includes(marker),
      "Restoration must not send protected traffic directly",
    );
    assert(received.proxy.some((entry) => entry.path === marker && entry.authenticated));
    if (process.env.FIREFOX_LOCATION_AUDIT === "baseline") {
      record(`Baseline location restoration with delayed ${path}`, details);
    } else {
      assert.equal(misleading.length, 0, `False empty location while restoring after ${path}`);
      assert(
        details.firstNamedLocationMs !== null && details.firstNamedLocationMs < usableAfterMs,
        "Verified active location must appear before the delayed API returns",
      );
      if (path !== "/v1/locations")
        assert(
          details.firstCatalogMs !== null && details.firstCatalogMs < usableAfterMs,
          "Location catalog must not await a slower account endpoint",
        );
      record(
        `Cached location survives event-page restoration with delayed ${path}`,
        details,
        `cached-location:${path}`,
      );
    }
  }
}
async function verifyDisconnectedRestoration(protectedUrl) {
  await openPopup();
  assert.equal((await send({ type: "disconnect" })).ok, true);
  // Its end writes the account again, with the selection which is replaced below.
  await popupRefreshed();
  const previous = await snapshot();
  const missingSavedSelection = !process.env.FIREFOX_LOCATION_AUDIT?.startsWith("baseline");
  if (missingSavedSelection) {
    const stored = await extension(`const done=arguments[arguments.length-1];
      (async()=>{const keys=['fuzevpnState','fuzevpnSecurityState'];const records=await browser.storage.local.get(keys);
      for(const key of keys){if(!records[key])throw new Error('Missing synthetic account record');records[key].selectedLocationId='removed-synthetic-location';}
      await browser.storage.local.set(records);done(true)})().catch(error=>done(String(error)));`);
    assert.equal(stored, true);
  }
  const popupHandle = await driver.getWindowHandle();
  const requestHandle = await openNavigationProbe();
  await driver.switchTo().window(popupHandle);
  const cacheAgeMs = await prepareAccountCache(true);
  const marker = "/disconnected-restoration";
  const directStart = received.direct.length;
  await terminateBackground();
  const apiStart = received.api.length;
  apiDelays.set("/v1/me", 12000);
  const started = Date.now();
  await driver.get(`${extensionOrigin}/popup/popup.html`);
  await navigateProbe(`${protectedUrl}${marker}`);
  const samples = [];
  let directAfterMs = null;
  let catalogBeforeProfile;
  // The start-up and the popup each ask for the profile, and each request is held in full
  // from its own arrival: the last answer may leave later than 13.5 s after the opening.
  const profilesReleased = () => {
    const requests = received.api.slice(apiStart).filter(({ path }) => path === "/v1/me");
    return requests.length > 0 && requests.every(({ releasedAt }) => releasedAt);
  };
  for (;;) {
    const elapsed = Date.now() - started;
    if (elapsed >= 30_000 || (elapsed >= 13_500 && profilesReleased())) break;
    const sample = await driver.executeScript(
      `const visible=id=>{const e=document.getElementById(id);return Boolean(e && e.getClientRects().length)};return {mainVisible:visible('mainView'),locationVisible:visible('locationCard'),location:document.querySelector('#locationName')?.textContent,status:document.querySelector('#statusLabel')?.textContent,error:visible('errorBanner')?document.querySelector('#errorBanner')?.textContent:null,changeDisabled:document.querySelector('#changeLocationButton')?.disabled,protectDisabled:document.querySelector('#protectButton')?.disabled}`,
    );
    samples.push({ ms: Date.now() - started, ...sample });
    if (directAfterMs === null && received.direct.slice(directStart).includes(marker))
      directAfterMs = Date.now() - started;
    if (
      missingSavedSelection &&
      catalogBeforeProfile?.locationsStatus !== "ready" &&
      Date.now() - started >= 2000
    ) {
      const early = await snapshot();
      catalogBeforeProfile = {
        observedAtMs: Date.now() - started,
        locationsStatus: early.locationsStatus,
        locationIds: early.locations.map((location) => location.id),
        selectedLocationId: early.selectedLocationId,
      };
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  apiDelays.delete("/v1/me");
  const restored = await snapshot();
  const details = {
    delayMs: 12000,
    delayedEndpoint: "/v1/me",
    startedAt: started,
    cacheAgeMs,
    directAfterMs,
    elapsedMs: Date.now() - started,
    samples,
    apiRequests: received.api.slice(apiStart),
    protected: restored.protected,
    missingSavedSelection,
    catalogBeforeProfile,
  };
  report.disconnectedRestoration = details;
  const profile = assertDelayedResponse(details, "/v1/me", 12000);
  const beforeProfile = (ms) => ms < usableAfterMs && started + ms < profile.releasedAt;
  await driver.switchTo().window(requestHandle);
  details.requestTitle = await driver.getTitle();
  await closeNavigationProbe(popupHandle);
  assert.equal(restored.status, "disconnected");
  assert.equal(restored.protected, false);
  assert.notEqual(restored.snapshotVersion.workerId, previous.snapshotVersion.workerId);
  if (process.env.FIREFOX_LOCATION_AUDIT?.startsWith("baseline"))
    record("Baseline disconnected restoration with delayed profile", details);
  else {
    assert(
      directAfterMs !== null && beforeProfile(directAfterMs),
      "Disconnected browsing must not await account refresh or hit route-guard timeout",
    );
    assert.equal(details.requestTitle, "Direct fixture");
    record(
      "Disconnected wake preserves ordinary browsing during slow account refresh",
      details,
      "disconnected-browsing",
    );
    assert(
      beforeProfile(catalogBeforeProfile.observedAtMs),
      "Available catalog must be selectable before delayed profile returns",
    );
    assert.equal(catalogBeforeProfile.locationsStatus, "ready");
    assert.deepEqual(catalogBeforeProfile.locationIds, ["local-audit"]);
    assert.equal(catalogBeforeProfile.selectedLocationId, "local-audit");
    assert(
      !samples.some(
        (sample) =>
          sample.mainVisible &&
          sample.locationVisible &&
          /aucun emplacement/i.test(sample.location),
      ),
      "Removed saved location must not hide available catalog",
    );
    assert(
      samples.some(
        (sample) =>
          beforeProfile(sample.ms) &&
          sample.location?.includes("Paris") &&
          !sample.changeDisabled &&
          !sample.protectDisabled,
      ),
      "Fresh catalog restores usable local selection before profile completes",
    );
    record(
      "Removed saved selection is replaced by a usable catalog location before slow profile refresh",
      catalogBeforeProfile,
      "missing-selection",
    );
  }
  const connected = await send({ type: "connect", locationId: "local-audit" });
  assert.equal(connected.ok, true, JSON.stringify(connected));
}
async function locationsUi() {
  return driver.executeScript(`const visible=id=>{const e=document.getElementById(id);return Boolean(e && e.getClientRects().length)};return {
    open:document.querySelector('#locationDialog').open,
    loadVisible:visible('locationLoadStatus'),loadMessage:document.querySelector('#locationLoadStatus').textContent,
    emptyVisible:visible('locationEmpty'),emptyMessage:document.querySelector('#locationEmpty').textContent,
    retryDisabled:document.querySelector('#refreshLocationsButton').disabled,
    listTop:document.querySelector('#locationList').getBoundingClientRect().top,
    location:document.querySelector('#locationName').textContent,
    locations:[...document.querySelectorAll('#locationList > .location-country-group > .location-group-row .option-title, #locationList > .location-row .option-title')].map(e=>e.textContent)
  }`);
}
async function verifyLocationRefreshUi(protectedUrl) {
  await openPopup();
  await popupRefreshed();
  await click("#changeLocationButton");
  const loaded = await waitFor(
    locationsUi,
    (value) => value.open && value.locations.length === 1 && !value.retryDisabled,
    "Loaded location dialog",
  );
  locationsReplyMode = "failure";
  // The loading state ends with the answer: it is kept for as long as it takes to be seen.
  holdReplies("/v1/locations");
  await click("#refreshLocationsButton");
  const refreshing = await waitFor(
    locationsUi,
    (value) => value.loadVisible && value.retryDisabled,
    "Location refresh announces its loading state",
  );
  assert(Math.abs(refreshing.listTop - loaded.listTop) < 0.5, "A refresh moves the locations");
  releaseReplies("/v1/locations");
  await waitFor(
    snapshot,
    (value) => value.locationsStatus === "error",
    "Location API failure is separate from VPN status",
  );
  const failed = await waitFor(
    locationsUi,
    (value) => value.loadVisible && !value.retryDisabled,
    "Location retry becomes available",
  );
  assert.equal(failed.emptyVisible, false);
  assert.deepEqual(failed.locations, ["France"]);
  assert(failed.location.includes("Paris"));
  let state = await snapshot();
  assert.equal(state.protected, true);
  assert.equal(state.status, "connected");
  assert.equal(state.error, null);
  assert.equal(state.locationsError, "proxy_unavailable");
  await writeFile(
    join(output, "locations-retry-fr.png"),
    Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
  );
  record("Failed location refresh retains catalog and VPN, offers usable retry", failed);

  locationsReplyMode = "empty";
  await click("#refreshLocationsButton");
  await waitFor(
    snapshot,
    (value) => value.locationsStatus === "ready" && value.locations.length === 0,
    "Genuinely empty catalog accepted",
  );
  const empty = await waitFor(
    locationsUi,
    (value) => value.emptyVisible && !value.retryDisabled,
    "Empty catalog message shown after successful response",
  );
  assert.equal(empty.loadVisible, false);
  assert.equal(empty.locations.length, 0);
  assert(empty.location.includes("Paris"));
  state = await snapshot();
  assert.equal(state.protected, true);
  assert.equal(state.error, null);
  assert.equal(state.locationsError, null);
  record(
    "Genuinely empty catalog displays empty state while active endpoint remains identified",
    empty,
  );

  locationsReplyMode = "normal";
  await click("#refreshLocationsButton");
  await waitFor(
    snapshot,
    (value) => value.locationsStatus === "ready" && value.locations.length === 1,
    "Location retry recovers catalog",
  );
  const retried = await waitFor(
    locationsUi,
    (value) => !value.loadVisible && !value.emptyVisible && value.locations.length === 1,
    "Recovered catalog rendered",
  );
  assert.equal(retried.retryDisabled, false);
  await click("#closeLocationButton");
  assert.equal((await navigate(`${protectedUrl}/after-location-retry`)).title, "Proxied fixture");
  assert(!received.direct.includes("/after-location-retry"));
  assert.equal((await snapshot()).protected, true);
  record(
    "Location retry restores entries and authenticated web navigation remains protected",
    retried,
    "location-retry",
  );
}
async function click(selector) {
  await waitFor(
    async () => {
      try {
        const [candidate] = await driver.findElements(By.css(selector));
        if (!candidate || !(await candidate.isDisplayed()) || !(await candidate.isEnabled()))
          return false;
        await candidate.click();
        return true;
      } catch (error) {
        // The popup replaces its rows when its data changes: nothing was clicked, and the
        // row which took the place is looked for. Any other refusal of a click is a fault.
        if (error instanceof webDriverErrors.StaleElementReferenceError) return false;
        throw error;
      }
    },
    Boolean,
    `Clickable ${selector}`,
  );
}
/**
 * What the popup page does by itself, in Firefox and against the real background: what
 * it writes when nothing changes, where the keyboard focus is after an action, and how
 * it sets a language written in Arabic script.
 */
async function verifyPopupPage(policy) {
  await openPopup();
  const page = (script, ...args) => driver.executeScript(script, ...args);
  await popupRefreshed();
  // The texts are written again when the catalogue of the language arrives.
  await waitFor(
    () => page("return document.documentElement.lang"),
    (lang) => lang === "fr",
    "Popup shown in French",
  );
  await waitFor(snapshot, (value) => value.network.status === "ready", "Address measured");
  // A fault which the browser reports as an error event of the window, without an
  // exception, is listed among the errors of the extension: an observer of sizes whose
  // callback resizes what it observes, for instance.
  await page(
    "window.errorEvents=[]; window.fitLevels=new Set(); window.addEventListener('error',(event)=>{ if(!event.error) window.errorEvents.push(String(event.message)); }); new MutationObserver(()=>window.fitLevels.add(document.querySelector('.shell').dataset.fit ?? '0')).observe(document.querySelector('.shell'),{attributes:true,attributeFilter:['data-fit']});",
  );

  // The address is asked again, as every few seconds, and the background says the same.
  const written = await extension(
    `const done = arguments[arguments.length - 1];
    const name = (node) => node instanceof Element ? (node.id ? '#' + node.id : name(node.parentNode) + ' > ' + node.localName) : name(node.parentNode) + ' > text';
    const written = new Set();
    const observer = new MutationObserver((records) => { for (const record of records) written.add(name(record.target)); });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    (async () => {
      for (let poll = 0; poll < 3; poll += 1) {
        window.dispatchEvent(new Event('online'));
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      observer.disconnect();
      done([...written]);
    })();`,
  );
  assert.deepEqual(written, []);
  record("Firefox: a popup whose state does not change rewrites no text at its polls");

  // A control disabled while its own action is pending has the focus again afterwards.
  await page(
    "window.refreshWasBusy=false; new MutationObserver(()=>{ if(document.getElementById('refreshSubscriptionButton').getAttribute('aria-busy')==='true') window.refreshWasBusy=true; }).observe(document.getElementById('refreshSubscriptionButton'),{attributes:true});",
  );
  await driver.findElement(By.css("#refreshSubscriptionButton")).sendKeys(Key.ENTER);
  await waitFor(
    () =>
      page(
        "const refresh=document.getElementById('refreshSubscriptionButton'); return window.refreshWasBusy && refresh.getAttribute('aria-busy')==='false' && !refresh.disabled",
      ),
    Boolean,
    "Subscription refreshed from the keyboard",
  );
  assert.equal(await page("return document.activeElement.id"), "refreshSubscriptionButton");
  record("Firefox: the subscription refresh keeps the keyboard focus once it has answered");

  // A site removed from the keyboard leaves the focus to its neighbour.
  const extra = { domain: "aaa-keyboard.example.org", includeSubdomains: true };
  const added = await send({
    type: "update_site_exclusions",
    expectedRevision: policy.revision,
    enabled: true,
    entries: [extra, ...policy.entries],
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  await click("#settingsButton");
  await click("#manageExclusionsButton");
  await waitFor(
    () => page("return document.querySelectorAll('.exclusion-row').length"),
    (rows) => rows === policy.entries.length + 1,
    "Sites listed",
  );
  await driver
    .findElement(By.css(`.exclusion-remove[data-focus-key="${extra.domain}"]`))
    .sendKeys(Key.ENTER);
  await waitFor(
    () => page("return document.querySelectorAll('.exclusion-row').length"),
    (rows) => rows === policy.entries.length,
    "Site removed from the keyboard",
  );
  await waitFor(
    () => page("return document.activeElement.getAttribute('aria-disabled')"),
    (unavailable) => unavailable === "false",
    "Sites available again",
  );
  assert.equal(
    await page("return document.activeElement.dataset.focusKey"),
    policy.entries[0].domain,
  );
  const restored = (await snapshot()).siteExclusions;
  assert.deepEqual(restored.saved.entries, policy.entries);
  assert.equal(restored.pending, false);
  record(
    "Firefox: a site removed from the keyboard leaves the focus to the site which followed it",
  );
  await click("#closeExclusionsButton");
  await click("#closeSettingsButton");

  // Arabic script joins its letters: no text written in it is spaced.
  for (const language of ["ar", "fa", "ur", "ps"]) {
    await showLanguage(language);
    const spaced = await page(
      `const arabic = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
      return [...document.querySelectorAll('body *')]
        .filter((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && arabic.test(child.data)) && !['normal', '0px'].includes(getComputedStyle(node).letterSpacing))
        .map((node) => (node.id ? '#' + node.id : node.localName + '.' + node.className) + ' ' + getComputedStyle(node).letterSpacing);`,
    );
    assert.deepEqual(spaced, [], language);
  }
  await showLanguage("fr");
  record("Firefox: no text in Arabic script is letter-spaced, in Arabic, Persian, Urdu and Pashto");
  // The page was fitted again at each of these changes of language and of content.
  const fitted = await page(
    "return { errors: window.errorEvents, levels: [...window.fitLevels].sort() }",
  );
  assert.deepEqual(fitted.errors, []);
  record("Firefox: fitting the popup to its height reports no error to the browser", fitted);
}
async function deviceUi() {
  return driver.executeScript(`return {
    devicesOpen:document.querySelector('#devicesDialog').open,
    settingsOpen:document.querySelector('#settingsPanel').open,
    confirmationOpen:document.querySelector('#confirmationDialog').open,
    confirmationMessage:document.querySelector('#confirmationMessage').textContent,
    errorVisible:!document.querySelector('#devicesError').classList.contains('hidden'),
    refreshDisabled:document.querySelector('#refreshDevicesButton').disabled,
    rows:[...document.querySelectorAll('#deviceList .device-item')].map(row=>({
      id:row.querySelector('button').dataset.focusKey,
      name:row.querySelector('.device-name').textContent,
      disabled:row.querySelector('button').disabled,
      busy:row.querySelector('button').getAttribute('aria-busy')
    }))
  }`);
}
const deleteSelector = (id) => `#deviceList .delete-device-button[data-focus-key="${id}"]`;
const deletionCount = (id) =>
  received.api.filter(
    (request) => request.method === "DELETE" && request.path === `/v1/devices/${id}`,
  ).length;
async function openDeviceList() {
  await click("#settingsButton");
  await click("#manageDevicesButton");
  return waitFor(
    deviceUi,
    (value) => value.devicesOpen && !value.refreshDisabled && value.rows.length > 0,
    "Device list rendered",
  );
}
async function returnFromDevices() {
  await click("#closeDevicesButton");
  await waitFor(
    deviceUi,
    (value) => value.settingsOpen && !value.devicesOpen,
    "Settings usable after device action",
  );
  await click("#closeSettingsButton");
  await waitFor(
    deviceUi,
    (value) => !value.settingsOpen && !value.devicesOpen,
    "Popup usable after device action",
  );
}
async function verifyDeviceDeletionUi(protectedUrl) {
  await openPopup();
  await showLanguage("fr");
  let ui = await openDeviceList();
  assert(received.deviceEnrollments.some((entry) => entry.name === "Firefox"));
  assert(ui.rows.find((row) => row.id === "firefox-device")?.name.includes("Navigateur Firefox"));
  assert.equal(ui.rows.find((row) => row.id === "remote-device")?.name, "Ordinateur de test");
  record(
    "Actual device list names the current enrollment Navigateur Firefox and preserves custom names",
  );

  const originalDeletes = deletionCount("remote-device");
  await click(deleteSelector("remote-device"));
  await waitFor(
    deviceUi,
    (value) => value.confirmationOpen,
    "Nonblocking deletion confirmation opens",
  );
  assert.equal(
    await driver.executeScript(
      "return document.querySelector('#confirmationDialog').contains(document.activeElement)",
    ),
    true,
  );
  await driver.executeAsyncScript(
    "const done=arguments[arguments.length-1]; Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished)).then(()=>requestAnimationFrame(()=>done(true)));",
  );
  await writeFile(
    join(output, "device-confirmation-fr.png"),
    Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
  );
  await click("#confirmationCancelButton");
  await waitFor(
    deviceUi,
    (value) => !value.confirmationOpen && value.devicesOpen,
    "Cancel returns to device list",
  );
  assert.equal(deletionCount("remote-device"), originalDeletes);
  await click(deleteSelector("remote-device"));
  await waitFor(deviceUi, (value) => value.confirmationOpen, "Confirmation reopens");
  await driver.findElement(By.css("#confirmationCancelButton")).sendKeys(Key.ESCAPE);
  await waitFor(
    deviceUi,
    (value) => !value.confirmationOpen && value.devicesOpen,
    "Escape returns to device list",
  );
  assert.equal(deletionCount("remote-device"), originalDeletes);
  record("Device confirmation Cancel and Escape send no DELETE and leave the popup responsive");

  deviceDeletionModes.set("remote-device", "hold");
  heldDeviceDeletion = null;
  await click(deleteSelector("remote-device"));
  await waitFor(
    deviceUi,
    (value) => value.confirmationOpen,
    "Confirmation opens for remote delete",
  );
  await click("#confirmationAcceptButton");
  await waitFor(() => heldDeviceDeletion, Boolean, "Confirmed device DELETE reaches local API");
  assert.equal(deletionCount("remote-device"), originalDeletes + 1);
  assert.equal(
    await driver.executeAsyncScript(
      "const done=arguments[arguments.length-1]; requestAnimationFrame(()=>done(true));",
    ),
    true,
  );
  ui = await deviceUi();
  assert.equal(ui.rows.find((row) => row.id === "remote-device")?.disabled, true);
  failNextDeviceList = true;
  deviceDeletionModes.delete("remote-device");
  heldDeviceDeletion.reply();
  await waitFor(
    deviceUi,
    (value) =>
      !value.confirmationOpen &&
      !value.rows.some((row) => row.id === "remote-device") &&
      value.errorVisible &&
      !value.refreshDisabled,
    "Confirmed deletion remains removed when follow-up refresh fails",
  );
  assert.equal((await snapshot()).protected, true);
  assert.equal(
    (await navigate(`${protectedUrl}/after-device-list-failure`)).title,
    "Proxied fixture",
  );
  assert(!received.direct.includes("/after-device-list-failure"));
  await returnFromDevices();
  ui = await openDeviceList();
  assert(!ui.rows.some((row) => row.id === "remote-device"));
  assert.equal(deletionCount("remote-device"), originalDeletes + 1);
  record(
    "Remote deletion sends one request, remains removed after list failure and preserves usable UI and VPN",
  );

  deviceDeletionModes.set("retry-device", "fail");
  await click(deleteSelector("retry-device"));
  await waitFor(deviceUi, (value) => value.confirmationOpen, "Failure case confirmation opens");
  await click("#confirmationAcceptButton");
  await waitFor(
    deviceUi,
    (value) =>
      !value.confirmationOpen &&
      value.errorVisible &&
      value.rows.some((row) => row.id === "retry-device" && !row.disabled),
    "Delete API failure restores enabled row",
  );
  assert.equal(deletionCount("retry-device"), 1);
  await returnFromDevices();
  await openDeviceList();
  deviceDeletionModes.delete("retry-device");
  await click(deleteSelector("retry-device"));
  await waitFor(deviceUi, (value) => value.confirmationOpen, "Retry confirmation opens");
  await click("#confirmationAcceptButton");
  await waitFor(
    deviceUi,
    (value) =>
      !value.confirmationOpen &&
      !value.rows.some((row) => row.id === "retry-device") &&
      !value.refreshDisabled,
    "Retry completes without stuck UI",
  );
  assert.equal(deletionCount("retry-device"), 2);
  assert.equal((await snapshot()).protected, true);
  assert.equal((await navigate(`${protectedUrl}/after-device-retry`)).title, "Proxied fixture");
  assert(!received.direct.includes("/after-device-retry"));
  record(
    "Delete API failure leaves the device retryable and a subsequent user confirmation succeeds",
  );

  await click(deleteSelector("firefox-device"));
  await waitFor(deviceUi, (value) => value.confirmationOpen, "Current-device confirmation opens");
  assert((await deviceUi()).confirmationMessage.includes("Navigateur Firefox"));
  await click("#confirmationAcceptButton");
  await waitFor(
    deviceUi,
    (value) =>
      !value.confirmationOpen &&
      !value.rows.some((row) => row.id === "firefox-device") &&
      !value.refreshDisabled,
    "Current-device deletion completes",
  );
  const disconnected = await waitFor(
    snapshot,
    (value) => value.status === "disconnected" && value.currentDeviceId === null,
    "Current-device deletion disconnects and clears identity",
  );
  assert.equal(disconnected.protected, false);
  assert.equal(deletionCount("firefox-device"), 1);
  await returnFromDevices();
  const enrollments = received.deviceEnrollments.length;
  await click("#protectButton");
  await waitFor(
    snapshot,
    (value) => value.status === "connected" && value.currentDeviceId === "firefox-device",
    "User can reconnect after deleting this device",
  );
  assert.equal(received.deviceEnrollments.length, enrollments + 1);
  assert.equal(received.deviceEnrollments.at(-1).name, "Firefox");
  ui = await openDeviceList();
  assert(ui.rows.find((row) => row.id === "firefox-device")?.name.includes("Navigateur Firefox"));
  await writeFile(
    join(output, "devices-after-reconnect-fr.png"),
    Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
  );
  await returnFromDevices();
  record(
    "Deleting the current device releases VPN and permits a fresh Firefox enrollment through the popup",
  );
}
async function captureBackgroundErrors() {
  await driver.executeScript(`window.auditErrors=[];
    if(!window.auditErrorListener){window.auditErrorListener=message=>{if(message.type==='state_changed' && message.snapshot?.error)window.auditErrors.push(message.snapshot.error)};browser.runtime.onMessage.addListener(window.auditErrorListener)}`);
}
/** Firefox lets the extension read the date of a refusal, by which its next proof is signed. */
async function verifyRefusalDate() {
  await openPopup();
  for (const offset of [3 * 3_600_000, -3 * 3_600_000]) {
    assert.equal((await send({ type: "disconnect" })).ok, true);
    const previousAttempts = received.sessionAttempts.length;
    proxyRejections.push({ code: "device_proof_invalid", status: 403, date: Date.now() + offset });
    const connected = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    assert.equal(connected.snapshot.protected, true);
    const attempts = received.sessionAttempts.slice(previousAttempts);
    assert.equal(attempts.length, 2);
    const moved = attempts[1].signedAt - attempts[0].signedAt;
    assert(Math.abs(moved - offset) < 60_000, String(moved));
  }
  record("Firefox reads the Date header of a refused proof and signs the next one by it, once");
}
async function verifyDeviceRecovery(protectedUrl) {
  await openPopup();
  await send({ type: "set_language_preference", preference: "fr" });
  recoveryDeviceSequence = 0;
  for (const [code, status] of [
    ["not_found", 404],
    ["device_identity_revoked", 403],
  ]) {
    assert.equal((await send({ type: "disconnect" })).ok, true);
    const previousId = (await snapshot()).currentDeviceId;
    if (code === "not_found") fixtureDevices.delete(previousId);
    const previousAttempts = received.sessionAttempts.length;
    const previousEnrollments = received.deviceEnrollments.length;
    proxyRejections.push({ code, status });
    await captureBackgroundErrors();
    const connected = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    assert.equal(connected.snapshot.protected, true);
    assert.equal(connected.snapshot.error, null);
    assert.notEqual(connected.snapshot.currentDeviceId, previousId);
    assert.equal(received.deviceEnrollments.length, previousEnrollments + 1);
    assert.equal(received.sessionAttempts.length, previousAttempts + 2);
    const publishedErrors = await driver.executeScript("return window.auditErrors");
    assert(
      !publishedErrors.some((error) =>
        ["not_found", "device_identity_revoked", "invalid_device"].includes(error),
      ),
    );
    assert.equal((await navigate(`${protectedUrl}/recovered-${code}`)).title, "Proxied fixture");
    assert(!received.direct.includes(`/recovered-${code}`));
    record(
      `Missing or revoked device (${code}) recreates once without exposing the rejected identity`,
      { publishedErrors, attempts: 2, enrollments: 1 },
    );
  }

  assert.equal((await send({ type: "disconnect" })).ok, true);
  let previousAttempts = received.sessionAttempts.length;
  let previousEnrollments = received.deviceEnrollments.length;
  proxyRejections.push(
    { code: "invalid_device", status: 403 },
    { code: "invalid_device", status: 403 },
  );
  await captureBackgroundErrors();
  const bounded = await send({ type: "connect", locationId: "local-audit" });
  assert.equal(bounded.ok, false);
  assert.equal(bounded.commandError, "proxy_unavailable");
  assert.equal(received.sessionAttempts.length, previousAttempts + 2);
  assert.equal(received.deviceEnrollments.length, previousEnrollments + 1);
  assert.equal(bounded.snapshot.nextRetryAt, null);
  assert.equal(bounded.snapshot.protected, false);
  assert(!(await driver.executeScript("return window.auditErrors")).includes("invalid_device"));
  assert.equal((await send({ type: "retry_connection" })).ok, true);
  assert.equal((await snapshot()).protected, true);
  record("Repeated device refusals stop after one replacement, with an explicit retry available");

  assert.equal((await send({ type: "disconnect" })).ok, true);
  previousAttempts = received.sessionAttempts.length;
  previousEnrollments = received.deviceEnrollments.length;
  fixtureDevices.set("quota-slot", {
    device_id: "quota-slot",
    name: "Place à libérer",
    kind: "browser_extension",
    created_at: new Date().toISOString(),
    profiles: [],
  });
  enrollmentLimit = true;
  proxyRejections.push({ code: "device_identity_revoked", status: 403 });
  await captureBackgroundErrors();
  const quota = await send({ type: "connect", locationId: "local-audit" });
  assert.equal(quota.ok, false);
  assert.equal(quota.commandError, "device_revoked_limit");
  assert.equal(quota.snapshot.protected, false);
  assert.equal(quota.snapshot.nextRetryAt, null);
  assert.equal(received.sessionAttempts.length, previousAttempts + 1);
  assert.equal(received.deviceEnrollments.length, previousEnrollments + 1);
  const french = JSON.parse(await readFile(join(dist, "_locales", "fr", "messages.json"), "utf8"));
  const banner = await waitFor(
    () =>
      driver.executeScript(
        `const action = document.querySelector('#errorManageDevicesButton');
         return {
           text: document.querySelector('#errorMessage').textContent,
           visible: action.getClientRects().length > 0,
           label: action.textContent.trim(),
           enabled: !action.disabled
         };`,
      ),
    (value) =>
      value.visible && value.enabled && value.text === french.error_device_revoked_limit.message,
    "Contextual removed-device quota message and list action",
  );
  assert.equal(banner.label, french.manageDevices.message);
  assert.equal(banner.label, "Gérer les appareils");
  assert(banner.text.includes(`« ${banner.label} »`));
  assert(banner.text.includes("limite d’appareils"));
  await click("#errorManageDevicesButton");
  await waitFor(
    deviceUi,
    (value) =>
      value.devicesOpen &&
      !value.refreshDisabled &&
      value.rows.some((row) => row.id === "quota-slot"),
    "Device list opens directly from quota",
  );
  await click(deleteSelector("quota-slot"));
  await waitFor(
    deviceUi,
    (value) => value.confirmationOpen,
    "Quota deletion has responsive HTML confirmation",
  );
  await click("#confirmationAcceptButton");
  const resumed = await waitFor(
    async () => {
      const state = await snapshot();
      // Retain the last observed phase if the wait expires, without recording IDs.
      report.quotaRecovery = {
        status: state.status,
        error: state.error,
        protected: state.protected,
        trafficBlocked: state.trafficBlocked,
        deviceAssigned: !!state.currentDeviceId,
        enrollments: received.deviceEnrollments.length - previousEnrollments,
        sessionAttempts: received.sessionAttempts.length - previousAttempts,
      };
      return state;
    },
    (value) => value.protected && value.error === null,
    "Freeing a slot resumes the pending device enrollment",
  );
  assert.equal(deletionCount("quota-slot"), 1);
  assert.equal(received.sessionAttempts.length, previousAttempts + 2);
  assert(resumed.currentDeviceId);
  assert.notEqual(resumed.currentDeviceId, received.sessionAttempts.at(-2).deviceId);
  assert.equal(received.sessionAttempts.at(-1).deviceId, resumed.currentDeviceId);
  assert.equal(received.deviceEnrollments.length, previousEnrollments + 2);
  assert.equal(
    received.deviceEnrollments.at(-1).publicKeySha256,
    received.deviceEnrollments.at(-2).publicKeySha256,
    "Quota retry keeps the replacement key",
  );
  assert(
    !(await driver.executeScript("return window.auditErrors")).includes("device_identity_revoked"),
  );
  await click("#closeDevicesButton");
  assert.equal((await deviceUi()).settingsOpen, false);
  assert.equal((await navigate(`${protectedUrl}/recovered-after-quota`)).title, "Proxied fixture");
  assert(!received.direct.includes("/recovered-after-quota"));
  record(
    "Revoked-device quota links to devices; freeing a slot recreates with the same replacement key and resumes protection",
    banner,
  );
}
async function hierarchyUi() {
  return driver.executeScript(`const visible=e=>Boolean(e.getClientRects().length);return {
    dir:document.documentElement.dir,open:document.querySelector('#locationDialog').open,
    countries:[...document.querySelectorAll('.location-country-group')].map(e=>e.dataset.countryCode),
    cities:[...document.querySelectorAll('.location-country-group[data-country-code="FR"] .location-city-select .option-title')].map(e=>e.textContent),
    servers:[...document.querySelectorAll('.location-server-row .location-option')].map(e=>({id:e.dataset.focusKey,visible:visible(e)})),
    direct:[...document.querySelectorAll('#locationList > .location-server-row .location-option')].map(e=>e.dataset.focusKey),
    unavailable:[...document.querySelectorAll('.location-unavailable-favorite .location-favorite')].map(e=>e.dataset.focusKey),
    error:document.querySelector('#locationPreferenceError').textContent,
    emptyVisible:visible(document.querySelector('#locationEmpty')),
    focused:document.activeElement?.dataset.focusKey,
    chevrons:[...document.querySelectorAll('.location-disclosure .location-chevron')].filter(visible).map(e=>({width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height,border:getComputedStyle(e).borderInlineEndWidth})),
    indented:[...document.querySelectorAll('.location-group-children')].filter(visible).every(e=>parseFloat(getComputedStyle(e).paddingInlineStart)>0),
    overflow:document.documentElement.scrollWidth>innerWidth || document.querySelector('#locationDialog').scrollWidth>document.querySelector('#locationDialog').clientWidth
  }`);
}
async function verifyCapacityAndHierarchy(protectedUrl) {
  await openPopup();
  await popupRefreshed();
  await send({ type: "set_language_preference", preference: "fr" });
  locationsReplyMode = "grouped";
  assert.equal((await send({ type: "refresh_locations" })).ok, true);
  assert.equal((await snapshot()).locations.length, 7);
  assert.equal(
    (await send({ type: "set_location_favorite", locationId: "paris-2", favorite: true })).ok,
    true,
  );
  await click("#changeLocationButton");
  await waitFor(locationsUi, (value) => !value.retryDisabled, "Fresh grouped catalog");
  const successfulSessions = sessions;
  const apiStart = received.api.length;
  proxyRejections.push({ code: "server_full", status: 409 });
  const full = await send({ type: "change_location", locationId: "paris-2" });
  assert.equal(full.ok, false);
  assert.equal(full.commandError, "server_full");
  assert.equal(full.snapshot.protected, true);
  assert.equal(full.snapshot.activeLocationId, "local-audit");
  assert(!full.snapshot.locations.some((location) => location.id === "paris-2"));
  assert.equal(sessions, successfulSessions);
  assert(received.api.slice(apiStart).some((request) => request.path === "/v1/locations"));
  await waitFor(
    hierarchyUi,
    (value) => value.error.includes("complet"),
    "Server-full message displayed inside chooser",
  );
  await click("#favoriteLocationsFilter");
  const unavailableFavorite = await waitFor(
    hierarchyUi,
    (value) => value.direct.length === 0 && value.unavailable.includes("favorite:paris-2"),
    "Full favorite remains unavailable for connection but offers explicit removal",
  );
  assert(full.snapshot.locationPreferences.unavailableFavoriteIds.includes("paris-2"));
  assert.equal((await navigate(`${protectedUrl}/after-full-refusal`)).title, "Proxied fixture");
  assert(!received.direct.includes("/after-full-refusal"));
  record(
    "HTTP 409 server_full hides the full server from connection choices and offers favorite removal while retaining the active proxy",
    unavailableFavorite,
  );
  await click("#allLocationsFilter");
  await click(
    '.location-country-group[data-country-code="FR"] > .location-group-row > .location-group-select',
  );
  await waitFor(
    snapshot,
    (value) => value.error === null && value.selectedLocationId === "local-audit",
    "Country click reselects active available endpoint after full refusal",
  );
  assert.equal(sessions, successfulSessions);
  record(
    "Country selection after a full refusal retains the existing protected session without creating another",
  );

  proxyRejections.push({ code: "capacity_unavailable", status: 503 });
  const capacity = await send({ type: "change_location", locationId: "lyon-1" });
  assert.equal(capacity.ok, false);
  assert.equal(capacity.commandError, "capacity_unavailable");
  assert.equal(capacity.snapshot.protected, true);
  assert.equal(capacity.snapshot.activeLocationId, "local-audit");
  assert.equal(sessions, successfulSessions);
  assert.equal((await navigate(`${protectedUrl}/after-capacity-refusal`)).title, "Proxied fixture");
  assert(!received.direct.includes("/after-capacity-refusal"));
  assert.equal((await send({ type: "change_location", locationId: "local-audit" })).ok, true);
  record(
    "HTTP 503 capacity_unavailable preserves the active authenticated route and reports capacity failure",
  );

  unavailableLocations.clear();
  assert.equal((await send({ type: "refresh_locations" })).ok, true);
  await click("#changeLocationButton");
  await waitFor(locationsUi, (value) => !value.retryDisabled, "Available grouped catalog restored");
  let ui = await hierarchyUi();
  assert.deepEqual(ui.countries, ["DE", "FR"]);
  assert.deepEqual(ui.cities, ["Lyon", "Paris"]);
  const countryDisclosure =
    '.location-country-group[data-country-code="FR"] > .location-group-row > .location-disclosure';
  await click(countryDisclosure);
  const parisDisclosure =
    '.location-country-group[data-country-code="FR"] .location-city-group:last-child .location-disclosure';
  const parisButton = await driver.findElement(By.css(parisDisclosure));
  await parisButton.sendKeys(Key.SPACE);
  ui = await waitFor(
    hierarchyUi,
    (value) => value.servers.filter((server) => server.visible).length === 3,
    "Keyboard opens the multi-server city",
  );
  assert.deepEqual(
    ui.servers.filter((server) => server.visible).map((server) => server.id),
    ["local-audit", "paris-2", "paris-10"],
  );
  assert(ui.focused.startsWith("expand:city:"));
  assert(
    ui.chevrons.length >= 3 &&
      ui.chevrons.every(
        (chevron) => chevron.width >= 9 && chevron.height >= 9 && parseFloat(chevron.border) > 0,
      ),
  );
  assert.equal(ui.indented, true);
  assert.equal(
    await driver.executeScript(
      "return document.querySelector('.location-country-group[data-country-code=FR] .location-city-group:first-child .location-disclosure')===null",
    ),
    true,
    "A single-server city has no extra server submenu",
  );
  assert.equal(ui.overflow, false);
  await writeFile(
    join(output, "locations-groups-fr.png"),
    Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
  );
  record(
    "Locations sort by translated country, then city and natural server number; keyboard disclosure retains focus",
    ui,
  );
  await click("#favoriteLocationsFilter");
  assert.deepEqual((await hierarchyUi()).direct, ["paris-2"]);
  await click("#recentLocationsFilter");
  assert((await hierarchyUi()).direct.includes("local-audit"));
  await click("#allLocationsFilter");
  await driver.findElement(By.css("#locationSearch")).sendKeys("Paris");
  ui = await waitFor(
    hierarchyUi,
    (value) => value.direct.length === 3,
    "Search exposes matching servers directly",
  );
  assert.equal(ui.countries.length, 0);
  await driver.findElement(By.css("#locationSearch")).clear();
  await driver.executeScript(
    "document.querySelector('#locationSearch').dispatchEvent(new Event('input',{bubbles:true}))",
  );
  record("Favorites, recents and search retain direct server access with the hierarchical catalog");
  await send({ type: "set_language_preference", preference: "ar" });
  ui = await waitFor(
    hierarchyUi,
    (value) => value.dir === "rtl" && value.countries.length === 2,
    "Arabic hierarchy rendered",
  );
  assert.equal(ui.overflow, false);
  await writeFile(
    join(output, "locations-groups-ar.png"),
    Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
  );
  record("Arabic location hierarchy retains expansion and has no horizontal overflow", ui);
  await click("#closeLocationButton");
  await send({ type: "set_language_preference", preference: "fr" });
  locationsReplyMode = "normal";
  assert.equal((await send({ type: "refresh_locations" })).ok, true);
  assert.equal((await snapshot()).protected, true);
}
async function unavailableFavoritesUi() {
  return driver.executeScript(`return {
    dir:document.documentElement.dir,
    count:document.querySelectorAll('.location-unavailable-favorite').length,
    selectable:document.querySelectorAll('.location-unavailable-favorite .location-option').length,
    rawIdsVisible:/retired-/.test(document.querySelector('#locationList').textContent),
    error:document.querySelector('#locationPreferenceError').textContent,
    focused:document.activeElement?.dataset.focusKey ?? document.activeElement?.id,
    overflow:document.documentElement.scrollWidth>innerWidth || document.querySelector('#locationDialog').scrollWidth>document.querySelector('#locationDialog').clientWidth
  }`);
}
async function readFavoriteStorage() {
  return extension(
    "browser.storage.local.get('fuzevpnLocationPreferences').then(value=>arguments[arguments.length-1](value.fuzevpnLocationPreferences));",
  );
}
async function verifyUnavailableFavorites(protectedUrl) {
  await openPopup();
  const original = await readFavoriteStorage();
  const retiredIds = Array.from({ length: 100 }, (_, index) => `retired-${index}`);
  assert.equal(
    await extension(
      "const done=arguments[arguments.length-1]; browser.storage.local.set({fuzevpnLocationPreferences:{favoriteIds:arguments[0],recentIds:[],automatic:false}}).then(()=>done(true));",
      retiredIds,
    ),
    true,
  );
  await terminateBackground();
  await openPopup();
  await waitFor(snapshot, (value) => value.locationsStatus === "ready", "Favorite fixture catalog");
  await click("#changeLocationButton");
  await driver.findElement(By.css("#locationSearch")).sendKeys("Paris");
  const availableSelector = '.location-favorite[data-focus-key="favorite:local-audit"]';
  await waitFor(
    () => driver.findElements(By.css(availableSelector)),
    (value) => value.length === 1,
    "Available favorite control appears",
  );
  await click(availableSelector);
  await waitFor(
    unavailableFavoritesUi,
    (value) => value.error.length > 0,
    "Full saved-favorite quota prevents a new favorite",
  );
  assert.deepEqual((await readFavoriteStorage()).favoriteIds, retiredIds);
  await driver.findElement(By.css("#locationSearch")).clear();
  await driver.executeScript(
    "document.querySelector('#locationSearch').dispatchEvent(new Event('input',{bubbles:true}))",
  );
  await click("#favoriteLocationsFilter");
  let ui = await waitFor(
    unavailableFavoritesUi,
    (value) => value.count === 100,
    "All 100 unavailable saved favorites remain removable",
  );
  assert.equal(ui.selectable, 0);
  assert.equal(ui.rawIdsVisible, false);
  assert.equal(ui.overflow, false);
  await writeFile(
    join(output, "unavailable-favorites-fr.png"),
    Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
  );
  const first = await driver.findElement(
    By.css(
      '.location-unavailable-favorite .location-favorite[data-focus-key="favorite:retired-0"]',
    ),
  );
  assert.match(await first.getAttribute("aria-label"), /retirer|supprimer/i);
  await first.sendKeys(Key.SPACE);
  ui = await waitFor(
    unavailableFavoritesUi,
    (value) => value.count === 99,
    "Keyboard removes an unavailable favorite",
  );
  assert.equal(ui.focused, "favoriteLocationsFilter");
  assert.equal((await readFavoriteStorage()).favoriteIds.includes("retired-0"), false);
  record(
    "A full quota of unavailable favorites remains visible and supports explicit keyboard removal",
    ui,
  );

  await click("#allLocationsFilter");
  await driver.findElement(By.css("#locationSearch")).sendKeys("Paris");
  await click(availableSelector);
  await waitFor(
    readFavoriteStorage,
    (value) => value.favoriteIds.includes("local-audit") && value.favoriteIds.length === 100,
    "Removing an unavailable favorite frees the real favorite quota",
  );
  // The choice is stored before it is published, and its row is built again meanwhile.
  await waitFor(
    () =>
      driver.executeScript(
        "const button=document.querySelector(arguments[0]); return button && {pressed:button.getAttribute('aria-pressed'), busy:button.getAttribute('aria-busy')}",
        availableSelector,
      ),
    (value) => value?.pressed === "true" && value.busy === "false",
    "The stored favorite is shown as chosen",
  );
  await terminateBackground();
  await openPopup();
  await waitFor(
    snapshot,
    (value) => value.locationsStatus === "ready",
    "Reopened favorite catalog",
  );
  await click("#changeLocationButton");
  await click("#favoriteLocationsFilter");
  ui = await waitFor(
    unavailableFavoritesUi,
    (value) => value.count === 99,
    "Saved favorites restored",
  );
  assert.equal((await readFavoriteStorage()).favoriteIds.length, 100);
  assert.equal((await readFavoriteStorage()).favoriteIds.includes("retired-0"), false);
  assert.equal(
    await driver.findElement(By.css(availableSelector)).getAttribute("aria-pressed"),
    "true",
  );
  assert.equal((await snapshot()).protected, true);
  assert.equal(
    (await navigate(`${protectedUrl}/favorite-quota-recovered`)).title,
    "Proxied fixture",
  );
  record(
    "A new available favorite and 99 unavailable favorites persist across popup and event-page restoration",
    ui,
  );

  await send({ type: "set_language_preference", preference: "ar" });
  ui = await waitFor(
    unavailableFavoritesUi,
    (value) => value.dir === "rtl",
    "Arabic unavailable favorites",
  );
  assert.equal(ui.overflow, false);
  assert.equal(ui.rawIdsVisible, false);
  await writeFile(
    join(output, "unavailable-favorites-ar.png"),
    Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
  );
  record(
    "Unavailable favorite labels and removal controls remain readable in Arabic without overflow",
    ui,
  );

  locationsReplyMode = "empty";
  assert.equal((await send({ type: "refresh_locations" })).ok, true);
  await waitFor(
    unavailableFavoritesUi,
    (value) => value.count === 100,
    "All favorites unavailable with an empty catalog",
  );
  const unavailableActive = await driver.findElement(By.css(availableSelector));
  await unavailableActive.sendKeys(Key.ENTER);
  await waitFor(
    readFavoriteStorage,
    (value) => value.favoriteIds.length === 99 && !value.favoriteIds.includes("local-audit"),
    "Favorite removal with empty catalog persists",
  );
  assert.equal((await snapshot()).locations.length, 0);
  assert.equal((await snapshot()).protected, true);
  assert.equal((await navigate(`${protectedUrl}/favorite-empty-catalog`)).title, "Proxied fixture");
  record(
    "An empty catalog still permits keyboard removal of a saved favorite and preserves the live VPN",
  );
  locationsReplyMode = "normal";
  assert.equal((await send({ type: "refresh_locations" })).ok, true);
  await send({ type: "set_language_preference", preference: "fr" });
  await extension(
    "const done=arguments[arguments.length-1]; browser.storage.local.set({fuzevpnLocationPreferences:arguments[0]}).then(()=>done(true));",
    original,
  );
  await terminateBackground();
  await openPopup();
}
async function verifyDeferredRenewal(protectedUrl, alarm) {
  const selection = await withAccountContext(
    { type: "change_location", locationId: "local-audit" },
    dispatch,
  );
  const previous = await extension(
    "browser.storage.session.get('fuzevpnProxySession').then(value=>arguments[arguments.length-1](value.fuzevpnProxySession.proxySession.id));",
  );
  const count = sessions;
  holdReplies("/v1/billing/subscription");
  await driver.executeScript(
    "window.concurrentSelectionResult=null; browser.runtime.sendMessage(arguments[0]).then(value=>{window.concurrentSelectionResult=value;});",
    selection,
  );
  await waitFor(
    snapshot,
    (value) => value.status === "connecting" && value.protected,
    "Slow same-location change retains the live proxy",
  );
  const firedAt = Date.now() + 100;
  await extension(
    "const done=arguments[arguments.length-1]; browser.alarms.create(arguments[0],{when:arguments[1]}).then(()=>done(true));",
    alarm,
    firedAt,
  );
  const deferred = await waitFor(
    () =>
      extension(
        "browser.alarms.get(arguments[0]).then(value=>arguments[arguments.length-1](value ?? null));",
        alarm,
      ),
    (value) => value && value.scheduledTime > firedAt + 1000,
    "A consumed refresh alarm is rearmed while selection is pending",
    // Within API_TIMEOUT_MS, after which the extension gives up the answer kept above.
    10_000,
  );
  assert.equal((await snapshot()).status, "connecting");
  assert.equal(sessions, count);
  releaseReplies("/v1/billing/subscription");
  const result = await waitFor(
    () => driver.executeScript("return window.concurrentSelectionResult"),
    (value) => value !== null,
    "Same-location selection completes after the delayed account response",
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.snapshot.protected, true);
  assert.equal(sessions, count);
  const current = await extension(
    "browser.storage.session.get('fuzevpnProxySession').then(value=>arguments[arguments.length-1](value.fuzevpnProxySession.proxySession.id));",
  );
  assert.equal(current, previous);
  const rearmed = await extension(
    "browser.alarms.get(arguments[0]).then(arguments[arguments.length-1]);",
    alarm,
  );
  assert(rearmed.scheduledTime > Date.now());
  assert.equal((await navigate(`${protectedUrl}/deferred-renewal`)).title, "Proxied fixture");
  assert(!received.direct.includes("/deferred-renewal"));
  record(
    "A native refresh alarm during slow same-location selection is deferred and retained-session renewal is rearmed",
    { deferred, rearmed },
  );
}
async function navigate(url) {
  await driver.switchTo().newWindow("tab");
  let error = null;
  try {
    await driver.get(url);
  } catch (value) {
    error = String(value.message);
  }
  const title = await driver.getTitle().catch(() => "");
  await driver.close();
  await driver.switchTo().window((await driver.getAllWindowHandles())[0]);
  return { error, title };
}
async function permissions(privateAllowed, hostsAllowed = true) {
  await driver.get("about:blank");
  return privileged(
    `const done=arguments[arguments.length-1]; const [id,privateAllowed,hostsAllowed]=arguments;
    (async()=>{const {ExtensionPermissions}=ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
    const priv={permissions:["internal:privateBrowsingAllowed"],origins:[]};
    await ExtensionPermissions[privateAllowed?"add":"remove"](id,priv);
    await ExtensionPermissions[hostsAllowed?"add":"remove"](id,{permissions:[],origins:["<all_urls>","https://api.fuzevpn.com/*"]});
    const {AddonManager}=ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const addon=await AddonManager.getAddonByID(id); await addon.reload(); done(true);})().catch(e=>done({error:String(e),stack:e.stack}));`,
    extensionId,
    privateAllowed,
    hostsAllowed,
  );
}
async function screenshot(language, page) {
  await openPopup();
  await showLanguage(language);
  if (page === "diagnostics")
    await driver.get(`${extensionOrigin}/diagnostics-page/diagnostics.html`);
  await waitFor(
    () => driver.executeScript("return document.documentElement.lang"),
    (value) => value === language,
    "Localized page",
  );
  if (page === "popup") {
    await waitFor(
      () =>
        driver.executeScript(
          "const main=document.querySelector('#mainView');return main && !main.classList.contains('hidden') && getComputedStyle(main).display!=='none'",
        ),
      Boolean,
      "Account view rendered",
    );
  }
  await driver.executeAsyncScript(`const done=arguments[arguments.length-1];
    (async()=>{await document.fonts.ready; await Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished)); await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))); done(true)})().catch(e=>done(String(e)));`);
  const layout = await driver.executeScript(
    "return {lang:document.documentElement.lang,dir:document.documentElement.dir,width:innerWidth,scrollWidth:document.documentElement.scrollWidth,scrollX,scrollY,text:document.body.innerText.length,rectangles:Object.fromEntries(['body','.shell','#mainView','#statusCard','.status-orb'].map(s=>{const e=document.querySelector(s);return [s,e?{x:e.getBoundingClientRect().x,y:e.getBoundingClientRect().y,width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height,opacity:getComputedStyle(e).opacity,transform:getComputedStyle(e).transform}:null]}))}",
  );
  assert.equal(layout.dir, language === "ar" ? "rtl" : "ltr");
  assert(layout.text > 100);
  assert(layout.scrollWidth <= layout.width, "No horizontal overflow");
  // Firefox's element screenshot command can scroll/repaint only part of a RTL
  // document. Capture once without scrolling, then extract the measured body.
  const fullPage = Buffer.from(await driver.takeFullPageScreenshot(), "base64");
  await writeFile(join(output, `${page}-${language}-viewport.png`), fullPage);
  const metadata = await sharp(fullPage).metadata();
  const scale = metadata.width / layout.scrollWidth;
  const body = layout.rectangles.body;
  const left = Math.round((body.x + layout.scrollX) * scale);
  const top = Math.round((body.y + layout.scrollY) * scale);
  await sharp(fullPage)
    .extract({
      left,
      top,
      width: Math.round(body.width * scale),
      height: Math.min(Math.round(body.height * scale), metadata.height - top),
    })
    .toFile(join(output, `${page}-${language}.png`));
  record(`${page} ${language} layout`, layout);
}

async function readLegalLinks() {
  return driver.executeScript(`return [...document.querySelectorAll('a[data-legal-link]')].map(a=>({
    id:a.id,kind:a.dataset.legalLink,key:a.dataset.i18n,label:a.textContent.trim(),href:a.href,
    hreflang:a.hreflang,target:a.target,rel:a.rel,tabIndex:a.tabIndex,visible:a.getClientRects().length>0
  }))`);
}
async function settleLegalVisuals() {
  await driver.executeAsyncScript(`const done=arguments[arguments.length-1];
    (async()=>{await document.fonts.ready; await Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished)); await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))); done(true)})().catch(e=>done(String(e)));`);
}
async function assertLegalLinks(language, expectedCount) {
  const links = await readLegalLinks();
  assert.equal(links.length, expectedCount);
  const catalog = JSON.parse(
    await readFile(join(dist, "_locales", localeDirectory(language), "messages.json"), "utf8"),
  );
  const websiteLanguage = ["fr", "en", "es", "de", "nl"].includes(language) ? language : "en";
  for (const link of links) {
    const page =
      link.kind === "contact"
        ? ({ es: "contacto", de: "kontakt" }[websiteLanguage] ?? "contact")
        : link.kind;
    assert.equal(
      link.href,
      link.kind === "privacy"
        ? `${extensionOrigin}/privacy-page/privacy.html?lang=${language}`
        : `https://fuzevpn.com/${websiteLanguage}/${page}.html`,
    );
    assert.equal(link.hreflang, link.kind === "privacy" ? language : websiteLanguage);
    assert.equal(link.label, catalog[link.key].message);
    assert.equal(link.target, "_blank");
    assert.deepEqual(link.rel.split(/\s+/).sort(), ["noopener", "noreferrer"]);
    assert.equal(link.tabIndex, 0);
  }
  return links;
}
async function openLegalFixture(selector, keyboard = false) {
  const original = await driver.getWindowHandle();
  const handles = await driver.getAllWindowHandles();
  const requestStart = legalFixtureRequests.length;
  const destinationUrl = new URL(await driver.findElement(By.css(selector)).getAttribute("href"));
  const destination = destinationUrl.pathname;
  const localPrivacy = destination === "/privacy-page/privacy.html";
  const privacyCatalog = localPrivacy
    ? JSON.parse(
        await readFile(
          join(
            dist,
            "_locales",
            localeDirectory(destinationUrl.searchParams.get("lang")),
            "messages.json",
          ),
          "utf8",
        ),
      )
    : null;
  if (keyboard) {
    const link = await driver.findElement(By.css(selector));
    await driver.executeScript("arguments[0].focus()", link);
    await link.sendKeys(Key.ENTER);
  } else await click(selector);
  const opened = await waitFor(
    () => driver.getAllWindowHandles(),
    (value) => value.length === handles.length + 1,
    "Legal link opens new tab",
  );
  await driver.switchTo().window(opened.find((handle) => !handles.includes(handle)));
  await waitFor(
    () => driver.getTitle(),
    (value) =>
      value === (localPrivacy ? privacyCatalog.privacyNoticeTitle.message : "Local legal fixture"),
    "Legal information loaded",
  );
  assert.equal(await driver.executeScript("return window.opener === null"), true);
  assert.equal(await driver.executeScript("return document.referrer"), "");
  await driver.close();
  await driver.switchTo().window(original);
  // A favicon request can legitimately refer to its own destination page.
  // The navigation from the extension itself must carry no referrer.
  const navigations = legalFixtureRequests
    .slice(requestStart)
    .filter((entry) => entry.path === destination);
  if (localPrivacy)
    assert.equal(navigations.length, 0, "Privacy notice stays inside the extension");
  else assert(navigations.length > 0);
  assert(navigations.every((entry) => entry.referer === null));
}
async function verifyLegalInformation() {
  assert.equal((await snapshot()).status, "logged_out");
  const networkStart = received.api.length;
  const fixtureStart = legalFixtureRequests.length;
  for (const language of SUPPORTED_LANGUAGES) {
    await showLanguage(language);
    const loginLinks = await assertLegalLinks(language, 6);
    assert(loginLinks.find((link) => link.id === "loginPrivacyLink").visible);
    if (process.env.FIREFOX_DESIGN_ONLY === "1") await designReview.loggedOut(language);
    await click("#settingsButton");
    const settingsLinks = await assertLegalLinks(language, 6);
    assert(
      settingsLinks.filter((link) => link.id.startsWith("legal")).every((link) => link.visible),
    );
    assert(settingsLinks.find((link) => link.id === "diagnosticsPrivacyLink").visible);
    assert.equal(
      await driver.executeScript("return document.querySelector('#diagnosticsAuto').checked"),
      false,
    );
    assert.equal(
      await driver.executeScript(
        "return document.documentElement.scrollWidth <= innerWidth && document.querySelector('#settingsPanel').scrollWidth <= document.querySelector('#settingsPanel').clientWidth",
      ),
      true,
    );
    if (["fr", "ar"].includes(language)) {
      await driver.executeScript(
        "document.querySelector('#legalNoticeLink').scrollIntoView({block:'end'})",
      );
      await settleLegalVisuals();
      assert.equal(
        await driver.executeScript(
          "return getComputedStyle(document.querySelector('#settingsPanel')).opacity",
        ),
        "1",
      );
      await writeFile(
        join(output, `legal-logged-out-${language}.png`),
        Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
      );
    }
    await click("#closeSettingsButton");
    await driver.get(`${extensionOrigin}/diagnostics-page/diagnostics.html`);
    await waitFor(
      () => driver.executeScript("return document.documentElement.lang"),
      (value) => value === language,
      "Diagnostic legal language",
    );
    const diagnosticLinks = await assertLegalLinks(language, 2);
    assert(diagnosticLinks.find((link) => link.id === "autoPrivacyLink").visible);
    assert.equal(
      await driver.executeScript("return document.querySelector('#autoReporting').checked"),
      false,
    );
    await openPopup();
  }
  assert.equal(legalFixtureRequests.length, fixtureStart, "Legal pages are not prefetched");
  assert(!received.api.slice(networkStart).some((request) => request.method !== "GET"));
  record(
    "Legal links work logged out in all seventy languages without consent or network side effects",
    { languages: SUPPORTED_LANGUAGES.length },
  );
  await showLanguage("fr");
  await openLegalFixture("#loginPrivacyLink", true);
  assert.equal((await snapshot()).status, "logged_out");
  record("Logged-out privacy link opens by keyboard without opener or referrer", {
    destination: "bundled extension privacy notice",
  });
}
async function verifyLegalConsentLinks() {
  const networkStart = received.api.length;
  await click("#settingsButton");
  await openLegalFixture("#diagnosticsPrivacyLink");
  assert.equal(
    await driver.executeScript("return document.querySelector('#diagnosticsAuto').checked"),
    false,
  );
  await click("#closeSettingsButton");
  await driver.get(`${extensionOrigin}/diagnostics-page/diagnostics.html`);
  await waitFor(
    () => driver.executeScript("return document.querySelector('#runButton').disabled"),
    (value) => value === false,
    "Diagnostics ready",
  );
  await openLegalFixture("#autoPrivacyLink");
  assert.equal(
    await driver.executeScript("return document.querySelector('#autoReporting').checked"),
    false,
  );
  await click("#runButton");
  await waitFor(
    () => driver.executeScript("return document.querySelector('#sendConsent').disabled"),
    (value) => value === false,
    "Local report ready for consent",
  );
  await click("#sendConsent");
  await openLegalFixture("#sendPrivacyLink", true);
  assert.equal(
    await driver.executeScript("return document.querySelector('#sendConsent').checked"),
    true,
  );
  assert.equal(
    await driver.executeScript("return document.querySelector('#autoReporting').checked"),
    false,
  );
  assert(!received.api.slice(networkStart).some((request) => request.path === "/v1/diagnostics"));
  for (const language of ["fr", "ar"]) {
    await send({ type: "set_language_preference", preference: language });
    await waitFor(
      () => driver.executeScript("return document.documentElement.lang"),
      (value) => value === language,
      "Diagnostic consent locale",
    );
    await assertLegalLinks(language, 2);
    await driver.executeScript(
      "document.querySelector('#sendPrivacyLink').scrollIntoView({block:'center'})",
    );
    await settleLegalVisuals();
    await writeFile(
      join(output, `legal-diagnostic-consent-${language}.png`),
      Buffer.from(await driver.takeFullPageScreenshot(), "base64"),
    );
  }
  await click("#sendConsent");
  await click("#deleteButton");
  record(
    "Privacy links preserve automatic and individual diagnostic consent and never send a report",
  );
  await openPopup();
  await send({ type: "set_language_preference", preference: "fr" });
}

async function assertIpDoesNotBlockVpn() {
  const current = await snapshot();
  assert.equal(current.status, "connected");
  assert.equal(current.protected, true);
  assert.equal(current.trafficBlocked, false);
  await waitFor(
    () =>
      driver.executeScript(`return {
        disconnect:document.querySelector('#protectButton').disabled,
        location:document.querySelector('#changeLocationButton').disabled
      }`),
    (value) => !value.disconnect && !value.location,
    "VPN controls stay usable during IP observation",
  );
  return current;
}

async function verifyIpObservationRecovery() {
  const sessionsBeforeWarmup = sessions;
  const attemptsBeforeWarmup = received.sessionAttempts.length;
  const ipBeforeWarmup = received.ip.length;
  const rejectionsBeforeWarmup = received.ipTunnelRejections.length;
  vpnTunnelReadyDelayMs = 1200;
  const warming = await send({ type: "connect", locationId: "local-audit" });
  assert.equal(warming.ok, true, JSON.stringify(warming));
  assert.equal(warming.snapshot.status, "connected");
  const sessionCreatedAt = vpnTunnelReadyAt - vpnTunnelReadyDelayMs;
  assert.equal((await send({ type: "refresh_network" })).ok, true);
  await assertIpDoesNotBlockVpn();
  const refused = () => received.ipTunnelRejections.slice(rejectionsBeforeWarmup);
  const warmed = await waitFor(
    snapshot,
    ({ network }) => {
      // The measurement tries again by itself. One which gives up says so, and the popup asks
      // for another five seconds later: the address would then come from that one.
      assert.notEqual(network.status, "unavailable", "The measurement gave up after refusals");
      return network.status === "ready" && network.mode === "vpn";
    },
    "Firefox retries refused CONNECT tunnels after VPN startup",
  ).catch((error) => {
    throw new Error(`${error.message}; refused tunnels: ${JSON.stringify(refused())}`, {
      cause: error,
    });
  });
  const warmupElapsedMs = Date.now() - sessionCreatedAt;
  assert.equal(warmed.network.ip, "9.9.9.9");
  assert(warmupElapsedMs >= 1200, `${warmupElapsedMs} ms`);
  const tunnelRejections = refused();
  assert.deepEqual(
    [...new Set(tunnelRejections.map((entry) => entry.connect))].sort(),
    [`${primaryIpHost}:443`, `${fallbackIpHost}:443`].sort(),
    "Both IP providers encounter startup CONNECT refusals",
  );
  assert.equal(sessions, sessionsBeforeWarmup + 1);
  assert.equal(received.sessionAttempts.length, attemptsBeforeWarmup + 1);
  const measured = received.ip.slice(ipBeforeWarmup).filter((entry) => entry.route === "vpn");
  assert(
    measured.length > 0 &&
      new Set(measured.map((entry) => entry.provider)).size === measured.length,
    `One request at most to each service: ${JSON.stringify(measured)}`,
  );
  // One request is enough, unless the first service is slow: the second is asked 750 ms after
  // it, which itself leaves 500 ms after the last refusal. Sooner, it was asked for nothing.
  assert(
    measured.length === 1 || measured.at(-1).at - tunnelRejections.at(-1).at >= 1200,
    `The second service is only asked once the first is slow: ${JSON.stringify(measured)}`,
  );
  // The measurement tries again every 500 ms: it does not leave an open tunnel waiting.
  const retriedAfterMs = measured[0].at - tunnelRejections.at(-1).at;
  assert(retriedAfterMs < 2500, `Tried again ${retriedAfterMs} ms after the last refusal`);
  await assertIpDoesNotBlockVpn();
  record("Firefox retries startup CONNECT failures without reconnecting the VPN", {
    elapsedMs: warmupElapsedMs,
    retriedAfterMs,
    tunnelRejections: tunnelRejections.map((entry) => ({
      connect: entry.connect,
      elapsedMs: entry.at - sessionCreatedAt,
    })),
    sessionsCreated: sessions - sessionsBeforeWarmup,
    ip: warmed.network.ip,
    simulated: true,
  });
  vpnTunnelReadyDelayMs = 0;
  vpnTunnelReadyAt = 0;

  for (const mode of ["unavailable", "hang", "ipv6"]) {
    assert.equal((await send({ type: "disconnect" })).ok, true);
    // The visible popup measures the direct route after each intentional
    // disconnect. Finish this observation before counting the next VPN round.
    // Keep counting every request from before connect, including any direct one.
    assert.equal((await send({ type: "refresh_network" })).ok, true);
    const direct = await waitFor(
      snapshot,
      (value) => value.network.status === "ready" && value.network.mode === "direct",
      "Direct observation finishes between VPN fallback scenarios",
    );
    assert.equal(direct.network.ip, "8.8.8.8");
    vpnIpModes.primary = mode;
    vpnIpModes.fallback = "success";
    const ipStart = received.ip.length;
    primaryIpRequest = Promise.withResolvers();
    const beforeFallback = sessionCounts();
    const connected = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    assert.equal(connected.snapshot.status, "connected");
    assert.equal((await send({ type: "refresh_network" })).ok, true);
    await assertIpDoesNotBlockVpn();
    const observed = await waitFor(
      snapshot,
      (value) => value.network.status === "ready" && value.network.mode === "vpn",
      `Firefox fallback after primary ${mode}`,
    );
    assert.equal(observed.network.ip, "9.9.9.9");
    const displayed = await waitFor(
      () => driver.findElement(By.id("publicIp")).getText(),
      (value) => value.includes("9.9.9.9"),
      "Only the observed IPv4 is displayed",
    );
    assert(!displayed.includes("2606:4700:4700::1111"));
    const requests = received.ip.slice(ipStart);
    for (const provider of ["primary", "fallback"])
      assert.equal(
        requests.filter((request) => request.provider === provider).length,
        1,
        `One request to the ${provider} service: ${JSON.stringify(requests)}`,
      );
    assert(requests.every((request) => request.route === "vpn"));
    // The second service is a fallback, asked 750 ms after the first. The other way round, the
    // first would come that much later: here it may only be a little slower to arrive.
    const requestedAt = (provider) => requests.find((request) => request.provider === provider).at;
    assert(
      requestedAt("primary") - requestedAt("fallback") < 700,
      `The first service is asked first: ${JSON.stringify(requests)}`,
    );
    await assertIpDoesNotBlockVpn();
    const afterFallback = sessionCounts();
    assertSingleConnection(beforeFallback, afterFallback);
    record(`Firefox IPv4 fallback recovers from primary ${mode} on the VPN route`, {
      requests,
      beforeFallback,
      afterFallback,
      ip: observed.network.ip,
      simulated: true,
    });
  }
  primaryIpRequest = null;
  for (const hostname of [primaryIpHost, fallbackIpHost])
    assert(
      received.proxy.some((entry) => entry.connect === `${hostname}:443` && entry.authenticated),
      `${hostname} uses an authenticated CONNECT tunnel`,
    );

  assert.equal((await send({ type: "disconnect" })).ok, true);
  vpnIpModes.primary = "unavailable";
  vpnIpModes.fallback = "unavailable";
  const beforeOutage = sessionCounts();
  const connected = await send({ type: "connect", locationId: "local-audit" });
  assert.equal(connected.ok, true, JSON.stringify(connected));
  assert.equal((await send({ type: "refresh_network" })).ok, true);
  const failed = await waitFor(
    snapshot,
    (value) => value.network.status === "unavailable",
    "Both Firefox IP providers fail independently of the VPN",
  );
  assert.equal(failed.network.ip, null);
  await waitFor(
    () => driver.findElement(By.id("publicIp")).getText(),
    (value) => value.includes("Indisponible") && !value.includes("9.9.9.9"),
    "Failed IP observation clears the address",
  );
  await assertIpDoesNotBlockVpn();
  await click("#changeLocationButton");
  await waitFor(locationsUi, (value) => value.open, "Location selector works with no public IP");
  await click("#closeLocationButton");
  await assertIpDoesNotBlockVpn();
  const duringOutage = sessionCounts();
  assertSingleConnection(beforeOutage, duringOutage);
  record("Firefox keeps VPN protection and location controls usable when both IP providers fail");

  vpnIpModes.primary = "success";
  vpnIpModes.fallback = "success";
  const recovered = await waitFor(
    snapshot,
    (value) => value.network.status === "ready" && value.network.ip === "9.9.9.9",
    "Firefox popup automatically recovers after the IP service returns",
  );
  await assertIpDoesNotBlockVpn();
  const afterRecovery = sessionCounts();
  assertSingleConnection(beforeOutage, afterRecovery);
  record("Firefox popup automatically recovers the IPv4 without reconnecting", {
    beforeOutage,
    duringOutage,
    afterRecovery,
    ip: recovered.network.ip,
    simulated: true,
  });
  return send({ type: "get_snapshot" });
}

try {
  runtimeValidation: {
    const tls = await certificate();
    api = track(
      httpsServer(tls, async (request, response) => {
        if (webAuthFixture.handleWebRequest(request, response)) return;
        if (/^fuzevpn\.com(?::443)?$/.test(request.headers.host || "")) {
          legalFixtureRequests.push({
            path: request.url,
            referer: request.headers.referer ?? null,
          });
          response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
          response.end(
            "<!doctype html><title>Local legal fixture</title><p>Synthetic link destination only</p>",
          );
          return;
        }
        const observed = { method: request.method, path: request.url, at: Date.now() };
        received.api.push(observed);
        if (ipFixture(request, response, "direct")) return;
        const path = new URL(request.url, "https://api.fuzevpn.com").pathname;
        let payload = "";
        for await (const chunk of request) {
          payload += String(chunk);
          if (payload.length > 100_000) throw new Error("Oversized synthetic API request");
        }
        const parsed = payload ? JSON.parse(payload) : {};
        if (path === "/v1/me/dns-filter/profile")
          received.adBlocker.push({
            method: request.method,
            // Whether a credential came with it; the credential itself is not kept.
            authorized: /^Bearer \S+$/.test(request.headers.authorization ?? ""),
            body: payload,
          });
        if (path === "/v1/diagnostics" && request.method === "POST") {
          const item = {
            id: parsed.report_id,
            type: parsed.report_type,
            consent: parsed.consent.mode,
            held: diagnosticResponseMode === "hold",
            aborted: false,
          };
          received.diagnostics.push(item);
          response.on("close", () => {
            if (!response.writableEnded) item.aborted = true;
          });
          if (diagnosticResponseMode === "hold") return;
        }
        const reply = () => {
          const [status, body, headers = {}] =
            webAuthFixture.exchange(path, request.method, parsed, request.headers) ??
            apiReply(path, request.method, parsed);
          response.writeHead(status, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            ...headers,
          });
          response.end(body ? JSON.stringify(body) : undefined);
        };
        const deviceId = decodeURIComponent(path.slice("/v1/devices/".length));
        if (
          request.method === "DELETE" &&
          path.startsWith("/v1/devices/") &&
          deviceDeletionModes.get(deviceId) === "hold"
        ) {
          heldDeviceDeletion = { deviceId, reply };
          return;
        }
        const held = heldReplies.get(path);
        if (held) {
          held.push(reply);
          return;
        }
        const delay = apiDelays.get(path);
        if (delay) {
          observed.delayMs = delay;
          observed.heldAt = Date.now();
          response.once("finish", () => {
            observed.status = response.statusCode;
            observed.releasedAt = Date.now();
          });
          // A timer may fire just before its wall-clock deadline. Leave a
          // small margin but always qualify against the actual recorded hold.
          setTimeout(reply, delay + 10);
        } else reply();
      }),
    );
    await listen(api, 443);
    target = track(
      httpServer((request, response) => {
        received.direct.push(request.url);
        response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
        response.end("<!doctype html><title>Direct fixture</title><p>Direct local destination</p>");
      }),
    );
    const targetPort = await listen(target);
    target.on("connection", () => {
      directConnections++;
    });
    tlsTarget = track(
      httpsServer(tls, (request, response) => {
        if (ipFixture(request, response, "vpn")) return;
        response.writeHead(404);
        response.end();
      }),
    );
    const tlsTargetPort = await listen(tlsTarget);
    proxy = track(
      httpsServer(tls, (request, response) => {
        const path = new URL(request.url).pathname;
        const authenticated =
          request.headers["proxy-authorization"] ===
          `Basic ${Buffer.from("synthetic-user:synthetic-password").toString("base64")}`;
        received.proxy.push({ path, authenticated });
        if (!proxyAvailable) {
          request.socket.destroy();
          return;
        }
        if (path === "/delayed-auth") {
          pendingChallenge = response;
          return;
        }
        // The credentials which the browser remembers are refused once, as those of a
        // session are once it was renewed; the answer to the challenge is accepted.
        const stale = path.startsWith("/stale-auth-") && !staleChallenges.has(path);
        if (stale) staleChallenges.add(path);
        if (!authenticated || stale) {
          response.writeHead(407, {
            "Proxy-Authenticate": 'Basic realm="firefox-test"',
            "Content-Length": "0",
          });
          response.end();
          return;
        }
        response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
        response.end("<!doctype html><title>Proxied fixture</title><p>Authenticated TLS proxy</p>");
      }),
    );
    proxy.on("connect", (request, socket, head) => {
      const authenticated =
        request.headers["proxy-authorization"] ===
        `Basic ${Buffer.from("synthetic-user:synthetic-password").toString("base64")}`;
      received.proxy.push({
        connect: request.url,
        authenticated,
      });
      if (
        !proxyAvailable ||
        ![`${primaryIpHost}:443`, `${fallbackIpHost}:443`].includes(request.url)
      ) {
        socket.destroy();
        return;
      }
      if (!authenticated) {
        socket.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="firefox-test"\r\nContent-Length: 0\r\n\r\n',
        );
        return;
      }
      if (refusesIpTunnels()) {
        received.ipTunnelRejections.push({ connect: request.url, at: Date.now() });
        socket.end(
          "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
      }
      const upstream = connectTcp(tlsTargetPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    proxyPort = await listen(proxy);
    const geckoVersion = "0.37.1";
    const gecko = resolve(
      process.env.GECKODRIVER_EXECUTABLE || join(cache, `geckodriver-${geckoVersion}.exe`),
    );
    await access(gecko).catch(() => {
      throw new Error(
        "Existing geckodriver missing. Set GECKODRIVER_EXECUTABLE; native validation never downloads a driver.",
      );
    });
    const geckoProbe = spawnSync(gecko, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(geckoProbe.status, 0, geckoProbe.stderr || String(geckoProbe.error));
    report.geckodriver = geckoProbe.stdout.trim();
    assert.match(report.geckodriver, /^geckodriver 0\.37\.1\b/);
    report.geckodriverExecutable = gecko;
    report.geckodriverSha256 = sha256(await readFile(gecko));
    report.profileRoot = profile;
    const options = new firefox.Options()
      .setBinary(executable)
      .addArguments("-headless", "-no-remote", "--allow-system-access", "-profile", profile);
    for (const [key, value] of Object.entries({
      "extensions.webextensions.uuids": JSON.stringify({ [extensionId]: uuid }),
      "extensions.allowPrivateBrowsingByDefault": false,
      "network.dns.forceResolve": "127.0.0.1",
      "network.trr.mode": 5,
      "network.proxy.allow_hijacking_localhost": true,
      "network.captive-portal-service.enabled": false,
      "network.connectivity-service.enabled": false,
      "network.prefetch-next": false,
      "network.dns.disablePrefetch": true,
      "network.http.speculative-parallel-limit": 0,
      "browser.safebrowsing.malware.enabled": false,
      "browser.safebrowsing.phishing.enabled": false,
      "datareporting.healthreport.uploadEnabled": false,
      "toolkit.telemetry.enabled": false,
      "app.update.enabled": false,
      "extensions.update.enabled": false,
      ...(process.env.FIREFOX_CONSENT_ONLY === "1"
        ? {
            "browser.download.dir": join(output, "downloads"),
            "browser.download.folderList": 2,
            "browser.download.useDownloadDir": true,
            "browser.download.alwaysOpenPanel": false,
          }
        : {}),
    }))
      options.setPreference(key, value);
    // Selenium's local DriverService does not hide the Windows console. Start only
    // the explicitly selected existing driver here, then use its loopback endpoint.
    const reservation = httpServer();
    const geckoPort = await listen(reservation);
    await new Promise((done, reject) =>
      reservation.close((error) => (error ? reject(error) : done())),
    );
    let geckoFailure;
    let geckoLog = "";
    geckoProcess = spawn(
      gecko,
      [
        "--host",
        "127.0.0.1",
        "--port",
        String(geckoPort),
        "--allow-system-access",
        "--profile-root",
        cache,
      ],
      { cwd: projectRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    geckoProcess.once("error", (error) => {
      geckoFailure = error;
    });
    geckoProcess.once("exit", (code, signal) => {
      geckoFailure = new Error(`Geckodriver exited (${code ?? signal}): ${geckoLog}`);
    });
    for (const stream of [geckoProcess.stdout, geckoProcess.stderr])
      stream.on("data", (chunk) => {
        geckoLog = `${geckoLog}${chunk}`.slice(-8000);
      });
    const geckoUrl = `http://127.0.0.1:${geckoPort}`;
    await waitFor(
      async () => {
        if (geckoFailure) throw geckoFailure;
        return fetch(`${geckoUrl}/status`, { signal: AbortSignal.timeout(1000) })
          .then((response) => response.json())
          .catch(() => null);
      },
      (value) => value?.value?.ready === true,
      "Explicit local geckodriver ready",
    );
    driver = await new Builder()
      .usingServer(geckoUrl)
      .forBrowser("firefox")
      .setFirefoxOptions(options)
      .build();
    await driver.manage().setTimeouts({ script: 20000, pageLoad: 10000 });
    await driver.manage().window().setRect({ width: 520, height: 900 });
    report.firefox = (await driver.getCapabilities()).get("browserVersion");
    assert.equal(report.firefox, toolchain.evidence.expected.firefox);
    const certificateBody = (await readFile(join(output, "ca.pem"), "utf8")).replace(
      /-----[^-]+-----|\s/g,
      "",
    );
    const trusted = await privileged(
      `try { const db=Components.classes["@mozilla.org/security/x509certdb;1"].getService(Components.interfaces.nsIX509CertDB); db.addCertFromBase64(arguments[0],"CT,C,C"); arguments[arguments.length-1](true); } catch(e) {arguments[arguments.length-1](String(e));}`,
      certificateBody,
    );
    assert.equal(trusted, true);
    await driver.get("https://api.fuzevpn.com/v1/locations");
    assert(
      received.api.some((request) => request.path === "/v1/locations"),
      "Verify local API before any synthetic login",
    );
    record("Firefox runtime and isolated loopback API", {
      firefox: report.firefox,
      nativeApiUnmodified: true,
    });
    assert.equal(await driver.installAddon(dist, true), extensionId);
    await openPopup();
    record("Unchanged Manifest V3 event page loads", { initialStatus: (await snapshot()).status });
    const loginViaWeb = () =>
      firefoxWebAuthLogin({ driver, fixture: webAuthFixture, click, snapshot, waitFor });
    if (process.env.FIREFOX_WEB_AUTH_ONLY === "1") {
      await firefoxWebAuthCheck({
        driver,
        fixture: webAuthFixture,
        terminateBackground,
        output,
        received,
        extension,
        send,
        snapshot,
        openPopup,
        permissions,
        privileged,
        click,
        waitFor,
        record,
        navigate,
        protectedUrl: `http://public.example.com:${targetPort}`,
      });
      report.success = true;
      break runtimeValidation;
    }
    if (process.env.FIREFOX_CONSENT_ONLY === "1") {
      await firefoxConsentCheck({
        driver,
        extensionId,
        extensionOrigin,
        output,
        received,
        privileged,
        extension,
        send,
        snapshot,
        openPopup,
        permissions,
        click,
        waitFor,
        record,
        loginViaWeb,
        setDiagnosticMode: (mode) => {
          diagnosticResponseMode = mode;
        },
      });
      report.success = true;
      break runtimeValidation;
    }
    if (process.env.FIREFOX_PROXY_CONFLICT_ONLY === "1") {
      await firefoxProxyConflictCheck({
        driver,
        dist,
        output,
        privileged,
        send,
        snapshot,
        openPopup,
        showLanguage,
        settleLegalVisuals,
        permissions,
        click,
        waitFor,
        record,
        loginViaWeb,
        extensionId,
        received,
        sessionCounts,
      });
      report.success = true;
      break runtimeValidation;
    }
    await verifyLegalInformation();
    const login = await loginViaWeb();
    assert.equal(login.ok, true, JSON.stringify(login));
    await verifyLegalConsentLinks();
    if (process.env.FIREFOX_LEGAL_ONLY === "1") {
      report.success = true;
      break runtimeValidation;
    }
    await send({ type: "refresh_network" });
    const directObservation = await waitFor(
      snapshot,
      (value) => value.network.status === "ready" && value.network.mode === "direct",
      "Direct synthetic IP observation",
    );
    assert.equal(directObservation.network.ip, "8.8.8.8");
    record("Direct IP probe displays synthetic fixture address", {
      ip: directObservation.network.ip,
      simulated: true,
    });
    const denied = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(denied.ok, false);
    assert.equal(denied.commandError, "private_browsing_required");
    assert.notEqual(denied.snapshot.status, "connected");
    record("Connection refuses missing private permission", { error: denied.commandError });
    await waitFor(
      () => driver.executeScript("return document.querySelector('#errorBanner').textContent"),
      (value) => /même/i.test(value) && /normal/i.test(value),
      "Private permission message explains normal Firefox windows",
    );
    record("Private-permission message explains the requirement in normal Firefox windows");
    assert.equal(await permissions(true), true);
    await openPopup();
    let connected = await verifyIpObservationRecovery();
    const protectedUrl = `http://protected.example.com:${targetPort}`;
    assert.equal((await navigate(`${protectedUrl}/active-auth`)).title, "Proxied fixture");
    assert(
      received.proxy.some((request) => request.path === "/active-auth" && request.authenticated),
    );
    assert(!received.direct.includes("/active-auth"));
    record("Protected navigation uses authenticated HTTPS proxy");
    if (process.env.FIREFOX_DESIGN_ONLY !== "1" && !process.env.FIREFOX_LOCATION_AUDIT) {
      await verifyRequestsDuringRestoration(protectedUrl);
      await verifyChallengeOfWakingRequest(protectedUrl);
    }
    if (process.env.FIREFOX_DESIGN_ONLY !== "1") {
      if (process.env.FIREFOX_LOCATION_AUDIT !== "baseline-disconnected")
        await verifyDelayedAccountRestoration(protectedUrl);
      await verifyDisconnectedRestoration(protectedUrl);
      if (!process.env.FIREFOX_LOCATION_AUDIT?.startsWith("baseline"))
        await verifyLocationRefreshUi(protectedUrl);
    }
    const dnsObservation = await privileged(`const done=arguments[arguments.length-1];
    const timer=setTimeout(()=>done({available:false,error:"DNS dashboard timed out"}),4000);
    try { const dashboard=Components.classes["@mozilla.org/network/dashboard;1"].getService(Components.interfaces.nsIDashboard);
      dashboard.requestDNSInfo(data=>{clearTimeout(timer);done({available:true,data});});
    } catch(error){clearTimeout(timer);done({available:false,error:String(error)});}`);
    assert.equal(dnsObservation.available, true, JSON.stringify(dnsObservation));
    record("Native Firefox DNS cache observed in synthetic loopback profile", {
      observation: dnsObservation.data,
      interpretation:
        "Read-only native cache observation after a protected request. forceResolve maps every destination to loopback and may bypass the resolver/cache; an empty cache does not prove absence of DNS leaks.",
    });
    await driver.switchTo().newWindow("tab");
    await driver.get(`${protectedUrl}/webrtc`);
    const candidates = await driver.executeAsyncScript(`const done=arguments[arguments.length-1];
    (async()=>{const pc=new RTCPeerConnection({iceServers:[]}); const candidates=[];
    pc.onicecandidate=({candidate})=>{if(candidate)candidates.push({protocol:candidate.protocol,type:candidate.type})};
    pc.createDataChannel("isolated-audit"); await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve=>{if(pc.iceGatheringState==="complete")return resolve(); const t=setTimeout(resolve,2500);pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==="complete"){clearTimeout(t);resolve()}}});
    pc.close();done(candidates)})().catch(e=>done({error:String(e)}));`);
    assert(Array.isArray(candidates));
    assert(!candidates.some((candidate) => candidate.protocol === "udp"));
    await driver.close();
    await driver.switchTo().window((await driver.getAllWindowHandles())[0]);
    record("Protected ordinary page produces no local UDP ICE candidate", candidates);
    const pac = await extension(
      "browser.proxy.settings.get({}).then(arguments[arguments.length-1]);",
    );
    assert.equal(pac.value.proxyType, "autoConfig");
    assert(!JSON.stringify(pac).includes("synthetic-password"));
    record("PAC settings contain no proxy credentials");
    const webRtc = await extension(
      "browser.privacy.network.webRTCIPHandlingPolicy.get({}).then(arguments[arguments.length-1]);",
    );
    assert.equal(webRtc.value, "proxy_only");
    record("Firefox WebRTC policy is enabled", webRtc);
    const prediction = await extension(
      "browser.privacy.network.networkPredictionEnabled.get({}).then(arguments[arguments.length-1]);",
    );
    assert.equal(prediction.levelOfControl, "controlled_by_this_extension");
    assert.equal(prediction.value, false);
    record("Network prediction is disabled and controlled during protection", prediction);
    const excluded = await send({
      type: "update_site_exclusions",
      expectedRevision: connected.snapshot.siteExclusions.saved.revision,
      enabled: true,
      entries: [{ domain: "excluded.example.com", includeSubdomains: true }],
    });
    assert.equal(excluded.ok, true, JSON.stringify(excluded));
    assert.equal(
      (await navigate(`http://excluded.example.com:${targetPort}/excluded`)).title,
      "Direct fixture",
    );
    assert(received.direct.includes("/excluded"));
    record("Committed site exclusion goes directly to local target");
    await verifyPopupPage(excluded.snapshot.siteExclusions.saved);
    await firefoxAdBlockerCheck({
      driver,
      dist,
      service: adBlockerService,
      requests: received.adBlocker,
      send,
      snapshot,
      openPopup,
      click,
      waitFor,
      record,
    });
    await screenshot("fr", "popup");
    await screenshot("ar", "popup");
    await screenshot("fr", "diagnostics");
    await screenshot("ar", "diagnostics");
    if (process.env.FIREFOX_DESIGN_ONLY === "1") {
      await designReview.connected();
      report.success = true;
      break runtimeValidation;
    }
    await verifyDeviceDeletionUi(protectedUrl);
    await verifyRefusalDate();
    await verifyDeviceRecovery(protectedUrl);
    await verifyCapacityAndHierarchy(protectedUrl);
    await verifyUnavailableFavorites(protectedUrl);
    await openPopup();
    // The actual alarm name is read from the shipped source instead of inventing a production hook.
    const config = await readFile(join(projectRoot, "src/core/shared/config.ts"), "utf8");
    const alarm = config.match(/ALARM_REFRESH\s*=\s*["']([^"']+)/)?.[1];
    assert(alarm);
    await verifyDeferredRenewal(protectedUrl, alarm);
    const count = sessions;
    await extension(
      "const done=arguments[arguments.length-1]; Promise.resolve(browser.alarms.create(arguments[0],{when:Date.now()+100})).then(()=>done(true));",
      alarm,
    );
    await waitFor(
      () => sessions,
      (value) => value > count,
      "Session renewal",
    );
    await waitFor(snapshot, (value) => value.status === "connected", "Renewed session connected");
    record("Session alarm renews via synthetic API", { sessions });
    proxyAvailable = false;
    const directBefore = received.direct.length;
    const connectionsBeforeFailure = directConnections;
    await navigate(`${protectedUrl}/proxy-unavailable`);
    assert.equal(received.direct.length, directBefore);
    assert.equal(directConnections, connectionsBeforeFailure);
    record("Proxy failure never falls back directly", {
      directTcpConnections: directConnections - connectionsBeforeFailure,
    });
    assert.equal(
      (await navigate(`http://excluded.example.com:${targetPort}/excluded-during-failure`)).title,
      "Direct fixture",
    );
    record("Explicit exclusion remains reachable during proxy failure");
    proxyAvailable = true;
    await openPopup();
    await send({ type: "disconnect" });
    connected = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    const oldWorker = connected.snapshot.snapshotVersion.workerId;
    // Terminate only the extension event page; session storage and the Firefox profile remain alive.
    const suspended = await privileged(
      `const done=arguments[arguments.length-1]; (async()=>{const {ExtensionParent}=ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs"); const e=ExtensionParent.GlobalManager.getExtension(arguments[0]); await e.terminateBackground({disableResetIdleForTest:true}); done(true);})().catch(e=>done({error:String(e)}));`,
      extensionId,
    );
    assert.equal(suspended, true);
    await openPopup();
    const restored = await waitFor(
      snapshot,
      (value) => value.status === "connected" && value.snapshotVersion.workerId !== oldWorker,
      "Event page restoration",
    );
    assert(restored.protected);
    record("Suspended event page restores authenticated session");
    const beforeBadPac = received.direct.length;
    const connectionsBeforeBadPac = directConnections;
    await extension(
      "const done=arguments[arguments.length-1]; browser.proxy.settings.set({value:{proxyType:'autoConfig',autoConfigUrl:'data:application/x-ns-proxy-autoconfig,'+encodeURIComponent('function FindProxyForURL(){throw new Error(\"fixture PAC failure\")}')}}).then(()=>done(true),e=>done(String(e)));",
    );
    await navigate(`${protectedUrl}/pac-failure`);
    assert.equal(received.direct.length, beforeBadPac);
    assert.equal(directConnections, connectionsBeforeBadPac);
    record("Failing PAC never sends protected navigation directly", {
      directTcpConnections: directConnections - connectionsBeforeBadPac,
    });
    await openPopup();
    const disconnect = await send({ type: "disconnect" });
    assert.equal(disconnect.ok, true, JSON.stringify(disconnect));
    const cleared = await extension(
      "Promise.all([browser.proxy.settings.get({}),browser.privacy.network.webRTCIPHandlingPolicy.get({}),browser.storage.session.get(null),browser.privacy.network.networkPredictionEnabled.get({})]).then(arguments[arguments.length-1]);",
    );
    assert.notEqual(cleared[0].levelOfControl, "controlled_by_this_extension");
    assert.notEqual(cleared[1].levelOfControl, "controlled_by_this_extension");
    assert(!JSON.stringify(cleared[2]).includes("synthetic-password"));
    assert.notEqual(cleared[3].levelOfControl, "controlled_by_this_extension");
    record("Disconnect restores settings and clears proxy credentials", {
      networkPrediction: cleared[3],
    });
    connected = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    // The policy of the extension pages refuses this destination: an ordinary page asks for
    // it, and stays open until its challenge is answered.
    const popupHandle = await driver.getWindowHandle();
    await driver.switchTo().newWindow("tab");
    const pageHandle = await driver.getWindowHandle();
    await driver.get(`${protectedUrl}/delayed-auth-page`);
    assert.equal(await driver.getTitle(), "Proxied fixture");
    await driver.executeScript("fetch('/delayed-auth').catch(()=>undefined);");
    await driver.switchTo().window(popupHandle);
    await waitFor(() => Boolean(pendingChallenge), Boolean, "Delayed proxy challenge request");
    assert.equal((await send({ type: "disconnect" })).ok, true);
    const afterDisconnect = received.proxy.length;
    pendingChallenge.writeHead(407, {
      "Proxy-Authenticate": 'Basic realm="delayed-firefox-test"',
      "Content-Length": "0",
    });
    pendingChallenge.end();
    await new Promise((done) => setTimeout(done, 500));
    assert(
      !received.proxy
        .slice(afterDisconnect)
        .some((entry) => entry.path === "/delayed-auth" && entry.authenticated),
    );
    record("Late challenge after disconnect receives no credentials");
    await driver.switchTo().window(pageHandle);
    await driver.close();
    await driver.switchTo().window(popupHandle);
    assert.equal((await send({ type: "connect", locationId: "local-audit" })).ok, true);
    assert.equal(await permissions(false), true);
    await openPopup();
    const removed = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(removed.ok, false);
    assert.equal(removed.commandError, "private_browsing_required");
    assert.notEqual(removed.snapshot.status, "connected");
    record("Withdrawn private permission prevents reconnect", { error: removed.commandError });
    assert.equal(await permissions(true, false), true);
    await openPopup();
    const hostsRemoved = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(hostsRemoved.ok, false);
    assert.equal(hostsRemoved.commandError, "host_permissions_required");
    record("Withdrawn host permissions prevent reconnect", { error: hostsRemoved.commandError });
    report.success = true;
  }
} catch (error) {
  report.success = false;
  report.failure = {
    message: webAuthFixture.redact(error.message),
    stack: webAuthFixture.redact(error.stack),
  };
  if (driver) {
    report.failure.runtime = await extension(
      "const done=arguments[arguments.length-1]; Promise.allSettled([browser.permissions.getAll(),browser.extension.isAllowedIncognitoAccess(),browser.declarativeNetRequest.getDynamicRules(),browser.declarativeNetRequest.getSessionRules(),browser.privacy.network.networkPredictionEnabled.get({}),browser.proxy.settings.get({})]).then(done);",
    ).catch(() => null);
    report.failure.console = await privileged(
      "const logs=Services.console.getMessageArray(); arguments[arguments.length-1](logs.slice(-25).map(e=>e.message));",
    )
      .then((logs) => logs?.map((message) => webAuthFixture.redact(message)))
      .catch(() => null);
  }
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
} finally {
  await driver?.quit().catch(() => undefined);
  if (geckoProcess?.pid && geckoProcess.exitCode === null && geckoProcess.signalCode === null) {
    const stopped = new Promise((done) => geckoProcess.once("exit", done));
    if (process.platform === "win32")
      spawnSync("taskkill", ["/PID", String(geckoProcess.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 15000,
      });
    else geckoProcess.kill();
    await stopped;
  }
  for (const socket of sockets) socket.destroy();
  for (const server of [api, proxy, target, tlsTarget]) server?.close();
  // Only this finished run's verified local temporary profile and test key material.
  // Windows may keep a file of a stopped browser open for a moment, and only a recursive removal
  // is tried again. A file which stays fails the run without keeping its report from being
  // written: that report also explains whatever failed before.
  for (const path of [
    profile,
    ...["key.pem", "cert.pem", "ca.pem"].map((filename) => join(output, filename)),
  ])
    try {
      await rm(assertInsideProject(path), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    } catch (error) {
      report.success = false;
      (report.cleanupFailures ??= []).push(error.message);
      process.stderr.write(`Clean-up failed: ${error.message}\n`);
    }
  report.completedAt = new Date().toISOString();
  report.distUnchanged = report.distSha256 === inventorySha256(fileHashes(dist));
  report.success &&= report.distUnchanged;
  if (report.success && process.argv[2]) {
    try {
      assertFirefoxReport(report, process.argv[2]);
    } catch (error) {
      report.success = false;
      report.failure = { message: error.message };
      process.stderr.write(`${error.message}\n`);
    }
  }
  report.received = received;
  report.legalFixtureRequests = legalFixtureRequests;
  await writeJson(join(output, "report.json"), report);
  process.stdout.write(`Firefox validation evidence: ${output}\n`);
  if (!report.success) process.exitCode = 1;
}
