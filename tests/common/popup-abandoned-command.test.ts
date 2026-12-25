// SPDX-License-Identifier: MPL-2.0

import type { WebAuthService } from "../../src/core/auth/web-auth";
import {
  requiresAccountContext,
  type CommandResult,
  type ExtensionRequest,
} from "../../src/core/shared/messages";
import type { AppSnapshot } from "../../src/core/shared/state";
import { ACTIVE_SUBSCRIPTION, LOCATIONS, authenticatedState, createHarness } from "./helpers";
import { deferred, openActionPopup, settle, signedIn } from "./popup-communication-fixture";

type Popup = ReturnType<typeof openActionPopup>;

const SUPERSEDED: CommandResult = { ok: false, superseded: true };
const PHONE = {
  deviceId: "phone",
  name: "Phone",
  kind: "vpn" as const,
  profiles: [],
  createdAt: "2026-10-28T00:00:00Z",
};
const [PARIS, BERLIN] = [
  { ...LOCATIONS[0]!, id: "fr" },
  { ...LOCATIONS[0]!, id: "de" },
];

/** What a worker publishes for an account which is not connected. */
function view(worker: string, revision: number, patch: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    ...signedIn(revision),
    status: "disconnected",
    protected: false,
    protectionRequested: false,
    activeLocationId: null,
    accountContext: `${worker}:1`,
    devices: [PHONE],
    deviceLimit: 5,
    locations: [PARIS, BERLIN],
    subscription: ACTIVE_SUBSCRIPTION,
    ...patch,
    snapshotVersion: { workerId: worker, revision },
  };
}

const banner = (p: Popup) =>
  p.elements.errorBanner!.visible ? p.elements.errorMessage!.textContent : "";
const loginBanner = (p: Popup) =>
  p.elements.loginErrorBanner!.visible ? p.elements.loginErrorMessage!.textContent : "";

const COMMANDS: Partial<Record<ExtensionRequest["type"], (p: Popup) => void>> = {
  resend_verification: (p) => p.elements.resendButton!.click(),
  select_location: (p) => p.commands.selectLocation("de"),
  delete_device: (p) =>
    void p.commands.deleteDevice("phone", "key", p.elements.refreshDevicesButton!),
  update_security_preferences: (p) => {
    p.elements.killSwitchEnabled!.checked = false;
    p.elements.killSwitchEnabled!.dispatch("change");
  },
  logout: (p) => p.elements.logoutButton!.click(),
  connect: (p) => p.elements.protectButton!.click(),
};

async function send(p: Popup, type: ExtensionRequest["type"]) {
  COMMANDS[type]!(p);
  await settle();
  const request = p.pending.filter(({ message }) => message.type === type).at(-1);
  if (!request) throw new Error(`not sent: ${type}`);
  return request;
}

const NEEDS_VIEW = (Object.keys(COMMANDS) as ExtensionRequest["type"][]).filter((type) =>
  requiresAccountContext(type),
);

/**
 * The worker asked has stopped: the one which starts refuses its view. The command is then
 * sent once more, and the worker which answers it has been replaced in its turn.
 */
async function refuse(
  p: Popup,
  type: ExtensionRequest["type"],
  patch: Partial<AppSnapshot> = {},
): Promise<void> {
  const sent = () => p.pending.filter(({ message }) => message.type === type);
  sent()
    .at(-1)!
    .resolve({ ...SUPERSEDED, snapshot: view("worker-b", 1, patch) });
  await settle();
  if (requiresAccountContext(type)) {
    expect(sent().at(-1)!.message).toMatchObject({ accountContext: "worker-b:1" });
    sent()
      .at(-1)!
      .resolve({ ...SUPERSEDED, snapshot: view("worker-c", 1, patch) });
    await settle();
  }
}

function openOn(state: AppSnapshot) {
  const p = openActionPopup();
  Object.assign(p.subject, { displayedLocation: () => PARIS });
  expect(p.subject.render(state, true)).toBe(true);
  return p;
}

describe("a command which the worker gave up", () => {
  it("OK V5 a command refused by a replacement worker is announced in the main banner", async () => {
    for (const type of Object.keys(COMMANDS) as ExtensionRequest["type"][]) {
      const p = openOn(view("worker-a", 1));
      await send(p, type);
      await refuse(p, type);
      const expected = type === "select_location" ? "previousLocationKept" : "error_not_found";
      expect.soft([type, banner(p)]).toEqual([type, expected]);
      // It outlives the state which follows, and a further one of the same account.
      const last = requiresAccountContext(type) ? "worker-c" : "worker-b";
      p.subject.render(view(last, 2), true);
      expect.soft([type, banner(p)]).toEqual([type, expected]);
    }
  });

  it.each(NEEDS_VIEW)(
    "sends %s once more to the worker which refused the view of the stopped one",
    async (type) => {
      for (const publishedFirst of [false, true]) {
        const p = openOn(view("worker-a", 1));
        const request = await send(p, type);
        if (publishedFirst) p.subject.render(view("worker-b", 1), true);
        request.resolve({ ...SUPERSEDED, snapshot: view("worker-b", 2) });
        await settle();
        const sent = p.pending.filter(({ message }) => message.type === type);
        expect(sent.map(({ message }) => message)).toEqual([
          { ...request.message, accountContext: "worker-a:1" },
          { ...request.message, accountContext: "worker-b:1" },
        ]);
        expect(banner(p)).toBe("");
        sent[1]!.resolve({ ok: true, snapshot: view("worker-b", 3) });
        await settle();
        expect(p.pending.filter(({ message }) => message.type === type)).toHaveLength(2);
        expect(banner(p)).toBe("");
      }
    },
  );

  it.each(NEEDS_VIEW)("does not send %s again when it is not safe or no use", async (type) => {
    const profile = { ...signedIn(1).profile!, userId: "other" };
    const cases: [string, (p: Popup, request: Popup["pending"][number]) => void][] = [
      [
        "the account has changed",
        (_p, request) =>
          request.resolve({ ...SUPERSEDED, snapshot: view("worker-b", 1, { profile }) }),
      ],
      [
        "the worker asked may have started it",
        (_p, request) => request.resolve({ ...SUPERSEDED, snapshot: view("worker-a", 2) }),
      ],
      [
        "nothing tells what became of it",
        (p, request) => {
          p.subject.render(view("worker-b", 1), true);
          request.reject(new Error("worker stopped"));
        },
      ],
      [
        "it was refused for a cause",
        (_p, request) =>
          request.resolve({
            ok: false,
            commandError: "network_error",
            snapshot: view("worker-b", 1),
          }),
      ],
    ];
    for (const [cause, answer] of cases) {
      const p = openOn(view("worker-a", 1));
      answer(p, await send(p, type));
      await settle();
      expect
        .soft([cause, p.pending.filter(({ message }) => message.type === type).length])
        .toEqual([cause, 1]);
    }
  });

  it("does not send a command again after a newer one of the connection", async () => {
    const p = openOn(view("worker-a", 1));
    const request = await send(p, "select_location");
    p.subject.render(view("worker-b", 1, { protectionRequested: true, protected: true }), true);
    p.elements.protectButton!.click();
    expect(p.pending.at(-1)!.message.type).toBe("disconnect");
    request.resolve({ ...SUPERSEDED, snapshot: view("worker-b", 2) });
    await settle();
    expect(p.pending.filter(({ message }) => message.type === "select_location")).toHaveLength(1);
    expect(banner(p)).toBe("previousLocationKept");
  });

  it("does not move a protection which was ended elsewhere", async () => {
    const standing = {
      status: "connected",
      protected: true,
      protectionRequested: true,
      activeLocationId: "fr",
      selectedLocationId: "fr",
    } as const;
    for (const [patch, expected] of [
      [standing, 2],
      [{ selectedLocationId: "fr" }, 1],
    ] as const) {
      const p = openOn(view("worker-a", 1, standing));
      p.commands.selectLocation("de");
      const request = p.pending.at(-1)!;
      expect(request.message.type).toBe("change_location");
      request.resolve({ ...SUPERSEDED, snapshot: view("worker-b", 1, patch) });
      await settle();
      const sent = p.pending.filter(({ message }) => message.type === "change_location");
      expect(sent).toHaveLength(expected);
      expect(banner(p)).toBe(expected === 1 ? "previousLocationKept" : "");
    }
  });

  it("shows how the command sent again ended", async () => {
    const answerAgain = async (type: ExtensionRequest["type"], result: CommandResult) => {
      const p = openOn(view("worker-a", 1));
      (await send(p, type)).resolve({ ...SUPERSEDED, snapshot: view("worker-b", 1) });
      await settle();
      const again = p.pending.filter(({ message }) => message.type === type)[1]!;
      again.resolve({ ...result, snapshot: view("worker-b", 2) });
      await settle();
      return p;
    };
    const refused = { ok: false, commandError: "network_error" } as const;
    expect((await answerAgain("resend_verification", { ok: true })).subject).toMatchObject({
      verificationPending: false,
      verificationSent: true,
    });
    expect((await answerAgain("resend_verification", refused)).subject).toMatchObject({
      verificationPending: false,
      verificationFailure: { code: "network_error" },
    });
    expect((await answerAgain("select_location", refused)).subject).toMatchObject({
      locationSelectionPending: false,
      locationPreferenceFailure: "network_error",
    });
    const deletion = (await answerAgain("delete_device", refused)).subject as unknown as {
      deviceDeletions: Set<string>;
      deviceRefusals: Map<string, unknown>;
    };
    expect(deletion.deviceDeletions.size).toBe(0);
    expect([...deletion.deviceRefusals.keys()]).toEqual(["phone"]);
  });

  it.each(Object.keys(COMMANDS) as ExtensionRequest["type"][])(
    "announces %s when the state of the new worker arrives before the refusal, or instead of it",
    async (type) => {
      for (const lost of [false, true]) {
        const p = openOn(view("worker-a", 1));
        const request = await send(p, type);
        p.subject.render(view("worker-b", 1), true);
        expect(banner(p)).toBe("");
        if (lost) request.reject(new Error("worker stopped"));
        else await refuse(p, type);
        await settle();
        expect(banner(p)).not.toBe("");
        expect(p.subject.communicationFailed).toBe(false);
      }
    },
  );

  it("keeps an error of the state beside the announcement", async () => {
    const error = { error: "email_verification_required" } as const;
    const p = openOn(view("worker-a", 1, error));
    await send(p, "resend_verification");
    const stateError = banner(p);
    await refuse(p, "resend_verification", error);
    expect(banner(p).split("\n")).toEqual([stateError, "error_not_found"]);
  });

  it("says nothing to another account, nor once the state shows what was asked for", async () => {
    for (const [type, next] of [
      ["connect", view("worker-b", 2, { protectionRequested: true, protected: true })],
      ["select_location", view("worker-b", 2, { selectedLocationId: "de" })],
      ["delete_device", view("worker-b", 2, { devices: [] })],
      [
        "update_security_preferences",
        view("worker-b", 2, {
          securityPreferences: { killSwitchEnabled: false, webRtcProtectionEnabled: false },
        }),
      ],
      ["logout", view("worker-b", 2, { profile: null })],
      [
        "resend_verification",
        view("worker-b", 2, { profile: { ...signedIn(1).profile!, userId: "other" } }),
      ],
    ] as const) {
      const p = openOn(view("worker-a", 1));
      p.elements.webRtcProtectionEnabled!.checked = false;
      await send(p, type);
      await refuse(p, type);
      expect.soft([type, banner(p)]).not.toEqual([type, ""]);
      const { workerId } = p.subject.snapshot!.snapshotVersion!;
      p.subject.render(
        { ...next, accountContext: `${workerId}:1`, snapshotVersion: { workerId, revision: 2 } },
        true,
      );
      expect.soft([type, banner(p), loginBanner(p)]).toEqual([type, "", ""]);
    }
  });

  it("waits for the end of a connection under way before it says anything", async () => {
    const p = openOn(view("worker-a", 1));
    const request = await send(p, "update_security_preferences");
    request.resolve({ ...SUPERSEDED, snapshot: view("worker-a", 2, { status: "connecting" }) });
    await settle();
    expect(banner(p)).toBe("");
    p.subject.render(view("worker-a", 3), true);
    expect(banner(p)).toBe("commandInterrupted");
  });

  it("does not take the defaults of an unread storage for the settings asked for", async () => {
    const p = openOn(
      view("worker-a", 1, {
        securityPreferences: { killSwitchEnabled: false, webRtcProtectionEnabled: true },
      }),
    );
    p.elements.killSwitchEnabled!.checked = true;
    p.elements.killSwitchEnabled!.dispatch("change");
    p.pending.at(-1)!.resolve({
      ...SUPERSEDED,
      snapshot: view("worker-b", 1, { securityPreferencesUnread: true }),
    });
    await settle();
    expect(banner(p)).toBe("error_not_found");
    p.subject.render(view("worker-b", 2), true);
    expect(banner(p)).toBe("");
  });

  it("is forgotten when the user sends another command", async () => {
    const p = openOn(view("worker-a", 1));
    await send(p, "resend_verification");
    await refuse(p, "resend_verification");
    expect(banner(p)).toBe("error_not_found");
    await send(p, "connect");
    expect(banner(p)).toBe("");
  });
});

/** The popup on the real controller, which answers each command it is sent. */
function serve(h: ReturnType<typeof createHarness>) {
  const p = openActionPopup();
  let revision = 0;
  const state = () => ({
    ...h.controller.getSnapshot(),
    snapshotVersion: { workerId: "worker-a", revision: ++revision },
  });
  const perform = async (command: ExtensionRequest): Promise<CommandResult> => {
    if (command.type === "connect") return h.controller.connect(command.locationId);
    if (command.type === "change_location") return h.controller.changeLocation(command.locationId);
    if (command.type === "disconnect") return h.controller.disconnect();
    if (command.type === "web_login") return h.controller.webLogin(command.disconnectFirst);
    if (command.type === "update_security_preferences")
      return h.controller.updateSecurityPreferences(
        command.killSwitchEnabled,
        command.webRtcProtectionEnabled,
      );
    throw new Error(`unexpected: ${command.type}`);
  };
  p.subject.extensionApi.runtime.sendMessage = async (command) => {
    const result = await perform(command);
    return { ...result, snapshot: state() };
  };
  Object.assign(p.subject, { displayedLocation: () => h.controller.getSnapshot().locations[0] });
  p.subject.render(state(), true);
  return {
    ...p,
    publish: () => p.subject.render(state(), true),
    setWebRtc(enabled: boolean) {
      p.elements.webRtcProtectionEnabled!.checked = enabled;
      p.elements.webRtcProtectionEnabled!.dispatch("change");
    },
  };
}

/** A protected account whose change of location waits for the answer of the service. */
async function changingLocation(send?: (h: ReturnType<typeof createHarness>) => void) {
  const h = createHarness({ persisted: authenticatedState() });
  await h.controller.initialize();
  await h.controller.refreshAccount();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  const wait = deferred<undefined>();
  h.api.createWait = wait.promise;
  const created = h.api.proofs.length;
  const start = async () => {
    if (send) send(h);
    else void h.controller.changeLocation("frankfurt-02");
    await vi.waitFor(() => expect(h.api.proofs.length).toBeGreaterThan(created));
    h.api.createWait = null;
    expect(h.controller.getSnapshot()).toMatchObject({ status: "connecting", protected: true });
  };
  return { h, start, answer: () => wait.resolve(undefined) };
}

describe("a change of the settings or a disconnection during another action", () => {
  it("OK A2 the popup says that a security setting ended the sign-in under way", async () => {
    const authorize = vi.fn<WebAuthService["authorize"]>(
      (signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("Web authentication cancelled", "AbortError")),
          );
        }),
    );
    const h = createHarness({ webAuth: { authorize } });
    await h.controller.initialize();
    void h.controller.webLogin(false);
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
    // The sign-in window closed the popup which had asked for it: this is another one.
    const p = serve(h);
    expect(h.controller.getSnapshot().webLoginPending).toBe(true);
    expect(loginBanner(p)).toBe("");
    p.setWebRtc(false);
    await vi.waitFor(() => expect(h.controller.getSnapshot().webLoginPending).toBe(false));
    await settle();
    p.publish();
    expect(h.controller.getSnapshot().profile).toBeNull();
    expect(loginBanner(p)).toBe("error_web_login_cancelled");
    expect(p.elements.settingsError!.textContent).toBe("error_web_login_cancelled");
  });

  it("OK A2 the popup says that a security setting left the location unchanged", async () => {
    for (const reopened of [false, true]) {
      let p: ReturnType<typeof serve> | undefined;
      const change = await changingLocation(
        reopened
          ? undefined
          : (h) => {
              p = serve(h);
              (p.commands as { selectLocation(id: string): void }).selectLocation("frankfurt-02");
            },
      );
      await change.start();
      p ??= serve(change.h);
      p.publish();
      p.setWebRtc(false);
      await settle();
      change.answer();
      await vi.waitFor(() => expect(change.h.controller.getSnapshot().status).toBe("connected"));
      await settle();
      p.publish();
      expect(change.h.controller.getSnapshot()).toMatchObject({
        protected: true,
        selectedLocationId: "frankfurt-01",
        securityPreferences: { webRtcProtectionEnabled: false },
      });
      expect.soft([reopened, banner(p)]).toEqual([reopened, "previousLocationKept"]);
      expect.soft(p.elements.settingsError!.textContent).toBe("previousLocationKept");
    }
  });

  it.each([
    ["shows the location which a disconnection kept, without a message", true],
    ["says that a disconnection could not keep the location asked for", false],
  ] as const)("OK IP3 the popup %s", async (_what, kept) => {
    for (const reopened of [false, true]) {
      let p: ReturnType<typeof serve> | undefined;
      const change = await changingLocation(
        reopened
          ? undefined
          : (h) => {
              p = serve(h);
              (p.commands as { selectLocation(id: string): void }).selectLocation("frankfurt-02");
            },
      );
      await change.start();
      p ??= serve(change.h);
      p.publish();
      if (!kept) {
        const { storage } = change.h;
        const write = storage.writePersisted.bind(storage);
        vi.spyOn(storage, "writePersisted").mockImplementation(async (state) => {
          if (state.selectedLocationId === "frankfurt-02") throw new Error("storage");
          await write(state);
        });
      }
      p.elements.protectButton!.click();
      change.answer();
      await vi.waitFor(() => expect(change.h.controller.getSnapshot().status).toBe("disconnected"));
      await settle();
      p.publish();
      expect(change.h.controller.getSnapshot()).toMatchObject({
        protectionRequested: false,
        error: null,
        selectedLocationId: kept ? "frankfurt-02" : "frankfurt-01",
      });
      expect.soft([reopened, banner(p)]).toEqual([reopened, kept ? "" : "previousLocationKept"]);
    }
  });

  it("does not comment on a first connection given up by the disconnection itself", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    await h.controller.refreshAccount();
    const wait = deferred<undefined>();
    h.api.createWait = wait.promise;
    const p = serve(h);
    p.elements.protectButton!.click();
    await vi.waitFor(() => expect(h.api.proofs).toHaveLength(1));
    p.publish();
    p.elements.protectButton!.click();
    wait.resolve(undefined);
    await vi.waitFor(() => expect(h.controller.getSnapshot().status).toBe("disconnected"));
    await settle();
    p.publish();
    expect(banner(p)).toBe("");
  });

  it("says nothing when the change of location had time to end", async () => {
    const change = await changingLocation();
    await change.start();
    const p = serve(change.h);
    change.answer();
    await vi.waitFor(() =>
      expect(change.h.controller.getSnapshot().selectedLocationId).toBe("frankfurt-02"),
    );
    // The popup still shows the change when the button is pressed.
    p.elements.protectButton!.click();
    await vi.waitFor(() => expect(change.h.controller.getSnapshot().status).toBe("disconnected"));
    await settle();
    expect(banner(p)).toBe("");
  });
});
