// SPDX-License-Identifier: MPL-2.0

import {
  ApiClient,
  ApiError,
  NetworkError,
  ProxyCreationUncertainError,
} from "../../src/core/api/client";
import { API_TIMEOUT_MS, CREATION_REPEAT_WINDOW_MS } from "../../src/core/shared/config";

const START = Date.parse("2026-12-26T12:00:00Z");
const proof = {
  deviceId: "device",
  deviceTimestamp: START / 1_000,
  deviceNonce: "nonce-of-the-first-request",
  deviceSignature: "signature",
};

/**
 * The service: it notes the proof and the session in one transaction, and refuses a proof
 * which it already noted.
 */
function service() {
  const nonces = new Set<string>();
  const sessions: string[] = [];
  return {
    sessions,
    create(init?: RequestInit): Response {
      const body = JSON.parse(init?.body as string) as { device_nonce: string };
      if (nonces.has(body.device_nonce))
        return Response.json({ error: "device_proof_replayed" }, { status: 409 });
      nonces.add(body.device_nonce);
      sessions.push(`session-${String(sessions.length + 1)}`);
      return Response.json(
        {
          id: sessions.at(-1),
          location_id: "fr",
          scheme: "https",
          host: "proxy.example",
          port: 443,
          username: "user",
          password: "password",
          issued_at: "2026-12-26T12:00:00Z",
          expires_at: "2026-12-26T12:10:00Z",
          refresh_after_seconds: 510,
        },
        { status: 201 },
      );
    },
  };
}

async function outcome<T>(request: Promise<T>) {
  const settled: { value?: T; error?: unknown; after?: number } = {};
  void request.then(
    (value) => Object.assign(settled, { value, after: Date.now() - START }),
    (error: unknown) => Object.assign(settled, { error, after: Date.now() - START }),
  );
  await vi.advanceTimersByTimeAsync(CREATION_REPEAT_WINDOW_MS + 2 * API_TIMEOUT_MS);
  return settled;
}

describe("session request which gets no answer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => vi.useRealTimers());

  it("OK ATT2 a session request cut for a moment is sent again with the same proof", async () => {
    const server = service();
    let requests = 0;
    const client = new ApiClient(async (_input, init) => {
      requests += 1;
      if (requests <= 2) throw new TypeError("Failed to fetch");
      return server.create(init);
    });
    const { value, after } = await outcome(client.createProxySession("token", "fr", proof));
    expect(value?.id).toBe("session-1");
    expect(server.sessions).toHaveLength(1);
    expect(after).toBe(4_000);
  });

  it("OK ATT2 a request sent again never leads to a second session", async () => {
    const server = service();
    const statuses: number[] = [];
    const client = new ApiClient(async (_input, init) => {
      const response = server.create(init);
      statuses.push(response.status);
      if (statuses.length === 1) throw new TypeError("Failed to fetch");
      return response;
    });
    const { error } = await outcome(client.createProxySession("token", "fr", proof));
    // The refusal of the second one is not taken for the outcome of the first.
    expect(error).toBeInstanceOf(ProxyCreationUncertainError);
    expect(statuses).toEqual([201, 409]);
    expect(server.sessions).toHaveLength(1);
  });

  it.each([
    [400, "bad_request"],
    [401, "unauthorized"],
    [403, "device_proof_invalid"],
    [429, "rate_limited"],
    [503, "capacity_unavailable"],
  ])("stays uncertain when the repeat is refused with %i", async (status, code) => {
    let requests = 0;
    const client = new ApiClient(async () => {
      requests += 1;
      if (requests === 1) throw new TypeError("Failed to fetch");
      return Response.json({ error: code }, { status });
    });
    const { error } = await outcome(client.createProxySession("token", "fr", proof));
    expect(error).toBeInstanceOf(ProxyCreationUncertainError);
    expect(requests).toBe(2);
  });

  it.each([
    [
      "a refusal",
      () => Response.json({ error: "subscription_required" }, { status: 402 }),
      ApiError,
    ],
    [
      "a failure of the server",
      () => new Response("", { status: 502 }),
      ProxyCreationUncertainError,
    ],
    ["an answer cut short", () => new Response("{", { status: 201 }), ProxyCreationUncertainError],
  ])("is not sent again after %s", async (_name, answer, kind) => {
    const fetcher = vi.fn<typeof fetch>(async () => answer());
    const { error } = await outcome(
      new ApiClient(fetcher).createProxySession("token", "fr", proof),
    );
    expect(error).toBeInstanceOf(kind);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("gives up in time while the network stays down or silent", async () => {
    const down = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    const refused = await outcome(new ApiClient(down).createProxySession("token", "fr", proof));
    expect(refused.error).toBeInstanceOf(ProxyCreationUncertainError);
    expect(refused.after).toBe(10_000);
    expect(down).toHaveBeenCalledTimes(4);

    vi.setSystemTime(START);
    const silent = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
        }),
    );
    const timedOut = await outcome(new ApiClient(silent).createProxySession("token", "fr", proof));
    expect(timedOut.error).toBeInstanceOf(ProxyCreationUncertainError);
    expect(timedOut.after).toBeLessThanOrEqual(CREATION_REPEAT_WINDOW_MS + API_TIMEOUT_MS);
    // Its proof, whose date the server accepts for two minutes, is still good at the last one.
    expect(silent.mock.calls.length).toBeGreaterThan(1);
  });

  it("is not sent again when its session stops being wanted before it fails", async () => {
    const wanted = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async () => {
      wanted.abort();
      throw new TypeError("Failed to fetch");
    });
    const { error, after } = await outcome(
      new ApiClient(fetcher).createProxySession("token", "fr", proof, undefined, wanted.signal),
    );
    expect(error).toBeInstanceOf(ProxyCreationUncertainError);
    expect(after).toBe(0);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("is not sent again once its session is no longer wanted", async () => {
    const wanted = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    setTimeout(() => wanted.abort(), 500);
    const { error, after } = await outcome(
      new ApiClient(fetcher).createProxySession("token", "fr", proof, undefined, wanted.signal),
    );
    expect(error).toBeInstanceOf(ProxyCreationUncertainError);
    expect(after).toBe(500);
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe("list of the sessions of an account", () => {
  const row = {
    id: "session-1",
    device_id: "device",
    location_id: "fr",
    status: "active",
    issued_at: "2026-12-26T12:00:00Z",
    expires_at: "2026-12-26T12:10:00Z",
  };
  const list = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
    new ApiClient(async () => Response.json(body, { status, headers })).getProxySessions("token");

  it("carries the time of the server", async () => {
    const date = new Date();
    date.setMilliseconds(0);
    await expect(
      list(
        { sessions: [row, { ...row, id: "session-0", device_id: undefined, status: "revoked" }] },
        { Date: date.toUTCString() },
      ),
    ).resolves.toEqual({
      sessions: [
        { id: "session-1", deviceId: "device", active: true, issuedAt: row.issued_at },
        { id: "session-0", deviceId: null, active: false, issuedAt: row.issued_at },
      ],
      serverTime: date.getTime(),
    });
  });

  it("has no time when the answer comes from a copy or does not say it", async () => {
    const Date_ = new Date().toUTCString();
    await expect(list({ sessions: [] }, { Date: Date_, Age: "3" })).resolves.toEqual({
      sessions: [],
      serverTime: null,
    });
    await expect(list({ sessions: [] })).resolves.toMatchObject({ serverTime: null });
  });

  it.each([
    ["no list", {}],
    ["an unreadable row", { sessions: [row, { ...row, issued_at: "yesterday" }] }],
    ["a row without its identifier", { sessions: [{ ...row, id: "" }] }],
    ["a row without its state", { sessions: [{ ...row, status: undefined }] }],
  ])("says nothing with %s", async (_name, body) => {
    await expect(list(body)).rejects.toEqual(new NetworkError("invalid_response"));
  });
});
