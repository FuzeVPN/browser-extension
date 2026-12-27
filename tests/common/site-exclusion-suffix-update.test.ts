// SPDX-License-Identifier: MPL-2.0

import {
  emptySiteExclusionRecord,
  ExtensionSiteExclusionStorage,
  InvalidSiteExclusionStorageError,
  SITE_EXCLUSIONS_KEY,
  type SiteExclusionRecord,
} from "../../src/core/storage/site-exclusion-storage";
import { isExtensionRequest } from "../../src/core/shared/messages";
import { DEFAULT_SECURITY_STATE } from "../../src/core/shared/security";
import type { SiteExclusion } from "../../src/core/shared/site-exclusions";
import { authenticatedState, createHarness } from "./helpers";

// The list delivered by a later version: one more hosting service gives out its subdomains.
vi.mock("../../src/core/shared/vendor/public-suffix-rules.json", async (original) => {
  const { default: rules } = await original<{ default: string[] }>();
  return { default: [...rules, "hosting-example.fr"] };
});

const KEPT: SiteExclusion = { domain: "bank-example.fr", includeSubdomains: true };
const BECAME_SUFFIX: SiteExclusion = { domain: "hosting-example.fr", includeSubdomains: true };
const BECAME_LOCAL: SiteExclusion = { domain: "localhost", includeSubdomains: true };
const OTHER: SiteExclusion = { domain: "shop-example.fr", includeSubdomains: false };

function saved(entries: SiteExclusion[], enabled = true): SiteExclusionRecord {
  const policy = { revision: 4, enabled, entries };
  return { ...emptySiteExclusionRecord(), saved: policy, applied: structuredClone(policy) };
}

function browserStorage(record: unknown) {
  const local: Record<string, unknown> = { [SITE_EXCLUSIONS_KEY]: record };
  const set = vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(local, structuredClone(items));
  });
  vi.stubGlobal("browser", {
    storage: {
      local: {
        get: async (key: string) => (key in local ? { [key]: structuredClone(local[key]) } : {}),
        set,
      },
    },
  });
  return { set, stored: () => local[SITE_EXCLUSIONS_KEY] };
}

/** The first worker of the later version, over the list which the earlier one saved. */
async function updated(record: SiteExclusionRecord) {
  const browser = browserStorage(record);
  const storage = new ExtensionSiteExclusionStorage();
  const h = createHarness({
    persisted: authenticatedState(),
    security: { ...DEFAULT_SECURITY_STATE, selectedLocationId: "frankfurt-01" },
    siteExclusionStorage: storage,
  });
  await h.controller.initialize();
  await h.controller.startupConnectionSettled();
  return { ...h, browser, policies: storage };
}

describe("an excluded site which an update turns into a public suffix", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("OK C7 a saved site which became a public suffix keeps its subdomains, and nothing is rewritten", async () => {
    const h = await updated(saved([KEPT, BECAME_SUFFIX]));

    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: false,
      error: null,
      siteExclusions: {
        saved: { revision: 4, enabled: true, entries: [KEPT, BECAME_SUFFIX] },
        pending: false,
        error: false,
      },
    });
    expect(h.proxy.exclusions).toEqual([KEPT, BECAME_SUFFIX]);
    expect(h.safety.exclusions).toEqual([KEPT, BECAME_SUFFIX]);
    expect(h.policies.storedBeforeReduction).toBeNull();
    await h.policies.saveReduction();
    expect(h.browser.set).not.toHaveBeenCalled();
    expect(h.browser.stored()).toEqual(saved([KEPT, BECAME_SUFFIX]));
  });

  it("OK C7 a kept site stays through a change of another site and an exceptions switch", async () => {
    const h = await updated(saved([KEPT, BECAME_SUFFIX]));
    const changes: [boolean, SiteExclusion[]][] = [
      [true, [KEPT, BECAME_SUFFIX, OTHER]],
      [true, [BECAME_SUFFIX, OTHER]],
      [false, [BECAME_SUFFIX, OTHER]],
      [true, [BECAME_SUFFIX, OTHER]],
    ];
    for (const [index, [enabled, entries]] of changes.entries()) {
      await h.controller.updateSiteExclusions(4 + index, enabled, entries);
      expect(h.controller.getSnapshot().siteExclusions).toMatchObject({
        saved: { revision: 5 + index, enabled, entries },
        pending: false,
        error: false,
      });
      expect(h.proxy.exclusions).toEqual(enabled ? entries : []);
    }
    expect(await h.controller.connect("frankfurt-01")).toMatchObject({ ok: true });
    expect(h.proxy.activeExclusions).toEqual([BECAME_SUFFIX, OTHER]);
  });

  it.each([
    ["added", { ...saved([KEPT, BECAME_SUFFIX]), pending: true }, [KEPT]],
    ["left alone", { ...saved([OTHER, BECAME_SUFFIX]), pending: true }, [BECAME_SUFFIX]],
  ])(
    "OK C7 finishes an interrupted change in which such a site is %s",
    async (_name, record, applied) => {
      record.applied = { revision: 3, enabled: true, entries: applied };
      const h = await updated(record);
      await h.controller.retrySiteExclusions();

      expect(h.controller.getSnapshot()).toMatchObject({
        trafficBlocked: false,
        siteExclusions: {
          saved: record.saved,
          applied: record.saved,
          pending: false,
          error: false,
        },
      });
      expect(h.browser.stored()).toEqual({ ...record, applied: record.saved, pending: false });
    },
  );
});

describe("a public suffix asked for by any sender", () => {
  afterEach(() => vi.unstubAllGlobals());

  const SUFFIX: SiteExclusion = { domain: "co.uk", includeSubdomains: true };
  const EXACT: SiteExclusion = { ...BECAME_SUFFIX, includeSubdomains: false };

  it("OK C7 the background refuses a new public suffix with its subdomains, exceptions on or off", async () => {
    for (const [list, added] of [
      [[KEPT], SUFFIX],
      [[KEPT], BECAME_SUFFIX],
      // Its exact address was saved: it does not stand for the sites below it.
      [[KEPT, EXACT], BECAME_SUFFIX],
    ] as [SiteExclusion[], SiteExclusion][])
      for (const connected of [false, true])
        for (const enabled of [true, false]) {
          const h = await updated(saved(list));
          if (connected) await h.controller.connect("frankfurt-01");
          h.browser.set.mockClear();
          const entries = [...list.filter(({ domain }) => domain !== added.domain), added];
          // The message is well formed: only the saved list tells an addition.
          expect(
            isExtensionRequest({
              type: "update_site_exclusions",
              expectedRevision: 4,
              enabled,
              entries,
            }),
          ).toBe(true);

          await expect(h.controller.updateSiteExclusions(4, enabled, entries)).rejects.toThrow(
            "invalid_site_exclusions",
          );

          expect(h.browser.set).not.toHaveBeenCalled();
          expect(h.controller.getSnapshot()).toMatchObject({
            protected: connected,
            trafficBlocked: false,
            siteExclusions: { saved: { revision: 4, entries: list }, pending: false, error: false },
          });
          expect(h.proxy.exclusions).toEqual(list);
        }
  });

  it("is refused again once the kept site was removed, but not by its exact address", async () => {
    const h = await updated(saved([KEPT, BECAME_SUFFIX]));
    await h.controller.updateSiteExclusions(4, true, [KEPT]);
    await expect(h.controller.updateSiteExclusions(5, true, [KEPT, BECAME_SUFFIX])).rejects.toThrow(
      "invalid_site_exclusions",
    );
    await h.controller.updateSiteExclusions(5, true, [KEPT, EXACT]);
    expect(h.proxy.exclusions).toEqual([KEPT, EXACT]);
  });

  it("can be narrowed to its exact address", async () => {
    const h = await updated(saved([BECAME_SUFFIX]));
    await h.controller.updateSiteExclusions(4, true, [EXACT]);
    expect(h.proxy.exclusions).toEqual([EXACT]);
  });
});

describe("an excluded site which an update turns into a refused destination", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is left out alone, without blocking the browser or losing the other sites", async () => {
    const h = await updated(saved([KEPT, BECAME_LOCAL]));

    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: false,
      error: null,
      siteExclusions: { saved: { revision: 4, enabled: true, entries: [KEPT] }, error: false },
    });
    expect(h.proxy.exclusions).toEqual([KEPT]);
    await h.policies.saveReduction();
    expect(h.browser.stored()).toEqual(saved([KEPT]));
  });

  it("is not written back over a change made since the list was read", async () => {
    const browser = browserStorage(saved([KEPT, BECAME_LOCAL]));
    const storage = new ExtensionSiteExclusionStorage();
    const abandoned = storage.read();
    const changed = saved([]);
    await storage.write(changed);
    await abandoned;
    browser.set.mockClear();

    await storage.saveReduction();

    expect(storage.storedBeforeReduction).toBeNull();
    expect(browser.set).not.toHaveBeenCalled();
    expect(browser.stored()).toEqual(changed);
  });

  it("does not write a list from which nothing is left out", async () => {
    const browser = browserStorage(saved([KEPT, BECAME_SUFFIX]));
    const storage = new ExtensionSiteExclusionStorage();
    expect(await storage.read()).toEqual(saved([KEPT, BECAME_SUFFIX]));
    await storage.saveReduction();
    expect(browser.set).not.toHaveBeenCalled();
  });

  it("leaves an interrupted change closed until it is given up", async () => {
    const record = saved([KEPT, BECAME_LOCAL]);
    browserStorage({
      ...record,
      saved: { revision: 5, enabled: false, entries: [] },
      pending: true,
    });
    await expect(new ExtensionSiteExclusionStorage().read()).rejects.toBeInstanceOf(
      InvalidSiteExclusionStorageError,
    );
  });

  it.each(["localhost", "printer.local", "api.fuzevpn.com"])(
    "leaves out %s, which a later rule refuses",
    async (domain) => {
      browserStorage(saved([{ domain, includeSubdomains: false }, KEPT]));
      expect((await new ExtensionSiteExclusionStorage().read()).saved.entries).toEqual([KEPT]);
    },
  );

  it.each([
    ["a malformed name", { domain: "bank example.fr", includeSubdomains: true }],
    ["a missing coverage", { domain: "hosting-example.fr" }],
    ["an unknown value", null],
  ])("still reports %s as a corrupt list", async (_name, entry) => {
    const browser = browserStorage(saved([KEPT, entry as SiteExclusion]));
    await expect(new ExtensionSiteExclusionStorage().read()).rejects.toBeInstanceOf(
      InvalidSiteExclusionStorageError,
    );
    expect(browser.set).not.toHaveBeenCalled();
  });
});
