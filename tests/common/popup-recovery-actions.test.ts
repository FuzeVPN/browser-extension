// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { ApiError, ProxyCreationUncertainError } from "../../src/core/api/client";
import type { CommandResult, ExtensionRequest } from "../../src/core/shared/messages";
import { SafetyError } from "../../src/core/background/network-safety";
import { ProxyControlError } from "../../src/core/background/proxy-controller";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { ALARM_RECONNECT } from "../../src/core/shared/config";
import type { AppSnapshot } from "../../src/core/shared/state";
import type { Catalog } from "../../src/core/shared/translator";
import {
  emptySiteExclusionRecord,
  type SiteExclusionStorage,
} from "../../src/core/storage/site-exclusion-storage";
import { authenticatedState, createHarness, NOW, proxySession } from "./helpers";
import {
  openAuditPopup,
  settle,
  signedIn,
  signedOut,
  version,
} from "./popup-communication-fixture";

type Harness = ReturnType<typeof createHarness>;

const EXCLUDED = [{ domain: "example.com", includeSubdomains: true }];

/** A storage of the exclusions which can refuse its writes after the first one. */
function exclusionStorage() {
  let record = emptySiteExclusionRecord();
  const policy = { refuseAfterFirst: false, unreadable: false, writes: 0 };
  const storage: SiteExclusionStorage = {
    read: async () => {
      if (policy.unreadable) throw new Error("storage");
      return structuredClone(record);
    },
    write: async (value) => {
      if (policy.refuseAfterFirst && ++policy.writes > 1) throw new Error("storage");
      record = structuredClone(value);
    },
  };
  return { storage, policy };
}

/** The popup on the real controller. Every state it publishes is rendered, in order. */
async function openOn(h: Harness) {
  const p = openAuditPopup();
  let revision = 0;
  const sent: ExtensionRequest["type"][] = [];
  const version = () => ({ workerId: "worker-a", revision: ++revision });
  const perform = async (command: ExtensionRequest): Promise<CommandResult> => {
    sent.push(command.type);
    if (command.type === "connect") return h.controller.connect(command.locationId);
    if (command.type === "disconnect") return h.controller.disconnect();
    if (command.type === "retry_connection") return h.controller.retryConnection();
    if (command.type === "get_snapshot") await h.controller.ready({ retryProfile: true });
    else if (command.type === "retry_site_exclusions")
      await h.controller.retrySiteExclusions(command.expectedUserId);
    else throw new Error(`unexpected: ${command.type}`);
    return { ok: true };
  };
  p.subject.extensionApi.runtime.sendMessage = async (command) => {
    const result = await perform(command).catch((): CommandResult => ({ ok: false }));
    return { ...result, snapshot: { ...h.controller.getSnapshot(), snapshotVersion: version() } };
  };
  const render = (state: AppSnapshot) => {
    expect(p.subject.render({ ...state, snapshotVersion: version() }, true)).toBe(true);
    return {
      recovery: p.elements.recoveryPanel!.visible,
      status: p.elements.statusLabel!.textContent,
      orb: p.elements.statusOrb!.className,
    };
  };
  render(h.controller.getSnapshot());
  await settle();
  return { ...p, sent, render };
}

async function connected(storage?: SiteExclusionStorage) {
  const h = createHarness({
    persisted: authenticatedState(),
    ...(storage ? { siteExclusionStorage: storage } : {}),
  });
  await h.controller.initialize();
  await h.controller.refreshAccount();
  expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
  return h;
}

describe("a transition which the user asked for", () => {
  it("OK F1 a disconnection and a change of the exclusions are not shown as failures", async () => {
    const h = await connected(exclusionStorage().storage);
    const p = await openOn(h);

    let from = h.snapshots.length;
    await h.controller.updateSiteExclusions(0, true, EXCLUDED);
    const change = h.snapshots.slice(from).map(p.render);
    expect(change).toContainEqual({
      recovery: false,
      status: "applyingChange",
      orb: "status-orb reconnecting",
    });
    expect(change.filter(({ recovery }) => recovery)).toEqual([]);
    expect(change.map(({ status }) => status)).not.toContain("statusDisconnected");

    from = h.snapshots.length;
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    const stop = h.snapshots.slice(from).map(p.render);
    expect(stop[0]).toMatchObject({ recovery: false, status: "statusDisconnecting" });
    expect(stop.at(-1)).toMatchObject({ recovery: false, status: "statusDisconnected" });
    expect(stop.filter(({ recovery }) => recovery)).toEqual([]);
  });

  describe.each(["server_full", "proxy_creation_uncertain"] as const)(
    "beside the %s of an earlier change of location",
    (error) => {
      /** What the popup shows of each state published by an operation of this connection. */
      async function during(operation: (h: Harness) => Promise<unknown>) {
        const h = await connected(exclusionStorage().storage);
        h.api.createError =
          error === "server_full" ? new ApiError(error, 409) : new ProxyCreationUncertainError();
        expect(await h.controller.changeLocation("frankfurt-02")).toMatchObject({ ok: false });
        expect(h.controller.getSnapshot()).toMatchObject({ error, protected: true });
        const p = await openOn(h);
        const from = h.snapshots.length;
        await operation(h);
        return h.snapshots.slice(from).map((state) => ({ error: state.error, ...p.render(state) }));
      }

      it("a change of the exclusions is told as such", async () => {
        const change = await during((h) => h.controller.updateSiteExclusions(0, true, EXCLUDED));
        expect(change[0]).toEqual({
          error,
          recovery: false,
          status: "applyingChange",
          orb: "status-orb reconnecting",
        });
        expect(change.filter(({ recovery }) => recovery)).toEqual([]);
        expect(change.at(-1)).toMatchObject({ error, orb: "status-orb connected" });
      });

      it.each(["disconnect", "logout"] as const)("a %s is told as such", async (stop) => {
        const stopping = await during((h) => h.controller[stop]());
        expect(stopping[0]).toEqual({
          error,
          recovery: false,
          status: "statusDisconnecting",
          orb: "status-orb reconnecting",
        });
        expect(stopping.filter(({ recovery }) => recovery)).toEqual([]);
      });
    },
  );

  it("keeps the recovery of a failed connection while the exclusions change", async () => {
    const h = createHarness({
      persisted: authenticatedState(),
      siteExclusionStorage: exclusionStorage().storage,
    });
    await h.controller.initialize();
    await h.controller.refreshAccount();
    h.api.createError = new ApiError("server_full", 409);
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    const p = await openOn(h);
    expect(p.elements.recoveryPanel!.visible).toBe(true);
    const from = h.snapshots.length;
    await h.controller.updateSiteExclusions(0, true, EXCLUDED);
    const change = h.snapshots.slice(from);
    expect(change.some(({ siteExclusions }) => siteExclusions.pending)).toBe(true);
    expect(change.map(p.render).filter(({ recovery }) => !recovery)).toEqual([]);
  });

  it("is told by the panel itself without an account, whose view has no status", async () => {
    const p = openAuditPopup();
    const refused = {
      ...signedOut(1),
      status: "blocked",
      error: "unauthorized",
      protectionRequested: true,
      trafficBlocked: true,
      blockingScope: "all",
    } as const;
    p.subject.render(refused, true);
    const { recoveryPanel, recoveryStatus, recoveryDisconnectButton } = p.elements;
    expect(recoveryStatus!.textContent).toBe("statusBlockedAction");
    recoveryDisconnectButton!.click();
    expect(p.sent()).toEqual(["disconnect"]);

    const stopping = { ...refused, status: "disconnecting", error: null } as const;
    p.subject.render({ ...stopping, snapshotVersion: version(2) }, true);
    expect(recoveryPanel!.visible).toBe(true);
    expect(recoveryStatus!.textContent).toBe("statusDisconnecting");
    expect(recoveryDisconnectButton!.disabled).toBe(true);
    expect(p.elements.retryButton!.disabled).toBe(true);

    p.pending[0]!.resolve({ ok: true, snapshot: signedOut(3) });
    await settle();
    expect(recoveryPanel!.visible).toBe(false);
  });

  it.each([signedIn, signedOut])("never hides a block which is not verified (%o)", (account) => {
    const p = openAuditPopup();
    for (const [index, error] of ([null, "server_full"] as const).entries()) {
      const stopping = {
        ...account(index + 1),
        status: "disconnecting",
        error,
        protected: false,
        protectionRequested: true,
        blockingScope: "unverified",
      } as const;
      p.subject.render(stopping, true);
      expect(p.elements.recoveryPanel!.visible).toBe(true);
      expect(p.elements.recoveryStatus!.textContent).toBe("securityBlockUnverified");
    }
  });

  it("still offers the recovery when the change of the exclusions stops", async () => {
    const { storage, policy } = exclusionStorage();
    const h = await connected(storage);
    const p = await openOn(h);
    policy.refuseAfterFirst = true;
    await expect(h.controller.updateSiteExclusions(0, true, EXCLUDED)).rejects.toThrow();
    expect(p.render(h.controller.getSnapshot()).recovery).toBe(true);
  });

  it("OK F5 the security settings keep the choice made while it is being saved", async () => {
    const p = openAuditPopup();
    p.subject.render(signedIn(1), true);
    p.elements.killSwitchEnabled!.checked = false;
    p.elements.killSwitchEnabled!.dispatch("change");
    // Any publication, before the worker has applied the choice.
    p.subject.render(signedIn(2), true);
    expect(p.elements.killSwitchEnabled!.checked).toBe(false);
    expect(p.elements.webRtcProtectionEnabled!.checked).toBe(true);
    expect(p.elements.killSwitchEnabled!.disabled).toBe(true);
    // What the worker answers is then what is shown, even against the choice.
    p.pending.at(-1)!.resolve({ ok: false, commandError: "network_error", snapshot: signedIn(3) });
    await settle();
    expect(p.elements.killSwitchEnabled!.checked).toBe(true);
    expect(p.elements.killSwitchEnabled!.disabled).toBe(false);
  });

  it.each([true, false])(
    "the switch of the exclusions keeps the choice made while it is being saved (applied: %s)",
    async (applied) => {
      const state = (revision: number, enabled: boolean, pending = false): AppSnapshot => {
        const policy = { revision: enabled ? 1 : 2, enabled, entries: EXCLUDED };
        return {
          ...signedIn(revision),
          siteExclusions: { saved: policy, applied: policy, pending, error: false },
        };
      };
      const p = openAuditPopup();
      const { exclusionsEnabled } = p.elements;
      const shown = () => [exclusionsEnabled!.checked, exclusionsEnabled!.disabled];
      p.subject.render(state(1, true), true);
      expect(shown()).toEqual([true, false]);
      exclusionsEnabled!.checked = false;
      exclusionsEnabled!.dispatch("change");
      expect(p.sent()).toEqual(["update_site_exclusions"]);
      expect(shown()).toEqual([false, true]);
      // Any publication, before the worker has recorded the choice.
      p.subject.render(state(2, true), true);
      expect(shown()).toEqual([false, true]);
      // What the worker answers is then what is shown, even against the choice.
      p.pending[0]!.resolve(
        applied
          ? { ok: true, snapshot: state(3, false) }
          : { ok: false, commandError: "storage_unavailable", snapshot: state(3, true) },
      );
      await settle();
      expect(shown()).toEqual([!applied, false]);
    },
  );

  it("does not carry a security choice over to another account", () => {
    const p = openAuditPopup();
    p.subject.render(signedIn(1), true);
    p.elements.killSwitchEnabled!.checked = false;
    p.elements.killSwitchEnabled!.dispatch("change");
    const next = signedIn(2);
    p.subject.render({ ...next, profile: { ...next.profile!, userId: "other" } }, true);
    expect(p.elements.killSwitchEnabled!.checked).toBe(true);
    expect(p.elements.killSwitchEnabled!.disabled).toBe(false);
  });

  it("OK F3 the second click of a double-click neither closes nor reopens the settings", () => {
    const p = openAuditPopup();
    p.subject.render(signedIn(1), true);
    const { settingsButton, closeSettingsButton, settingsPanel } = p.elements;
    settingsButton!.click(1);
    closeSettingsButton!.click(2);
    expect(settingsPanel!.open).toBe(true);
    closeSettingsButton!.click(1);
    settingsButton!.click(2);
    expect(settingsPanel!.open).toBe(false);
    // The keyboard gives no count.
    settingsButton!.click(0);
    expect(settingsPanel!.open).toBe(true);
    closeSettingsButton!.click(0);
    expect(settingsPanel!.open).toBe(false);
  });
});

describe("the Retry button of the recovery panel", () => {
  it("OK F6 it finishes an interrupted change of the exclusions when no connection is requested", async () => {
    const { storage, policy } = exclusionStorage();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: storage });
    await h.controller.initialize();
    policy.refuseAfterFirst = true;
    await expect(h.controller.updateSiteExclusions(0, true, EXCLUDED)).rejects.toThrow();
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: true,
      protectionRequested: false,
      error: null,
    });
    expect(p.elements.recoveryPanel!.visible).toBe(true);
    expect(p.elements.recoveryHelp!.textContent).toBe("siteExclusionsInterrupted");
    expect(p.elements.retryButton!.disabled).toBe(false);

    // A new failure is told, and the button can be used again.
    p.elements.retryButton!.click();
    expect(p.elements.retryButton!.disabled).toBe(true);
    await vi.waitFor(() => expect(p.elements.retryButton!.disabled).toBe(false));
    expect(p.sent).toEqual(["retry_site_exclusions"]);
    expect(h.controller.getSnapshot().trafficBlocked).toBe(true);
    expect(p.elements.recoveryHelp!.textContent).toBe("siteExclusionsSaveError");

    policy.refuseAfterFirst = false;
    p.elements.retryButton!.click();
    await vi.waitFor(() => expect(p.elements.recoveryPanel!.visible).toBe(false));
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: false,
      siteExclusions: { pending: false, error: false, applied: { entries: EXCLUDED } },
    });
  });

  it("OK IFT1 it announces neither a block nor a protection when that change left them unverified", async () => {
    const h = createHarness({
      persisted: authenticatedState(),
      siteExclusionStorage: exclusionStorage().storage,
    });
    await h.controller.initialize();
    await h.controller.updateSiteExclusions(0, true, EXCLUDED);
    vi.spyOn(h.safety, "setWebRtc").mockRejectedValue(
      new SafetyError("webrtc_control_unavailable"),
    );
    await expect(h.controller.updateSiteExclusions(1, true, [])).rejects.toThrow();
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: false,
      blockingScope: "unverified",
      siteExclusions: { pending: true, error: true },
    });
    const { statusLabel, recoveryPanel, recoveryStatus, recoveryHelp, exclusionsState } =
      p.elements;
    expect(recoveryPanel!.visible).toBe(true);
    const shown = [statusLabel, recoveryStatus, recoveryHelp, exclusionsState].map(
      (element) => element!.textContent,
    );
    expect(shown).toEqual([
      "statusDisconnected",
      "securityBlockUnverified",
      "siteExclusionsInterrupted",
      "siteExclusionsInterrupted",
    ]);
    // Pages may be leaving without the VPN: no word may say that they are held back.
    for (const [language, reassuring] of [
      ["en", /guard|protect|blocked|in place|active/i],
      ["fr", /garde|prot[eé]g|protection|bloqué|reste|activ/i],
    ] as const) {
      const catalog = JSON.parse(
        readFileSync(
          new URL(`../../assets/_locales/${language}/messages.json`, import.meta.url),
          "utf8",
        ),
      ) as Catalog;
      const texts = shown.map((key) => catalog[key]?.message ?? "");
      expect(texts).not.toContain("");
      expect(texts.filter((text) => reassuring.test(text))).toEqual([]);
    }
  });

  it("it finishes that change as well once the storage which refused the account is back", async () => {
    const { storage, policy } = exclusionStorage();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: storage });
    await h.controller.initialize();
    policy.refuseAfterFirst = true;
    await expect(h.controller.updateSiteExclusions(0, true, EXCLUDED)).rejects.toThrow();
    vi.spyOn(h.storage, "writePersisted").mockRejectedValueOnce(new Error("QUOTA_BYTES"));
    expect(await h.controller.refreshAccount()).toMatchObject({ ok: false });
    const p = await openOn(h);
    const interrupted = {
      status: "blocked",
      trafficBlocked: true,
      protectionRequested: false,
      error: "storage_unavailable",
    };
    expect(h.controller.getSnapshot()).toMatchObject(interrupted);
    expect(p.elements.recoveryHelp!.textContent).toBe("siteExclusionsInterrupted");

    // The storage still refuses: the same is said again, and the button can be used again.
    p.elements.retryButton!.click();
    await settle();
    await vi.waitFor(() => expect(p.elements.retryButton!.disabled).toBe(false));
    expect(h.controller.getSnapshot()).toMatchObject(interrupted);

    policy.refuseAfterFirst = false;
    p.elements.retryButton!.click();
    await vi.waitFor(() => expect(p.elements.recoveryPanel!.visible).toBe(false));
    expect(p.sent).toEqual(["retry_connection", "retry_connection"]);
    expect(h.api.proofs).toHaveLength(0);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      error: null,
      trafficBlocked: false,
      protectionRequested: false,
      siteExclusions: { pending: false, error: false, applied: { entries: EXCLUDED } },
    });
  });

  it("does not speak of an interrupted change for a list which could not be read", async () => {
    const { storage, policy } = exclusionStorage();
    policy.unreadable = true;
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: storage });
    await h.controller.initialize();
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: true,
      protectionRequested: false,
      error: "storage_unavailable",
      siteExclusions: { error: true, saved: { revision: 0 } },
    });
    expect(p.elements.recoveryHelp!.textContent).toBe("recoveryHelp");
  });

  it("nor for a list which an earlier start-up of the same worker had read", async () => {
    const { storage, policy } = exclusionStorage();
    const first = createHarness({ persisted: authenticatedState(), siteExclusionStorage: storage });
    await first.controller.initialize();
    await first.controller.updateSiteExclusions(0, true, EXCLUDED);

    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: storage });
    vi.spyOn(h.storage, "readTransient").mockRejectedValueOnce(new Error("storage"));
    await h.controller.initialize();
    policy.unreadable = true;
    await h.controller.initialize();
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: true,
      protectionRequested: false,
      error: "storage_unavailable",
      siteExclusions: { error: true, saved: { revision: 1, entries: EXCLUDED } },
    });
    expect(p.elements.recoveryHelp!.textContent).toBe("recoveryHelp");
  });

  it("it finishes an interrupted change of the exclusions, then connects, without a session for nothing", async () => {
    const { storage, policy } = exclusionStorage();
    const h = await connected(storage);
    const created = h.api.proofs.length;
    policy.refuseAfterFirst = true;
    await expect(h.controller.updateSiteExclusions(0, true, EXCLUDED)).rejects.toThrow();
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      trafficBlocked: true,
      protectionRequested: true,
      error: null,
    });
    expect(p.elements.recoveryHelp!.textContent).toBe("siteExclusionsInterrupted");
    // Every click meets the same refusal, and says so.
    for (let click = 1; click <= 2; click += 1) {
      p.elements.retryButton!.click();
      await vi.waitFor(() => expect(p.sent).toHaveLength(click));
      await vi.waitFor(() => expect(p.elements.retryButton!.disabled).toBe(false));
      expect(h.controller.getSnapshot()).toMatchObject({
        error: "storage_unavailable",
        protected: false,
        trafficBlocked: true,
      });
    }
    expect(h.api.proofs).toHaveLength(created);

    policy.refuseAfterFirst = false;
    p.elements.retryButton!.click();
    await vi.waitFor(() => expect(h.controller.getSnapshot().protected).toBe(true));
    await settle();
    expect(p.sent).toEqual(["retry_connection", "retry_connection", "retry_connection"]);
    expect(h.api.proofs).toHaveLength(created + 1);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      error: null,
      siteExclusions: { pending: false, error: false, applied: { entries: EXCLUDED } },
    });
    expect(p.elements.recoveryPanel!.visible).toBe(false);
  });

  it("it uses the session which an interrupted change of the exclusions suspended", async () => {
    const { storage, policy } = exclusionStorage();
    const h = await connected(storage);
    const created = h.api.proofs.length;
    policy.refuseAfterFirst = true;
    await expect(h.controller.updateSiteExclusions(0, true, EXCLUDED)).rejects.toThrow();
    policy.refuseAfterFirst = false;
    expect(await h.controller.retryConnection()).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      siteExclusions: { pending: false, error: false, applied: { entries: EXCLUDED } },
    });
    expect(h.api.proofs).toHaveLength(created);
    expect(h.api.revoked).toEqual([]);
  });

  it("it names what holds an interrupted change of the exclusions back", async () => {
    const { storage, policy } = exclusionStorage();
    const h = await connected(storage);
    policy.refuseAfterFirst = true;
    await expect(h.controller.updateSiteExclusions(0, true, EXCLUDED)).rejects.toThrow();
    policy.refuseAfterFirst = false;
    const created = h.api.proofs.length;
    const guard = vi
      .spyOn(h.proxy, "ensureBlockingConfiguration")
      .mockRejectedValue(new ProxyControlError("controlled_by_other_extensions"));
    expect(await h.controller.retryConnection()).toEqual({
      ok: false,
      commandError: "proxy_controlled_by_extension",
    });
    expect(h.api.proofs).toHaveLength(created);
    guard.mockRestore();
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      trafficBlocked: false,
      protectionRequested: false,
    });
  });

  it("promises no protection when another extension only holds back such a change", async () => {
    const { storage, policy } = exclusionStorage();
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: storage });
    await h.controller.initialize();
    policy.refuseAfterFirst = true;
    await expect(h.controller.updateSiteExclusions(0, true, EXCLUDED)).rejects.toThrow();
    policy.refuseAfterFirst = false;
    Object.assign(h.proxy, { level: "controlled_by_other_extensions", blockingRoute: false });
    await h.controller.handleProxyControlLost("controlled_by_other_extensions");
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      protectionRequested: false,
      error: "proxy_controlled_by_extension",
    });
    expect(p.elements.recoveryStatus!.textContent).toBe("proxyConflictTitle");
    expect(p.elements.recoveryHelp!.textContent).toBe("siteExclusionsInterrupted");
    expect(p.elements.errorBanner!.visible).toBe(false);

    // The button does what the text says, once the other extension is gone.
    h.proxy.level = "controllable_by_this_extension";
    p.elements.retryButton!.click();
    await vi.waitFor(() => expect(p.elements.recoveryPanel!.visible).toBe(false));
    expect(p.sent).toEqual(["retry_site_exclusions"]);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "disconnected",
      protectionRequested: false,
      siteExclusions: { pending: false, error: false, applied: { entries: EXCLUDED } },
    });
  });

  it("OK V1 it reconnects after the storage refused one write of the account", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    await h.controller.refreshAccount();
    vi.spyOn(h.storage, "writePersisted").mockRejectedValueOnce(new Error("QUOTA_BYTES"));
    await h.controller.connect("frankfurt-01").catch(() => undefined);
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      error: "storage_unavailable",
      trafficBlocked: true,
      protectionRequested: true,
    });
    expect(p.elements.retryButton!.disabled).toBe(false);
    p.elements.retryButton!.click();
    await vi.waitFor(() => expect(h.controller.getSnapshot().protected).toBe(true));
    await settle();
    expect(p.sent).toEqual(["retry_connection"]);
    expect(p.elements.recoveryPanel!.visible).toBe(false);
  });

  it.each(["frankfurt-01", null])(
    "resumes a start-up which the device storage interrupted, with the location %s",
    async (selectedLocationId) => {
      const h = createHarness({ persisted: { ...authenticatedState(), selectedLocationId } });
      vi.spyOn(h.storage, "readTransient").mockRejectedValueOnce(new Error("storage"));
      await h.controller.initialize();
      expect(h.controller.getSnapshot()).toMatchObject({ error: "storage_unavailable" });
      expect(h.controller.getSnapshot().profile).not.toBeNull();
      const p = await openOn(h);
      expect(p.elements.recoveryPanel!.visible).toBe(true);
      expect(p.elements.retryButton!.disabled).toBe(false);
      p.elements.retryButton!.click();
      await vi.waitFor(() => expect(h.controller.getSnapshot().error).toBeNull());
      await settle();
      expect(p.elements.recoveryPanel!.visible).toBe(false);
    },
  );

  it("resumes a start-up which could not read the exclusions", async () => {
    const { storage, policy } = exclusionStorage();
    policy.unreadable = true;
    const h = createHarness({ persisted: authenticatedState(), siteExclusionStorage: storage });
    await h.controller.initialize();
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({ error: "storage_unavailable" });
    expect(p.elements.recoveryPanel!.visible).toBe(true);
    policy.unreadable = false;
    p.elements.retryButton!.click();
    await vi.waitFor(() => expect(p.elements.recoveryPanel!.visible).toBe(false));
    expect(h.controller.getSnapshot()).toMatchObject({ error: null, trafficBlocked: false });
  });
});

describe("the Retry button of a protection which waits", () => {
  async function reconnects(h: Harness, status: "statusBlockedAction" | "statusBlockedRetry") {
    const p = await openOn(h);
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "blocked",
      nextRetryAt: status === "statusBlockedRetry" ? NOW + 1_000 : null,
    });
    expect(p.elements.recoveryPanel!.visible).toBe(true);
    expect(p.elements.recoveryStatus!.textContent).toBe(status);
    expect(p.elements.retryButton!.textContent).toBe("retryConnection");
    expect(p.elements.retryButton!.disabled).toBe(false);
    p.elements.retryButton!.click();
    await vi.waitFor(() => expect(h.controller.getSnapshot().protected).toBe(true));
    await settle();
    expect(p.sent).toContain("retry_connection");
    expect(p.elements.recoveryPanel!.visible).toBe(false);
  }

  it.each(["proxy", "WebRTC"])(
    "makes at once the connection which follows the %s setting given back",
    async (setting) => {
      const h = await connected();
      const takeover = async (held: boolean) => {
        const level = held ? "controlled_by_other_extensions" : "controllable_by_this_extension";
        if (setting === "proxy") {
          h.proxy.level = level;
          if (held) Object.assign(h.proxy, { active: null, blockingRoute: false });
          return h.controller.handleProxyControlLost(level);
        }
        h.safety.status.webRtcProtected = false;
        const set = vi.spyOn(h.safety, "setWebRtc");
        if (held) set.mockRejectedValue(new SafetyError("webrtc_control_unavailable"));
        else set.mockRestore();
        return h.controller.handlePrivacyChange();
      };
      await takeover(true);
      expect(h.controller.getSnapshot().error).not.toBeNull();
      await takeover(false);
      expect(h.controller.getSnapshot().error).toBeNull();
      const proofs = h.api.proofs.length;
      await reconnects(h, "statusBlockedRetry");
      expect(h.api.proofs).toHaveLength(proofs + 1);
    },
  );

  it("is offered after the service refused the proof of the device", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    h.api.createError = new ApiError("device_proof_invalid", 403);
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: false });
    // It is tried again a few times by itself, then left to the user.
    let now = NOW;
    while (h.alarms.reconnectAt !== null) {
      h.setNow((now = h.alarms.reconnectAt));
      h.alarms.reconnectAt = null;
      await h.controller.handleAlarm(ALARM_RECONNECT);
    }
    expect(h.controller.getSnapshot().error).toBe("device_proof_invalid");
    h.api.createError = undefined;
    h.api.sessions = [
      proxySession(
        "retried",
        "frankfurt-01",
        new Date(now).toISOString(),
        new Date(now + 600_000).toISOString(),
      ),
    ];
    await reconnects(h, "statusBlockedAction");
  });
});

describe("the popup of a start-up which another extension refuses", () => {
  afterEach(() => vi.restoreAllMocks());

  it("OK N7 the explanation which is being read stays open through each new attempt", async () => {
    let elapsed = 0;
    const clock = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => clock() + elapsed);
    const h = createHarness({
      persisted: authenticatedState(),
      security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true },
    });
    h.proxy.level = "controlled_by_other_extensions";
    await h.controller.initialize();
    const p = await openOn(h);
    expect(p.elements.recoveryWhy!.visible).toBe(true);
    (p.elements.recoveryWhy as unknown as HTMLDetailsElement).open = true;
    for (let attempt = 0; attempt < 3; attempt++) {
      const from = h.snapshots.length;
      elapsed += 31_000;
      await (attempt === 1 ? h.controller.retryConnection() : h.controller.ready());
      const states = h.snapshots.slice(from);
      expect(states.length).toBeGreaterThan(0);
      for (const state of states) {
        p.render(state);
        expect((p.elements.recoveryWhy as unknown as HTMLDetailsElement).open).toBe(true);
      }
    }
  });

  it("a stop asked for there does not raise as an alert what the panel said", async () => {
    const h = createHarness({
      persisted: authenticatedState(),
      security: { ...DEFAULT_SECURITY_STATE, protectionRequested: true, killSwitchEnabled: false },
    });
    h.proxy.level = "controlled_by_other_extensions";
    await h.controller.initialize();
    const p = await openOn(h);
    expect(p.elements.recoveryStatus!.textContent).toBe("proxyConflictTitle");
    expect(p.elements.errorBanner!.visible).toBe(false);
    const from = h.snapshots.length;
    expect(await h.controller.disconnect()).toEqual({ ok: true });
    const stop = h.snapshots.slice(from).map((state) => {
      const { status } = p.render(state);
      return { status, alert: p.elements.errorBanner!.visible };
    });
    expect(stop).toContainEqual({ status: "statusDisconnecting", alert: false });
    expect(stop.at(-1)).toEqual({ status: "statusDisconnected", alert: false });
    expect(stop.filter(({ alert }) => alert)).toEqual([]);
  });
});

describe("the words of the recovery", () => {
  it("OK IFE1 the help of a refused session names the sign-in which its button offers", () => {
    const p = openAuditPopup();
    const blocked = {
      status: "blocked",
      error: "unauthorized",
      protected: false,
      protectionRequested: true,
      trafficBlocked: true,
      blockingScope: "all",
    } as const;
    p.subject.render({ ...signedOut(1), ...blocked }, true);
    expect(p.elements.recoveryPanel!.visible).toBe(true);
    expect(p.elements.retryButton!.textContent).toBe("signIn");
    expect(p.elements.recoveryHelp!.visible).toBe(true);
    expect(p.elements.recoveryHelp!.textContent).toBe("sessionRefusedHelp");
    // The button leads to the form; it does not stop the protection.
    p.elements.retryButton!.click();
    expect(p.elements.loginButton!.focus).toHaveBeenCalled();
    expect(p.pending).toEqual([]);

    p.subject.render({ ...signedIn(2), ...blocked, activeLocationId: null }, true);
    expect(p.elements.retryButton!.textContent).toBe("retryConnection");
    expect(p.elements.recoveryHelp!.textContent).toBe("recoveryHelp");
  });

  /** The banner of the popup, in the words of a catalogue. */
  function said(language: "en" | "fr", state: Partial<AppSnapshot>, firefoxPopup = false) {
    const catalog = JSON.parse(
      readFileSync(
        new URL(`../../assets/_locales/${language}/messages.json`, import.meta.url),
        "utf8",
      ),
    ) as Catalog;
    const p = openAuditPopup();
    p.subject.message = (key) => catalog[key]?.message ?? key;
    Object.assign(p.subject, { firefoxPopup });
    p.subject.render({ ...signedIn(1), ...state }, true);
    expect(p.elements.errorBanner!.visible).toBe(true);
    return { text: p.elements.errorMessage!.textContent, catalog };
  }

  it("OK ET1 the popup says how to give the access to sites back in the browser it runs in", () => {
    const state = {
      error: "host_permissions_required",
      status: "blocked",
      protected: false,
      trafficBlocked: true,
    } as const;
    for (const language of ["en", "fr"] as const) {
      const chromium = said(language, state);
      expect(chromium.text).toBe(
        chromium.catalog.error_host_permissions_required_chromium?.message,
      );
      expect(chromium.text).not.toMatch(/Firefox|about:addons/);
      expect(said(language, state, true).text).toMatch(/about:addons/);
    }
  });

  it("an unconfirmed change of location is not told as the renewal of the connection", async () => {
    const h = await connected();
    h.api.createError = new ProxyCreationUncertainError();
    expect(await h.controller.changeLocation("frankfurt-02")).toMatchObject({
      ok: false,
      commandError: "proxy_creation_uncertain",
    });
    const kept = {
      error: "proxy_creation_uncertain",
      protected: true,
      selectedLocationId: "frankfurt-01",
      activeLocationId: "frankfurt-01",
    };
    expect(h.controller.getSnapshot()).toMatchObject(kept);
    const { text, catalog } = said("fr", h.controller.getSnapshot());
    expect(text).toBe(catalog.previousLocationKept?.message);

    // The same answer to a renewal speaks of the connection.
    expect(await h.controller.retryConnection()).toMatchObject({ ok: false });
    expect(h.controller.getSnapshot()).toMatchObject(kept);
    expect(said("fr", h.controller.getSnapshot()).text).toBe(
      catalog.error_proxy_creation_uncertain_active?.message,
    );
  });

  it("each of them is still told as such after a setting and by the next worker", async () => {
    const texts = {
      changeLocation: "previousLocationKept",
      retryConnection: "error_proxy_creation_uncertain_active",
    } as const;
    for (const command of ["changeLocation", "retryConnection"] as const) {
      const h = await connected();
      h.api.createError = new ProxyCreationUncertainError();
      await (command === "changeLocation"
        ? h.controller.changeLocation("frankfurt-02")
        : h.controller.retryConnection());
      const next = createHarness({
        persisted: h.storage.persisted,
        transient: h.storage.transient,
        security: h.securityStorage.state!,
        safety: h.safety,
        activeProxy: h.proxy.active!,
      });
      next.identity.deviceIds = new Map(h.identity.deviceIds);
      await next.controller.initialize();
      await h.controller.updateSecurityPreferences(true, false);
      for (const { controller } of [next, h]) {
        const snapshot = controller.getSnapshot();
        expect(snapshot).toMatchObject({ error: "proxy_creation_uncertain", protected: true });
        const { text, catalog } = said("fr", snapshot);
        expect([command, text]).toEqual([command, catalog[texts[command]]?.message]);
      }
    }
  });

  it("OK REP4 an unconfirmed connection is told with what happens next", () => {
    const error = "proxy_creation_uncertain" as const;
    const blocked = { error, status: "blocked", protected: false, trafficBlocked: true } as const;
    for (const language of ["en", "fr"] as const) {
      const { catalog, text: active } = said(language, { error, nextRetryAt: 1 });
      const { text: scheduled } = said(language, { ...blocked, nextRetryAt: 1 });
      const { text: stopped } = said(language, { ...blocked, nextRetryAt: null });
      expect(active).toBe(catalog.error_proxy_creation_uncertain_active?.message);
      expect(scheduled).toBe(catalog.error_proxy_creation_uncertain_scheduled?.message);
      expect(stopped).toBe(catalog.error_proxy_creation_uncertain?.message);
      // Without a time for the next attempt, only the button makes one.
      expect(stopped).toContain(catalog.retryConnection?.message);
      expect(new Set([active, scheduled, stopped]).size).toBe(3);
    }
  });
});
