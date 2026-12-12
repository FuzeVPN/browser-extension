// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../../src/core/api/types";
import { ProxyAuthHandler } from "../../../src/platform/chromium/proxy-auth";
import { NOW, authenticatedState, createHarness, proxySession } from "./helpers";
import { captureProxyAuthRequest } from "./proxy-auth-fixture";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function challenge(session: ProxySession, requestId: string) {
  return {
    isProxy: true,
    requestId,
    tabId: 1,
    challenger: { host: session.host, port: session.port },
  } as chrome.webRequest.OnAuthRequiredDetails;
}

/** One request whose credentials the proxy refuses: a first 407, then a repeated one. */
async function refuse(handler: ProxyAuthHandler, session: ProxySession, requestId: string) {
  expect((await handler.handle(challenge(session, requestId))).authCredentials).toEqual({
    username: session.username,
    password: session.password,
  });
  await expect(handler.handle(challenge(session, requestId))).resolves.toEqual({ cancel: true });
}

describe("a proxy session refused again after its first rejection report", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("releases a stalled verification and ignores its result after a later report", async () => {
    const session = proxySession();
    const stalled = deferred();
    let resumed = false;
    const onAuthenticationFailure = vi.fn(async () => undefined);
    const handler = new ProxyAuthHandler({
      getSession: async () => session,
      isConfiguredProxyChallenge: async (target) => {
        // Only the report verifies the session object itself.
        if (target === session && !resumed) await stalled.promise;
        return true;
      },
      wasUsedProxyChallenge: async () => true,
      isSessionCurrent: () => true,
      onAuthenticationFailure,
      now: () => NOW,
    });
    const captured = await captureProxyAuthRequest(handler, "first", session);
    vi.useFakeTimers();
    try {
      await refuse(handler, session, "first");
      await vi.advanceTimersByTimeAsync(16_000);
      expect(onAuthenticationFailure).not.toHaveBeenCalled();
      resumed = true;
      captured.start("second");
      await refuse(handler, session, "second");
      await vi.advanceTimersByTimeAsync(1);
      expect(onAuthenticationFailure).toHaveBeenCalledExactlyOnceWith(session);
      stalled.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(onAuthenticationFailure).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the later rejection of a session its owner kept", async () => {
    const session = proxySession();
    const onAuthenticationFailure = vi.fn(async () => undefined);
    const handler = new ProxyAuthHandler({
      getSession: async () => session,
      isConfiguredProxyChallenge: async () => true,
      wasUsedProxyChallenge: async () => true,
      isSessionCurrent: () => true,
      onAuthenticationFailure,
      now: () => NOW,
    });
    const captured = await captureProxyAuthRequest(handler, "first", session);

    await refuse(handler, session, "first");
    await vi.waitFor(() => expect(onAuthenticationFailure).toHaveBeenCalledOnce());
    await onAuthenticationFailure.mock.results[0]?.value;

    // The owner handled that report and kept the session, which is refused again.
    captured.start("second");
    await refuse(handler, session, "second");
    await vi.waitFor(() => expect(onAuthenticationFailure).toHaveBeenCalledTimes(2));
  });

  it("fails a session whose first report the controller dropped for a permission event", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const session = (await h.controller.getActiveSession())!;
    const onAuthenticationFailure = vi.fn((refused: ProxySession) =>
      h.controller.handleProxyAuthenticationFailure(refused),
    );
    const handler = new ProxyAuthHandler({
      getSession: () => h.controller.getActiveSession(),
      isConfiguredProxyChallenge: (challenger) => h.proxy.isConfiguredProxyChallenge(challenger),
      wasUsedProxyChallenge: async () => true,
      isSessionCurrent: (candidate) => h.controller.isSessionCurrentForProxyAuth(candidate),
      onAuthenticationFailure,
      now: () => NOW,
    });
    const captured = await captureProxyAuthRequest(handler, "first", session);

    // The controller is verifying the reported session when a permission event arrives.
    const verifying = deferred();
    const release = deferred();
    const isActiveConfiguration = h.proxy.isActiveConfiguration.bind(h.proxy);
    vi.spyOn(h.proxy, "isActiveConfiguration").mockImplementationOnce(async (candidate) => {
      verifying.resolve();
      await release.promise;
      return isActiveConfiguration(candidate);
    });
    const suspend = vi.spyOn(h.safety, "suspend");
    await refuse(handler, session, "first");
    await verifying.promise;
    const permissions = h.controller.handleProxyPermissionsChanged();
    await vi.waitFor(() => expect(suspend).toHaveBeenCalled());
    release.resolve();
    await permissions;
    await onAuthenticationFailure.mock.results[0]?.value;

    // The permission check superseded the report and retained the session.
    expect(onAuthenticationFailure).toHaveBeenCalledOnce();
    expect(h.controller.getSnapshot()).toMatchObject({
      status: "connected",
      protected: true,
      error: null,
    });
    expect((await h.controller.getActiveSession())?.id).toBe(session.id);
    expect(h.controller.isSessionCurrentForProxyAuth(session)).toBe(true);

    // The proxy still refuses those credentials on the next request.
    captured.start("second");
    await refuse(handler, session, "second");
    await vi.waitFor(() => expect(onAuthenticationFailure).toHaveBeenCalledTimes(2));
    await onAuthenticationFailure.mock.results[1]?.value;
    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "proxy_authentication_failed",
    });
  });

  it("fails the session on its first undisturbed report", async () => {
    const h = createHarness({ persisted: authenticatedState() });
    await h.controller.initialize();
    expect(await h.controller.connect("frankfurt-01")).toEqual({ ok: true });
    const session = (await h.controller.getActiveSession())!;
    const onAuthenticationFailure = vi.fn((refused: ProxySession) =>
      h.controller.handleProxyAuthenticationFailure(refused),
    );
    const handler = new ProxyAuthHandler({
      getSession: () => h.controller.getActiveSession(),
      isConfiguredProxyChallenge: (challenger) => h.proxy.isConfiguredProxyChallenge(challenger),
      wasUsedProxyChallenge: async () => true,
      isSessionCurrent: (candidate) => h.controller.isSessionCurrentForProxyAuth(candidate),
      onAuthenticationFailure,
      now: () => NOW,
    });
    await captureProxyAuthRequest(handler, "first", session);

    await refuse(handler, session, "first");
    await vi.waitFor(() => expect(onAuthenticationFailure).toHaveBeenCalledOnce());
    await onAuthenticationFailure.mock.results[0]?.value;

    expect(h.controller.getSnapshot()).toMatchObject({
      protected: false,
      error: "proxy_authentication_failed",
    });
    expect(h.controller.isSessionCurrentForProxyAuth(session)).toBe(false);
  });
});
