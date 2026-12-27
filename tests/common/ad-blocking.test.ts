// SPDX-License-Identifier: MPL-2.0

import { readdirSync, readFileSync } from "node:fs";
import { ApiClient, ApiError, NetworkError } from "../../src/core/api/client";
import {
  AD_BLOCKING_LEVELS,
  decodeAdBlocking,
  type AdBlockingChange,
  type AdBlockingChoice,
} from "../../src/core/api/types";
import { isExtensionRequest } from "../../src/core/shared/messages";
import { EMPTY_AD_BLOCKING, EMPTY_SNAPSHOT } from "../../src/core/shared/state";
import { EMPTY_PERSISTED_STATE } from "../../src/core/storage/storage";
import { authenticatedState, createHarness, PROFILE, UNAUTHORIZED } from "./helpers";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("the reply of the service about the ad blocker", () => {
  it("is the choice of the account, its level and whether the service applies it", () => {
    expect(
      decodeAdBlocking({ ad_blocking: true, available: false, updated_at: null, level: "light" }),
    ).toEqual({ enabled: true, level: "light", available: false });
    expect(
      decodeAdBlocking({
        ad_blocking: false,
        available: true,
        updated_at: "2026-11-25T13:09:00Z",
        level: "hard",
      }),
    ).toEqual({ enabled: false, level: "hard", available: true });
  });

  it.each([
    ["nothing", null],
    ["a list", [true, true]],
    ["no choice", { available: true, level: "light" }],
    ["no availability", { ad_blocking: true, level: "light" }],
    ["no level", { ad_blocking: true, available: true }],
    ["a choice which is not a boolean", { ad_blocking: "true", available: true, level: "light" }],
    ["an availability which is not a boolean", { ad_blocking: true, available: 1, level: "light" }],
    ["an unknown level", { ad_blocking: true, available: true, level: "extreme" }],
    ["a level in capitals", { ad_blocking: true, available: true, level: "Light" }],
  ])("is refused when it holds %s", (_name, value) => {
    expect(decodeAdBlocking(value)).toBeNull();
  });
});

describe("the requests of the API client about the ad blocker", () => {
  const reply = (body: unknown, status = 200, headers?: Record<string, string>) =>
    new Response(JSON.stringify(body), { status, headers });
  const client = (fetchMock: typeof fetch) =>
    new ApiClient(fetchMock, "https://api.fuzevpn.com", 1_000);

  it("reads the choice with the credential of the account", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        reply({ ad_blocking: true, available: true, updated_at: null, level: "medium" }),
      );
    await expect(client(fetchMock).getAdBlocking("account-token")).resolves.toEqual({
      enabled: true,
      level: "medium",
      available: true,
    });
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.fuzevpn.com/v1/me/dns-filter/profile");
    expect(request?.method).toBe("GET");
    expect(request?.body).toBeUndefined();
    expect(new Headers(request?.headers).get("Authorization")).toBe("Bearer account-token");
  });

  it.each([
    { enabled: true, level: "light" },
    { enabled: false, level: "medium" },
    { enabled: true, level: "hard" },
  ] as const)("writes the choice $enabled, $level as the whole body", async (choice) => {
    const { enabled, level } = choice;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        reply({ ad_blocking: enabled, available: true, updated_at: "2026-11-25", level }),
      );
    // The service refuses any other field: nothing else of what is held is sent.
    const held = { ...choice, available: true };
    await expect(client(fetchMock).setAdBlocking("account-token", held)).resolves.toEqual(held);
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.fuzevpn.com/v1/me/dns-filter/profile");
    expect(request?.method).toBe("PUT");
    expect(request?.body).toBe(JSON.stringify({ ad_blocking: enabled, level }));
    expect(new Headers(request?.headers).get("Content-Type")).toBe("application/json");
    expect(new Headers(request?.headers).get("Authorization")).toBe("Bearer account-token");
  });

  it("reports a refusal of the service with its code", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(reply({ error: "rate_limited" }, 429, { "Retry-After": "12" }));
    await expect(
      client(fetchMock).setAdBlocking("account-token", { enabled: true, level: "light" }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    } satisfies Partial<ApiError>);
  });

  it("refuses a reply it cannot read rather than guess a choice", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(reply({ ad_blocking: true, available: true }));
    await expect(client(fetchMock).getAdBlocking("account-token")).rejects.toMatchObject({
      kind: "invalid_response",
    } satisfies Partial<NetworkError>);
  });
});

describe("the commands of the popup about the ad blocker", () => {
  it("accepts a read, and a change which says the choice and nothing else", () => {
    expect(isExtensionRequest({ type: "refresh_ad_blocking" })).toBe(true);
    expect(isExtensionRequest({ type: "set_ad_blocking", enabled: true })).toBe(true);
    expect(isExtensionRequest({ type: "set_ad_blocking", enabled: false })).toBe(true);
    for (const level of AD_BLOCKING_LEVELS)
      expect(isExtensionRequest({ type: "set_ad_blocking_level", level })).toBe(true);
  });

  it.each([
    ["no choice", { type: "set_ad_blocking" }],
    ["a choice which is not a boolean", { type: "set_ad_blocking", enabled: "true" }],
    ["another field", { type: "set_ad_blocking", enabled: true, available: false }],
    ["the level beside the switch", { type: "set_ad_blocking", enabled: true, level: "hard" }],
    ["no level", { type: "set_ad_blocking_level" }],
    ["an unknown level", { type: "set_ad_blocking_level", level: "extreme" }],
    ["a level which is not a text", { type: "set_ad_blocking_level", level: ["light"] }],
    [
      "the switch beside the level",
      { type: "set_ad_blocking_level", level: "hard", enabled: true },
    ],
  ])("refuses a change with %s", (_name, request) => {
    expect(isExtensionRequest(request)).toBe(false);
  });
});

describe("the ad blocker of the account in the background", () => {
  const signedIn = () => createHarness({ persisted: authenticatedState() });

  it("is not known before it has been read", async () => {
    const h = signedIn();
    await h.controller.initialize();
    expect(h.controller.getSnapshot().adBlocking).toEqual(EMPTY_AD_BLOCKING);
    expect(h.api.adBlockingCalls).toEqual([]);
  });

  it("reads the choice of the account and publishes it", async () => {
    const h = signedIn();
    h.api.adBlocking = { enabled: true, level: "light", available: true };
    expect(await h.controller.refreshAdBlocking()).toEqual({ ok: true });
    expect(h.controller.getSnapshot().adBlocking).toEqual({
      enabled: true,
      level: "light",
      available: true,
    });
    expect(h.api.adBlockingCalls).toEqual(["read"]);
  });

  it("records a change and publishes what the service answers", async () => {
    const h = signedIn();
    expect(await h.controller.setAdBlocking({ enabled: true })).toEqual({ ok: true });
    expect(h.api.adBlockingCalls).toEqual(["read", { enabled: true, level: "light" }]);
    expect(h.controller.getSnapshot().adBlocking).toEqual({
      enabled: true,
      level: "light",
      available: true,
    });
    expect(await h.controller.setAdBlocking({ enabled: false })).toEqual({ ok: true });
    expect(h.controller.getSnapshot().adBlocking).toEqual({
      enabled: false,
      level: "light",
      available: true,
    });
  });

  it.each<[string, AdBlockingChange, Partial<AdBlockingChoice>]>([
    ["the switch", { enabled: false }, { enabled: false, level: "hard" }],
    ["the level", { level: "medium" }, { enabled: true, level: "medium" }],
  ])(
    "changes %s alone, keeping what another device chose meanwhile",
    async (_name, change, sent) => {
      const h = signedIn();
      await h.controller.refreshAdBlocking();
      // Another device of the account turned it on, at its strongest level.
      h.api.adBlocking = { enabled: true, level: "hard", available: true };
      h.api.adBlockingCalls = [];
      expect(await h.controller.setAdBlocking(change)).toEqual({ ok: true });
      expect(h.api.adBlockingCalls).toEqual(["read", sent]);
      expect(h.controller.getSnapshot().adBlocking).toEqual({ ...sent, available: true });
    },
  );

  it("leaves out the levels which a newer one replaces before they are written", async () => {
    const h = signedIn();
    await h.controller.initialize();
    const first = h.controller.setAdBlocking({ level: "medium" });
    const second = h.controller.setAdBlocking({ level: "hard" });
    const last = h.controller.setAdBlocking({ level: "medium" });
    expect(await Promise.all([first, second, last])).toEqual([
      { ok: false, superseded: true },
      { ok: false, superseded: true },
      { ok: true },
    ]);
    expect(h.api.adBlockingCalls.filter((call) => call !== "read")).toEqual([
      { enabled: false, level: "medium" },
    ]);
  });

  it.each([
    ["recorded", { ok: true }],
    ["lost", { ok: false, commandError: "network_error" }],
  ])(
    "writes the last level after one already on its way, whose answer is %s",
    async (outcome, result) => {
      const h = signedIn();
      h.api.adBlocking = { enabled: true, level: "light", available: true };
      const written = deferred<undefined>();
      vi.spyOn(h.api, "setAdBlocking").mockImplementationOnce(async (_token, choice) => {
        // The service records it, whatever becomes of its answer.
        h.api.adBlocking = { ...h.api.adBlocking, ...choice };
        await written.promise;
        if (outcome === "lost") throw new NetworkError("network");
        return { ...h.api.adBlocking };
      });
      const first = h.controller.setAdBlocking({ level: "medium" });
      await settle();
      const last = h.controller.setAdBlocking({ level: "light" });
      written.resolve(undefined);
      expect(await first).toEqual(result);
      expect(await last).toEqual({ ok: true });
      expect(h.api.adBlocking.level).toBe("light");
      expect(h.controller.getSnapshot().adBlocking?.level).toBe("light");
    },
  );

  it("never leaves out the switch for a level, nor a level for the switch", async () => {
    const h = signedIn();
    await h.controller.initialize();
    const results = await Promise.all([
      h.controller.setAdBlocking({ level: "hard" }),
      h.controller.setAdBlocking({ enabled: true }),
      h.controller.refreshAdBlocking(),
    ]);
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(h.api.adBlocking).toEqual({ enabled: true, level: "hard", available: true });
  });

  it("writes nothing when the choice it would complete cannot be read", async () => {
    const h = signedIn();
    await h.controller.refreshAdBlocking();
    vi.spyOn(h.api, "getAdBlocking").mockRejectedValueOnce(new NetworkError("network"));
    h.api.adBlockingCalls = [];
    expect(await h.controller.setAdBlocking({ level: "hard" })).toEqual({
      ok: false,
      commandError: "network_error",
    });
    expect(h.api.adBlockingCalls).toEqual([]);
    expect(h.controller.getSnapshot().adBlocking?.level).toBe("light");
  });

  it("keeps the choice shown when only the writing is refused", async () => {
    const h = signedIn();
    await h.controller.refreshAdBlocking();
    vi.spyOn(h.api, "setAdBlocking").mockRejectedValueOnce(new ApiError("rate_limited", 429, 12));
    expect(await h.controller.setAdBlocking({ level: "hard" })).toMatchObject({
      ok: false,
      commandError: "rate_limited",
    });
    expect(h.controller.getSnapshot().adBlocking).toEqual({
      enabled: false,
      level: "light",
      available: true,
    });
  });

  it("writes nothing for an account which leaves between the reading and the writing", async () => {
    const h = signedIn();
    await h.controller.initialize();
    const answer = deferred<AdBlockingChoice>();
    vi.spyOn(h.api, "getAdBlocking").mockImplementationOnce(() => answer.promise);
    const change = vi.spyOn(h.api, "setAdBlocking");
    const pending = h.controller.setAdBlocking({ level: "hard" });
    await settle();
    await h.controller.logout();
    answer.resolve({ enabled: true, level: "light", available: true });
    expect(await pending).toEqual({ ok: false, superseded: true });
    expect(change).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot().adBlocking).toEqual(EMPTY_AD_BLOCKING);
  });

  it("says when the service has turned the blocker off for everyone", async () => {
    const h = signedIn();
    h.api.adBlocking = { enabled: true, level: "light", available: false };
    await h.controller.refreshAdBlocking();
    expect(h.controller.getSnapshot().adBlocking).toEqual({
      enabled: true,
      level: "light",
      available: false,
    });
  });

  it.each([
    ["the network", new NetworkError("network"), { commandError: "network_error" }],
    [
      "a limit of the service",
      new ApiError("rate_limited", 429, 12),
      { commandError: "rate_limited", commandRetryAfterSeconds: 12 },
    ],
    ["a service without the route", new ApiError("not_found", 404), { commandError: "not_found" }],
    [
      "an unreadable reply",
      new NetworkError("invalid_response"),
      { commandError: "invalid_response" },
    ],
  ])(
    "reports a failure of %s to its caller, and changes nothing else",
    async (_name, error, result) => {
      const h = signedIn();
      h.api.adBlocking = { enabled: true, level: "light", available: true };
      await h.controller.refreshAdBlocking();
      const before = h.controller.getSnapshot();
      h.api.adBlockingError = error;

      expect(await h.controller.setAdBlocking({ enabled: false })).toEqual({
        ok: false,
        ...result,
      });
      expect(await h.controller.refreshAdBlocking()).toEqual({ ok: false, ...result });
      // Neither the connection nor its error is concerned, and the choice shown stays.
      expect(h.controller.getSnapshot()).toEqual(before);
      expect(h.controller.getSnapshot().error).toBeNull();
    },
  );

  it("signs the account out when its credential is refused", async () => {
    const h = signedIn();
    h.api.adBlockingError = UNAUTHORIZED;
    expect(await h.controller.setAdBlocking({ enabled: true })).toEqual({
      ok: false,
      commandError: "unauthorized",
    });
    expect(h.storage.persisted).toEqual(EMPTY_PERSISTED_STATE);
    expect(h.controller.getSnapshot()).toEqual({ ...EMPTY_SNAPSHOT, error: "unauthorized" });
  });

  it("sends its requests one after the other, in the order they were asked", async () => {
    const h = signedIn();
    await h.controller.initialize();
    const recorded = deferred<AdBlockingChoice>();
    vi.spyOn(h.api, "setAdBlocking").mockImplementationOnce(() => recorded.promise);
    const change = h.controller.setAdBlocking({ enabled: true });
    const read = h.controller.refreshAdBlocking();
    await settle();
    // A read sent now could be answered before the change is recorded.
    expect(h.api.adBlockingCalls).toEqual(["read"]);

    h.api.adBlocking = { enabled: true, level: "light", available: true };
    recorded.resolve({ enabled: true, level: "light", available: true });
    expect(await change).toEqual({ ok: true });
    expect(await read).toEqual({ ok: true });
    expect(h.api.adBlockingCalls).toEqual(["read", "read"]);
    expect(h.controller.getSnapshot().adBlocking).toEqual({
      enabled: true,
      level: "light",
      available: true,
    });
  });

  it("goes on after a request which failed", async () => {
    const h = signedIn();
    h.api.adBlockingError = new NetworkError("network");
    expect((await h.controller.refreshAdBlocking()).ok).toBe(false);
    h.api.adBlockingError = null;
    expect(await h.controller.setAdBlocking({ enabled: true })).toEqual({ ok: true });
  });

  it("abandons a request which a sign-out overtakes, and forgets the choice", async () => {
    const h = signedIn();
    h.api.adBlocking = { enabled: true, level: "light", available: true };
    await h.controller.refreshAdBlocking();
    const answered = deferred<AdBlockingChoice>();
    vi.spyOn(h.api, "getAdBlocking").mockImplementationOnce(() => answered.promise);
    const read = h.controller.refreshAdBlocking();
    await settle();

    await h.controller.logout();
    expect(h.controller.getSnapshot().adBlocking).toEqual(EMPTY_AD_BLOCKING);
    answered.resolve({ enabled: true, level: "light", available: true });
    expect(await read).toEqual({ ok: false, superseded: true });
    expect(h.controller.getSnapshot().adBlocking).toEqual(EMPTY_AD_BLOCKING);
  });

  it("never shows the choice of an account for another one", async () => {
    const h = signedIn();
    h.api.adBlocking = { enabled: true, level: "light", available: true };
    await h.controller.refreshAdBlocking();
    expect(h.controller.getSnapshot().adBlocking?.enabled).toBe(true);

    // The service now answers for another account under the same credential.
    h.api.profile = { ...PROFILE, userId: "another-account" };
    await h.controller.refreshAccount();
    expect(h.controller.getSnapshot().adBlocking).toEqual(EMPTY_AD_BLOCKING);
  });

  it("drops queued changes if the same credential starts referring to another account", async () => {
    const h = signedIn();
    await h.controller.initialize();
    const answer = deferred<AdBlockingChoice>();
    vi.spyOn(h.api, "getAdBlocking").mockImplementationOnce(() => answer.promise);
    const change = vi.spyOn(h.api, "setAdBlocking");
    const reading = h.controller.refreshAdBlocking();
    const pending = h.controller.setAdBlocking({ enabled: true });
    await settle();
    h.api.profile = { ...PROFILE, userId: "another-account" };
    await h.controller.refreshAccount();
    answer.resolve({ enabled: false, level: "light", available: true });
    expect(await reading).toMatchObject({ ok: false, superseded: true });
    expect(await pending).toMatchObject({ ok: false, superseded: true });
    expect(change).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot().adBlocking).toEqual(EMPTY_AD_BLOCKING);
  });
});

describe("the texts of the levels", () => {
  const root = new URL("../../assets/_locales/", import.meta.url);
  const languages = readdirSync(root);

  it("are held for every language of the extension", () => {
    expect(languages).toHaveLength(70);
  });

  it.each(languages)("name three levels and the one to return to in %s", (language) => {
    const catalog = JSON.parse(
      readFileSync(new URL(`${language}/messages.json`, root), "utf8"),
    ) as Record<string, { message: string } | undefined>;
    const text = (key: string) => catalog[key]?.message ?? "";
    const names = ["adBlockerLight", "adBlockerMedium", "adBlockerHard"].map(text);
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(3);
    for (const name of names) expect(name).toMatch(/^\S.{0,17}$/u);
    // The advice sends back to a level: it has to be found under that very name.
    expect(text("adBlockerLevelTip").toLowerCase()).toContain(names[0]!.toLowerCase());
    const explanations = ["adBlockerLightHelp", "adBlockerMediumHelp", "adBlockerHardHelp"];
    expect(new Set(explanations.map(text)).size).toBe(3);
    for (const key of [
      ...explanations,
      "adBlockerLevel",
      "adBlockerRecommended",
      "adBlockerAccountWide",
    ])
      expect(text(key), key).toMatch(/^\S.*\S$/u);
  });
});
