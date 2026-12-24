// SPDX-License-Identifier: MPL-2.0

import type { SiteExclusionRecord } from "../../src/core/storage/site-exclusion-storage";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import { EMPTY_SITE_EXCLUSIONS } from "../../src/core/shared/site-exclusions";
import type { AppSnapshot } from "../../src/core/shared/state";
import { authenticatedState, createHarness } from "./helpers";
import { setup, signedIn, type FakeElement } from "./popup-communication-fixture";

const POLICY = {
  revision: 3,
  enabled: true,
  entries: [{ domain: "example.com", includeSubdomains: true }],
};
const RECORD: SiteExclusionRecord = {
  version: 1,
  saved: POLICY,
  applied: POLICY,
  pending: false,
};

/** What a worker publishes when it starts with this list of exclusions, or cannot read it. */
async function started(readable: boolean): Promise<AppSnapshot> {
  const h = createHarness({
    persisted: authenticatedState(),
    siteExclusionStorage: {
      read: async () => {
        if (!readable) throw new Error("storage");
        return structuredClone(RECORD);
      },
      write: async () => undefined,
    },
  });
  await h.controller.initialize();
  return h.controller.getSnapshot();
}

function shown(state: AppSnapshot) {
  const p = setup();
  expect(
    p.subject.render({ ...state, snapshotVersion: { workerId: "worker-a", revision: 1 } }, true),
  ).toBe(true);
  const { exclusionsCount, exclusionsState, exclusionsSummary, exclusionsEmpty } = p.elements;
  return {
    count: exclusionsCount!.textContent,
    state: exclusionsState!.textContent,
    summary: exclusionsSummary!.textContent,
    saidEmpty: exclusionsEmpty!.visible,
    error: p.elements.exclusionsError!.visible
      ? p.elements.exclusionsErrorMessage!.textContent
      : null,
  };
}

const UNREAD = {
  count: "",
  state: "",
  summary: "error_storage_unavailable",
  saidEmpty: false,
  error: "error_storage_unavailable",
};

describe("the excluded sites which could not be read", () => {
  it("OK V3 they are neither counted, nor said to be none, off or half changed", async () => {
    expect(shown(await started(true))).toEqual({
      count: "siteExclusionsCount[1,100]",
      state: "siteExclusionsOn",
      summary: "siteExclusionsSummary[1]",
      saidEmpty: false,
      error: null,
    });
    const state = await started(false);
    expect(state).toMatchObject({ error: "storage_unavailable" });
    expect(shown(state)).toEqual(UNREAD);
  });

  it("are not said to be off while their owner is unknown", () => {
    const siteExclusions = { ...structuredClone(EMPTY_SITE_EXCLUSIONS), error: true };
    expect(shown({ ...signedIn(1), siteExclusions })).toEqual(UNREAD);
  });

  it("leaves a first change which stopped its own words", () => {
    const siteExclusions = structuredClone(EMPTY_SITE_EXCLUSIONS);
    siteExclusions.saved = { ...POLICY, revision: 1 };
    expect(
      shown({ ...signedIn(1), siteExclusions: { ...siteExclusions, pending: true, error: true } }),
    ).toEqual({
      count: "siteExclusionsCount[1,100]",
      state: "siteExclusionsInterrupted",
      summary: "siteExclusionsInterrupted[1]",
      saidEmpty: false,
      error: "siteExclusionsSaveError",
    });
  });
});

describe("the security preferences which could not be read", () => {
  /** A worker whose saved choices, both off, are read only once the storage answers. */
  async function startedWith(readable: boolean) {
    const h = createHarness({
      persisted: authenticatedState(),
      security: {
        ...DEFAULT_SECURITY_STATE,
        killSwitchEnabled: false,
        webRtcProtectionEnabled: false,
      },
    });
    const read = h.securityStorage.read.bind(h.securityStorage);
    let failing = !readable;
    h.securityStorage.read = async (...args) => {
      if (failing) throw new Error("storage");
      return read(...args);
    };
    await h.controller.initialize();
    return {
      h,
      repair: () => {
        failing = false;
      },
    };
  }

  function boxes(state: AppSnapshot) {
    const p = setup();
    expect(
      p.subject.render({ ...state, snapshotVersion: { workerId: "worker-a", revision: 1 } }, true),
    ).toBe(true);
    const shown = (["killSwitchEnabled", "webRtcProtectionEnabled"] as const).map((id) => {
      const { checked, disabled, indeterminate } = p.elements[id]! as FakeElement & {
        indeterminate?: boolean;
      };
      return { checked, disabled, indeterminate };
    });
    return { shown, saysWhy: p.elements.settingsError!.visible };
  }

  it("are not shown as on, nor open to a change, until they are read", async () => {
    const { h, repair } = await startedWith(false);
    const unread = h.controller.getSnapshot();
    expect(unread).toMatchObject({ error: "storage_unavailable", securityPreferencesUnread: true });
    const unknown = { checked: false, disabled: true, indeterminate: true };
    expect(boxes(unread)).toEqual({ shown: [unknown, unknown], saysWhy: true });

    repair();
    await h.controller.initialize();
    const read = h.controller.getSnapshot();
    expect(read.securityPreferencesUnread).toBeUndefined();
    const off = { checked: false, disabled: false, indeterminate: false };
    expect(boxes(read).shown).toEqual([off, off]);
  });

  it("are shown as saved when they are read at once", async () => {
    const { h } = await startedWith(true);
    expect(h.controller.getSnapshot().securityPreferencesUnread).toBeUndefined();
    const off = { checked: false, disabled: false, indeterminate: false };
    expect(boxes(h.controller.getSnapshot()).shown).toEqual([off, off]);
  });
});
