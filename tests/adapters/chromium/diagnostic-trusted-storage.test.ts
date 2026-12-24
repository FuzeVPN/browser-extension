// SPDX-License-Identifier: MPL-2.0

import { DiagnosticService } from "../../../src/core/diagnostics/service";
import { EMPTY_NETWORK_OBSERVATION } from "../../../src/core/shared/network";
import { EMPTY_SNAPSHOT } from "../../../src/core/shared/state";

const SAFETY = {
  blockingScope: "none",
  trafficBlocked: false,
  filterActive: false,
  webRtcProtected: false,
} as const;

function area() {
  return {
    get: vi.fn(async () => ({})),
    set: vi.fn(async () => undefined),
    setAccessLevel: vi.fn(async () => undefined),
  };
}

function setup() {
  const storage = { local: area(), session: area() };
  vi.stubGlobal("chrome", {
    runtime: { id: "abcdefghijklmnopabcdefghijklmnop" },
    storage,
    alarms: {
      create: async () => undefined,
      get: async (name: string) => ({ name }),
      clear: async () => true,
    },
  });
  const service = new DiagnosticService({
    read: () => ({
      snapshot: structuredClone(EMPTY_SNAPSHOT),
      safety: { ...SAFETY },
      reconnectAttempts: 0,
      proxyCreationUncertain: false,
      proxyCleanupUncertain: false,
    }),
    inspectSafety: async () => ({ ...SAFETY }),
    inspectWebRtc: async () => false,
    getProxyControl: async () => "controllable_by_this_extension",
    verifyProxy: async () => null,
    probe: async () => ({ ...EMPTY_NETWORK_OBSERVATION }),
    now: () => Date.now(),
    getAccount: () => null,
    canSendDiagnostics: async () => true,
    language: () => "en",
    version: () => "1.1.12",
    onChanged: () => undefined,
    environment: async () => ({ browser_name: "chrome" }),
  });
  return { service, storage };
}

describe("the restriction of the diagnostic storage to extension pages", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("OK ECH4 A storage restriction which never answers leaves the diagnostics page an answer and nothing stored", async () => {
    const f = setup();
    f.storage.session.setAccessLevel.mockImplementationOnce(() => new Promise(() => undefined));
    let answer: unknown;
    void f.service.handle({ type: "diagnostics_state" }).then((reply) => {
      answer = reply;
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(answer).toMatchObject({ ok: true, state: { draftsUnavailable: true } });
    // Without the restriction, no diagnostic data is read or written.
    for (const { get, set } of Object.values(f.storage)) {
      expect(get).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    }

    const next = f.service.handle({ type: "diagnostics_state" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await next).state.draftsUnavailable ?? false).toBe(false);
    expect(f.storage.session.setAccessLevel).toHaveBeenCalledTimes(2);
  });
});
