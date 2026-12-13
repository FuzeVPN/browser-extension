// SPDX-License-Identifier: MPL-2.0

import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import ar from "../../assets/_locales/ar/messages.json";
import en from "../../assets/_locales/en/messages.json";
import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../src/core/shared/config";
import { configureLegalLinks, EXTENSION_PRIVACY_PAGE } from "../../src/core/shared/legal-links";
import { LANGUAGE_NAMES, type Language } from "../../src/core/shared/language";

const extensionRoot = "moz-extension://privacy-fixture/";

function anchor(kind: string): HTMLAnchorElement {
  return {
    dataset: { legalLink: kind },
    href: "untouched",
    hreflang: "",
    target: "",
    rel: "",
  } as unknown as HTMLAnchorElement;
}

function root(links: HTMLAnchorElement[]): ParentNode {
  return { querySelectorAll: () => links } as unknown as ParentNode;
}

describe("extension privacy links", () => {
  beforeEach(() => {
    vi.stubGlobal("browser", {
      runtime: { getURL: (path: string) => `${extensionRoot}${path}` },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(Object.keys(LANGUAGE_NAMES) as Language[])(
    "opens the bundled notice in %s without sending the reader to the service policy",
    (language) => {
      const notice = anchor("privacy");
      configureLegalLinks(language, root([notice]));
      expect(notice.href).toBe(`${extensionRoot}${EXTENSION_PRIVACY_PAGE}?lang=${language}`);
      expect(notice.hreflang).toBe(language);
      expect(notice.target).toBe("_blank");
      expect(notice.rel).toBe("noopener noreferrer");
    },
  );

  it.each([
    ["fr", "fr", "contact"],
    ["de", "de", "kontakt"],
    ["es", "es", "contacto"],
    ["ar", "en", "contact"],
  ] as const)(
    "keeps service-policy and contact links external for %s",
    (language, site, contact) => {
      const links = ["general-privacy", "terms", "legal", "contact"].map(anchor);
      configureLegalLinks(language, root(links));
      expect(links.map((link) => link.href)).toEqual(
        ["privacy", "terms", "legal", contact].map(
          (page) => `https://fuzevpn.com/${site}/${page}.html`,
        ),
      );
      for (const link of links) {
        expect(link.hreflang).toBe(site);
        expect(link.target).toBe("_blank");
        expect(link.rel).toBe("noopener noreferrer");
      }
    },
  );

  it("ignores unknown and inherited object-property names", () => {
    const links = ["unknown", "toString", "constructor", "__proto__"].map(anchor);
    configureLegalLinks("fr", root(links));
    expect(links.every((link) => link.href === "untouched" && link.target === "")).toBe(true);
  });
});

describe("bundled privacy notice", () => {
  it("provides every displayed notice message in all shipped catalogs", async () => {
    const html = await readFile(
      resolve(import.meta.dirname, "../../src/ui", EXTENSION_PRIVACY_PAGE),
      "utf8",
    );
    const keys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1]);
    expect(keys.length).toBeGreaterThan(20);
    const localesRoot = resolve(import.meta.dirname, "../../assets/_locales");
    for (const directory of await readdir(localesRoot)) {
      const catalog: unknown = JSON.parse(
        await readFile(resolve(localesRoot, directory, "messages.json"), "utf8"),
      );
      expect(catalog).toBeTypeOf("object");
      for (const key of keys) {
        expect(typeof key).toBe("string");
        const entry = (catalog as Record<string, { message?: string }>)[key ?? ""];
        expect(entry?.message?.trim(), `${directory}: ${key ?? "missing key"}`).toBeTruthy();
      }
    }
  });
});

describe("privacy notice language during startup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const ready = {
    lang: "ar",
    dir: "rtl",
    heading: ar.privacyNoticeTitle.message,
    title: ar.privacyNoticeTitle.message,
    arLoaded: true,
  };

  function setupNotice(uiLanguage: Language) {
    let release!: (value: { fuzevpnLanguage: Language }) => void;
    const preference = new Promise<{ fuzevpnLanguage: Language }>((resolve) => {
      release = resolve;
    });
    const get = vi.fn(() => preference);
    vi.stubGlobal("browser", {
      runtime: { getURL: (path: string) => extensionRoot + path },
      i18n: { getUILanguage: () => uiLanguage },
      storage: { local: { get } },
    });
    const heading = {
      dataset: { i18n: "privacyNoticeTitle" },
      textContent: en.privacyNoticeTitle.message,
    };
    vi.stubGlobal("document", {
      documentElement: { lang: "en", dir: "ltr" },
      title: heading.textContent,
      querySelectorAll: (selector: string) => (selector === "[data-i18n]" ? [heading] : []),
    });
    const load = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (url.includes("/ar/") ? ar : en),
    }));
    vi.stubGlobal("fetch", load);
    return {
      get,
      release,
      async open(href: string) {
        vi.stubGlobal("location", { href });
        await import("../../src/ui/privacy-page/privacy");
        await vi.advanceTimersByTimeAsync(0);
      },
      view: () => ({
        lang: document.documentElement.lang,
        dir: document.documentElement.dir,
        heading: heading.textContent,
        title: document.title,
        arLoaded: load.mock.calls.some(([url]) => url.includes("/ar/")),
      }),
    };
  }

  it("OK TR2 La notice en arabe est lisible avant le retour du stockage et le reste après", async () => {
    const page = setupNotice("en");
    const notice = anchor("privacy");
    configureLegalLinks("ar", root([notice]));
    expect(notice.href).toContain("?lang=ar");
    await page.open(notice.href);
    expect(page.view()).toEqual(ready);
    expect(page.get).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    const whileWaiting = page.view();
    page.release({ fuzevpnLanguage: "fr" });
    await vi.advanceTimersByTimeAsync(1);
    expect(page.view(), "Une préférence tardive ne remplace pas la langue explicite").toEqual(
      ready,
    );
    expect(
      whileWaiting,
      "La langue explicite est utilisable même sans réponse du stockage",
    ).toEqual(ready);
  });

  it.each(["", "?lang=invalid"])(
    "falls back to the browser language after a stalled read with query %j",
    async (query) => {
      const page = setupNotice("ar");
      await page.open(extensionRoot + EXTENSION_PRIVACY_PAGE + query);
      expect(page.get).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(STARTUP_PREFLIGHT_TIMEOUT_MS);
      expect(page.view()).toEqual(ready);
      page.release({ fuzevpnLanguage: "fr" });
      await vi.advanceTimersByTimeAsync(1);
      expect(page.view()).toEqual(ready);
    },
  );

  it("applies a saved language returned before the deadline when there is no query", async () => {
    const page = setupNotice("en");
    await page.open(extensionRoot + EXTENSION_PRIVACY_PAGE);
    page.release({ fuzevpnLanguage: "ar" });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.view()).toEqual(ready);
  });
});
