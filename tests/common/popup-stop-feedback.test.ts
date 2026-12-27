// SPDX-License-Identifier: MPL-2.0

import type { AppSnapshot } from "../../src/core/shared/state";
import {
  type FakeElement,
  openActionPopup,
  openAuditPopup,
  signedIn,
  signedOut,
  version,
} from "./popup-communication-fixture";

type Popup = ReturnType<typeof openAuditPopup>;

/** The time which a test lets pass, and what was already answered. */
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const answered = () => wait(0);

/** What the worker publishes when it starts the stop. */
const stopping = (revision: number, changes: Partial<AppSnapshot> = {}): AppSnapshot => ({
  ...signedIn(revision),
  status: "disconnecting",
  protected: false,
  activeLocationId: null,
  ...changes,
});

const stopped = (revision: number): AppSnapshot => ({
  ...signedIn(revision),
  status: "disconnected",
  protected: false,
  protectionRequested: false,
  activeLocationId: null,
});

/** The status card: its label, the line below it and whether its button can be used. */
const card = ({ elements }: Popup) => ({
  label: elements.statusLabel!.textContent,
  detail: elements.statusDetail!.textContent,
  button: elements.protectButton!.textContent,
  usable: !elements.protectButton!.disabled,
});

/** The recovery panel: its title, its help when it is shown and whether its button can be used. */
const panel = ({ elements }: Popup) => ({
  shown: elements.recoveryPanel!.visible,
  title: elements.recoveryStatus!.textContent,
  help: elements.recoveryHelp!.visible ? elements.recoveryHelp!.textContent : "",
  usable: !elements.recoveryDisconnectButton!.disabled,
});

const STOPPING = {
  label: "statusDisconnecting",
  detail: "browserOnlyDetail",
  button: "disconnect",
  usable: false,
};
const SLOW = { ...STOPPING, detail: "disconnectSlow" };

function open(state: AppSnapshot): Popup {
  const p = openAuditPopup();
  expect(p.subject.render(state, true)).toBe(true);
  return p;
}

/** Every text written in an element from now on, as a screen reader would read it. */
function heard(element: FakeElement): string[] {
  const texts: string[] = [];
  let text = element.textContent;
  Object.defineProperty(element, "textContent", {
    get: () => text,
    set: (next: string) => texts.push((text = next)),
  });
  return texts;
}

describe("the feedback of a disconnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("OK ECH1 the click shows the stop at once, without waiting for the extension", async () => {
    const p = open(signedIn(1));
    expect(card(p)).toMatchObject({ label: "statusProtected", usable: true });
    p.elements.protectButton!.click(1);
    expect(card(p)).toEqual(STOPPING);
    expect(p.elements.statusOrb!.className).toBe("status-orb reconnecting");
    expect(p.elements.changeLocationButton!.disabled).toBe(true);
    // The second click of a double-click finds it disabled.
    p.elements.protectButton!.click(2);
    expect(p.sent()).toEqual(["disconnect"]);
    // A state which the worker published before it read the command changes nothing.
    p.subject.render(signedIn(2), true);
    expect(card(p)).toEqual(STOPPING);
    p.subject.render(stopping(3), true);
    expect(card(p)).toEqual(STOPPING);
    p.pending[0]!.resolve({ ok: true, snapshot: stopped(4) });
    await answered();
    expect(card(p)).toMatchObject({ label: "statusDisconnected", detail: "browserOnlyDetail" });
  });

  it("OK ECH1 the button of the recovery panel shows it at once as well", async () => {
    const unverified = {
      status: "blocked",
      protected: false,
      trafficBlocked: true,
      blockingScope: "unverified",
    } as const;
    const p = open({ ...signedIn(1), ...unverified });
    expect(panel(p)).toEqual({
      shown: true,
      title: "securityBlockUnverified",
      help: "recoveryHelp",
      usable: true,
    });
    p.elements.recoveryDisconnectButton!.click();
    // Whether the browser is still blocked matters more than the stop: the title stays.
    const asked = {
      shown: true,
      title: "securityBlockUnverified",
      help: "statusDisconnecting",
      usable: false,
    };
    expect(panel(p)).toEqual(asked);
    p.subject.render(stopping(2, { trafficBlocked: true, blockingScope: "unverified" }), true);
    expect(panel(p)).toEqual(asked);
    await wait(4_000);
    expect(panel(p)).toEqual({ ...asked, help: "disconnectSlow" });
    p.pending[0]!.resolve({ ok: true, snapshot: stopped(3) });
    await answered();
    expect(panel(p).shown).toBe(false);
  });

  it("OK ECH1 a stop which the extension does not take up can be asked for again", async () => {
    const p = open(signedIn(1));
    p.elements.protectButton!.click();
    await wait(3_900);
    expect(card(p)).toEqual(STOPPING);
    await wait(100);
    expect(card(p)).toEqual({ ...SLOW, usable: true });

    // The second click joins the same stop: what is said of it does not start again.
    p.elements.protectButton!.click();
    expect(p.sent()).toEqual(["disconnect", "disconnect"]);
    expect(card(p)).toEqual({ ...SLOW, usable: true });
    // The first answer belongs to the older click, and shows nothing by itself.
    p.pending[0]!.resolve({ ok: false, superseded: true, snapshot: signedIn(2) });
    await answered();
    expect(card(p)).toEqual({ ...SLOW, usable: true });

    // Taken up at last, it leaves nothing more to ask for.
    p.subject.render(stopping(3), true);
    expect(card(p)).toEqual(SLOW);
    p.pending[1]!.resolve({ ok: true, snapshot: stopped(4) });
    await answered();
    expect(card(p)).toMatchObject({ label: "statusDisconnected", detail: "browserOnlyDetail" });

    // The next stop is measured from its own click.
    p.subject.render(signedIn(5), true);
    p.elements.protectButton!.click();
    await wait(3_900);
    expect(card(p)).toEqual(STOPPING);
  });

  it("the button which offers a stop never asks for a connection", async () => {
    const p = openActionPopup();
    // A connection can be asked for as well: a location is selected.
    Object.assign(p.subject, { displayedLocation: () => ({ id: "fr", countryCode: "FR" }) });
    expect(p.subject.render(signedIn(1), true)).toBe(true);
    p.elements.protectButton!.click();
    await wait(4_000);
    // The stop ended before its beginning was published, and its answer is still to come.
    p.subject.render(stopped(2), true);
    expect(card(p)).toEqual({ ...SLOW, usable: true });
    p.elements.protectButton!.click();
    expect(p.sent()).toEqual(["disconnect", "disconnect"]);
    p.pending[1]!.resolve({ ok: true, snapshot: stopped(3) });
    await answered();
    expect(card(p)).toMatchObject({ label: "statusDisconnected", button: "protectBrowser" });
  });

  it("OK ECH1 the slow message counts from the click, or from the opening of the popup", async () => {
    const p = open(signedIn(1));
    p.elements.protectButton!.click();
    await wait(2_000);
    p.subject.render(stopping(2), true);
    await wait(1_900);
    expect(card(p)).toEqual(STOPPING);
    await wait(100);
    // The extension is stopping: another click would add nothing.
    expect(card(p)).toEqual(SLOW);

    const reopened = open(stopping(3));
    await wait(3_900);
    reopened.subject.render(stopping(4), true);
    expect(reopened.elements.statusDetail!.textContent).toBe("browserOnlyDetail");
    await wait(100);
    expect(card(reopened)).toEqual(SLOW);
    reopened.subject.render(stopped(5), true);
    expect(card(reopened)).toMatchObject({
      label: "statusDisconnected",
      detail: "browserOnlyDetail",
    });
    await wait(60_000);
    expect(card(reopened).detail).toBe("browserOnlyDetail");
  });

  it("OK ECH1 a refusal, a lost reply or another worker ends what the popup shows by itself", async () => {
    const refused = open(signedIn(1));
    refused.elements.protectButton!.click();
    refused.pending[0]!.resolve({
      ok: false,
      commandError: "storage_unavailable",
      snapshot: signedIn(2),
    });
    await answered();
    expect(card(refused)).toMatchObject({ label: "statusProtected", usable: true });

    const lost = open(signedIn(1));
    lost.elements.protectButton!.click();
    lost.pending[0]!.reject(new Error("port closed"));
    await answered();
    expect(panel(lost)).toEqual({
      shown: true,
      title: "securityBlockUnverified",
      help: "recoveryHelp",
      usable: true,
    });
    // Asked again without a worker to answer, the stop shows all the same.
    lost.elements.recoveryDisconnectButton!.click();
    expect(panel(lost)).toMatchObject({ help: "statusDisconnecting", usable: false });
    await wait(4_000);
    expect(panel(lost)).toMatchObject({ help: "disconnectSlow", usable: true });

    const replaced = open(signedIn(1));
    replaced.elements.protectButton!.click();
    replaced.subject.render(
      { ...signedIn(1), snapshotVersion: { workerId: "worker-b", revision: 1 } },
      true,
    );
    expect(card(replaced)).toMatchObject({ label: "statusProtected", usable: true });
  });

  it("OK ECH1 each text of a stop is read out once", async () => {
    const p = open(signedIn(1));
    const { statusLabel, statusDetail, recoveryStatus, recoveryHelp } = p.elements;
    const label = heard(statusLabel!);
    const detail = heard(statusDetail!);
    p.elements.protectButton!.click();
    p.subject.render(signedIn(2), true);
    p.subject.render(stopping(3), true);
    await wait(4_000);
    p.subject.render(stopping(4), true);
    await wait(10_000);
    expect({ label, detail }).toEqual({
      label: ["statusDisconnecting"],
      detail: ["disconnectSlow"],
    });

    // Without an account, the title of the panel is what announces the stop.
    p.subject.render(signedOut(5), true);
    const blocked = { status: "blocked", protectionRequested: true, trafficBlocked: true } as const;
    p.subject.render({ ...signedOut(6), ...blocked, blockingScope: "all" }, true);
    const title = heard(recoveryStatus!);
    const help = heard(recoveryHelp!);
    p.elements.recoveryDisconnectButton!.click();
    p.subject.render(
      {
        ...signedOut(7),
        ...blocked,
        blockingScope: "all",
        status: "disconnecting",
        snapshotVersion: version(7),
      },
      true,
    );
    expect(panel(p)).toMatchObject({ title: "statusDisconnecting", help: "", usable: false });
    await wait(4_000);
    expect(panel(p).help).toBe("disconnectSlow");
    expect({ title, help: help.filter(Boolean) }).toEqual({
      title: ["statusDisconnecting"],
      help: ["disconnectSlow"],
    });
  });
});
