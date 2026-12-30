// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { decodeLocations, type Location } from "../../src/core/api/types";
import {
  LANGUAGE_NAMES,
  isLanguagePreference,
  localeDirectory,
  type Language,
} from "../../src/core/shared/language";
import type { CommandResult, ExtensionRequest } from "../../src/core/shared/messages";
import { DEFAULT_SECURITY_STATE, type SecurityState } from "../../src/core/shared/security";
import { EMPTY_SNAPSHOT, type AppSnapshot } from "../../src/core/shared/state";
import { interpolate, type Catalog } from "../../src/core/shared/translator";
import type { PersistedState } from "../../src/core/storage/storage";
import { countryLabel } from "../../src/ui/popup/country-label";
import {
  buildLocationGroups,
  chooseGroupLocation,
  type LocationCityGroup,
} from "../../src/ui/popup/location-groups";
import { matchesLocationSearch, normalizeLocationSearch } from "../../src/ui/popup/location-search";
import { displayedLocation, locationDisplayNames } from "../../src/ui/popup/location-state";
import { PopupSnapshotOrder, popupSnapshot } from "../../src/ui/popup/snapshot";
import { PROFILE, authenticatedState, createHarness } from "./helpers";
import { popupDom, popupRequestFunctions, popupEventFunctions } from "./popup-dom";

interface Subject {
  snapshot: AppSnapshot;
  locale: Language;
  countryNames: Intl.DisplayNames;
  expandedLocationCities: Set<string>;
  message(key: string, values?: string[]): string;
  bindEvents(): void;
  render(value: unknown, confirmed?: boolean): boolean;
  renderCommunicationFailure(): void;
  renderLocations(next: AppSnapshot): void;
  selectLocation(locationId: string): void;
  favoriteButton(id: string, label: string, selected: boolean): FakeElement;
  locationCityGroup(
    countryCode: string,
    city: LocationCityGroup,
    next: AppSnapshot,
    favoriteIds: ReadonlySet<string>,
  ): FakeElement;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** The few DOM members the popup uses on its own elements. */
class FakeElement {
  id = "";
  title = "";
  className = "";
  hidden = false;
  readonly children: FakeElement[] = [];
  readonly attrs: Record<string, string> = {};
  textContent = "";
  value = "";
  disabled = false;
  open = false;
  dataset: Record<string, string> = {};
  focus = vi.fn();
  private readonly classes = new Set<string>();
  private readonly listeners = new Map<string, ((event: { detail: number }) => void)[]>();
  readonly classList = {
    add: (name: string) => this.classes.add(name),
    toggle: (name: string, force: boolean) => {
      if (force) this.classes.add(name);
      else this.classes.delete(name);
    },
  };

  get visible(): boolean {
    return !this.classes.has("hidden");
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  append(...items: FakeElement[]): void {
    this.children.push(...items);
  }

  addEventListener(type: string, listener: (event: { detail: number }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** `detail` counts the clicks of one gesture, as a browser does: 2 for a double-click. */
  dispatch(type: string, detail = 1): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ detail });
  }

  click(detail = 1): void {
    if (!this.disabled) this.dispatch("click", detail);
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }

  /** Escape cancels a modal dialog, which then closes. */
  pressEscape(): void {
    this.dispatch("cancel");
    this.close();
  }
}

const source = readFileSync(new URL("../../src/ui/popup/popup.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("popup.ts", source, ts.ScriptTarget.Latest, true);
const functionNames = new Set([
  ...popupEventFunctions,
  "locationFilters",
  "refreshLocations",
  "selectLocation",
  "favoriteButton",
  "locationCommandFailure",
  "locationCityGroup",
  "locationGroupSelect",
  "locationServerRow",
  "unavailableFavoriteRow",
  "locationDisclosure",
  "locationLabel",
  "renderLocations",
  "visibleLocations",
  "emptyLocationKey",
  "abandonedNotice",
  "errorMessage",
  "canDisconnect",
  "requestStop",
  ...popupRequestFunctions,
]);
const declarations = ast.statements
  .filter(ts.isFunctionDeclaration)
  .filter((node) => functionNames.has(node.name?.text ?? ""))
  .map((node) => node.getText(ast));
if (declarations.length !== functionNames.size) throw new Error("missing_popup_function");
const executable = ts.transpileModule(declarations.join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const PARIS: Location = {
  id: "fr",
  displayName: "Paris",
  city: "Paris",
  countryCode: "FR",
  supportedProtocols: ["browser_proxy"],
};
const BERLIN: Location = { ...PARIS, id: "de", displayName: "Berlin", city: "Berlin" };
const CONNECTED: Partial<AppSnapshot> = {
  status: "connected",
  protected: true,
  protectionRequested: true,
  activeLocationId: PARIS.id,
  error: null,
};
const DISCONNECTED: Partial<AppSnapshot> = {
  status: "disconnected",
  protected: false,
  protectionRequested: false,
  activeLocationId: null,
  error: null,
};
// A refused change restores the previous session and keeps reporting its refusal.
const REFUSED: Partial<AppSnapshot> = { status: "error", error: "proxy_unavailable" };
const REFUSAL = "<error_proxy_unavailable>";

function state(revision: number, patch: Partial<AppSnapshot>): AppSnapshot {
  return {
    ...structuredClone(EMPTY_SNAPSHOT),
    profile: PROFILE,
    locations: [PARIS, BERLIN],
    locationsStatus: "ready",
    selectedLocationId: PARIS.id,
    effectiveLanguage: "fr",
    languagePreference: "fr",
    ...CONNECTED,
    ...patch,
    snapshotVersion: { workerId: "worker-a", revision },
  };
}

/** The location dialog of a protected popup, against a scripted worker. */
function setup() {
  const pending: (ReturnType<typeof deferred<unknown>> & { message: ExtensionRequest })[] = [];
  const worker = { revision: 1, state: {} as Partial<AppSnapshot> };
  const publish = (patch: Partial<AppSnapshot>) => {
    worker.state = { ...worker.state, ...patch };
    return state(++worker.revision, worker.state);
  };
  const created: Record<string, FakeElement> = {};
  const elements = new Proxy(created, {
    get: (target, name) => (target[String(name)] ??= new FakeElement()),
  });
  const initial = state(1, {});
  const order = new PopupSnapshotOrder();
  order.accept(initial);
  const nodes: FakeElement[] = [];
  const context = {
    snapshot: popupSnapshot(initial),
    accountEpoch: 1,
    accountRefreshPending: false,
    devicesRefreshPending: false,
    locationsRefreshPending: false,
    connectionRetryPending: false,
    securityPreferencesPending: false,
    automaticSelectionPending: false,
    verificationPending: false,
    communicationFailed: false,
    renderSequence: 0,
    confirmedSnapshotSequence: 0,
    connectionRequestIntent: 0,
    devicesAction: 0,
    locationSelectionRequest: 0,
    loadedLocale: "fr",
    locale: "fr",
    languageCatalogFailed: false,
    devicesFailure: null,
    deviceRefusals: new Map<string, unknown>(),
    locationPreferenceFailure: null,
    locationsRefreshFailed: false,
    locationSelectionPending: false,
    locationFilter: "all",
    renderedLocations: "",
    favoriteChanges: new Set<string>(),
    expandedLocationCountries: new Set<string>(),
    expandedLocationCities: new Set<string>(),
    countryNames: new Intl.DisplayNames(["fr"], { type: "region" }),
    snapshotOrder: order,
    popupSnapshot,
    EMPTY_SNAPSHOT,
    countryLabel,
    buildLocationGroups,
    chooseGroupLocation,
    locationDisplayNames,
    matchesLocationSearch,
    normalizeLocationSearch,
    displayedLocation,
    elements,
    document: {
      createElement() {
        const node = new FakeElement();
        nodes.push(node);
        return node;
      },
    },
    countryFlag: () => Object.assign(new FakeElement(), { className: "country-flag" }),
    systemDarkTheme: new FakeElement(),
    message: (key: string) => `<${key}>`,
    extensionApi: {
      runtime: {
        sendMessage: vi.fn((message: ExtensionRequest) => {
          const response = { ...deferred<unknown>(), message };
          pending.push(response);
          return response.promise;
        }),
      },
    },
    resetVerificationFeedback: vi.fn(),
    renderExclusionPreview: vi.fn(),
    renderTheme: vi.fn(),
    openDevices: vi.fn(),
    renderCommunicationFailure: vi.fn(),
    // The country wrapper is omitted. City and server rows use the production renderers.
    renderCurrent: (next: AppSnapshot) => subject.renderLocations(next),
    locationCountryGroup: () => new FakeElement(),
    replaceListChildren(list: FakeElement, rows: FakeElement[]) {
      list.children.splice(0, list.children.length, ...rows);
    },
  };
  // Execute the production functions against the scripted worker and the fake DOM.
  runInNewContext(executable, Object.assign(context, popupDom));
  const subject = context as unknown as Subject;
  subject.bindEvents();
  subject.renderLocations(subject.snapshot);
  const answer = async (
    type: ExtensionRequest["type"],
    result: CommandResult,
    patch: Partial<AppSnapshot> = {},
  ) => {
    const index = pending.findIndex(({ message }) => message.type === type);
    if (index < 0) throw new Error("missing_popup_request");
    const [request] = pending.splice(index, 1);
    request!.resolve({ ...result, snapshot: publish(patch) });
    // Lets fire-and-forget handlers finish their promise chains.
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    subject,
    elements,
    nodes,
    pending,
    answer,
    /** What the worker publishes by itself, between two replies. */
    published: (patch: Partial<AppSnapshot>) => subject.render(publish(patch)),
    asked: () => context.extensionApi.runtime.sendMessage.mock.calls.map(([sent]) => sent.type),
    dialog: elements.locationDialog!,
    async openDialog() {
      elements.changeLocationButton!.click();
      await answer("refresh_locations", { ok: true });
    },
    shownFailure: () =>
      elements.locationPreferenceError!.visible
        ? elements.locationPreferenceError!.textContent
        : null,
  };
}

it("defers serialization of the catalogue until its dialog opens", () => {
  const { subject, dialog, elements } = setup();
  const locations = [PARIS, { ...BERLIN, countryCode: "DE" }];
  subject.snapshot.locations = locations;
  const serialized = vi.fn(() => [...locations]);
  Object.defineProperty(locations, "toJSON", { value: serialized });
  subject.renderLocations(subject.snapshot);
  expect(serialized).not.toHaveBeenCalled();
  dialog.showModal();
  subject.renderLocations(subject.snapshot);
  expect(serialized).toHaveBeenCalledTimes(1);
  expect(elements.locationList!.children).toHaveLength(2);
});

describe("the Protect button", () => {
  it("takes a double-click for one request: the second click undoes nothing", async () => {
    const { elements, answer, published, asked } = setup();
    elements.protectButton!.click();
    await answer("disconnect", { ok: true }, DISCONNECTED);

    // The first click asks for the connection, which the worker starts at once.
    elements.protectButton!.click(1);
    published({ status: "connecting", protectionRequested: true });
    // The second click of the same gesture finds a button which now disconnects.
    elements.protectButton!.click(2);
    await answer("connect", { ok: true }, CONNECTED);

    expect(asked().filter((type) => type === "connect" || type === "disconnect")).toEqual([
      "disconnect",
      "connect",
    ]);

    // A click of its own, later, disconnects as before; so does the keyboard (detail 0).
    elements.protectButton!.click(0);
    await answer("disconnect", { ok: true }, DISCONNECTED);
    expect(asked().filter((type) => type === "disconnect")).toHaveLength(2);
  });
});

describe("the failure shown in the location dialog", () => {
  it.each([true, false])(
    "keeps the reopened dialog and its search independent of a previous selection (ok %s)",
    async (ok) => {
      const p = setup();
      await p.openDialog();
      p.published(DISCONNECTED);
      p.subject.selectLocation(BERLIN.id);
      p.dialog.pressEscape();
      await p.openDialog();
      p.elements.locationSearch!.value = "Paris";
      p.elements.locationSearch!.dispatch("input");
      await p.answer(
        "select_location",
        ok ? { ok } : { ok, commandError: "storage_unavailable" },
        ok ? { selectedLocationId: BERLIN.id } : {},
      );
      expect(p.dialog.open).toBe(true);
      expect(p.elements.locationSearch!.value).toBe("Paris");
      expect(p.shownFailure()).toBeNull();
      expect(p.subject.snapshot.selectedLocationId).toBe(ok ? BERLIN.id : PARIS.id);
      p.subject.selectLocation(p.subject.snapshot.selectedLocationId!);
      expect(p.dialog.open).toBe(false);
    },
  );

  it.each([true, false])(
    "closes only the original dialog after a confirmed automatic choice loses its reply (reopened %s)",
    async (reopen) => {
      const p = setup();
      await p.openDialog();
      p.elements.automaticLocationButton!.click();
      expect(p.pending[0]!.message.type).toBe("select_automatic_location");
      if (reopen) {
        p.dialog.pressEscape();
        await p.openDialog();
      }
      const preferences = {
        ...EMPTY_SNAPSHOT.locationPreferences,
        automatic: true,
        recommendedLocationId: PARIS.id,
      };
      expect(p.subject.render(state(4, { locationPreferences: preferences }), true)).toBe(true);
      p.pending[0]!.reject(new Error("completion_reply_lost"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(p.subject.snapshot.locationPreferences.automatic).toBe(true);
      expect(p.shownFailure()).toBeNull();
      expect(p.dialog.open).toBe(reopen);
      expect(p.elements.automaticLocationButton!.disabled).toBe(false);
    },
  );

  it("keeps a late favorite refusal out of a reopened dialog", async () => {
    const p = setup();
    await p.openDialog();
    p.subject.favoriteButton(BERLIN.id, "Berlin", false).click();
    p.dialog.pressEscape();
    await p.openDialog();
    await p.answer("set_location_favorite", { ok: false, commandError: "storage_unavailable" });
    expect(p.dialog.open).toBe(true);
    expect(p.shownFailure()).toBeNull();
  });

  it("reports a refused location change in the dialog, which stays open", async () => {
    const { subject, dialog, openDialog, answer, shownFailure } = setup();
    await openDialog();
    expect(shownFailure()).toBeNull();
    subject.selectLocation(BERLIN.id);
    await answer("change_location", { ok: false, commandError: "proxy_unavailable" }, REFUSED);
    expect(dialog.open).toBe(true);
    expect(shownFailure()).toBe(REFUSAL);
  });

  it("is not erased by starring a location while the change is still refused", async () => {
    const { subject, openDialog, answer, shownFailure } = setup();
    await openDialog();
    subject.selectLocation(BERLIN.id);
    await answer("change_location", { ok: false, commandError: "proxy_unavailable" }, REFUSED);
    expect(shownFailure()).toBe(REFUSAL);

    subject.favoriteButton(BERLIN.id, "Berlin", false).click();
    await answer(
      "set_location_favorite",
      { ok: true },
      { locationPreferences: { ...EMPTY_SNAPSHOT.locationPreferences, favoriteIds: [BERLIN.id] } },
    );
    expect(subject.snapshot.locationPreferences.favoriteIds).toEqual([BERLIN.id]);
    // The worker still reports the refused change and the previous location.
    expect(subject.snapshot).toMatchObject({ error: "proxy_unavailable", activeLocationId: "fr" });
    expect(shownFailure()).toBe(REFUSAL);
  });

  it("does not come back when the dialog is reopened after an unrelated reconnection", async () => {
    const { subject, elements, dialog, openDialog, answer, shownFailure } = setup();
    await openDialog();
    subject.selectLocation(BERLIN.id);
    dialog.pressEscape();
    expect(dialog.open).toBe(false);
    // The refusal arrives after the dialog was closed.
    await answer("change_location", { ok: false, commandError: "proxy_unavailable" }, REFUSED);
    expect(dialog.open).toBe(false);

    // The user disconnects, then protects the browser again from the main view.
    elements.protectButton!.click();
    await answer("disconnect", { ok: true }, DISCONNECTED);
    elements.protectButton!.click();
    await answer("connect", { ok: true }, CONNECTED);
    expect(subject.snapshot).toMatchObject({ ...CONNECTED, selectedLocationId: PARIS.id });

    await openDialog();
    expect(dialog.open).toBe(true);
    expect(shownFailure()).toBeNull();
  });
});

function londonGroups(rows: readonly (readonly [string, string, string])[]) {
  const locations = decodeLocations({
    locations: rows.map(([id, country_code, display_name]) => ({
      id,
      country_code,
      city: "London",
      display_name,
      supported_protocols: ["browser_proxy"],
    })),
  });
  assert.isNotNull(locations);
  expect(locations).toHaveLength(rows.length);
  const popup = setup();
  popup.subject.snapshot = popupSnapshot(
    state(2, {
      ...DISCONNECTED,
      selectedLocationId: null,
      locations,
    }),
  );
  return { ...popup, groups: buildLocationGroups(locations, "fr") };
}

function useCatalog(subject: Subject, locale: Language) {
  const url = new URL(
    `../../assets/_locales/${localeDirectory(locale)}/messages.json`,
    import.meta.url,
  );
  const catalog = JSON.parse(readFileSync(url, "utf8")) as Catalog;
  subject.locale = locale;
  subject.countryNames = new Intl.DisplayNames([locale], { type: "region" });
  subject.message = (key, values = []) => {
    const entry = catalog[key];
    if (!entry) throw new Error(`Missing translation for ${locale} / ${key}`);
    return interpolate(entry, values);
  };
}

function londonServers(rows: readonly (readonly [string, string])[]) {
  const { subject, pending, groups, answer } = londonGroups(
    rows.map(([id, name]) => [id, "GB", name]),
  );
  useCatalog(subject, "fr");
  const group = groups[0]!;
  const city = group.cities[0]!;
  subject.expandedLocationCities.add(city.key);
  const list = subject.locationCityGroup(
    group.countryCode,
    city,
    subject.snapshot,
    new Set(subject.snapshot.locationPreferences.favoriteIds),
  ).children[1]!;
  expect(list.hidden).toBe(false);
  expect(list.children).toHaveLength(rows.length);
  const css = readFileSync(new URL("../../src/ui/popup/popup.css", import.meta.url), "utf8");
  const countryHidden =
    /\.location-servers \.location-option > \.option-country\s*\{\s*display:\s*none/.test(css);
  const visibleText = (node: FakeElement): string => {
    if (
      node.hidden ||
      node.className === "country-flag" ||
      (countryHidden && node.className === "option-country")
    )
      return "";
    return [node.textContent, ...node.children.map(visibleText)]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  };
  const rendered = (id: string) => {
    const row = list.children.find((item) => item.children[0]?.dataset.focusKey === id);
    assert.isDefined(row);
    const [button, favorite] = row.children;
    assert.isDefined(button);
    assert.isDefined(favorite);
    expect(button.disabled).toBe(false);
    const visible = visibleText(button);
    return {
      visible,
      name: (button.attrs["aria-label"] ?? visible).trim(),
      favorite: (favorite.attrs["aria-label"] ?? favorite.title).trim(),
      button,
    };
  };
  const confirm = (selectedLocationId: string) =>
    answer("select_location", { ok: true }, { ...subject.snapshot, selectedLocationId });
  return { rendered, pending, confirm };
}

it("OK PU102 offers removal of unavailable favorites only after an empty catalogue is confirmed", async () => {
  const { openDialog, elements, published, pending, answer } = setup();
  await openDialog();
  elements.favoriteLocationsFilter!.click();
  const unavailable = {
    ...EMPTY_SNAPSHOT.locationPreferences,
    unavailableFavoriteIds: [PARIS.id, BERLIN.id],
  };
  const rows = elements.locationList!.children;
  for (const locationsStatus of ["idle", "loading", "error"] as const) {
    published({ locations: [], locationsStatus, locationPreferences: unavailable });
    expect(rows).toHaveLength(0);
    expect(elements.locationEmpty!.visible).toBe(false);
  }
  published({
    locations: [PARIS, BERLIN],
    locationsStatus: "ready",
    locationPreferences: {
      ...EMPTY_SNAPSHOT.locationPreferences,
      favoriteIds: [PARIS.id, BERLIN.id],
    },
  });
  expect(rows.map((row) => row.children[0]!.dataset.focusKey)).toEqual([PARIS.id, BERLIN.id]);
  expect(pending).toHaveLength(0);
  published({ locations: [], locationsStatus: "ready", locationPreferences: unavailable });
  expect(rows).toHaveLength(2);
  rows[1]!.children[1]!.click();
  expect(pending.map(({ message }) => message)).toEqual([
    { type: "set_location_favorite", locationId: BERLIN.id, favorite: false },
  ]);
  await answer(
    "set_location_favorite",
    { ok: true },
    {
      locationPreferences: { ...unavailable, unavailableFavoriteIds: [PARIS.id] },
    },
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.children[1]!.dataset.focusKey).toBe("favorite:fr");
});

it("OK PU105 finds the displayed server name in either catalogue order and still matches raw geography", async () => {
  const { openDialog, elements, published } = setup();
  await openDialog();
  const locations = [PARIS, { ...PARIS, id: "fr2" }];
  const search = (value: string) => {
    elements.locationSearch!.value = value;
    elements.locationSearch!.dispatch("input");
    return elements.locationList!.children.map((row) => row.children[0]!);
  };
  published({ locations });
  const matches = search("Paris");
  expect(matches).toHaveLength(2);
  const label = matches[1]!.children[1]!.textContent;
  expect(label).toBe("Paris (2)");
  for (const order of [locations, [...locations].reverse()]) {
    published({ locations: order });
    expect(search(label).map((button) => button.dataset.focusKey)).toEqual(["fr2"]);
    expect(search("France Paris")).toHaveLength(2);
  }
});

it("OK AC6 Un serveur sans nom reste identifiable dans une ville à plusieurs serveurs", async () => {
  const { rendered, pending, confirm } = londonServers([
    ["uk1", ""],
    ["uk2", "London 2"],
  ]);
  const first = rendered("uk1");
  const second = rendered("uk2");
  expect(second.visible).toContain("London 2");
  expect.soft(first.visible, "Le bouton du premier serveur doit afficher un texte").not.toBe("");
  expect.soft(first.name, "Il doit également porter un nom accessible").not.toBe("");
  expect(first.visible).not.toBe(second.visible);
  expect(first.name).not.toBe(second.name);
  first.button.click();
  expect(pending[0]!.message).toEqual({ type: "select_location", locationId: "uk1" });
  await confirm("uk1");
});

it("OK AC6 Les deux serveurs homonymes et leurs favoris restent identifiables après inversion du catalogue", async () => {
  const rows = [
    ["uk1", "London"],
    ["uk2", "London"],
  ] as const;
  const { rendered, pending, confirm } = londonServers(rows);
  const first = rendered("uk1");
  const second = rendered("uk2");
  expect(first.visible).toContain("London");
  expect(second.visible).toContain("London");
  expect
    .soft(first.visible, "Les noms affichés doivent distinguer les deux destinations")
    .not.toBe(second.visible);
  expect
    .soft(first.name, "Les noms accessibles doivent distinguer les deux destinations")
    .not.toBe(second.name);
  expect
    .soft(first.favorite, "Les deux commandes de favori doivent être distinctes")
    .not.toBe(second.favorite);
  first.button.click();
  second.button.click();
  expect(pending.map((q) => q.message)).toEqual([
    { type: "select_location", locationId: "uk1" },
    { type: "select_location", locationId: "uk2" },
  ]);
  await confirm("uk1");
  await confirm("uk2");
  const reversed = londonServers([...rows].reverse());
  for (const id of ["uk1", "uk2"]) {
    const { visible, name, favorite } = rendered(id);
    expect(reversed.rendered(id)).toMatchObject({ visible, name, favorite });
  }
});

it("OK LO5 confirmer le lieu de repli le conserve au retour du précédent et un refus garde le dialogue ouvert", async () => {
  const load = async (
    persisted: PersistedState,
    security: SecurityState,
    locations: Location[],
  ) => {
    const h = createHarness({ persisted, security });
    h.api.locations = locations;
    await h.controller.initialize();
    expect(await h.controller.refreshAccount()).toEqual({ ok: true });
    expect(await h.controller.refreshLocations()).toEqual({ ok: true });
    return h;
  };
  const h = await load(
    authenticatedState({ selectedLocationId: PARIS.id }),
    { ...DEFAULT_SECURITY_STATE, selectedLocationId: PARIS.id },
    [BERLIN],
  );
  const idle = h.controller.getSnapshot();
  expect(idle).toMatchObject({
    status: "disconnected",
    selectedLocationId: BERLIN.id,
    locations: [BERLIN],
  });
  expect(h.securityStorage.state?.selectedLocationId).toBe(PARIS.id);
  const restart = () => {
    assert.isNotNull(h.securityStorage.state);
    return load(h.storage.persisted, h.securityStorage.state, [BERLIN, PARIS]);
  };
  // Sans clic, le retour de Paris doit restituer l’ancien choix.
  expect(displayedLocation((await restart()).controller.getSnapshot())?.id).toBe(PARIS.id);
  const selectFallback = async () => {
    const p = setup();
    await p.openDialog();
    expect(
      p.subject.render(
        state(3, { ...idle, effectiveLanguage: "fr", languagePreference: "fr" }),
        true,
      ),
    ).toBe(true);
    expect(p.dialog.open).toBe(true);
    expect(displayedLocation(p.subject.snapshot)?.id).toBe(BERLIN.id);
    p.subject.selectLocation(BERLIN.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return p;
  };
  const p = await selectFallback();
  // Le banc ne transmet au contrôleur que la commande effectivement émise par le popup.
  const command = p.pending.find((entry) => entry.message.type === "select_location")?.message;
  if (command?.type !== "select_location") throw new Error("Missing fallback selection");
  expect(command.locationId).toBe(BERLIN.id);
  const result = await h.controller.selectLocation(command.locationId);
  expect(result).toEqual({ ok: true });
  await p.answer("select_location", result, {
    ...h.controller.getSnapshot(),
    effectiveLanguage: "fr",
    languagePreference: "fr",
  });
  const next = await restart();
  expect(displayedLocation(next.controller.getSnapshot())?.id).toBe(BERLIN.id);
  expect(p.asked()).toEqual(["refresh_locations", "select_location"]);
  expect(p.dialog.open).toBe(false);
  expect(h.storage.persisted.selectedLocationId).toBe(BERLIN.id);
  expect(h.securityStorage.state?.selectedLocationId).toBe(BERLIN.id);
  expect(h.api.proofs).toHaveLength(0);
  // Même vue initiale, cette fois avec un refus explicite du service.
  const refused = await selectFallback();
  expect(refused.asked()).toEqual(["refresh_locations", "select_location"]);
  await refused.answer(
    "select_location",
    { ok: false, commandError: "storage_unavailable" },
    { ...idle, effectiveLanguage: "fr", languagePreference: "fr" },
  );
  expect(refused.dialog.open).toBe(true);
  expect(refused.shownFailure()).toBe("<error_storage_unavailable>");
}, 30000);

it("OK PU3 La réouverture du sélecteur permet de redemander le mode automatique", async () => {
  const p = setup();
  await p.openDialog();
  const button = p.elements.automaticLocationButton!;
  vi.useFakeTimers();
  try {
    button.click();
    expect(p.pending[0]!.message.type).toBe("select_automatic_location");
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      p.published({});
    }
  } finally {
    vi.useRealTimers();
  }
  p.dialog.pressEscape();
  await p.openDialog();
  expect(p.asked().filter((c) => c === "select_automatic_location")).toHaveLength(1);
  expect(button.disabled).toBe(false);
  await p.answer("select_automatic_location", { ok: false, commandError: "network_error" });
  expect(button.disabled).toBe(false);
  expect(p.shownFailure()).toBeNull();
  button.click();
  expect(p.asked().filter((c) => c === "select_automatic_location")).toHaveLength(2);
  await p.answer(
    "select_automatic_location",
    { ok: true },
    {
      locationPreferences: {
        ...EMPTY_SNAPSHOT.locationPreferences,
        automatic: true,
        recommendedLocationId: PARIS.id,
      },
    },
  );
  expect(p.dialog.open).toBe(false);
});

it("OK AC3 Les commandes des deux London indiquent leur pays et exposent le nombre de serveurs dans les 70 langues", () => {
  const { subject, nodes, groups } = londonGroups([
    ["ca-1", "CA", "London CA 1"],
    ["gb-1", "GB", "London GB 1"],
    ["gb-2", "GB", "London GB 2"],
  ]);
  const ariaText = (ids?: string, label?: string) => {
    const referenced = (ids ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => nodes.find((node) => node.id === id || node.attrs.id === id)?.textContent ?? "")
      .join(" ");
    return [referenced, label].find(Boolean);
  };
  expect(groups).toHaveLength(2);
  const languages = Object.keys(LANGUAGE_NAMES);
  expect(languages).toHaveLength(70);
  const failures: Language[] = [];
  for (const locale of languages) {
    if (!isLanguagePreference(locale) || locale === "auto")
      throw new Error(`Invalid locale ${locale}`);
    useCatalog(subject, locale);
    nodes.length = 0;
    const buttons = groups.map(
      (group) =>
        subject.locationCityGroup(
          group.countryCode,
          group.cities[0]!,
          subject.snapshot,
          new Set(subject.snapshot.locationPreferences.favoriteIds),
        ).children[0]!.children[0]!,
    );
    expect(buttons[0]!.dataset.countryCode).not.toBe(buttons[1]!.dataset.countryCode);
    expect(buttons[0]!.children[1]!.textContent).not.toBe(buttons[1]!.children[1]!.textContent);
    for (const button of buttons) expect(button.disabled).toBe(false);
    const labels = buttons.map((button, index) => {
      const name =
        ariaText(button.attrs["aria-labelledby"], button.attrs["aria-label"]) ??
        button.children.map((node) => node.textContent).join(" ");
      const description =
        ariaText(button.attrs["aria-describedby"], button.attrs["aria-description"]) ?? "";
      const group = groups[index]!;
      const country = countryLabel(group.countryCode, subject.countryNames);
      const count = new Intl.NumberFormat(locale).format(group.locations.length);
      const identifiesCity = name.includes("London") && name.includes(country);
      const includesCount = `${name} ${description}`.includes(count);
      return { name, identifiesCity, includesCount };
    });
    if (
      labels[0]!.name === labels[1]!.name ||
      !labels.every((label) => label.identifiesCity && label.includesCount)
    ) {
      failures.push(locale);
    }
  }
  expect(
    failures,
    "Langues où les noms ne distinguent pas les pays ou omettent le compteur accessible",
  ).toEqual([]);
});

it("distingue les deux London pour afficher puis masquer leurs serveurs", () => {
  const { subject, groups } = londonGroups([
    ["ca-1", "CA", "1"],
    ["ca-2", "CA", "2"],
    ["gb-1", "GB", "1"],
    ["gb-2", "GB", "2"],
  ]);
  useCatalog(subject, "fr");
  expect(groups).toHaveLength(2);
  const controls = (expanded: boolean) => {
    const buttons = groups.map(({ countryCode, cities }) => {
      const section = subject.locationCityGroup(
        countryCode,
        cities[0]!,
        subject.snapshot,
        new Set(subject.snapshot.locationPreferences.favoriteIds),
      );
      const button = section.children[0]!.children[1]!;
      const list = section.children[1]!;
      expect(button.attrs["aria-controls"]).toBe(list.id);
      expect(button.attrs["aria-expanded"]).toBe(String(expanded));
      expect(list.hidden).toBe(!expanded);
      expect(button.title).toContain(expanded ? "Masquer" : "Afficher");
      expect(button.title).toContain("London");
      expect(button.title).toContain(countryLabel(countryCode, subject.countryNames));
      expect(button.attrs["aria-label"]).toBe(button.title);
      return button;
    });
    expect(buttons[0]!.attrs["aria-controls"]).not.toBe(buttons[1]!.attrs["aria-controls"]);
    expect(buttons[0]!.attrs["aria-label"]).not.toBe(buttons[1]!.attrs["aria-label"]);
    return buttons;
  };
  for (const button of controls(false)) button.click();
  for (const button of controls(true)) button.click();
  controls(false);
});

describe("Acceptation des retours du sélecteur de lieu", () => {
  const loseReply = async (p: ReturnType<typeof setup>) => {
    p.pending[0]!.reject(new Error("completion_reply_lost"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  it("OK LO4 la confirmation du mode manuel sur le lieu déjà actif clôt la sélection malgré la réponse perdue", async () => {
    const preferences = {
      ...EMPTY_SNAPSHOT.locationPreferences,
      automatic: true,
      recommendedLocationId: PARIS.id,
    };
    const start = async () => {
      const p = setup();
      await p.openDialog();
      expect(p.subject.render(state(3, { locationPreferences: preferences }), true)).toBe(true);
      p.subject.selectLocation(PARIS.id);
      expect(p.pending[0]!.message).toMatchObject({
        type: "change_location",
        locationId: PARIS.id,
      });
      expect(p.dialog.open).toBe(true);
      return p;
    };
    const p = await start();
    const manual = { ...preferences, automatic: false };
    expect(
      p.subject.render(state(4, { status: "connecting", locationPreferences: manual }), true),
    ).toBe(true);
    expect(p.subject.render(state(5, { locationPreferences: manual }), true)).toBe(true);
    await loseReply(p);
    expect(p.subject.snapshot).toMatchObject({
      protected: true,
      activeLocationId: PARIS.id,
      selectedLocationId: PARIS.id,
      locationPreferences: { automatic: false },
    });
    expect(p.dialog.open).toBe(false);
    expect(p.shownFailure()).toBeNull();
    expect(p.subject.renderCommunicationFailure).not.toHaveBeenCalled();

    // Une révision plus récente du même lieu encore en automatique ne confirme rien.
    const unchanged = await start();
    expect(unchanged.subject.render(state(4, { locationPreferences: preferences }), true)).toBe(
      true,
    );
    await loseReply(unchanged);
    expect(unchanged.dialog.open).toBe(true);
    expect(unchanged.shownFailure()).toBe("<extensionCommunicationError>");
  }, 30000);

  it("OK LO4 une nouvelle recommandation automatique confirmée évite l’erreur de communication après perte de la réponse", async () => {
    const start = (automatic: boolean) => {
      const p = setup();
      const preferences = {
        ...EMPTY_SNAPSHOT.locationPreferences,
        automatic,
        recommendedLocationId: PARIS.id,
      };
      expect(
        p.subject.render(state(2, { ...DISCONNECTED, locationPreferences: preferences }), true),
      ).toBe(true);
      p.elements.protectButton!.click();
      expect(p.pending[0]!.message).toMatchObject({ type: "connect", locationId: PARIS.id });
      const connected = state(3, {
        locations: [BERLIN],
        activeLocationId: BERLIN.id,
        selectedLocationId: BERLIN.id,
        locationPreferences: {
          ...preferences,
          recommendedLocationId: BERLIN.id,
          recentIds: [BERLIN.id],
        },
      });
      expect(p.subject.render(connected, true)).toBe(true);
      expect(p.subject.renderCommunicationFailure).not.toHaveBeenCalled();
      return p;
    };
    const p = start(true);
    await loseReply(p);
    expect(p.subject.snapshot).toMatchObject({
      protected: true,
      activeLocationId: BERLIN.id,
      selectedLocationId: BERLIN.id,
      locationPreferences: { automatic: true },
    });
    expect(displayedLocation(p.subject.snapshot)?.id).toBe(BERLIN.id);
    expect(p.subject.renderCommunicationFailure).not.toHaveBeenCalled();
    expect(p.asked()).toEqual(["connect"]);

    // Le même changement de cible ne confirme pas une demande manuelle pour Paris.
    const manual = start(false);
    await loseReply(manual);
    expect(manual.subject.renderCommunicationFailure).toHaveBeenCalledTimes(1);
    expect(manual.asked()).toEqual(["connect"]);
  }, 30000);

  it("conserve la connexion automatique confirmée si le serveur quitte le catalogue avant la perte de la réponse", async () => {
    const p = setup();
    const preferences = {
      ...EMPTY_SNAPSHOT.locationPreferences,
      automatic: true,
      recommendedLocationId: PARIS.id,
    };
    expect(
      p.subject.render(state(2, { ...DISCONNECTED, locationPreferences: preferences }), true),
    ).toBe(true);
    p.elements.protectButton!.click();
    expect(p.pending[0]!.message).toMatchObject({
      type: "connect",
      locationId: PARIS.id,
      automatic: true,
    });
    const connected = state(3, {
      locations: [BERLIN],
      activeLocation: PARIS,
      activeLocationId: PARIS.id,
      selectedLocationId: PARIS.id,
      locationPreferences: { ...preferences, recommendedLocationId: BERLIN.id },
    });
    expect(p.subject.render(connected, true)).toBe(true);
    expect(displayedLocation(p.subject.snapshot)?.id).toBe(PARIS.id);
    await loseReply(p);
    expect(p.subject.renderCommunicationFailure).not.toHaveBeenCalled();
    expect(displayedLocation(p.subject.snapshot)?.id).toBe(PARIS.id);
    expect(p.asked()).toEqual(["connect"]);
  });

  it("OK LO6 libérer une place dans les favoris restitue le refus de sélection jusqu’à la réussite du changement", async () => {
    const p = setup();
    await p.openDialog();
    const unavailableFavoriteIds = Array.from({ length: 99 }, (_, i) => `retired-${String(i)}`);
    const preferences = {
      ...EMPTY_SNAPSHOT.locationPreferences,
      favoriteIds: [PARIS.id],
      unavailableFavoriteIds,
    };
    p.published({ locationPreferences: preferences });
    p.subject.selectLocation(BERLIN.id);
    await p.answer("change_location", { ok: false, commandError: "proxy_unavailable" }, REFUSED);
    expect(p.shownFailure()).toBe(REFUSAL);
    p.subject.favoriteButton(BERLIN.id, "Berlin", false).click();
    await p.answer("set_location_favorite", {
      ok: false,
      commandError: "location_favorites_limit",
    });
    expect(p.shownFailure()).toBe("<error_location_favorites_limit>");
    p.subject.favoriteButton(PARIS.id, "Paris", true).click();
    expect(p.pending[0]!.message).toMatchObject({
      type: "set_location_favorite",
      locationId: PARIS.id,
      favorite: false,
    });
    await p.answer(
      "set_location_favorite",
      { ok: true },
      { locationPreferences: { ...preferences, favoriteIds: [] } },
    );
    expect(p.subject.snapshot).toMatchObject({
      error: "proxy_unavailable",
      activeLocationId: PARIS.id,
      locationPreferences: { favoriteIds: [] },
    });
    expect(p.dialog.open).toBe(true);
    expect(p.shownFailure()).toBe(REFUSAL);

    p.subject.selectLocation(BERLIN.id);
    await p.answer(
      "change_location",
      { ok: true },
      { ...CONNECTED, activeLocationId: BERLIN.id, selectedLocationId: BERLIN.id },
    );
    expect(p.dialog.open).toBe(false);
    await p.openDialog();
    expect(p.subject.snapshot.activeLocationId).toBe(BERLIN.id);
    expect(p.shownFailure()).toBeNull();
  }, 30000);
});

it("OK F2 the end of a refresh leaves in place the location which is being pressed", async () => {
  const { elements, answer, published, dialog, pending } = setup();
  elements.changeLocationButton!.click();
  const [country] = elements.locationList!.children;
  expect(country).toBeDefined();
  published({ locationsStatus: "loading" });
  expect(elements.locationLoadStatus!.textContent).toBe("<refreshingLocations>");
  // The answer comes between the press and the release of the pointer.
  await answer(
    "refresh_locations",
    { ok: false, commandError: "network_error" },
    {
      locationsStatus: "error",
    },
  );
  expect(elements.locationLoadStatus!.textContent).toBe("<locationsRefreshError>");
  expect(elements.locationList!.children[0]).toBe(country);
  // What the rows show still replaces them.
  published({ locationsStatus: "ready", locations: [BERLIN] });
  expect(elements.locationList!.children[0]).not.toBe(country);
  expect(dialog.open).toBe(true);
  expect(pending).toEqual([]);
});

it("keeps the locations focusable, and without effect, while a change is under way", async () => {
  const { elements, answer, published, asked, openDialog } = setup();
  await openDialog();
  elements.locationSearch!.value = "e";
  elements.locationSearch!.dispatch("input");
  const berlin = () =>
    elements
      .locationList!.children.flatMap(({ children }) => children)
      .find(({ dataset }) => dataset.focusKey === BERLIN.id)!;
  berlin().click();
  published({ status: "connecting" });
  expect(berlin().attrs["aria-disabled"]).toBe("true");
  expect(berlin().disabled).toBe(false);
  berlin().click();
  expect(asked().filter((type) => type === "change_location")).toHaveLength(1);
  await answer(
    "change_location",
    { ok: false, commandError: "server_full" },
    {
      status: "connected",
      error: "server_full",
    },
  );
  expect(berlin().attrs["aria-disabled"]).toBe("false");
});

it("says in the open dialog that a location change was given up", async () => {
  const { subject, answer, published, dialog, openDialog, shownFailure } = setup();
  await openDialog();
  subject.selectLocation(BERLIN.id);
  await answer("change_location", { ok: false, superseded: true });
  expect(dialog.open).toBe(true);
  expect(shownFailure()).toBe("<previousLocationKept>");
  published({ selectedLocationId: BERLIN.id, activeLocationId: BERLIN.id });
  expect(shownFailure()).toBeNull();
});

it("does not invite to add a favorite when the saved ones could not be read", async () => {
  const { elements, published, openDialog } = setup();
  await openDialog();
  const preferences = { ...EMPTY_SNAPSHOT.locationPreferences };
  for (const [filter, invitation] of [
    [elements.favoriteLocationsFilter!, "<noFavoriteLocations>"],
    [elements.recentLocationsFilter!, "<noRecentLocations>"],
  ] as const) {
    filter.click();
    published({ locationPreferences: { ...preferences, unavailable: true } });
    expect(elements.locationEmpty!.visible).toBe(true);
    expect(elements.locationEmpty!.textContent).toBe("<error_storage_unavailable>");
    published({ locationPreferences: preferences });
    expect(elements.locationEmpty!.textContent).toBe(invitation);
  }
});
