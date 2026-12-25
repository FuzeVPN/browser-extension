// SPDX-License-Identifier: MPL-2.0

import {
  emptySiteExclusionRecord,
  ExtensionSiteExclusionStorage,
  InvalidSiteExclusionStorageError,
  SITE_EXCLUSIONS_KEY,
  type SiteExclusionRecord,
} from "../../src/core/storage/site-exclusion-storage";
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

describe("an excluded site which an update turns into a refused destination", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("OK C7 is left out alone, without blocking the browser or losing the other sites", async () => {
    const browser = browserStorage(saved([KEPT, BECAME_SUFFIX]));
    const storage = new ExtensionSiteExclusionStorage();
    const h = createHarness({
      persisted: authenticatedState(),
      security: { ...DEFAULT_SECURITY_STATE, selectedLocationId: "frankfurt-01" },
      siteExclusionStorage: storage,
    });
    await h.controller.initialize();
    await h.controller.startupConnectionSettled();

    expect(h.controller.getSnapshot()).toMatchObject({
      trafficBlocked: false,
      error: null,
      siteExclusions: { saved: { revision: 4, enabled: true, entries: [KEPT] }, error: false },
    });
    expect(h.proxy.exclusions).toEqual([KEPT]);
    await storage.saveReduction();
    expect(browser.stored()).toEqual(saved([KEPT]));
  });

  it("is not written back over a change made since the list was read", async () => {
    const browser = browserStorage(saved([KEPT, BECAME_SUFFIX]));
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
    const browser = browserStorage(saved([KEPT]));
    const storage = new ExtensionSiteExclusionStorage();
    expect(await storage.read()).toEqual(saved([KEPT]));
    await storage.saveReduction();
    expect(browser.set).not.toHaveBeenCalled();
  });

  it("leaves an interrupted change closed until it is given up", async () => {
    const record = saved([KEPT, BECAME_SUFFIX]);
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
