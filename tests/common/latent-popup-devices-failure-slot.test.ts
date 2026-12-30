// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  popupDeletionFunctions,
  popupDom,
  popupRequestFunctions,
  popupEventFunctions,
} from "./popup-dom";
import ts from "typescript";
import { ApiClient, ApiError, NetworkError } from "../../src/core/api/client";
import type { Device } from "../../src/core/api/types";
import { ALARM_REFRESH } from "../../src/core/shared/config";
import type { CommandResult, ExtensionRequest } from "../../src/core/shared/messages";
import { EMPTY_SNAPSHOT, type AppSnapshot } from "../../src/core/shared/state";
import { Translator, type Catalog } from "../../src/core/shared/translator";
import {
  deviceAccessibleName,
  deviceDisplayNames,
} from "../../src/ui/popup/device-accessible-name";
import { deviceDisplayName, deviceKindMessageKey } from "../../src/ui/popup/device-display";
import { PopupSnapshotOrder, popupSnapshot } from "../../src/ui/popup/snapshot";
import { PROFILE, authenticatedState, createHarness } from "./helpers";

interface Subject {
  snapshot: AppSnapshot;
  document: { activeElement: FakeElement | null; body: FakeElement };
  bindEvents(): void;
  render(value: unknown, confirmed?: boolean): boolean;
  renderDevices(next: AppSnapshot): void;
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

/** The few DOM members the popup uses on its own elements and device rows. */
class FakeElement {
  private text = "";
  /** How many times the text was written. */
  writes = 0;
  disabled = false;
  open = false;
  isConnected = true;

  get textContent(): string {
    return this.text;
  }

  set textContent(value: string) {
    this.writes += 1;
    this.text = value;
  }

  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  focus = vi.fn();
  private readonly classes = new Set<string>();
  private readonly listeners = new Map<string, (() => void)[]>();
  readonly classList = {
    toggle: (name: string, force: boolean) => {
      if (force) this.classes.add(name);
      else this.classes.delete(name);
    },
  };

  get visible(): boolean {
    return !this.classes.has("hidden");
  }

  setAttribute(): void {}

  append(...children: FakeElement[]): void {
    this.children.push(...children);
  }

  contains(node: FakeElement | null): boolean {
    return this === node || this.children.some((child) => child.contains(node));
  }

  closest(): null {
    return null;
  }

  querySelectorAll(): FakeElement[] {
    return this.children.flatMap((row) => row.children.filter((child) => child.dataset.focusKey));
  }

  replaceChildren(...children: FakeElement[]): void {
    for (const button of this.querySelectorAll()) button.isConnected = false;
    this.children = children;
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
    for (const listener of this.listeners.get("close") ?? []) listener();
  }

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** A disabled control ignores activation, as in a browser. */
  click(): void {
    if (!this.disabled) for (const listener of this.listeners.get("click") ?? []) listener();
  }
}

const source = readFileSync(new URL("../../src/ui/popup/popup.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("popup.ts", source, ts.ScriptTarget.Latest, true);
function compilePopupFunctions(names: string[]): string {
  const declarations = ast.statements
    .filter(ts.isFunctionDeclaration)
    .filter((node) => names.includes(node.name?.text ?? ""))
    .map((node) => node.getText(ast));
  if (declarations.length !== names.length) throw new Error("missing_popup_function");
  return ts.transpileModule(declarations.join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

const executable = compilePopupFunctions([
  ...popupEventFunctions,
  "locationFilters",
  "refreshDevices",
  ...popupDeletionFunctions,
  "deviceFailure",
  "renderDevices",
  "abandonedNotice",
  "deviceElement",
  "displayDeviceName",
  "isolatedText",
  "errorMessage",
  ...popupRequestFunctions,
  "replaceListChildren",
]);

it("defers serialization of devices until their dialog opens", () => {
  const { subject, elements } = setup(false);
  const devices = subject.snapshot.devices;
  const serialized = vi.fn(() => [...devices]);
  Object.defineProperty(devices, "toJSON", { value: serialized });
  subject.renderDevices(subject.snapshot);
  expect(serialized).not.toHaveBeenCalled();
  elements.devicesDialog!.showModal();
  subject.renderDevices(subject.snapshot);
  expect(serialized).toHaveBeenCalledTimes(1);
  expect(elements.deviceList!.children).toHaveLength(devices.length);
});

const CURRENT: Device = {
  deviceId: "current-device",
  name: "Firefox",
  kind: "browser_extension",
  profiles: [],
  createdAt: "2026-10-28T00:00:00Z",
};
const LAPTOP: Device = { ...CURRENT, deviceId: "laptop", name: "Travel laptop" };
const PHONE: Device = { ...CURRENT, deviceId: "phone", name: "Phone", kind: "vpn" };
// A failed account request is published as an error, without touching the protection.
const FAILED: Partial<AppSnapshot> = { status: "disconnected", error: "network_error" };
const FAILURE = "<error_network_error>";

function state(revision: number, patch: Partial<AppSnapshot>): AppSnapshot {
  return {
    ...structuredClone(EMPTY_SNAPSHOT),
    profile: PROFILE,
    status: "connected",
    protected: true,
    protectionRequested: true,
    activeLocationId: "fr",
    selectedLocationId: "fr",
    devices: [CURRENT, LAPTOP, PHONE],
    deviceLimit: 5,
    currentDeviceId: CURRENT.deviceId,
    effectiveLanguage: "fr",
    languagePreference: "fr",
    ...patch,
    snapshotVersion: { workerId: "worker-a", revision },
  };
}

/** The devices dialog of the popup, open unless told otherwise, against a scripted worker. */
function setup(open = true) {
  const pending: (ReturnType<typeof deferred<unknown>> & { message: ExtensionRequest })[] = [];
  const sent: ExtensionRequest[] = [];
  const created: Record<string, FakeElement> = {};
  const elements = new Proxy(created, {
    get: (target, name) => (target[String(name)] ??= new FakeElement()),
  });
  const initial = state(1, {});
  const order = new PopupSnapshotOrder();
  order.accept(initial);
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
    currentBrowserName: "Firefox",
    devicesFailure: null,
    deviceRefusals: new Map<string, unknown>(),
    locationPreferenceFailure: null,
    locationsRefreshFailed: false,
    locationSelectionPending: false,
    renderedDevices: "",
    deviceDeletions: new Set<string>(),
    expandedLocationCountries: new Set<string>(),
    expandedLocationCities: new Set<string>(),
    dateFormat: new Intl.DateTimeFormat("fr", { dateStyle: "medium" }),
    snapshotOrder: order,
    popupSnapshot,
    EMPTY_SNAPSHOT,
    deviceAccessibleName,
    deviceDisplayNames,
    deviceDisplayName,
    deviceKindMessageKey,
    elements,
    document: {
      activeElement: null,
      body: new FakeElement(),
      createElement: () => new FakeElement(),
    },
    HTMLElement: FakeElement,
    HTMLButtonElement: FakeElement,
    systemDarkTheme: new FakeElement(),
    message: (key: string) => `<${key}>`,
    extensionApi: {
      runtime: {
        sendMessage: vi.fn((message: ExtensionRequest) => {
          const response = { ...deferred<unknown>(), message };
          pending.push(response);
          sent.push(message);
          return response.promise;
        }),
      },
    },
    // The user accepts the in-document confirmation.
    confirmAction: async () => true,
    resetVerificationFeedback: vi.fn(),
    renderExclusionPreview: vi.fn(),
    renderTheme: vi.fn(),
    openDevices: vi.fn(),
    renderCommunicationFailure: vi.fn(),
    // Only the devices dialog is rendered.
    renderCurrent: (next: AppSnapshot) => subject.renderDevices(next),
  };
  // Execute the production functions, with only messaging and other views replaced.
  runInNewContext(executable, Object.assign(context, popupDom));
  const subject = context as unknown as Subject;
  subject.bindEvents();
  elements.devicesDialog!.open = open;
  subject.renderDevices(subject.snapshot);
  // Lets confirmations and fire-and-forget handlers finish their promise chains.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const deleteButton = (device: Device) => {
    const button = elements
      .deviceList!.children.flatMap((row) => row.children)
      .find(({ dataset }) => dataset.focusKey === device.deviceId);
    if (!button) throw new Error("missing_device_row");
    return button;
  };
  const takePending = (request: ExtensionRequest) => {
    const index = pending.findIndex(
      ({ message }) => JSON.stringify(message) === JSON.stringify(request),
    );
    if (index < 0) throw new Error("missing_popup_request");
    return pending.splice(index, 1)[0]!;
  };
  return {
    subject,
    elements,
    sent,
    deleteButton,
    async pressDelete(device: Device) {
      deleteButton(device).click();
      await settle();
    },
    async loseReply(request: ExtensionRequest) {
      takePending(request).reject(new Error("command_undelivered"));
      await settle();
    },
    async answer(request: ExtensionRequest, result: CommandResult, patch: Partial<AppSnapshot>) {
      const current = subject.snapshot;
      const revision = (current.snapshotVersion?.revision ?? 0) + 1;
      takePending(request).resolve({
        ...result,
        snapshot: state(revision, { ...current, ...patch }),
      });
      await settle();
    },
    shownFailure: () =>
      elements.devicesError!.visible ? elements.devicesError!.textContent : null,
  };
}

const remove = (device: Device): ExtensionRequest => ({
  type: "delete_device",
  deviceId: device.deviceId,
});
const refused: CommandResult = { ok: false, commandError: "network_error" };
const limited: CommandResult = { ok: false, commandError: "rate_limited" };
const LIMITED: Partial<AppSnapshot> = { status: "error", error: "rate_limited" };
const LIMIT = "<error_rate_limited>";

describe("the rows of the device list", () => {
  it("are not built while the dialog is closed, and are when it is open", () => {
    const { subject, elements } = setup(false);
    expect(elements.deviceList!.children).toEqual([]);
    // What the main view shows of the devices does not wait for the dialog.
    expect(elements.deviceCount!.textContent).toBe("<deviceCount>");

    subject.render(state(2, { devices: [CURRENT, LAPTOP] }));
    expect(elements.deviceList!.children).toEqual([]);

    elements.devicesDialog!.open = true;
    subject.renderDevices(subject.snapshot);
    expect(elements.deviceList!.children).toHaveLength(2);
  });
});

describe("the failure of a device deletion in the devices dialog", () => {
  it.each([
    ["complete", false, 5, null],
    ["incomplete", true, 5, "<extensionCommunicationError>"],
    ["unknown quota", false, null, "<extensionCommunicationError>"],
  ] as const)(
    "infers the outcome of a lost deletion reply from a confirmed device list (%s)",
    async (_case, deviceListIncomplete, deviceLimit, expectedFailure) => {
      const { subject, pressDelete, sent, loseReply, shownFailure } = setup();
      await pressDelete(LAPTOP);
      expect(sent).toEqual([remove(LAPTOP)]);
      const next = state(2, { devices: [CURRENT, PHONE], deviceListIncomplete, deviceLimit });
      expect(subject.render(next, true)).toBe(true);
      expect(subject.snapshot).toMatchObject({ deviceListIncomplete, deviceLimit });
      await loseReply(remove(LAPTOP));
      expect(shownFailure()).toBe(expectedFailure);
    },
  );

  it("scripts the worker as the controller answers overlapping device commands", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    h.api.devices = { limit: 5, devices: [CURRENT, LAPTOP, PHONE] };
    h.identity.deviceId = CURRENT.deviceId;
    await h.controller.initialize();
    expect(await h.controller.refreshDevices()).toEqual({ ok: true });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const held = {
      laptop: deferred<undefined>(),
      phone: deferred<undefined>(),
      list: deferred<undefined>(),
    };
    const deleteDevice = h.api.deleteDevice.bind(h.api);
    vi.spyOn(h.api, "deleteDevice").mockImplementation(async (token, deviceId) => {
      if (deviceId === LAPTOP.deviceId) {
        await held.laptop.promise;
        throw new NetworkError("network");
      }
      await held.phone.promise;
      await deleteDevice(token, deviceId);
    });
    const getDevices = h.api.getDevices.bind(h.api);
    vi.spyOn(h.api, "getDevices").mockImplementation(async () => {
      await held.list.promise;
      return getDevices();
    });

    // A list refresh started during a deletion that then fails.
    const laptop = h.controller.deleteDevice(LAPTOP.deviceId);
    await settle();
    const refresh = h.controller.refreshDevices();
    held.laptop.resolve(undefined);
    expect(await laptop).toEqual(refused);
    expect(h.controller.getSnapshot()).toMatchObject(FAILED);
    held.list.resolve(undefined);
    expect(await refresh).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      error: null,
      devices: [CURRENT, LAPTOP, PHONE],
    });

    // Another deletion started during a deletion that then fails.
    const failing = h.controller.deleteDevice(LAPTOP.deviceId);
    await settle();
    const other = h.controller.deleteDevice(PHONE.deviceId);
    expect(await failing).toEqual(refused);
    expect(h.controller.getSnapshot()).toMatchObject(FAILED);
    held.phone.resolve(undefined);
    expect(await other).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({ error: null, devices: [CURRENT, LAPTOP] });
  });

  it("is shown when the command failed after its device left the list", async () => {
    const { subject, pressDelete, answer, shownFailure } = setup();
    await pressDelete(LAPTOP);
    // The deletion itself went through; what followed it failed.
    await answer(remove(LAPTOP), refused, { ...FAILED, devices: [CURRENT, PHONE] });
    expect(subject.snapshot.devices).not.toContainEqual(LAPTOP);
    expect(shownFailure()).toBe(FAILURE);
  });

  it("is shown when nothing else was started meanwhile", async () => {
    const { subject, sent, pressDelete, answer, shownFailure } = setup();
    await pressDelete(LAPTOP);
    expect(sent).toEqual([remove(LAPTOP)]);
    await answer(remove(LAPTOP), refused, FAILED);
    expect(subject.snapshot.devices).toContainEqual(LAPTOP);
    expect(shownFailure()).toBe(FAILURE);
  });

  it("is still shown when the deletion of another device is refused for another reason", async () => {
    const { subject, pressDelete, answer, shownFailure } = setup();
    await pressDelete(LAPTOP);
    await answer(remove(LAPTOP), refused, FAILED);
    await pressDelete(PHONE);
    // The first refusal stands while the second deletion is on its way.
    expect(shownFailure()).toBe(FAILURE);
    await answer(remove(PHONE), limited, LIMITED);
    expect(subject.snapshot.devices).toEqual([CURRENT, LAPTOP, PHONE]);

    // Both devices are still listed, and both refusals are reported.
    expect(shownFailure()).toBe(`${FAILURE}\n${LIMIT}`);

    // Omission from an incomplete list cannot establish that the phone is gone.
    const remaining = { ...LIMITED, devices: [CURRENT, LAPTOP] };
    expect(subject.render(state(48, { ...remaining, deviceListIncomplete: true }))).toBe(true);
    expect(shownFailure()).toBe(`${FAILURE}\n${LIMIT}`);
    expect(subject.render(state(49, { ...remaining, deviceLimit: null }))).toBe(true);
    expect(shownFailure()).toBe(`${FAILURE}\n${LIMIT}`);

    // The phone is removed from elsewhere: its refusal leaves, the other one stays.
    subject.render(state(50, { ...LIMITED, devices: [CURRENT, LAPTOP] }));
    expect(shownFailure()).toBe(FAILURE);
  });

  it.each(["refusal", "success"])("survives overlapping deletions, %s first", async (first) => {
    const { subject, pressDelete, answer, shownFailure, sent } = setup();
    await pressDelete(LAPTOP);
    await pressDelete(PHONE);
    expect(sent).toEqual([remove(LAPTOP), remove(PHONE)]);
    const refuse = () => answer(remove(LAPTOP), refused, FAILED);
    const succeed = () =>
      answer(remove(PHONE), { ok: true }, { devices: [CURRENT, LAPTOP], error: null });
    if (first === "refusal") {
      await refuse();
      expect(shownFailure()).toBe(FAILURE);
      await succeed();
    } else {
      await succeed();
      await refuse();
    }
    expect(subject.snapshot.devices).toEqual([CURRENT, LAPTOP]);
    expect(shownFailure()).toBe(FAILURE);
  });

  it("is said once when two deletions are refused for the same reason", async () => {
    const { pressDelete, answer, shownFailure } = setup();
    await pressDelete(LAPTOP);
    await answer(remove(LAPTOP), refused, FAILED);
    await pressDelete(PHONE);
    await answer(remove(PHONE), refused, FAILED);
    expect(shownFailure()).toBe(FAILURE);
  });

  it("leaves when the same deletion is asked again, and then succeeds", async () => {
    const { pressDelete, answer, shownFailure } = setup();
    await pressDelete(LAPTOP);
    await answer(remove(LAPTOP), refused, FAILED);
    await pressDelete(PHONE);
    await answer(remove(PHONE), limited, LIMITED);

    await pressDelete(LAPTOP);
    // Asked again, the first deletion no longer reports its previous refusal.
    expect(shownFailure()).toBe(LIMIT);
    await answer(remove(LAPTOP), { ok: true }, { error: null, devices: [CURRENT, PHONE] });
    // Its success says nothing of the phone, which is still refused.
    expect(shownFailure()).toBe(LIMIT);
  });

  it("is not hidden by a list refresh which fails for another reason", async () => {
    const { elements, answer, pressDelete, shownFailure } = setup();
    await pressDelete(LAPTOP);
    await answer(remove(LAPTOP), refused, FAILED);
    elements.refreshDevicesButton!.click();
    await answer({ type: "refresh_devices" }, limited, LIMITED);
    expect(shownFailure()).toBe(`${LIMIT}\n${FAILURE}`);

    // The next refresh succeeds: only what it reported itself leaves.
    elements.refreshDevicesButton!.click();
    await answer({ type: "refresh_devices" }, { ok: true }, { error: null });
    expect(shownFailure()).toBe(FAILURE);
  });

  it("is written once: an alert written again is read again", async () => {
    const { subject, elements, pressDelete, answer } = setup();
    await pressDelete(LAPTOP);
    await answer(remove(LAPTOP), refused, FAILED);
    const written = elements.devicesError!.writes;
    subject.renderDevices(subject.snapshot);
    subject.renderDevices(subject.snapshot);
    expect(elements.devicesError!.writes).toBe(written);
  });

  it.each(["the deletion first", "the refresh first"] as const)(
    "is still shown after a list refresh started before its reply: %s",
    async (order) => {
      const { subject, elements, sent, pressDelete, answer, shownFailure } = setup();
      await pressDelete(LAPTOP);
      // Refresh stays available while the deletion is pending.
      expect(elements.refreshDevicesButton!.disabled).toBe(false);
      elements.refreshDevicesButton!.click();
      expect(sent).toEqual([remove(LAPTOP), { type: "refresh_devices" }]);
      if (order === "the deletion first") {
        await answer(remove(LAPTOP), refused, FAILED);
        // A successful list refresh also clears the published account error.
        await answer({ type: "refresh_devices" }, { ok: true }, { error: null });
      } else {
        await answer({ type: "refresh_devices" }, { ok: true }, {});
        await answer(remove(LAPTOP), refused, FAILED);
      }
      // The device the user asked to delete is still listed.
      expect(subject.snapshot.devices).toContainEqual(LAPTOP);
      expect(shownFailure()).toBe(FAILURE);
    },
  );
});

it.each(["fr", "fa", "bn"] as const)("formats both device count and quota in %s", (locale) => {
  const { subject, elements } = setup();
  Object.assign(subject, {
    locale,
    message: (key: string, args?: string[]) =>
      key === "deviceCount" && args ? args.join("/") : key,
  });
  subject.renderDevices(subject.snapshot);
  const number = new Intl.NumberFormat(locale);
  expect(elements.deviceCount!.textContent).toBe(`${number.format(3)}/${number.format(5)}`);
});

function visible(snapshot: AppSnapshot) {
  const fixture = setup();
  Object.assign(fixture.subject, {
    message: (key: string, args?: string[]) =>
      key === "deviceCount" && args ? args.join("/") : `<${key}>`,
  });
  const next = state(2, { ...snapshot, effectiveLanguage: "fr" });
  expect(fixture.subject.render(next)).toBe(true);
  return fixture;
}

it.each(["liste", "suppression"])(
  "OK AP6 - la réponse de %s reste utilisable malgré le renouvellement automatique",
  async (command) => {
    const h = createHarness({ persisted: authenticatedState() });
    h.identity.deviceId = CURRENT.deviceId;
    h.api.devices = { limit: 2, devices: [CURRENT, LAPTOP] };
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const previous = h.proxy.active!.id;
    const reading = command === "liste";
    if (!reading) expect(await h.controller.refreshDevices()).toEqual({ ok: true });
    const patch = (): AppSnapshot => ({ ...h.controller.getSnapshot(), effectiveLanguage: "fr" });
    const fixture = visible(patch());
    const entered = deferred<undefined>();
    const release = deferred<undefined>();
    if (reading) {
      fixture.elements.refreshDevicesButton!.click();
      vi.spyOn(h.api, "getDevices").mockImplementationOnce(async () => {
        entered.resolve(undefined);
        await release.promise;
        return structuredClone(h.api.devices);
      });
    } else {
      await fixture.pressDelete(LAPTOP);
      vi.spyOn(h.api, "deleteDevice").mockImplementationOnce(async () => {
        entered.resolve(undefined);
        await release.promise;
        throw new ApiError("rate_limited", 429, 60);
      });
    }
    const request: ExtensionRequest = reading ? { type: "refresh_devices" } : remove(LAPTOP);
    expect(fixture.sent).toEqual([request]);
    const pending = reading
      ? h.controller.refreshDevices()
      : h.controller.deleteDevice(LAPTOP.deviceId);
    await entered.promise;
    await h.controller.handleAlarm(ALARM_REFRESH);
    expect(h.proxy.active!.id).not.toBe(previous);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      error: null,
      currentDeviceId: CURRENT.deviceId,
    });
    release.resolve(undefined);
    const result = await pending;
    await fixture.answer(request, result, patch());
    expect(h.api.devices.devices).toHaveLength(2);
    if (reading) {
      // Si le dialogue lui-même relance la lecture, répondre à cette demande.
      if (fixture.sent.length > 1) {
        expect(fixture.sent[1]).toEqual(request);
        const fresh = await h.controller.refreshDevices();
        await fixture.answer(request, fresh, patch());
      }
      expect(fixture.elements.deviceCount!.textContent).toBe("2/2");
      expect(fixture.shownFailure()).toBeNull();
      expect(fixture.elements.deviceList!.children).toHaveLength(2);
      expect(fixture.deleteButton(LAPTOP).disabled).toBe(false);
    } else {
      expect(fixture.shownFailure()).toBe(LIMIT);
      expect(fixture.deleteButton(LAPTOP).disabled).toBe(false);
      expect(h.api.deleteDevice).toHaveBeenCalledOnce();
    }
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: true,
      currentDeviceId: CURRENT.deviceId,
    });
  },
);

it("OK AP2 - une ligne sans date ne fait pas annoncer un quota vide", async () => {
  const h = createHarness({ persisted: authenticatedState() });
  h.api.enrollError = new ApiError("device_limit", 409);
  expect(await h.controller.connect("frankfurt-01")).toEqual({
    ok: false,
    commandError: "device_limit",
  });
  const transport = vi.fn(async () =>
    Response.json({
      limit: 1,
      devices: [
        {
          device_id: "remote",
          name: "Laptop",
          kind: "browser_extension",
          profiles: [],
          created_at: null,
        },
      ],
    }),
  );
  const client = new ApiClient(transport, "https://api.example.invalid");
  vi.spyOn(h.api, "getDevices").mockImplementation(() => client.getDevices("test"));
  const patch = (): AppSnapshot => ({ ...h.controller.getSnapshot(), effectiveLanguage: "fr" });
  // L'interface peut afficher une ligne exploitable ou signaler une information incomplète.
  for (let attempt = 0; attempt < 2; attempt++) {
    const fixture = visible(patch());
    fixture.elements.refreshDevicesButton!.click();
    const refresh = await h.controller.refreshDevices();
    expect(refresh).toEqual({ ok: true });
    await fixture.answer({ type: "refresh_devices" }, refresh, patch());
    expect(transport).toHaveBeenCalledTimes(attempt + 1);
    expect(h.controller.getSnapshot().error).toBe("device_limit");
    expect(h.api.enrollCalls).toBe(1);
    const deviceCount = fixture.elements.deviceCount!;
    const deviceList = fixture.elements.deviceList!;
    expect(deviceCount.textContent).not.toBe("0/1");
    expect(deviceList.children.some((row) => row.textContent === "<noDevices>")).toBe(false);
    expect(deviceCount.textContent).not.toBe("<deviceQuotaLoading>");
    const hasInformation =
      deviceCount.textContent !== "" ||
      Boolean(fixture.shownFailure()) ||
      deviceList.children.length > 0;
    expect(hasInformation).toBe(true);
  }
});

function textOf(element: FakeElement): string[] {
  return [element.textContent, ...element.children.flatMap(textOf)];
}

it("OK AC5 Une lecture identique garde le bouton à l’origine de la confirmation et une vraie modification reste visible", async () => {
  const { subject, elements, deleteButton, answer, sent } = setup();
  const list = elements.deviceList!;
  const initial = textOf(list);
  const replace = vi.spyOn(list, "replaceChildren");
  runInNewContext(compilePopupFunctions(["confirmAction"]), subject);
  const dialog = elements.confirmationDialog!;
  const cancel = elements.confirmationCancelButton!;
  const document = subject.document;
  let origin: FakeElement | null = null;
  dialog.showModal = () => {
    dialog.open = true;
    origin = document.activeElement;
  };
  cancel.focus.mockImplementation(() => {
    document.activeElement = cancel;
  });

  elements.refreshDevicesButton!.click();
  expect(sent).toEqual([{ type: "refresh_devices" }]);
  expect(textOf(list)).toEqual(initial);
  const button = deleteButton(LAPTOP);
  document.activeElement = button;
  expect(button.disabled).toBe(false);
  button.click();
  expect(origin).toBe(button);
  expect(dialog.open).toBe(true);
  expect(document.activeElement).toBe(cancel);

  await answer({ type: "refresh_devices" }, { ok: true }, {});
  expect(dialog.open).toBe(true);
  expect(document.activeElement).toBe(cancel);
  expect(textOf(list)).toEqual(initial);
  expect(deleteButton(LAPTOP)).toBe(button);
  expect(list.contains(button)).toBe(true);
  expect(replace).not.toHaveBeenCalled();

  // Témoin positif pour rejeter une liste simplement figée pendant toute confirmation.
  expect(subject.render(state(3, { devices: [CURRENT, LAPTOP] }), true)).toBe(true);
  expect(list.children).toHaveLength(2);
  expect(textOf(list)).not.toContain(PHONE.name);
  expect(textOf(list)).toContain(LAPTOP.name);
  expect(sent).toEqual([{ type: "refresh_devices" }]);

  // The removed button can no longer receive focus when the confirmation closes.
  expect(button.isConnected).toBe(false);
  const replacement = deleteButton(LAPTOP);
  document.activeElement = document.body;
  dialog.close();
  await Promise.resolve();
  expect(replacement.focus).toHaveBeenCalledOnce();
  expect(sent).toEqual([{ type: "refresh_devices" }]);
});

function currentMarkers(row: FakeElement) {
  const title = row.children[0]!.children[0]!;
  return title.children.filter((child) => child.textContent === "<currentDevice>");
}

it("OK AP3 - la réinscription remplace le navigateur supprimé sans attendre une actualisation", async () => {
  const h = createHarness({ persisted: authenticatedState() });
  h.identity.deviceId = CURRENT.deviceId;
  h.api.devices = { limit: 1, devices: [CURRENT] };
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  expect(await h.controller.refreshDevices()).toEqual({ ok: true });
  expect(visible(h.controller.getSnapshot()).elements.deviceCount!.textContent).toBe("1/1");
  h.api.devices.devices = [];
  const list = vi.spyOn(h.api, "getDevices");
  vi.spyOn(h.api, "createProxySession").mockRejectedValueOnce(new ApiError("not_found", 404));
  const enroll = h.api.enrollBrowserDevice.bind(h.api);
  vi.spyOn(h.api, "enrollBrowserDevice").mockImplementation(async (...args) => {
    const next = await enroll(...args);
    h.api.devices.devices.push({ ...next, profiles: [] });
    return next;
  });
  await h.controller.handleAlarm(ALARM_REFRESH);
  expect(list).toHaveBeenCalled();
  expect(await list.mock.results[0]!.value).toEqual({ limit: 1, devices: [] });
  expect(h.api.devices.devices.map((d) => d.deviceId)).toEqual([h.identity.deviceId]);
  const snapshot = h.controller.getSnapshot();
  expect(snapshot).toMatchObject({
    protected: true,
    currentDeviceId: h.identity.deviceId,
    error: null,
    deviceLimit: 1,
  });
  expect(h.identity.deviceId).toBeTruthy();
  expect(h.identity.deviceId).not.toBe(CURRENT.deviceId);
  const { elements, deleteButton } = visible(snapshot);
  // Vérifier le transfert du rôle courant et les actions proposées avant toute relecture manuelle.
  expect(elements.deviceCount!.textContent).toBe("1/1");
  expect(snapshot.devices.map((d) => d.deviceId)).toEqual([h.identity.deviceId]);
  expect(elements.deviceList!.children).toHaveLength(1);
  expect(deleteButton(h.api.devices.devices[0]!).disabled).toBe(false);
  expect(currentMarkers(elements.deviceList!.children[0]!)).toHaveLength(1);
  expect(h.api.deletedDevices).toEqual([]);
  expect(await h.controller.refreshDevices()).toEqual({ ok: true });
  expect(visible(h.controller.getSnapshot()).elements.deviceCount!.textContent).toBe("1/1");
  expect(h.controller.getSnapshot().devices).toEqual(h.api.devices.devices);
});

it("OK AP4 - le navigateur réinscrit garde son repère après deux suppressions simultanées", async () => {
  const h = createHarness({ persisted: authenticatedState() });
  h.api.devices = { limit: 2, devices: [LAPTOP, PHONE] };
  h.api.enrollError = new ApiError("device_limit", 409);
  expect(await h.controller.connect("frankfurt-01")).toEqual({
    ok: false,
    commandError: "device_limit",
  });
  expect(await h.controller.refreshDevices()).toEqual({ ok: true });
  h.api.enrollError = null;
  const enroll = h.api.enrollBrowserDevice.bind(h.api);
  vi.spyOn(h.api, "enrollBrowserDevice").mockImplementation(async (...args) => {
    const next = await enroll(...args);
    h.api.devices.devices.push({ ...next, profiles: [] });
    return next;
  });
  const first = deferred<undefined>();
  const second = deferred<undefined>();
  const both = deferred<undefined>();
  const connect = deferred<undefined>();
  const enrolling = deferred<undefined>();
  const remove = h.api.deleteDevice.bind(h.api);
  vi.spyOn(h.api, "deleteDevice").mockImplementation(async (token, id) => {
    if (id === PHONE.deviceId) both.resolve(undefined);
    await (id === LAPTOP.deviceId ? first : second).promise;
    return remove(token, id);
  });
  const create = h.api.createProxySession.bind(h.api);
  vi.spyOn(h.api, "createProxySession").mockImplementation(async (...args) => {
    enrolling.resolve(undefined);
    await connect.promise;
    return create(...args);
  });
  const laptopDeletion = h.controller.deleteDevice(LAPTOP.deviceId);
  const phoneDeletion = h.controller.deleteDevice(PHONE.deviceId);
  await both.promise;
  first.resolve(undefined);
  await enrolling.promise;
  const id = h.identity.deviceId;
  expect(id).toBeTruthy();
  expect(h.controller.getSnapshot().currentDeviceId).toBe(id);
  second.resolve(undefined);
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.controller.getSnapshot().devices.map((d) => d.deviceId)).toEqual([id]);
  connect.resolve(undefined);
  expect(await laptopDeletion).toEqual({ ok: true });
  await phoneDeletion;
  expect(h.api.deletedDevices).toEqual([LAPTOP.deviceId, PHONE.deviceId]);
  expect(h.api.createProxySession).toHaveBeenCalledOnce();
  expect(h.identity.deviceId).toBe(id);
  const snapshot = h.controller.getSnapshot();
  expect(snapshot).toMatchObject({ protected: true, error: null, devices: h.api.devices.devices });
  expect(snapshot.devices.map((d) => d.deviceId)).toEqual([id]);
  const { elements } = visible(snapshot);
  expect(elements.deviceCount!.textContent).toBe("1/2");
  // Dès que la connexion a abouti, l'unique ligne doit déjà identifier le navigateur courant.
  expect(currentMarkers(elements.deviceList!.children[0]!)).toHaveLength(1);
  expect(snapshot.currentDeviceId).toBe(id);
  expect(await h.controller.refreshDevices()).toEqual({ ok: true });
  const corrected = h.controller.getSnapshot();
  expect(corrected.currentDeviceId).toBe(id);
  expect(currentMarkers(visible(corrected).elements.deviceList!.children[0]!)).toHaveLength(1);
});

it.each([
  ["en", 1, /\b1\s*\/\s*1\s+devices\b/iu],
  ["fr", 1, /\b1\s*\/\s*1\s+appareils\b/iu],
  ["ru", 5, /\b1\s*\/\s*5\s+устройства(?:$|[^\p{L}])/iu],
] as const)(
  "OK TR4 Le compteur en %s conserve les deux nombres et emploie une forme adaptée au plafond de %i",
  async (locale, limit, incorrect) => {
    const translator = new Translator(
      async (lang) =>
        JSON.parse(readFileSync(`assets/_locales/${lang}/messages.json`, "utf8")) as Catalog,
    );
    const { subject, elements } = setup();
    Object.assign(subject, {
      locale,
      loadedLocale: locale,
      message: await translator.forLanguage(locale),
    });
    const renderQuota = (revision: number, devices: Device[], deviceLimit: number) => {
      expect(
        subject.render(
          state(revision, {
            languagePreference: locale,
            effectiveLanguage: locale,
            devices,
            deviceLimit,
          }),
          true,
        ),
      ).toBe(true);
      expect(elements.devicesDialog!.open).toBe(true);
      const text = elements.deviceCount!.textContent;
      expect(text).toMatch(/\p{L}/u);
      expect(text).not.toMatch(/\$[1-9]/);
      expect(text.match(/[0-9]+/g)).toEqual([String(devices.length), String(deviceLimit)]);
      return text;
    };
    const full = renderQuota(2, [CURRENT], limit);
    renderQuota(3, [], limit);
    renderQuota(4, [CURRENT, LAPTOP], 12);
    // Accepter notamment un intitulé placé avant la fraction. L’accord final reste à relire.
    expect(full, "Le plafond ne doit pas imposer la forme fautive du catalogue 1.1.7").not.toMatch(
      incorrect,
    );
  },
);

describe("a deletion confirmed while the connection is being renewed", () => {
  const RENEWING: Partial<AppSnapshot> = { status: "refreshing" };

  it("OK F4 the deletion of another device is sent during a renewal, and that of this one is not", async () => {
    const { subject, deleteButton, pressDelete, sent, answer, shownFailure } = setup();
    // The renewal starts while the question is on screen.
    const confirmed = deferred<boolean>();
    Object.assign(subject, { confirmAction: () => confirmed.promise });
    deleteButton(LAPTOP).click();
    subject.render(state(2, RENEWING), true);
    confirmed.resolve(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([remove(LAPTOP)]);
    await answer(remove(LAPTOP), { ok: true }, { devices: [CURRENT, PHONE] });
    expect(shownFailure()).toBeNull();

    // It can also be asked for during the renewal.
    Object.assign(subject, { confirmAction: async () => true });
    subject.render(state(4, { ...RENEWING, devices: [CURRENT, PHONE] }), true);
    expect(deleteButton(PHONE).disabled).toBe(false);
    expect(deleteButton(CURRENT).disabled).toBe(true);
    await pressDelete(CURRENT);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["this browser is being renewed", CURRENT, RENEWING],
    ["the connection is changing", LAPTOP, { status: "connecting" }],
    ["its device has another name", LAPTOP, { devices: [CURRENT, { ...LAPTOP, name: "New" }] }],
  ] as const)("is refused with a message when %s", async (_case, device, patch) => {
    const { subject, deleteButton, sent, shownFailure } = setup();
    const confirmed = deferred<boolean>();
    Object.assign(subject, { confirmAction: () => confirmed.promise });
    deleteButton(device).click();
    subject.render(state(2, patch as Partial<AppSnapshot>), true);
    confirmed.resolve(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([]);
    expect(shownFailure()).toBe("<commandInterrupted>");
    subject.render(state(3, { devices: [CURRENT, LAPTOP] }), true);
    expect(shownFailure()).toBe("<commandInterrupted>");
    // Asking again answers it.
    Object.assign(subject, { confirmAction: async () => true });
    deleteButton(device).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([remove(device)]);
    expect(shownFailure()).toBeNull();
  });

  it("is not commented on when the device has already left the list", async () => {
    const { subject, deleteButton, sent, shownFailure } = setup();
    const confirmed = deferred<boolean>();
    Object.assign(subject, { confirmAction: () => confirmed.promise });
    deleteButton(LAPTOP).click();
    subject.render(state(2, { devices: [CURRENT, PHONE] }), true);
    confirmed.resolve(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([]);
    expect(shownFailure()).toBeNull();
  });
});
