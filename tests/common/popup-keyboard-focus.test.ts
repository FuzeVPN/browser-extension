// SPDX-License-Identifier: MPL-2.0

import { runInNewContext } from "node:vm";
import { EMPTY_SITE_EXCLUSIONS } from "../../src/core/shared/site-exclusions";
import type { AppSnapshot } from "../../src/core/shared/state";
import { offerFocus, replaceFocus, setDisabled } from "../../src/ui/popup/dom";
import {
  type FakeElement,
  openAuditPopup,
  popupFunctions,
  settle,
  signedIn,
} from "./popup-communication-fixture";

// What contains each control, in the markup of the popup.
const CONTAINERS: Record<string, string[]> = {
  retryButton: ["recoveryPanel"],
  recoveryDisconnectButton: ["recoveryPanel"],
  recoveryStatus: ["recoveryPanel"],
  protectButton: ["statusCard", "mainView"],
  statusLabel: ["statusCard", "mainView"],
  retryUncertainConnectionButton: ["errorBanner", "mainView"],
  resendButton: ["verificationPanel", "mainView"],
  changeLocationButton: ["mainView"],
  loginButton: ["loginView"],
  retryExclusionsButton: ["exclusionsError"],
  exclusionInput: [],
  closeExclusionsButton: [],
};
const focusFunctions = popupFunctions(["keepFocus", "standingControl"]);

/** The popup with a keyboard focus, which leaves what is hidden or disabled as in a browser. */
function openPage() {
  const p = openAuditPopup();
  const body = {};
  const page = p.page as unknown as { activeElement: unknown; body: unknown };
  Object.assign(page, { activeElement: body, body });
  const names = new Map<unknown, string>();
  const shown = (name: string) =>
    [name, ...CONTAINERS[name]!].every((id) => p.elements[id]!.visible);
  for (const name of Object.keys(CONTAINERS)) {
    const element = p.elements[name]!;
    names.set(element, name);
    Object.assign(element, {
      ownerDocument: page,
      getClientRects: () => (shown(name) ? [{}] : []),
      blur: () => {
        if (page.activeElement === element) page.activeElement = body;
      },
      focus: vi.fn(() => {
        if (shown(name) && !element.disabled) page.activeElement = element;
      }),
    });
  }
  runInNewContext(
    focusFunctions,
    Object.assign(p.subject, {
      replaceFocus,
      offerFocus,
      // The other stand-ins have no focus.
      setDisabled(control: FakeElement, disabled: boolean) {
        if (!names.has(control)) control.disabled = disabled;
        else setDisabled(control as unknown as Parameters<typeof setDisabled>[0], disabled);
        if (disabled && page.activeElement === control) page.activeElement = body;
      },
    }),
  );
  let revision = 0;
  const state = (patch: Partial<AppSnapshot>) => ({ ...signedIn(++revision), ...patch });
  return {
    ...p,
    render(patch: Partial<AppSnapshot>) {
      expect(p.subject.render(state(patch), true)).toBe(true);
    },
    press(name: string) {
      p.elements[name]!.focus();
      expect(page.activeElement).toBe(p.elements[name]);
      p.elements[name]!.click();
    },
    async answer(patch: Partial<AppSnapshot>) {
      p.pending.at(-1)!.resolve({ ok: true, snapshot: state(patch) });
      await settle();
    },
    focused: () => names.get(page.activeElement) ?? "page",
    leave: () => (page.activeElement = {}),
    pressRow() {
      const row = { blur: () => (page.activeElement = body) };
      Object.assign(p.elements.locationDialog!, { contains: (node: unknown) => node === row });
      page.activeElement = row;
    },
  };
}

const BLOCKED: Partial<AppSnapshot> = {
  status: "blocked",
  error: "network_error",
  protected: false,
  trafficBlocked: true,
  blockingScope: "all",
};
const CONNECTING: Partial<AppSnapshot> = { status: "connecting", protected: false };
const DISCONNECTED: Partial<AppSnapshot> = {
  status: "disconnected",
  protected: false,
  protectionRequested: false,
};

describe("the keyboard focus of a control which leaves with the state it belongs to", () => {
  it("OK IFA1 it goes to what takes the place of the control, never to the page", async () => {
    // Retry, then success: the main button would disconnect at the next key.
    const retry = openPage();
    retry.render(BLOCKED);
    retry.press("retryButton");
    retry.render(CONNECTING);
    expect.soft(retry.focused()).toBe("statusLabel");
    await retry.answer({});
    expect.soft(retry.focused()).toBe("statusLabel");

    // Retry, then the same failure.
    const failure = openPage();
    failure.render(BLOCKED);
    failure.press("retryButton");
    failure.render(CONNECTING);
    await failure.answer(BLOCKED);
    expect.soft(failure.focused()).toBe("retryButton");

    // Protect, then blocked.
    const protect = openPage();
    protect.render(DISCONNECTED);
    Object.assign(protect.subject, { displayedLocation: () => null });
    protect.elements.protectButton!.disabled = false;
    protect.elements.protectButton!.focus();
    protect.render(CONNECTING);
    expect.soft(protect.focused()).toBe("protectButton");
    protect.render(BLOCKED);
    expect.soft(protect.focused()).toBe("retryButton");

    // Disconnect from the recovery panel.
    const disconnect = openPage();
    disconnect.render(BLOCKED);
    disconnect.press("recoveryDisconnectButton");
    disconnect.render({ status: "disconnecting", protected: false, trafficBlocked: true });
    expect.soft(disconnect.focused()).toBe("statusLabel");
    await disconnect.answer(DISCONNECTED);
    expect.soft(disconnect.focused()).toBe("statusLabel");

    // Retry of an unconfirmed renewal, from the banner.
    const uncertain = openPage();
    uncertain.render({ error: "proxy_creation_uncertain" });
    uncertain.press("retryUncertainConnectionButton");
    uncertain.render({ status: "refreshing" });
    expect.soft(uncertain.focused()).toBe("statusLabel");
    await uncertain.answer({});
    expect.soft(uncertain.focused()).toBe("statusLabel");

    // Retry of a change of the exclusions.
    const exclusions = openPage();
    const policy = structuredClone(EMPTY_SITE_EXCLUSIONS);
    const interrupted = { ...policy, saved: { ...policy.saved, revision: 1 }, error: true };
    exclusions.render({ siteExclusions: interrupted });
    exclusions.press("retryExclusionsButton");
    await exclusions.answer({ siteExclusions: interrupted });
    await exclusions.answer({ siteExclusions: policy });
    expect.soft(exclusions.elements.exclusionsError!.visible).toBe(false);
    expect.soft(exclusions.focused()).toBe("exclusionInput");
  });

  it("goes to the status when the dialog of the locations closes during a change", () => {
    const p = openPage();
    p.render({ status: "connecting" });
    expect(p.elements.changeLocationButton!.disabled).toBe(true);
    // The browser could not give it back to the disabled button, and the row which was
    // pressed keeps it until the next frame.
    p.pressRow();
    p.elements.locationDialog!.dispatch("close");
    expect(p.focused()).toBe("statusLabel");

    const idle = openPage();
    idle.render({});
    idle.elements.locationDialog!.dispatch("close");
    expect(idle.focused()).toBe("page");
  });

  it("waits on the message of the panel while its button cannot be used", () => {
    const p = openPage();
    p.render(DISCONNECTED);
    p.elements.protectButton!.disabled = false;
    p.elements.protectButton!.focus();
    p.render({ ...BLOCKED, selectedLocationId: null });
    expect(p.elements.retryButton!.disabled).toBe(true);
    expect(p.focused()).toBe("recoveryStatus");
  });

  it("is not taken from what the user has moved to", async () => {
    const p = openPage();
    p.render(BLOCKED);
    p.press("retryButton");
    p.leave();
    p.render(CONNECTING);
    expect(p.focused()).toBe("page");
    expect(p.elements.statusLabel!.focus).not.toHaveBeenCalled();
    await p.answer({});
    expect(p.elements.statusLabel!.focus).not.toHaveBeenCalled();
  });
});
