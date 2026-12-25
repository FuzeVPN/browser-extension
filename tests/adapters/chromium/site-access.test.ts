// SPDX-License-Identifier: MPL-2.0

import { nativeBrowser } from "../../common/native-browser";
import { BLOCKING_PROXY_ENDPOINT } from "../../../src/platform/chromium/proxy-controller";

describe("Chromium access to every site", () => {
  afterEach(() => vi.unstubAllGlobals());

  const guarded = {
    protected: false,
    trafficBlocked: true,
    error: "host_permissions_required",
  };

  it("OK ET1 withdraws the protection when the browser withdraws access to every site", async () => {
    const browser = nativeBrowser("chromium");
    expect(await browser.controller.connect("frankfurt-01")).toEqual({ ok: true });
    expect(browser.allowed()).toBe(true);

    browser.access.allSites = false;
    await browser.controller.handleProxyPermissionsChanged();

    expect(browser.controller.getSnapshot()).toMatchObject(guarded);
    expect(browser.allowed()).toBe(false);
    expect(browser.owned()).toBe(true);
  });

  it("refuses a connection without it, before a session is created, and still blocks", async () => {
    const browser = nativeBrowser("chromium");
    browser.access.allSites = false;
    const create = vi.spyOn(browser.api, "createProxySession");

    expect(await browser.controller.connect("frankfurt-01")).toMatchObject({ ok: false });

    expect(browser.controller.getSnapshot()).toMatchObject(guarded);
    expect(create).not.toHaveBeenCalled();
    // The guard answers no challenge: the blocking route is installed without the access.
    expect(browser.settings.proxy).toMatchObject({
      levelOfControl: "controlled_by_this_extension",
      value: {
        rules: {
          singleProxy: { host: BLOCKING_PROXY_ENDPOINT.host, port: BLOCKING_PROXY_ENDPOINT.port },
        },
      },
    });
  });

  it("keeps the exclusions of a blocking route editable without it", async () => {
    const browser = nativeBrowser("chromium");
    await browser.proxy.ensureBlockingConfiguration();
    browser.access.allSites = false;
    const exclusions = [{ domain: "example.com", includeSubdomains: false }];

    await browser.proxy.updateExistingExclusions([], exclusions);

    browser.proxy.configureExclusions(exclusions);
    expect(await browser.proxy.isGuardedConfiguration()).toBe(true);
    await expect(browser.proxy.assertControllable()).rejects.toMatchObject({
      level: "host_permissions_required",
    });
  });

  it("does not hide that another extension controls the blocking route", async () => {
    const browser = nativeBrowser("chromium");
    browser.takeProxy();
    await expect(browser.proxy.ensureBlockingConfiguration()).rejects.toMatchObject({
      level: "controlled_by_other_extensions",
    });
  });
});
