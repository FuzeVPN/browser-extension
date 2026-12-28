// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SUPPORTED_LANGUAGES, localeDirectory } from "../../../scripts/supported-locales.mjs";

const rivalId = "proxy-rival@validation.invalid";
/** A browser shows a popup at most this tall. */
const popupHeight = 600;

/**
 * Native Firefox check of a proxy which another extension takes. A second extension is
 * really installed and really sets the proxy of the browser: no browser API is mocked.
 */
export async function firefoxProxyConflictCheck({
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
}) {
  const catalog = async (language) =>
    JSON.parse(
      await readFile(join(dist, `_locales/${localeDirectory(language)}/messages.json`), "utf8"),
    );
  // A closed disclosure keeps the boxes of its text: only `checkVisibility` tells it hidden.
  // The actions are measured by the block which holds them: a button under the pointer
  // rises by a pixel, and is read midway while it does.
  const view = () =>
    driver.executeScript(
      `const shell=document.querySelector('.shell'); const why=document.getElementById('recoveryWhy');
      const summary=why.querySelector('summary'); const answer=why.querySelector('p');
      const shown=(node)=>Boolean(node.getClientRects().length); const at=(id)=>document.getElementById(id);
      return { language: document.documentElement.lang, panel: shown(at('recoveryPanel')), banner: shown(at('errorBanner')),
        title: at('recoveryStatus').textContent, help: at('recoveryHelp').textContent, retry: at('retryButton').textContent,
        why: shown(why), open: why.open, question: summary.textContent, answer: answer.textContent, answerShown: answer.checkVisibility(),
        fit: shell.dataset.fit ?? '0', height: shell.offsetHeight,
        added: why.getBoundingClientRect().height - summary.getBoundingClientRect().height, actionsTop: at('retryButton').parentElement.getBoundingClientRect().top + scrollY,
        target: summary.getBoundingClientRect().height, wide: document.documentElement.scrollWidth > innerWidth,
        actionsBottom: at('retryButton').parentElement.getBoundingClientRect().bottom + scrollY };`,
    );
  /**
   * The page once its layout has settled: Firefox may bring the font of a script after its first
   * text was laid out, and the popup is then fitted at the next frame. The text is not touched:
   * what is read is the layout which the reader is left with.
   */
  const settled = async (accept, message) => {
    let previous;
    return waitFor(
      async () => {
        await settleLegalVisuals();
        const value = await view();
        const layout = JSON.stringify(value);
        const same = layout === previous;
        previous = layout;
        return { ...value, same };
      },
      (value) => value.same && accept(value),
      message,
    );
  };
  const held = (value) => value.error === "proxy_controlled_by_extension" && !value.protected;
  const restored = (value) =>
    value.status === "connected" && value.protected && value.error === null;
  /** The state as the popup polls it, which asks the service for nothing about the account. */
  const polled = async () => (await send({ type: "refresh_network" })).snapshot;

  const login = await loginViaWeb();
  assert.equal(login.ok, true, JSON.stringify(login));
  assert.equal(await permissions(true), true);
  await openPopup();
  const connected = await send({ type: "connect", locationId: "local-audit" });
  assert.equal(connected.ok, true, JSON.stringify(connected));
  assert.equal(connected.snapshot.protected, true);

  const rival = join(output, "proxy-rival");
  await mkdir(rival, { recursive: true });
  await writeFile(
    join(rival, "manifest.json"),
    `${JSON.stringify(
      {
        manifest_version: 2,
        name: "Proxy rival (validation fixture)",
        version: "1.0",
        browser_specific_settings: { gecko: { id: rivalId } },
        permissions: ["proxy"],
        background: { scripts: ["background.js"] },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(rival, "background.js"),
    `const take = () => browser.proxy.settings.set({ value: { proxyType: "none" } });
take().catch(() => undefined);
browser.runtime.onMessageExternal.addListener((message) =>
  message === "take" ? take() : browser.proxy.settings.clear({}),
);
`,
  );
  assert.equal(await driver.installAddon(rival, true), rivalId);
  // Firefox lets an extension set the proxy only once it may run in private windows.
  assert.equal(
    await privileged(
      `const done=arguments[arguments.length-1]; const [id]=arguments;
      (async()=>{const {ExtensionPermissions}=ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
      await ExtensionPermissions.add(id,{permissions:["internal:privateBrowsingAllowed"],origins:[]});
      const {AddonManager}=ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
      const addon=await AddonManager.getAddonByID(id); await addon.reload(); done(true);})().catch(e=>done({error:String(e),stack:e.stack}));`,
      rivalId,
    ),
    true,
  );
  const lost = await waitFor(snapshot, held, "The proxy another extension took is reported", 20000);
  record("Firefox: a proxy which another extension takes is reported as such", {
    status: lost.status,
    blockingScope: lost.blockingScope,
  });

  /** Shows the warning in a language, closed then open, and lists what its layout gets wrong. */
  const measure = async (language) => {
    await showLanguage(language);
    const texts = await catalog(language);
    const faults = { scrolling: [], moved: [], leaving: [] };
    const closed = await settled(
      (value) =>
        value.language === language &&
        value.title === texts.proxyConflictTitle.message &&
        !value.open,
      `Warning of ${language}`,
    );
    assert.equal(closed.panel, true);
    assert.equal(
      closed.help,
      texts.proxyConflictHelp.message.replace("$1", texts.disconnect.message),
    );
    assert.equal(closed.retry, texts.retryConnection.message);
    assert.equal(closed.question, texts.proxyConflictWhy.message);
    assert.equal(closed.why, true);
    assert.equal(closed.answerShown, false);
    // The panel says it, with what to do: the banner would repeat it in fewer words.
    assert.equal(closed.banner, false);
    assert.equal(closed.wide, false, `Horizontal overflow in ${language}`);
    assert(closed.target >= 24, `Small disclosure in ${language}: ${String(closed.target)}`);
    if (closed.height > popupHeight) faults.scrolling.push(`${language}: ${String(closed.height)}`);
    await click("#recoveryWhy summary");
    const opened = await settled(
      (value) => value.open && value.answerShown,
      `Explanation of ${language}`,
    );
    assert.equal(opened.answer, texts.proxyConflictWhyText.message);
    // What the reader opened moves nothing else: the layout is the one fitted without it.
    // The actions are lower by the height of the text, to the fraction of a pixel.
    const shift = opened.actionsTop - closed.actionsTop;
    if (opened.fit !== closed.fit || Math.abs(shift - opened.added) >= 0.5)
      faults.moved.push(
        `${language}: level ${closed.fit} then ${opened.fit}, actions ${String(shift)} px lower for a text of ${String(opened.added)} px`,
      );
    assert(opened.added > 0);
    if (opened.actionsBottom > popupHeight)
      faults.leaving.push(`${language}: ${JSON.stringify(opened)}`);
    await click("#recoveryWhy summary");
    await waitFor(view, (value) => !value.open, `Explanation of ${language} closed`);
    return { language, level: closed.fit, height: closed.height, faults };
  };
  const measurements = [];
  for (const language of SUPPORTED_LANGUAGES) measurements.push(await measure(language));
  const faulty = (kind) => measurements.flatMap(({ faults }) => faults[kind]);
  assert.deepEqual(faulty("scrolling"), [], "The warning scrolls in some languages");
  assert.deepEqual(faulty("moved"), [], "Opening the explanation moves the rest in some languages");
  assert.deepEqual(faulty("leaving"), [], "The actions leave the popup in some languages");
  record(
    "Firefox: the warning of a proxy held by another extension fits the popup in seventy languages, and its explanation opens without moving the rest",
    {
      tallest: Math.max(...measurements.map((entry) => entry.height)),
      levels: [...new Set(measurements.map((entry) => entry.level))].sort(),
    },
  );
  await showLanguage("fr");

  // For as long as the other extension holds the proxy, trying again changes nothing.
  const { revision } = (await snapshot()).snapshotVersion;
  await click("#retryButton");
  await waitFor(
    snapshot,
    (value) => value.snapshotVersion.revision > revision && held(value) && value.status === "error",
    "A retry under the other extension fails the same way",
    20000,
  );
  assert.equal((await view()).panel, true);
  record("Firefox: a retry while the other extension holds the proxy shows the same warning");

  /** The connection which follows the setting given back: one session, and no click. */
  const resumesAlone = async (name, giveBack) => {
    const before = sessionCounts().creations;
    await giveBack();
    await waitFor(polled, restored, `${name}: the protection resumed by itself`, 20000);
    // The warning leaves with the explanation which the reader may have opened.
    const after = await waitFor(view, (value) => !value.panel, `${name}: the warning withdrawn`);
    assert.equal(after.why, false);
    assert.equal(after.open, false);
    // Nothing which was still waiting may ask for a second one.
    await new Promise((done) => setTimeout(done, 3000));
    assert(restored(await polled()));
    assert.equal(sessionCounts().creations, before + 1, `${name}: one session only`);
    record(`Firefox: ${name}, the protection resumes without a click and with one session`);
  };
  /** The other extension takes settings of a connection which the user has just asked for. */
  const takenFromConnection = async (take, isHeld = held) => {
    await send({ type: "disconnect" });
    const asked = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    await take();
    await waitFor(polled, isHeld, "The setting taken is reported", 20000);
  };
  const askRival = (what) =>
    driver.executeAsyncScript(
      "const done=arguments[arguments.length-1];browser.runtime.sendMessage(arguments[0],arguments[1]).then(()=>done(true),error=>done(String(error)));",
      rivalId,
      what,
    );
  const setAddonEnabled = async (id, enabled) =>
    assert.equal(
      await privileged(
        `const done=arguments[arguments.length-1]; const [id,enabled]=arguments;
        (async()=>{const {AddonManager}=ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        const addon=await AddonManager.getAddonByID(id); await (enabled ? addon.enable() : addon.disable()); done(true);})().catch(e=>done({error:String(e),stack:e.stack}));`,
        id,
        enabled,
      ),
      true,
    );

  await click("#recoveryWhy summary");
  await waitFor(view, (value) => value.open, "Explanation opened before the release");
  await resumesAlone("the proxy given back", async () =>
    assert.equal(await askRival("release"), true),
  );
  await takenFromConnection(async () => assert.equal(await askRival("take"), true));
  await resumesAlone("the other extension disabled", () => setAddonEnabled(rivalId, false));

  // This runner loads both extensions for the session of the browser, which a restart would
  // remove. Its own extension is stopped and started in place of the browser: what the
  // session kept is lost as well, the list of the locations included.
  await takenFromConnection(() => setAddonEnabled(rivalId, true));
  await driver.get("about:blank");
  await setAddonEnabled(extensionId, false);
  const accountReads = () => received.api.filter(({ path }) => path === "/v1/me").length;
  const readBefore = accountReads();
  await setAddonEnabled(extensionId, true);
  await new Promise((done) => setTimeout(done, 2000));
  assert.equal(accountReads(), readBefore, "The account is read before the popup is opened");
  await waitFor(
    () =>
      openPopup().then(
        () => true,
        () => false,
      ),
    Boolean,
    "The popup opens after the start of the extension",
    20000,
  );
  const reopened = await waitFor(
    polled,
    (value) => held(value) && value.locationsStatus === "ready" && value.locations.length === 1,
    "The cause and the locations after the start",
    20000,
  );
  assert.equal(reopened.protectionRequested, true);
  const chosen = await send({ type: "select_location", locationId: "local-audit" });
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(chosen.snapshot.locations.length, 1);
  assert.equal(chosen.snapshot.protected, false);
  record(
    "Firefox: started again under the other extension, the popup shows the cause and the locations",
    { status: reopened.status },
  );
  await resumesAlone("started again and the other extension removed", () =>
    driver.uninstallAddon(rivalId),
  );

  assert.equal((await send({ type: "disconnect" })).ok, true);
  const readPrivacy = (key) =>
    driver.executeAsyncScript(
      "const done=arguments[arguments.length-1];browser.privacy.network[arguments[0]].get({}).then(result=>done(result));",
      key,
    );
  const installPrivacyRival = async (key, value) => {
    const id = key.toLowerCase() + "@validation.invalid";
    const directory = join(output, `${key}-${String(value)}`);
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "manifest.json"),
      JSON.stringify({
        manifest_version: 2,
        name: "Privacy rival (validation fixture)",
        version: "1.0",
        browser_specific_settings: { gecko: { id } },
        permissions: ["privacy"],
        background: { scripts: ["background.js"] },
      }),
    );
    await writeFile(
      join(directory, "background.js"),
      `browser.privacy.network.${key}.set({value:${JSON.stringify(value)}});\n`,
    );
    assert.equal(await driver.installAddon(directory, true), id);
    await waitFor(
      () => readPrivacy(key),
      (held) => held.levelOfControl === "controlled_by_other_extensions" && held.value === value,
      `Firefox rival holds ${key}`,
    );
    return id;
  };
  await takenFromConnection(
    () => installPrivacyRival("webRTCIPHandlingPolicy", "disable_non_proxied_udp"),
    (value) => value.error === "webrtc_control_unavailable" && !value.protected,
  );
  await resumesAlone("the extension which held WebRTC removed", () =>
    driver.uninstallAddon("webrtciphandlingpolicy@validation.invalid"),
  );
  assert.equal((await send({ type: "disconnect" })).ok, true);
  for (const [key, value, error] of [
    // Firefox leaves WebRTC direct under this policy where the proxy does not apply.
    ["webRTCIPHandlingPolicy", "disable_non_proxied_udp", "webrtc_control_unavailable"],
    ["networkPredictionEnabled", true, "traffic_guard_failed"],
  ]) {
    const id = await installPrivacyRival(key, value);
    const before = (await snapshot()).siteExclusions;
    const change = await send({
      type: "update_site_exclusions",
      expectedRevision: before.saved.revision,
      enabled: true,
      entries: [{ domain: "excluded.example.com", includeSubdomains: true }],
    });
    assert.equal(change.ok, false);
    assert.equal(change.commandError, error);
    assert.deepEqual(change.snapshot.siteExclusions, before);
    assert.equal(change.snapshot.blockingScope, "none");
    const released = await driver.executeAsyncScript(
      `const done=arguments[arguments.length-1];
       Promise.all([browser.proxy.settings.get({}),browser.declarativeNetRequest.getDynamicRules(),browser.declarativeNetRequest.getSessionRules()])
        .then(([proxy,dynamic,session])=>done(proxy.levelOfControl==="controllable_by_this_extension" && !dynamic.length && !session.length));`,
    );
    assert.equal(released, true);
    await driver.uninstallAddon(id);
    record(
      `Firefox: a rival holding ${key} prevents an exclusion change without blocking the browser`,
    );
  }

  // The state read right after a change may be older than its handling, and its revision tells
  // nothing: each read moves it. What counts is the state which the controller publishes once
  // Firefox has reported the change.
  const publishedAfter = async (key, change) => {
    await driver.executeScript(
      `const setting=browser.privacy.network[arguments[0]]; let reported=false; window.publishedState=null;
       const onChange=()=>{reported=true;};
       const onMessage=(message)=>{
         if(!reported || message?.type!=='state_changed') return;
         setting.onChange.removeListener(onChange); browser.runtime.onMessage.removeListener(onMessage);
         const {status,protected:shown,error}=message.snapshot; window.publishedState={status,protected:shown,error};
       };
       setting.onChange.addListener(onChange); browser.runtime.onMessage.addListener(onMessage);`,
      key,
    );
    await change();
    return waitFor(
      () => driver.executeScript("return window.publishedState;"),
      Boolean,
      `State published after a change of ${key}`,
      20000,
    );
  };
  const kept = { status: "connected", protected: true, error: null };
  const free = "controllable_by_this_extension";
  for (const [key, value, what] of [
    // An ad blocker installed after this extension keeps prediction off in its place.
    ["networkPredictionEnabled", false, "keeps prediction off"],
    ["webRTCIPHandlingPolicy", "proxy_only", "keeps the same WebRTC policy"],
  ]) {
    const underlying = await waitFor(
      () => readPrivacy(key),
      (setting) => setting.levelOfControl === free,
      `No extension holds ${key} yet`,
    );
    let rival = await installPrivacyRival(key, value);
    const beside = await send({ type: "connect", locationId: "local-audit" });
    assert.equal(beside.ok, true, JSON.stringify(beside));
    assert.equal(beside.snapshot.protected, true);
    assert.deepEqual(await publishedAfter(key, () => driver.uninstallAddon(rival)), kept);
    const own = await readPrivacy(key);
    assert.deepEqual(own, { ...own, levelOfControl: "controlled_by_this_extension", value });
    // Installed again during the connection, it takes the setting back.
    assert.deepEqual(
      await publishedAfter(key, async () => {
        rival = await installPrivacyRival(key, value);
      }),
      kept,
    );
    assert.equal((await snapshot()).protected, true);
    assert.equal((await send({ type: "disconnect" })).ok, true);
    // The stop has also withdrawn the request which was waiting behind the other extension.
    await driver.uninstallAddon(rival);
    await waitFor(
      () => readPrivacy(key),
      (setting) => setting.levelOfControl === free && setting.value === underlying.value,
      `No request of ours is left for ${key}`,
    );
    record(`Firefox: a rival which already ${what} leaves the connection available`);
  }
}
