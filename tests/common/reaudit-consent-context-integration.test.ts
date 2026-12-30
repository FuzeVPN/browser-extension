// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { DiagnosticService, DIAGNOSTIC_DELIVERY_KEY } from "../../src/core/diagnostics/service";
import type { DiagnosticAccount } from "../../src/core/diagnostics/delivery";
import type { DiagnosticReadModel } from "../../src/core/diagnostics/collector";
import {
  isDiagnosticRequest,
  type DiagnosticResponse,
  type DiagnosticUiState,
  type DiagnosticWorkerRequest,
} from "../../src/core/shared/diagnostics-ui";
import {
  parseDiagnosticReport,
  serializeDiagnosticReport,
  type DiagnosticReport,
} from "../../src/core/shared/diagnostic-report";
import { withReadDeadline } from "../../src/core/shared/read-deadline";
import { EMPTY_SNAPSHOT } from "../../src/core/shared/state";
import { EMPTY_NETWORK_OBSERVATION } from "../../src/core/shared/network";
import { DiagnosticConnection, diagnosticErrorKey } from "../../src/ui/diagnostics-page/client";
import { requestDiagnosticsConsent } from "../../src/platform/firefox/data-consent";

const NOW = Date.parse("2026-10-27T12:00:00Z");
const accountA: DiagnosticAccount = {
  ownerId: "consent-owner-a",
  token: "synthetic-token-a",
  generation: 1,
  expiresAt: NOW + 3_600_000,
};
const accountB: DiagnosticAccount = {
  ownerId: "consent-owner-b",
  token: "synthetic-token-b",
  generation: 2,
  expiresAt: NOW + 3_600_000,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function profile(account: DiagnosticAccount | null) {
  return account
    ? { userId: account.ownerId, email: "", firstName: "", lastName: "", countryCode: "FR" }
    : null;
}

async function fixture() {
  let account: DiagnosticAccount | null = { ...accountA };
  let permissionGranted = false;
  const permissionPrompt = deferred<boolean>();
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const broadcasts: DiagnosticUiState[] = [];
  let pageListener: ((state: DiagnosticUiState) => void) | undefined;
  const model: DiagnosticReadModel = {
    snapshot: {
      ...structuredClone(EMPTY_SNAPSHOT),
      status: "disconnected",
      profile: profile(account),
    },
    safety: {
      blockingScope: "none",
      trafficBlocked: false,
      filterActive: false,
      webRtcProtected: false,
    },
    reconnectAttempts: 0,
    proxyCreationUncertain: false,
    proxyCleanupUncertain: false,
  };
  const area = (data: Record<string, unknown>) => ({
    get: vi.fn(async (key: string) => ({ [key]: structuredClone(data[key]) })),
    set: vi.fn(async (value: Record<string, unknown>) => {
      Object.assign(data, structuredClone(value));
    }),
  });
  const storage = { local: area(local), session: area(session) };
  const alarms = new Map<string, number>();
  const getAllPermissions = vi.fn(async () => ({
    data_collection: permissionGranted ? ["technicalAndInteraction"] : [],
  }));
  const requestPermission = vi.fn(async () => permissionPrompt.promise);
  vi.stubGlobal("browser", {
    storage,
    alarms: {
      create: async (name: string, info: { when: number }) => {
        alarms.set(name, info.when);
      },
      get: async (name: string) =>
        alarms.has(name) ? { name, scheduledTime: alarms.get(name) } : undefined,
      clear: async (name: string) => alarms.delete(name),
    },
    permissions: { getAll: getAllPermissions, request: requestPermission },
  });
  const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
    if (typeof options?.body !== "string") throw new Error("expected_json_report");
    const body = JSON.parse(options.body) as { report_id: string };
    return Response.json(
      {
        report_id: "b1000000-0000-4000-8000-000000000001",
        client_report_id: body.report_id,
        status: "received",
        duplicate: false,
        received_at: new Date(NOW).toISOString(),
        expires_at: new Date(NOW + 86_400_000).toISOString(),
      },
      { status: 201 },
    );
  });
  vi.stubGlobal("fetch", fetcher);
  const dependencies = {
    read: () => structuredClone(model),
    inspectSafety: async () => structuredClone(model.safety),
    inspectWebRtc: async () => false,
    getProxyControl: async () => "controllable_by_this_extension" as const,
    verifyProxy: async () => null,
    probe: async () => ({ ...EMPTY_NETWORK_OBSERVATION }),
    getAccount: () => account,
    now: () => NOW,
    language: () => "fr" as const,
    version: () => "0.9.2",
    environment: async () => ({ browser_name: "chrome" as const }),
    onChanged(state: DiagnosticUiState) {
      broadcasts.push(structuredClone(state));
      pageListener?.(state);
    },
  };
  let service = new DiagnosticService(dependencies);
  await service.initialize();
  await service.delivery.pump();
  const send = vi.fn<(request: DiagnosticWorkerRequest) => Promise<DiagnosticResponse | undefined>>(
    async (request) => service.handle(request),
  );
  const client = new DiagnosticConnection(() => {}, send);
  const receiveCurrent = () =>
    client.receive({ type: "diagnostics_changed", state: service.state() });
  receiveCurrent();
  const switchAccount = (next: DiagnosticAccount | null) => {
    account = next;
    model.snapshot.profile = profile(next);
    model.snapshot.status = next ? "disconnected" : "logged_out";
    service.syncAccount(true);
  };
  const settle = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await service.delivery.pump();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  };
  return {
    client,
    send,
    broadcasts,
    storage,
    local,
    fetcher,
    getAllPermissions,
    requestPermission,
    get service() {
      return service;
    },
    subscribe(listener: (state: DiagnosticUiState) => void) {
      pageListener = listener;
      listener(service.state());
    },
    async prepareDraft() {
      const { workerId, accountEpoch } = service.state();
      if (accountEpoch === undefined) throw new Error("missing_diagnostic_context");
      const result = await service.handle({ type: "diagnostics_run", workerId, accountEpoch });
      if (!result.ok || !result.reportId) throw new Error(result.error ?? "missing_report_id");
      return { ...result, reportId: result.reportId };
    },
    receiveCurrent,
    switchAccount,
    settle,
    grantPrompt: (granted: boolean) => {
      permissionGranted = granted;
      permissionPrompt.resolve(granted);
    },
    setPermission: (granted: boolean) => {
      permissionGranted = granted;
    },
    restart: async () => {
      service = new DiagnosticService(dependencies);
      await service.initialize();
      await service.delivery.pump();
    },
    persistedAutomaticOwners: () => {
      const stored = local[DIAGNOSTIC_DELIVERY_KEY] as
        { accounts: { ownerId: string; automatic: boolean }[] } | undefined;
      return (
        stored?.accounts.filter((value) => value.automatic).map((value) => value.ownerId) ?? []
      );
    },
  };
}

async function consentIntent(f: Awaited<ReturnType<typeof fixture>>, kind: "automatic" | "manual") {
  if (kind === "automatic") return { type: "diagnostics_set_auto", enabled: true } as const;
  const prepared = await f.prepareDraft();
  expect(prepared.ok).toBe(true);
  expect(prepared.reportId).toBeDefined();
  f.receiveCurrent();
  return {
    type: "diagnostics_send",
    reportId: prepared.reportId,
    consent: true,
    noticeVersion: 1,
  } as const;
}

describe("diagnostics consent context across the real UI client and service", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["other-owner", "same-owner-again", "new-worker"] as const)(
    "keeps the current history intact when an outdated page clears it after %s",
    async (boundary) => {
      const f = await fixture();
      f.service.record("connect", { ok: false, commandError: "network_error" });
      await f.settle();
      f.receiveCurrent();
      const origin = f.client.state!;
      if (boundary === "new-worker") await f.restart();
      else {
        f.switchAccount(accountB);
        if (boundary === "same-owner-again") f.switchAccount(accountA);
      }
      f.service.record("refresh_account", { ok: false, commandError: "request_timeout" });
      await f.settle();
      const count = f.service.state().historyCount;
      expect(count).toBeGreaterThan(0);
      const result = await f.client.request({ type: "diagnostics_clear_history" });
      expect(f.send).toHaveBeenLastCalledWith({
        type: "diagnostics_clear_history",
        workerId: origin.workerId,
        accountEpoch: origin.accountEpoch,
      });
      expect(result).toMatchObject({ ok: false, error: "invalid_report" });
      await f.restart();
      expect(f.service.state().historyCount).toBe(count);
    },
  );

  it("retains a failed withdrawal error through a concurrent same-owner history clear", async () => {
    const f = await fixture();
    f.setPermission(true);
    await f.client.request({ type: "diagnostics_set_auto", enabled: true });
    await f.settle();
    const state = f.client.state!;
    const started = deferred<undefined>();
    const release = deferred<undefined>();
    f.storage.local.set.mockImplementationOnce(async () => {
      started.resolve(undefined);
      await release.promise;
      throw new Error("quota");
    });
    const pending = f.client.request({ type: "diagnostics_set_auto", enabled: false });
    await started.promise;
    expect(
      await f.service.handle({
        type: "diagnostics_clear_history",
        workerId: state.workerId,
        accountEpoch: state.accountEpoch,
      }),
    ).toMatchObject({ ok: true });
    f.receiveCurrent();
    expect(f.client.state?.accountEpoch).not.toBe(state.accountEpoch);
    expect(f.client.state?.ownerEpoch).toBe(state.ownerEpoch);
    release.resolve(undefined);
    expect(await pending).toMatchObject({ ok: false, error: "storage_unavailable" });
    expect(f.client.error).toBe("storage_unavailable");
    expect(f.client.state?.autoReporting).toBe(true);
    expect(f.service.delivery.allowsAutomatic(accountA.ownerId)).toBe(false);
  });

  it("keeps a failed history clear visible and retryable when signed out", async () => {
    const f = await fixture();
    f.switchAccount(null);
    f.service.record("refresh_account", { ok: false, commandError: "network_error" });
    await f.settle();
    f.receiveCurrent();
    expect(f.client.state?.historyCount).toBe(1);
    const write = f.storage.session.set.getMockImplementation()!;
    f.storage.session.set.mockImplementation(async (value) => {
      if ("fuzevpnDiagnosticHistory" in value) throw new Error("unavailable");
      await write(value);
    });
    expect(await f.client.request({ type: "diagnostics_clear_history" })).toMatchObject({
      ok: false,
      error: "storage_unavailable",
      state: { historyClearPending: true },
    });
    expect(f.client.error).toBe("storage_unavailable");
    f.storage.session.set.mockImplementation(write);
    expect(await f.client.request({ type: "diagnostics_clear_history" })).toMatchObject({
      ok: true,
    });
    expect(f.client.state?.historyClearPending).toBeUndefined();
    await f.restart();
    expect(f.service.state().historyCount).toBe(0);
  });

  it("explains a refused withdrawal when the click wakes a replacement worker", async () => {
    const f = await fixture();
    f.setPermission(true);
    await f.client.request({ type: "diagnostics_set_auto", enabled: true });
    await f.restart();
    f.send.mockClear();
    const off = { type: "diagnostics_set_auto", enabled: false } as const;
    expect(await f.client.request(off)).toMatchObject({ ok: false, error: "invalid_report" });
    expect(f.client.error).toBe("invalid_report");
    expect(diagnosticErrorKey(f.client.error!)).toBe("siteExclusionsSaveError");
    expect(f.client.state?.autoReporting).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
    // Only a new user action can confirm this setting in the fresh context.
    expect(await f.client.request(off)).toMatchObject({ ok: true });
    expect(f.client.error).toBeNull();
    expect(f.client.state?.autoReporting).toBe(false);
    await f.restart();
    expect(f.service.state().autoReporting).toBe(false);
  });

  it("persists a withdrawal across another view clearing history while the queue is busy", async () => {
    const f = await fixture();
    f.setPermission(true);
    expect(await f.client.request({ type: "diagnostics_set_auto", enabled: true })).toMatchObject({
      ok: true,
    });
    await f.settle();
    const started = deferred<undefined>();
    const release = deferred<undefined>();
    f.storage.local.set.mockImplementationOnce(async (value) => {
      started.resolve(undefined);
      await release.promise;
      Object.assign(f.local, structuredClone(value));
    });
    f.service.record("connect", { ok: false, commandError: "unknown_error" });
    await started.promise;
    const off = f.client.request({ type: "diagnostics_set_auto", enabled: false });
    await vi.waitFor(() =>
      expect(f.service.delivery.allowsAutomatic(accountA.ownerId)).toBe(false),
    );
    expect(f.service.state().autoReporting).toBe(true);
    expect(
      await f.service.handle({
        type: "diagnostics_clear_history",
        workerId: f.service.state().workerId,
        accountEpoch: f.service.state().accountEpoch,
      }),
    ).toMatchObject({
      ok: true,
    });
    release.resolve(undefined);
    expect(await off).toMatchObject({ ok: true });
    expect(f.client.state?.autoReporting).toBe(false);
    await f.settle();
    await f.restart();
    expect(f.service.state().autoReporting).toBe(false);
    expect(f.service.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("rejects a stale withdrawal after returning to the same account", async () => {
    const f = await fixture();
    f.setPermission(true);
    await f.client.request({ type: "diagnostics_set_auto", enabled: true });
    f.switchAccount(accountB);
    f.switchAccount({ ...accountA, generation: 3 });
    expect(await f.client.request({ type: "diagnostics_set_auto", enabled: false })).toMatchObject({
      ok: false,
      error: "invalid_report",
    });
    expect(f.service.state().autoReporting).toBe(true);
  });

  it("never lets an older grant overtake a withdrawal during a permission check", async () => {
    const f = await fixture();
    f.setPermission(true);
    const started = deferred<undefined>();
    const release = deferred<undefined>();
    f.getAllPermissions.mockImplementationOnce(async () => {
      started.resolve(undefined);
      await release.promise;
      return { data_collection: ["technicalAndInteraction"] };
    });
    const granting = f.client.request({ type: "diagnostics_set_auto", enabled: true });
    await started.promise;
    expect(await f.client.request({ type: "diagnostics_set_auto", enabled: false })).toMatchObject({
      ok: true,
    });
    release.resolve(undefined);
    expect(await granting).toMatchObject({ ok: false });
    await f.restart();
    expect(f.service.state().autoReporting).toBe(false);
  });

  it("keeps a failed withdrawal visible and stops new uploads until it can be saved", async () => {
    const f = await fixture();
    f.setPermission(true);
    await f.client.request({ type: "diagnostics_set_auto", enabled: true });
    await f.settle();
    f.storage.local.set.mockRejectedValueOnce(new Error("quota"));
    const off = { type: "diagnostics_set_auto", enabled: false } as const;
    expect(await f.client.request(off)).toMatchObject({ ok: false, error: "storage_unavailable" });
    expect(f.client.error).toBe("storage_unavailable");
    expect(f.client.state?.autoReporting).toBe(true);
    f.service.record("connect", { ok: false, commandError: "unknown_error" });
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(await f.client.request(off)).toMatchObject({ ok: true });
    expect(f.client.state?.autoReporting).toBe(false);
    await f.restart();
    expect(f.service.state().autoReporting).toBe(false);
  });

  it.each(["account-b", "aba", "new-worker"] as const)(
    "rejects the original automatic opt-in after %s even when all boundary broadcasts are delayed",
    async (boundary) => {
      const f = await fixture();
      const origin = f.client.state!;
      const pending = f.client.requestWithDataConsent(
        { type: "diagnostics_set_auto", enabled: true },
        requestDiagnosticsConsent,
      );
      expect(f.requestPermission).toHaveBeenCalledOnce();
      expect(f.send).not.toHaveBeenCalled();
      if (boundary === "new-worker") await f.restart();
      else {
        f.switchAccount({ ...accountB });
        if (boundary === "aba") f.switchAccount({ ...accountA, generation: 3 });
      }
      expect(f.client.state).toBe(origin);
      f.grantPrompt(true);
      expect(await pending).toMatchObject({ ok: false, error: "invalid_report" });
      expect(f.client.error).toBe(boundary === "new-worker" ? "invalid_report" : null);
      expect(f.send).toHaveBeenCalledWith({
        type: "diagnostics_set_auto",
        enabled: true,
        workerId: origin.workerId,
        accountEpoch: origin.accountEpoch,
      });
      expect(f.service.delivery.getAuto(accountA.ownerId)).toBe(false);
      expect(f.service.delivery.getAuto(accountB.ownerId)).toBe(false);
      expect(f.persistedAutomaticOwners()).toEqual([]);
      f.service.record("connect", { ok: false, commandError: "unknown_error" });
      await f.settle();
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it.each(["account-b", "aba", "new-worker"] as const)(
    "rejects an old manual-report consent after %s without queuing or uploading it",
    async (boundary) => {
      const f = await fixture();
      const intent = await consentIntent(f, "manual");
      const pending = f.client.requestWithDataConsent(intent, requestDiagnosticsConsent);
      if (boundary === "new-worker") await f.restart();
      else {
        f.switchAccount({ ...accountB });
        if (boundary === "aba") f.switchAccount({ ...accountA, generation: 3 });
      }
      f.grantPrompt(true);
      expect(await pending).toMatchObject({ ok: false, error: "invalid_report" });
      expect(f.client.error).toBe(boundary === "new-worker" ? "invalid_report" : null);
      await f.settle();
      expect(f.service.delivery.list(accountA.ownerId)).toEqual([]);
      expect(f.service.delivery.list(accountB.ownerId)).toEqual([]);
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("drops consent locally when the new account epoch was already delivered", async () => {
    const f = await fixture();
    const pending = f.client.requestWithDataConsent(
      { type: "diagnostics_set_auto", enabled: true },
      requestDiagnosticsConsent,
    );
    f.switchAccount({ ...accountB });
    f.receiveCurrent();
    f.grantPrompt(true);
    expect(await pending).toBeNull();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.persistedAutomaticOwners()).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("does not transmit a context-bound command after native permission is refused", async () => {
    const f = await fixture();
    const pending = f.client.requestWithDataConsent(
      { type: "diagnostics_set_auto", enabled: true },
      requestDiagnosticsConsent,
    );
    f.grantPrompt(false);
    expect(await pending).toBeNull();
    expect(f.client.error).toBe("data_collection_required");
    expect(f.send).not.toHaveBeenCalled();
    expect(f.persistedAutomaticOwners()).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("refuses a pending consent after logout without marking the new signed-out UI as failed", async () => {
    const f = await fixture();
    const pending = f.client.requestWithDataConsent(
      { type: "diagnostics_set_auto", enabled: true },
      requestDiagnosticsConsent,
    );
    f.switchAccount(null);
    f.grantPrompt(true);
    expect(await pending).toMatchObject({ ok: false, error: "session_required" });
    expect(f.client.state?.signedIn).toBe(false);
    expect(f.client.error).toBeNull();
    expect(f.persistedAutomaticOwners()).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each(["automatic", "manual"] as const)(
    "accepts current %s consent and sends only the current owner's report",
    async (kind) => {
      const f = await fixture();
      const intent = await consentIntent(f, kind);
      const pending = f.client.requestWithDataConsent(intent, requestDiagnosticsConsent);
      f.grantPrompt(true);
      expect(await pending).toMatchObject({ ok: true });
      if (kind === "automatic") {
        expect(f.persistedAutomaticOwners()).toEqual([accountA.ownerId]);
        f.service.record("connect", { ok: false, commandError: "unknown_error" });
      }
      await f.settle();
      expect(f.fetcher).toHaveBeenCalledOnce();
      const [url, init] = f.fetcher.mock.calls[0]!;
      expect(url).toBe("https://api.fuzevpn.com/v1/diagnostics");
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${accountA.token}`);
      const body = JSON.parse(init?.body as string) as { consent: { mode: string } };
      expect(body.consent.mode).toBe(kind === "automatic" ? "automatic_opt_in" : "manual");
      expect(f.service.delivery.getAuto(accountB.ownerId)).toBe(false);
    },
  );

  it.each([
    {},
    { workerId: "worker-without-epoch" },
    { accountEpoch: 0 },
    { workerId: "", accountEpoch: 0 },
    { workerId: "x".repeat(201), accountEpoch: 0 },
    { workerId: "worker", accountEpoch: -1 },
    { workerId: "worker", accountEpoch: 0.5 },
    { workerId: "worker", accountEpoch: Number.NaN },
    { workerId: "worker", accountEpoch: Number.POSITIVE_INFINITY },
    { workerId: "worker", accountEpoch: Number.MAX_SAFE_INTEGER + 1 },
    { workerId: "worker", accountEpoch: 0, extra: true },
  ])(
    "rejects missing or invalid wire context %j for every context-bound mutation",
    async (context) => {
      const f = await fixture();
      const manual = await consentIntent(f, "manual");
      for (const intent of [
        { type: "diagnostics_set_auto", enabled: true },
        manual,
        { type: "diagnostics_run" },
        { type: "diagnostics_clear_history" },
      ]) {
        const wire = { ...intent, ...context };
        expect(isDiagnosticRequest(wire)).toBe(false);
        expect(await f.service.handle(wire)).toMatchObject({ ok: false, error: "invalid_report" });
      }
      expect(f.persistedAutomaticOwners()).toEqual([]);
      expect(f.service.delivery.list(accountA.ownerId)).toEqual([]);
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["automatic", 1],
    ["automatic", 2],
    ["manual", 1],
    ["manual", 2],
  ] as const)(
    "rechecks the original epoch for %s after native permission await %i, including inside the queued mutation",
    async (kind, blockedRead) => {
      const f = await fixture();
      const intent = await consentIntent(f, kind);
      f.setPermission(true);
      await f.settle();
      f.getAllPermissions.mockClear();
      const readPermission = deferred<{ data_collection: string[] }>();
      if (blockedRead === 2)
        f.getAllPermissions.mockResolvedValueOnce({ data_collection: ["technicalAndInteraction"] });
      f.getAllPermissions.mockReturnValueOnce(readPermission.promise);
      const pending = f.client.request(intent);
      await vi.waitFor(() => expect(f.getAllPermissions).toHaveBeenCalledTimes(blockedRead));
      f.switchAccount({ ...accountB });
      f.switchAccount({ ...accountA, generation: 3 });
      readPermission.resolve({ data_collection: ["technicalAndInteraction"] });
      expect(await pending).toMatchObject({ ok: false, error: "invalid_report" });
      expect(f.client.error).toBeNull();
      expect(f.persistedAutomaticOwners()).toEqual([]);
      expect(f.service.delivery.getAuto(accountA.ownerId)).toBe(false);
      expect(f.service.delivery.getAuto(accountB.ownerId)).toBe(false);
      expect(f.service.delivery.list(accountA.ownerId)).toEqual([]);
      expect(f.service.delivery.list(accountB.ownerId)).toEqual([]);
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it.each(["automatic", "manual"] as const)(
    "revalidates %s consent after it waits behind an earlier durable write",
    async (kind) => {
      const f = await fixture();
      const intent = await consentIntent(f, kind);
      f.setPermission(true);
      await f.settle();
      const writeStarted = deferred<boolean>();
      const releaseWrite = deferred<boolean>();
      f.storage.local.set.mockImplementationOnce(async () => {
        writeStarted.resolve(true);
        await releaseWrite.promise;
        throw new Error("synthetic_preceding_write_failure");
      });
      const preceding = f.service.delivery
        .setAuto(accountA.ownerId, true)
        .catch((error: unknown) => error);
      await writeStarted.promise;
      const permissionReads = f.getAllPermissions.mock.calls.length;
      const pending = f.client.request(intent);
      await vi.waitFor(() =>
        expect(f.getAllPermissions.mock.calls.length).toBeGreaterThan(permissionReads),
      );
      f.switchAccount({ ...accountB });
      f.switchAccount({ ...accountA, generation: 3 });
      releaseWrite.resolve(true);
      expect(await preceding).toMatchObject({ code: "storage_unavailable" });
      expect(await pending).toMatchObject({ ok: false, error: "invalid_report" });
      expect(f.client.error).toBeNull();
      await f.settle();
      expect(f.persistedAutomaticOwners()).toEqual([]);
      expect(f.service.delivery.getAuto(accountA.ownerId)).toBe(false);
      expect(f.service.delivery.getAuto(accountB.ownerId)).toBe(false);
      expect(f.service.delivery.list(accountA.ownerId)).toEqual([]);
      expect(f.service.delivery.list(accountB.ownerId)).toEqual([]);
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("binds an explicit opt-out to the current worker and account as well", async () => {
    const f = await fixture();
    f.setPermission(true);
    const enabled = await f.client.request({ type: "diagnostics_set_auto", enabled: true });
    expect(enabled?.ok).toBe(true);
    const origin = f.client.state!;
    f.switchAccount({ ...accountB });
    expect(
      await f.service.handle({
        type: "diagnostics_set_auto",
        enabled: false,
        workerId: origin.workerId,
        accountEpoch: origin.accountEpoch,
      }),
    ).toMatchObject({ ok: false, error: "invalid_report" });
    expect(f.service.delivery.getAuto(accountA.ownerId)).toBe(true);
    expect(f.service.delivery.getAuto(accountB.ownerId)).toBe(false);
    f.receiveCurrent();
    const disabled = await f.client.request({ type: "diagnostics_set_auto", enabled: false });
    expect(disabled?.ok).toBe(true);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

// Exercise the real event handlers and rendering, without starting the browser page.
const pageSource = readFileSync(
  new URL("../../src/ui/diagnostics-page/diagnostics.ts", import.meta.url),
  "utf8",
);
const pageAst = ts.createSourceFile("diagnostics.ts", pageSource, ts.ScriptTarget.Latest, true);
const pageFunctions = new Set([
  "changed",
  "selected",
  "resetSelection",
  "selectReport",
  "command",
  "holdFocus",
  "focusReplacements",
  "schedulePoll",
  "render",
  "date",
  "exportConnectionLog",
  "downloadJson",
]);
// Use the full functions, including rendering helpers. The fixture supplies the DOM lookup.
const declarations = pageAst.statements
  .filter(ts.isFunctionDeclaration)
  .filter((node) => node.name?.text !== "element");
if ([...pageFunctions].some((name) => !declarations.some((node) => node.name?.text === name)))
  throw new Error("missing_page_function");
const handlers = pageAst.statements.filter((node) => {
  const text = node.getText(pageAst);
  return (
    (text.startsWith("elements.") || text.startsWith("element(")) &&
    text.includes("addEventListener")
  );
});
const pageScript = ts.transpileModule(
  [...declarations, ...handlers].map((node) => node.getText(pageAst)).join("\n"),
  {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  },
).outputText;

class PageOption {
  constructor(
    public textContent: string,
    public value: string,
  ) {}
}

class PageNode {
  private readonly events = new Map<string, (event: { detail: number }) => void>();
  private readonly attributes = new Map<string, string>();
  checked = false;
  disabled = false;
  hidden = false;
  textContent = "";
  options: PageOption[] = [];
  dataset: Record<string, string> = {};
  value = "";
  replaceChildren(...values: PageOption[]) {
    this.options = values;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  addEventListener(event: string, fn: (event: { detail: number }) => void) {
    this.events.set(event, fn);
  }
  private dispatch(event: string) {
    expect(this.disabled).toBe(false);
    expect(this.hidden).toBe(false);
    const handler = this.events.get(event);
    if (!handler) throw new Error("missing_page_handler");
    // Each click of these tests is a separate one.
    handler({ detail: 1 });
  }
  click() {
    this.dispatch("click");
  }
  choose(value: string) {
    expect(this.options.map((option) => option.value)).toContain(value);
    this.value = value;
    this.dispatch("change");
  }
}

function openPage(f: Awaited<ReturnType<typeof fixture>>) {
  const registry = new Map<string, PageNode>();
  function element(id: string) {
    const existing = registry.get(id);
    if (existing) return existing;
    const node = new PageNode();
    registry.set(id, node);
    return node;
  }
  const elements = {
    auto: element("autoReporting"),
    run: element("runButton"),
    clear: element("clearHistoryButton"),
    connectionLog: element("connectionLogButton"),
    reload: element("reloadButton"),
    select: element("reportSelect"),
    consent: element("sendConsent"),
    send: element("sendButton"),
    cancel: element("cancelButton"),
    delete: element("deleteButton"),
    export: element("exportButton"),
  };
  const download = vi.fn<(filename: string, href: string) => void>();
  const document = {
    visibilityState: "visible",
    activeElement: null,
    documentElement: {},
    querySelectorAll: () => [],
    body: { append: vi.fn() },
    createElement(name: string) {
      if (name !== "a") return new PageNode();
      return {
        download: "",
        href: "",
        click() {
          download(this.download, this.href);
        },
        remove: vi.fn(),
      };
    },
  };
  const client = new DiagnosticConnection(() => page.changed(), f.send);
  const page = {
    client,
    elements,
    element,
    document,
    changed(): void {
      throw new Error("missing_page_changed");
    },
    get state() {
      const state = client.state;
      if (state?.accountEpoch === undefined) throw new Error("missing_diagnostic_context");
      return { ...state, accountEpoch: state.accountEpoch };
    },
    selectedId: null as string | null,
    selectionRevision: 0,
    busy: false,
    content: null as DiagnosticReport | null,
    contentFailure: false,
    contentUnanswered: false,
    localFailure: null,
    exportingConnectionLog: false,
    poll: undefined,
    language: "fr",
    languageCatalogFailed: false,
    message: (key: string) => key,
    diagnosticErrorKey,
    parseDiagnosticReport,
    serializeDiagnosticReport,
    requestDiagnosticsConsent,
    withReadDeadline,
    configureLegalLinks: () => {},
    languageDirection: () => "ltr",
    languageLoader: { request: () => {} },
    Option: PageOption,
    download,
    Blob,
    URL: {
      createObjectURL: vi.fn((_blob: Blob) => "blob:synthetic"),
      revokeObjectURL: vi.fn<(url: string) => void>(),
    },
    urls: new Set<string>(),
    setTimeout: (fn: () => void, delay: number) => setTimeout(fn, delay),
    clearTimeout: (timer: ReturnType<typeof setTimeout> | undefined) => clearTimeout(timer),
  };
  runInNewContext(pageScript, page);
  f.subscribe((state) => client.receive({ type: "diagnostics_changed", state }));
  return page;
}

function sentRequest(f: Awaited<ReturnType<typeof fixture>>, index: number) {
  const result = f.send.mock.results[index];
  if (result?.type !== "return") throw new Error("missing_diagnostic_request");
  return result.value;
}

describe("Assistance — critères de fermeture", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(["réveil", "historique"])(
    "OK AS1 %s — un refus reste visible et la reprise supprime seulement le brouillon voulu",
    async (mode) => {
      const f = await fixture();
      if (mode === "historique") {
        f.service.record("connect", { ok: true });
        await f.settle();
      }
      const first = await f.prepareDraft();
      const second = await f.prepareDraft();
      const p = openPage(f);
      await f.settle();
      const target = p.selectedId;
      if (!target) throw new Error("missing_delete_target");
      expect([first.reportId, second.reportId]).toContain(target);
      const neighbour = first.reportId === target ? second.reportId : first.reportId;
      expect(p.content?.report_id).toBe(target);
      expect(p.elements.select.value).toBe(target);
      const previous = p.state;
      const originalWrite = f.storage.session.set.getMockImplementation()!;
      const refused = vi.fn();
      f.storage.session.set.mockImplementation(async (value) => {
        const drafts = value.fuzevpnDiagnosticDrafts;
        if (
          drafts &&
          typeof drafts === "object" &&
          "drafts" in drafts &&
          Array.isArray(drafts.drafts) &&
          drafts.drafts.length === 1 &&
          !refused.mock.calls.length
        ) {
          refused();
          throw new Error("storage_unavailable");
        }
        return originalWrite(value);
      });
      let wake = true;
      f.send.mockImplementation(async (request) => {
        if (wake && request.type === "diagnostics_delete") {
          wake = false;
          if (mode === "réveil") await f.restart();
          else {
            expect(previous.historyCount).toBe(1);
            await expect(
              f.service.handle({
                type: "diagnostics_clear_history",
                workerId: previous.workerId,
                accountEpoch: previous.accountEpoch,
              }),
            ).resolves.toMatchObject({ ok: true, state: { historyCount: 0 } });
          }
        }
        return f.service.handle(request);
      });
      const deletions = () =>
        f.send.mock.calls.flatMap(([r], i) =>
          r.type === "diagnostics_delete" ? [{ index: i, reportId: r.reportId }] : [],
        );
      p.elements.delete.click();
      expect(p.busy).toBe(true);
      await expect(sentRequest(f, deletions()[0]!.index)).resolves.toMatchObject({
        ok: false,
        error: "storage_unavailable",
      });
      await f.settle();
      expect(refused).toHaveBeenCalledOnce();
      if (mode === "réveil") expect(p.state.workerId).not.toBe(previous.workerId);
      else {
        expect(p.state.workerId).toBe(previous.workerId);
        expect(p.state.ownerEpoch).toBe(previous.ownerEpoch);
        expect(p.state.accountEpoch).toBe(previous.accountEpoch + 1);
      }
      expect(
        f.service
          .state()
          .reports.map((r) => r.id)
          .sort(),
      ).toEqual([target, neighbour].sort());
      expect(p.busy).toBe(false);
      // En contexte incertain, un voisin ne peut jamais devenir une cible active par défaut.
      const deleteBlocked = p.elements.delete.disabled || p.elements.delete.hidden;
      expect(
        deleteBlocked || p.elements.select.value === target,
        "Le bouton Supprimer est actif sur un autre brouillon après le refus",
      ).toBe(true);
      expect(p.element("pageError").hidden, "Le refus doit rester signalé").toBe(false);
      expect(p.element("pageError").textContent).not.toBe("");
      expect(deletions()).toHaveLength(1);
      if (deleteBlocked) {
        expect(p.elements.select.value).not.toBe(target);
        p.elements.select.choose(target);
        await f.settle();
      }
      expect(p.elements.select.value).toBe(target);
      expect(p.content?.report_id).toBe(target);
      p.elements.delete.click();
      expect(deletions().map((item) => item.reportId)).toEqual([target, target]);
      await expect(sentRequest(f, deletions()[1]!.index)).resolves.toMatchObject({ ok: true });
      await f.settle();
      expect(p.element("pageError").hidden).toBe(true);
      expect(p.elements.select.value).toBe(neighbour);
      expect(p.content?.report_id).toBe(neighbour);
      await f.restart();
      expect(f.service.state().reports.map((r) => r.id)).toEqual([neighbour]);
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("keeps a concurrent deletion refusal visible and requires a new selection after rollback", async () => {
    const f = await fixture();
    await f.prepareDraft();
    await f.prepareDraft();
    const p = openPage(f);
    await f.settle();
    const target = p.selectedId;
    if (!target) throw new Error("missing_delete_target");
    const ids = p.state.reports.map((report) => report.id).sort();
    expect(ids).toHaveLength(2);
    expect(p.content?.report_id).toBe(target);

    // The other page reaches storage first. Hold the write until this page gets its refusal.
    const writing = deferred<undefined>();
    const release = deferred<undefined>();
    let otherPage: Promise<DiagnosticResponse> | undefined;
    f.storage.session.set.mockImplementationOnce(async () => {
      writing.resolve(undefined);
      await release.promise;
      throw new Error("quota");
    });
    f.send.mockImplementationOnce(async (request) => {
      otherPage = f.service.handle(request);
      await writing.promise;
      return f.service.handle(request);
    });
    const index = f.send.mock.calls.length;
    p.elements.delete.click();
    expect(f.send.mock.calls[index]?.[0]).toEqual({ type: "diagnostics_delete", reportId: target });
    const refusal = await sentRequest(f, index);
    await f.settle();
    const errorDuringDelete = !p.element("pageError").hidden;
    const disabledDuringDelete = p.elements.delete.disabled;
    release.resolve(undefined);
    await expect(otherPage).resolves.toMatchObject({ ok: false, error: "storage_unavailable" });
    await f.settle();

    expect(refusal).toMatchObject({ ok: false, error: "unavailable" });
    expect(refusal?.state.reports.map((report) => report.id)).toEqual(
      ids.filter((id) => id !== target),
    );
    expect(errorDuringDelete).toBe(true);
    expect(disabledDuringDelete).toBe(true);
    expect(
      f.service
        .state()
        .reports.map((report) => report.id)
        .sort(),
    ).toEqual(ids);
    expect(p.state.reports.map((report) => report.id).sort()).toEqual(ids);
    expect(p.client.available).toBe(true);
    expect(p.element("pageError").hidden).toBe(false);
    expect(p.element("pageError").textContent).not.toBe("");
    expect(p.selectedId).toBe("");
    expect(p.elements.select.value).toBe("");
    expect(p.content).toBeNull();
    expect(p.elements.delete.disabled).toBe(true);
    expect(p.elements.export.disabled).toBe(true);

    p.elements.select.choose(target);
    await f.settle();
    expect(p.content?.report_id).toBe(target);
    expect(p.elements.delete.disabled).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("preserves the second report chosen while the restarting worker restores its draft list", async () => {
    const f = await fixture();
    await f.prepareDraft();
    await f.prepareDraft();
    const p = openPage(f);
    await f.settle();
    const previousWorker = p.state.workerId;
    const target = p.state.reports.find((report) => report.id !== p.selectedId)?.id;
    if (!target) throw new Error("missing_second_report");
    expect(p.content?.report_id).toBe(p.selectedId);
    const start = f.send.mock.calls.length;
    f.send.mockImplementationOnce(async (request) => {
      await f.restart();
      return f.service.handle(request);
    });
    p.elements.select.choose(target);
    await f.settle();
    expect(f.send.mock.calls[start]?.[0]).toEqual({ type: "diagnostics_report", reportId: target });
    expect(p.state.workerId).not.toBe(previousWorker);
    expect(p.state.reports).toHaveLength(2);
    expect(p.selectedId).toBe(target);
    expect(p.elements.select.value).toBe(target);
    expect(p.content?.report_id).toBe(target);
    expect(p.elements.delete.disabled).toBe(false);
    expect(p.elements.export.disabled).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each(["réveil", "historique"])(
    "OK AS2 %s — le rapport unique redevient exportable sans nouvelle publication",
    async (mode) => {
      const f = await fixture();
      if (mode === "historique") {
        f.service.record("connect", { ok: true });
        await f.settle();
      }
      const made = await f.prepareDraft();
      expect(made.ok).toBe(true);
      const held = deferred<undefined>();
      f.send.mockImplementationOnce(() => held.promise);
      vi.useFakeTimers();
      const p = openPage(f);
      const before = p.state;
      expect(f.send).toHaveBeenCalledExactlyOnceWith({
        type: "diagnostics_report",
        reportId: made.reportId,
      });
      if (mode === "réveil") {
        await f.restart();
        expect(p.state.workerId).not.toBe(before.workerId);
      } else {
        expect(before.historyCount).toBe(1);
        await expect(
          f.service.handle({
            type: "diagnostics_clear_history",
            workerId: before.workerId,
            accountEpoch: before.accountEpoch,
          }),
        ).resolves.toMatchObject({ ok: true, state: { historyCount: 0 } });
        expect(p.state.workerId).toBe(before.workerId);
        expect(p.state.accountEpoch).toBe(before.accountEpoch + 1);
        expect(p.state.ownerEpoch).toBe(before.ownerEpoch);
      }
      expect(p.state.reports.map((r) => r.id)).toEqual([made.reportId]);
      expect(p.state.reports[0]?.canSend).toBe(true);
      expect(p.client.available).toBe(true);
      held.resolve(undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(
        p.elements.export.disabled,
        "Le seul rapport reste impossible à exporter après la reprise",
      ).toBe(false);
      expect(p.contentFailure).toBe(false);
      expect(p.element("reportContentError").hidden).toBe(true);
      expect(p.elements.select.value).toBe(made.reportId);
      expect(p.elements.select.options).toHaveLength(1);
      expect(p.elements.consent.disabled).toBe(false);
      expect(p.elements.consent.checked).toBe(false);
      expect(p.elements.send.disabled).toBe(true);
      expect(p.content?.report_id).toBe(made.reportId);
      const reads = () =>
        f.send.mock.calls.flatMap(([r]) => (r.type === "diagnostics_report" ? [r.reportId] : []));
      expect(reads()).toEqual([made.reportId, made.reportId]);
      p.elements.export.click();
      expect(p.download).toHaveBeenCalledExactlyOnceWith(
        "fuzevpn-diagnostic-" + made.reportId + ".json",
        "blob:synthetic",
      );
      const body = await p.URL.createObjectURL.mock.calls[0]![0].text();
      expect(JSON.parse(body)).toMatchObject({ report_id: made.reportId });
      await expect(
        f.service.handle({ type: "diagnostics_report", reportId: made.reportId }),
      ).resolves.toMatchObject({ ok: true, report: { report_id: made.reportId } });
      const revision = p.state.revision;
      f.service.record("connect", { ok: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(p.state.revision).toBeGreaterThan(revision);
      expect(reads()).toHaveLength(2);
      expect(p.content?.report_id).toBe(made.reportId);
      expect(p.elements.export.disabled).toBe(false);
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("limits the automatic recovery to one read and lets the user retry the same report", async () => {
    const f = await fixture();
    const { reportId } = await f.prepareDraft();
    const first = deferred<undefined>();
    f.send
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async () => ({
        diagnosticsVersion: 1,
        ok: false,
        error: "content_unavailable",
        state: f.service.state(),
      }));
    const reads = () =>
      f.send.mock.calls.flatMap(([r]) => (r.type === "diagnostics_report" ? [r.reportId] : []));
    const p = openPage(f);
    const retry = p.element("retryReportButton");
    const previousWorker = p.state.workerId;
    expect(reads()).toEqual([reportId]);
    expect(retry.hidden).toBe(true);

    await f.restart();
    expect(p.state.workerId).not.toBe(previousWorker);
    first.resolve(undefined);
    await f.settle();
    expect(reads()).toEqual([reportId, reportId]);
    expect(p.client.available).toBe(true);
    expect(p.element("reportContentError").hidden).toBe(false);
    expect(p.element("reportContentError").textContent).toBe("diagnosticsReadError");
    expect(p.elements.export.disabled).toBe(true);
    expect(p.content).toBeNull();
    expect(retry.hidden).toBe(false);

    for (const action of ["connect", "disconnect"]) {
      const revision = p.state.revision;
      f.service.record(action, { ok: true });
      await f.settle();
      expect(p.state.revision).toBeGreaterThan(revision);
      expect(reads()).toEqual([reportId, reportId]);
    }
    retry.click();
    await f.settle();
    expect(reads()).toEqual([reportId, reportId, reportId]);
    expect(p.content?.report_id).toBe(reportId);
    expect(p.elements.select.value).toBe(reportId);
    expect(p.element("reportContentError").hidden).toBe(true);
    expect(retry.hidden).toBe(true);
    expect(p.elements.export.disabled).toBe(false);
    expect(p.elements.send.disabled).toBe(true);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("Assistance — export et quota", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("OK DG5 a deleted receipt cannot be exported when assistance reopens", async () => {
    for (const refuseCleanup of [false, true]) {
      const f = await fixture();
      f.grantPrompt(true);
      const { reportId } = await f.prepareDraft();
      const p = openPage(f);
      await f.settle();
      expect(p.content?.report_id).toBe(reportId);
      if (refuseCleanup) f.storage.session.set.mockRejectedValueOnce(new Error("cleanup"));
      p.elements.consent.checked = true;
      p.changed();
      p.elements.send.click();
      await f.settle();
      await vi.waitFor(() => expect(p.state.reports[0]?.status).toBe("received"));
      const index = f.send.mock.calls.length;
      p.elements.delete.click();
      expect(f.send.mock.calls[index]?.[0]).toEqual({ type: "diagnostics_delete", reportId });
      expect(await sentRequest(f, index)).toMatchObject({ ok: true });
      await f.settle();
      expect(p.state.reports).toEqual([]);
      expect(p.content).toBeNull();
      await f.restart();
      const reopened = openPage(f);
      await f.settle();
      expect(reopened.state.reports).toEqual([]);
      expect(reopened.content).toBeNull();
      expect(reopened.elements.export.disabled).toBe(true);
      expect(f.fetcher).toHaveBeenCalledOnce();
    }
  });

  it("OK AS3 une nouvelle demande d’export acceptée efface son erreur et préserve tout refus indépendant", async () => {
    const f = await fixture();
    const made = await f.prepareDraft();
    const p = openPage(f);
    await f.settle();
    expect(p.content?.report_id).toBe(made.reportId);
    const banner = p.element("pageError");
    expect(banner.hidden).toBe(true);
    vi.useFakeTimers();
    const failNext = () =>
      p.URL.createObjectURL.mockImplementationOnce(() => {
        throw new Error("local_download_unavailable");
      });
    failNext();
    p.elements.export.click();
    expect(p.download).not.toHaveBeenCalled();
    expect(banner.textContent).toBe("diagnosticsFailure");
    expect(banner.hidden).toBe(false);
    p.elements.export.click();
    expect(p.URL.createObjectURL).toHaveBeenCalledTimes(2);
    expect(p.URL.createObjectURL.mock.results.map((r) => r.type)).toEqual(["throw", "return"]);
    expect(p.download).toHaveBeenCalledExactlyOnceWith(
      "fuzevpn-diagnostic-" + made.reportId + ".json",
      "blob:synthetic",
    );
    const body = await p.URL.createObjectURL.mock.calls[1]![0].text();
    expect(JSON.parse(body)).toMatchObject({ report_id: made.reportId });
    expect(
      banner.hidden,
      "La page conserve le message d’échec après avoir déclenché le bon téléchargement",
    ).toBe(true);
    const revision = p.state.revision;
    f.service.record("connect", { ok: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.state.revision).toBeGreaterThan(revision);
    expect(p.URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:synthetic");
    expect(banner.hidden).toBe(true);
    expect(p.elements.export.disabled).toBe(false);
    expect(p.download).toHaveBeenCalledTimes(1);
    // Un refus provenant du service reste distinct du message relatif au téléchargement.
    p.client.error = "queue_full";
    p.changed();
    expect(banner.textContent).toBe("diagnosticsQueueFull");
    failNext();
    p.elements.export.click();
    expect(p.download).toHaveBeenCalledTimes(1);
    p.elements.export.click();
    expect(p.download).toHaveBeenCalledTimes(2);
    expect(p.client.error).toBe("queue_full");
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toBe("diagnosticsQueueFull");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK AS4 le quota est signalé au premier clic qui réveille le service puis la création reprend après suppression", async () => {
    const f = await fixture();
    for (let i = 0; i < 20; i++) expect((await f.prepareDraft()).ok).toBe(true);
    const p = openPage(f);
    await f.settle();
    const before = p.state.workerId;
    const ids = () => p.state.reports.map((r) => r.id).sort();
    const original = ids();
    expect(original).toHaveLength(20);
    const selected = p.selectedId;
    const banner = p.element("pageError");
    expect(banner.hidden).toBe(true);
    let sleeping = true;
    f.send.mockImplementation(async (request) => {
      if (sleeping && request.type === "diagnostics_run") {
        sleeping = false;
        await f.restart();
      }
      return f.service.handle(request);
    });
    const click = async (button: PageNode, type: "diagnostics_run" | "diagnostics_delete") => {
      const start = f.send.mock.calls.length;
      button.click();
      const index = f.send.mock.calls.findIndex(([r], i) => i >= start && r.type === type);
      expect(index).toBeGreaterThanOrEqual(start);
      const result = await sentRequest(f, index);
      if (!result) throw new Error("missing_diagnostic_response");
      await f.settle();
      expect(f.send.mock.calls.slice(start).filter(([r]) => r.type === type)).toHaveLength(1);
      expect(p.busy).toBe(false);
      expect(p.client.available).toBe(true);
      return result;
    };
    const full = async () => {
      const result = await click(p.elements.run, "diagnostics_run");
      expect(result).toMatchObject({ ok: false, error: "draft_limit" });
      expect(ids()).toEqual(original);
      expect(p.selectedId).toBe(selected);
      expect(p.state.workerId).not.toBe(before);
      expect(
        banner.hidden,
        "Le refus de quota ne doit pas attendre un deuxième clic pour être signalé",
      ).toBe(false);
      expect(banner.textContent).toBe("diagnosticsDraftLimit");
    };
    await full();
    const awake = p.state.workerId;
    await full();
    expect(p.state.workerId).toBe(awake);
    expect(await click(p.elements.delete, "diagnostics_delete")).toMatchObject({ ok: true });
    const remaining = original.filter((id) => id !== selected);
    expect(ids()).toEqual(remaining);
    const made = await click(p.elements.run, "diagnostics_run");
    expect(made.ok).toBe(true);
    expect(made.reportId).toBeDefined();
    expect(original).not.toContain(made.reportId);
    expect(ids()).toEqual([...remaining, made.reportId].sort());
    expect(p.content?.report_id).toBe(made.reportId);
    expect(banner.hidden).toBe(true);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});
