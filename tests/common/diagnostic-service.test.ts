// SPDX-License-Identifier: MPL-2.0

import {
  DiagnosticService,
  DIAGNOSTIC_DRAFTS_KEY,
  DIAGNOSTIC_RECOVERY_KEY,
  DIAGNOSTIC_DELIVERY_KEY,
  DIAGNOSTIC_ALARM,
  DIAGNOSTIC_HISTORY_KEY,
  DIAGNOSTIC_HISTORY_ALARM,
} from "../../src/core/diagnostics/service";
import type { DiagnosticAccount } from "../../src/core/diagnostics/delivery";
import type { DiagnosticReadModel } from "../../src/core/diagnostics/collector";
import { EMPTY_SNAPSHOT } from "../../src/core/shared/state";
import { EMPTY_NETWORK_OBSERVATION } from "../../src/core/shared/network";
import type { DiagnosticUiState, DiagnosticResponse } from "../../src/core/shared/diagnostics-ui";
import { serializeDiagnosticReport } from "../../src/core/shared/diagnostic-report";
import { DiagnosticConnection } from "../../src/ui/diagnostics-page/client";
import { LocationPreferences } from "../../src/core/background/location-preferences";
import { failedCommand } from "../../src/core/background/state-machine";
import {
  ConnectionJournal,
  type ConnectionEvent,
} from "../../src/core/background/connection-journal";

const NOW = Date.parse("2026-09-16T12:00:00Z");
const accountA: DiagnosticAccount = {
  ownerId: "owner-a",
  token: "synthetic-token-a",
  expiresAt: NOW + 3_600_000,
  generation: 1,
};
/** The same account, signed in for longer than a test which lets hours pass. */
const LASTING_ACCOUNT: DiagnosticAccount = { ...accountA, expiresAt: NOW + 72 * 3_600_000 };
const accountB: DiagnosticAccount = {
  ownerId: "owner-b",
  token: "synthetic-token-b",
  expiresAt: NOW + 3_600_000,
  generation: 2,
};

function requestBody(options?: RequestInit): string {
  if (typeof options?.body !== "string") throw new Error("expected_json_request_body");
  return options.body;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface DiagnosticSession extends Record<string, unknown> {
  [DIAGNOSTIC_DRAFTS_KEY]?: {
    drafts: { report: { report_id: string } }[];
    incidents: unknown[];
    startup?: unknown;
  };
  [DIAGNOSTIC_HISTORY_KEY]?: {
    owner: string | null;
    items: { at: number; event: { event: string; code?: string } }[];
  };
}

interface DiagnosticLocal extends Record<string, unknown> {
  [DIAGNOSTIC_DELIVERY_KEY]?: {
    accounts: { ownerId: string; attempts: number[]; automaticReports: number[] }[];
  };
}

// Read the current context without triggering a storage read before the command.
function sendTo(service: DiagnosticService, request: Record<string, unknown>) {
  const state = service.state();
  return service.handle(
    request.type === "diagnostics_run" ||
      request.type === "diagnostics_set_auto" ||
      request.type === "diagnostics_send" ||
      request.type === "diagnostics_clear_history"
      ? { ...request, workerId: state.workerId, accountEpoch: state.accountEpoch }
      : request,
  );
}

function fixture(signedIn = true) {
  let now = NOW;
  let account: DiagnosticAccount | null = signedIn ? { ...accountA } : null;
  let sequence = 0;
  const local: DiagnosticLocal = {};
  const session: DiagnosticSession = {};
  const changes: DiagnosticUiState[] = [];
  const model: DiagnosticReadModel = {
    snapshot: {
      ...structuredClone(EMPTY_SNAPSHOT),
      status: signedIn ? "disconnected" : "logged_out",
      profile: signedIn
        ? {
            userId: "owner-a",
            email: "sensitive@example.invalid",
            firstName: "SensitiveFirst",
            lastName: "SensitiveLast",
            countryCode: "FR",
          }
        : null,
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
  const area = <T extends Record<string, unknown>>(values: T) => ({
    get: vi.fn(async (key: string) => ({ [key]: structuredClone(values[key]) })),
    set: vi.fn(async (value: T) => {
      Object.assign(values, structuredClone(value));
    }),
    setAccessLevel: vi.fn(async () => {}),
  });
  const storage = { local: area(local), session: area(session) };
  const alarms = new Map<string, number>();
  const createAlarm = vi.fn((name: string, info: { when: number }) => {
    alarms.set(name, info.when);
  });
  vi.stubGlobal("browser", {
    storage,
    alarms: {
      create: createAlarm,
      get: vi.fn(async (name: string) =>
        alarms.has(name) ? { name, scheduledTime: alarms.get(name) } : undefined,
      ),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
    },
  });
  const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
    const body = JSON.parse(requestBody(options)) as { report_id: string };
    return Response.json(
      {
        report_id: "b1000000-0000-4000-8000-000000000001",
        client_report_id: body.report_id,
        status: "received",
        duplicate: false,
        received_at: new Date(now).toISOString(),
        expires_at: new Date(now + 30 * 86_400_000).toISOString(),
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
    probe: vi.fn(async () => ({ ...EMPTY_NETWORK_OBSERVATION })),
    now: () => now,
    getAccount: () => account,
    canSendDiagnostics: vi.fn(async () => true),
    language: () => "fr" as const,
    version: () => "0.5.5",
    onChanged: (state: DiagnosticUiState) => {
      changes.push(structuredClone(state));
    },
    uuid: () => `a1000000-0000-4000-8000-${(++sequence).toString(16).padStart(12, "0")}`,
    environment: async () => ({ browser_name: "chrome" as const, browser_version: "141.0.0.0" }),
  };
  const service = new DiagnosticService(dependencies);
  const settle = async (target = service) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await target.delivery.pump().catch(() => undefined);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  };
  return {
    service,
    send: (request: Record<string, unknown>) => sendTo(service, request),
    dependencies,
    storage,
    alarms,
    createAlarm,
    local,
    session,
    changes,
    fetcher,
    model,
    settle,
    restart: () => new DiagnosticService(dependencies),
    setNow: (value: number) => {
      now = value;
    },
    setAccount: (value: DiagnosticAccount | null) => {
      account = value;
      model.snapshot.profile = value
        ? {
            userId: value.ownerId,
            email: "sensitive@example.invalid",
            firstName: "SensitiveFirst",
            lastName: "SensitiveLast",
            countryCode: "FR",
          }
        : null;
      model.snapshot.status = value ? "disconnected" : "logged_out";
    },
  };
}

describe("diagnostic service manual consent and account boundaries", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leaves draft space for a second owner and restores both sets separately", async () => {
    const f = fixture();
    for (let index = 0; index < 20; index++)
      expect(await f.send({ type: "diagnostics_run" })).toMatchObject({ ok: true });
    expect(await f.send({ type: "diagnostics_run" })).toMatchObject({
      ok: false,
      error: "draft_limit",
    });
    const originals = f.service.state().reports;
    f.setAccount(accountB);
    f.service.syncAccount();
    expect(f.service.state().reports).toEqual([]);
    const second = await f.send({ type: "diagnostics_run" });
    expect(second.ok).toBe(true);
    const next = f.restart();
    await next.initialize();
    expect(next.state().reports).toMatchObject([{ id: second.reportId }]);
    f.setAccount(accountA);
    next.syncAccount();
    expect(next.state().reports).toEqual(originals);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("keeps the session-wide draft limit even across many account switches", async () => {
    const f = fixture();
    for (let index = 0; index < 80; index++) {
      f.setAccount({ ...accountA, ownerId: String(Math.floor(index / 20)) });
      f.service.syncAccount();
      expect(await f.send({ type: "diagnostics_run" })).toMatchObject({ ok: true });
    }
    f.setAccount(accountB);
    f.service.syncAccount();
    expect(await f.send({ type: "diagnostics_run" })).toMatchObject({
      ok: false,
      error: "draft_limit",
      state: { reports: [] },
    });
    f.setNow(NOW + 86_400_000);
    expect(await f.send({ type: "diagnostics_run" })).toMatchObject({ ok: true });
  });

  it("OK DG107 le quota de brouillons sans compte se libère après une suppression", async () => {
    const f = fixture(false);
    for (let i = 0; i < 20; i++) expect((await f.send({ type: "diagnostics_run" })).ok).toBe(true);
    const refused = await f.send({ type: "diagnostics_run" });
    expect(refused).toMatchObject({ ok: false, error: "draft_limit", state: { signedIn: false } });
    expect(refused.state.reports).toHaveLength(20);
    expect(refused.state.reports.every((item) => item.status === "ready")).toBe(true);
    expect(f.dependencies.probe).toHaveBeenCalledTimes(20);
    const reportId = refused.state.reports[0]!.id;
    expect((await f.send({ type: "diagnostics_delete", reportId })).ok).toBe(true);
    expect((await f.send({ type: "diagnostics_run" })).ok).toBe(true);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("leaves no delivery owner after an idle login, account switch and logout", async () => {
    const f = fixture();
    await f.service.initialize();
    await f.settle();
    for (const owner of [accountB, null]) {
      f.setAccount(owner);
      f.service.syncAccount();
      await f.settle();
    }
    expect(f.storage.local.set).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("invalidates pre-clear diagnostic completions while accepting later commands", async () => {
    const f = fixture();
    await f.service.initialize();
    const completed = f.service.capture("connect");
    expect(await f.send({ type: "diagnostics_clear_history" })).toMatchObject({
      ok: true,
    });
    completed({ ok: false, commandError: "network_error" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(0);
    f.service.capture("disconnect")({ ok: true });
    await vi.waitFor(() => expect(f.service.state().historyCount).toBe(1));
  });

  it("purges the connection journal on its alarm even if the other history store cannot load", async () => {
    const f = fixture();
    let stored: unknown;
    const journal = new ConnectionJournal({
      storage: {
        read: async () => undefined,
        write: async (events) => {
          stored = structuredClone(events);
        },
      },
      now: f.dependencies.now,
    });
    await journal.initialize();
    journal.record({ event: "failure", error: "network_error" });
    await vi.waitFor(() => expect(stored).toHaveLength(1));
    const service = new DiagnosticService({ ...f.dependencies, connectionHistory: journal });
    f.storage.session.get.mockRejectedValue(new Error("history_store_unavailable"));
    f.setNow(NOW + 600_001);
    await expect(service.historyAlarm()).rejects.toThrow("history_store_unavailable");
    expect(stored).toEqual([]);
    expect(journal.nextExpiry()).toBeNull();
  });

  it.each(["absent", "unreadable"] as const)(
    "keeps local preparation/export available but refuses manual delivery when Mozilla consent is %s",
    async (condition) => {
      const f = fixture();
      f.dependencies.canSendDiagnostics.mockImplementation(async () => {
        if (condition === "unreadable") throw new Error("permission_read_failed");
        return false;
      });
      const prepared = await f.send({ type: "diagnostics_run" });
      expect(prepared.ok).toBe(true);
      const exported = await f.send({
        type: "diagnostics_report",
        reportId: prepared.reportId,
      });
      expect(exported.ok).toBe(true);
      expect(exported.report?.report_id).toBe(prepared.reportId);
      const sent = await f.send({
        type: "diagnostics_send",
        reportId: prepared.reportId,
        consent: true,
        noticeVersion: 1,
      });
      expect(sent).toMatchObject({ ok: false, error: "data_collection_required" });
      expect(f.service.state().reports).toHaveLength(1);
      expect(f.service.state().reports[0]).toMatchObject({ status: "ready", attempts: 0 });
      await f.settle();
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("keeps local incident history without enqueuing automatic reports after Mozilla revocation", async () => {
    const f = fixture();
    const enabled = await f.send({ type: "diagnostics_set_auto", enabled: true });
    expect(enabled.ok).toBe(true);
    f.dependencies.canSendDiagnostics.mockResolvedValue(false);
    f.service.permissionsRemoved();
    f.service.record("connect", { ok: false, commandError: "proxy_authentication_failed" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(1);
    expect(f.service.state().reports).toHaveLength(0);
    expect(f.fetcher).not.toHaveBeenCalled();
    const disabled = await f.send({ type: "diagnostics_set_auto", enabled: false });
    expect(disabled.ok).toBe(true);
    f.dependencies.canSendDiagnostics.mockResolvedValue(true);
    f.service.permissionsChanged();
    f.service.record("connect", { ok: false, commandError: "proxy_authentication_failed" });
    await f.settle();
    expect(f.service.state().autoReporting).toBe(false);
    expect(f.service.state().reports).toHaveLength(0);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("records a start-up which fails, and no start-up which succeeds", async () => {
    const f = fixture();
    await f.service.initialize();
    f.service.record("initialize", { ok: true });
    await f.settle();
    // A worker starts at the first request after each pause: that is no event.
    expect(f.service.state().historyCount).toBe(0);
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);

    f.service.record("initialize", { ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(1);
  });

  it("tells a start-up which leaves what the previous one left from one which does not", async () => {
    const f = fixture();
    await f.service.initialize();
    await expect(f.service.startupNews("blocked")).resolves.toBe(true);
    await expect(f.service.startupNews("blocked")).resolves.toBe(false);

    // The next worker of the same browser session finds it again.
    const next = f.restart();
    await expect(next.startupNews("blocked")).resolves.toBe(false);
    await expect(next.startupNews("connected")).resolves.toBe(true);
    await expect(next.startupNews("blocked")).resolves.toBe(true);
  });

  it("takes the first start-up of another account for news, whatever it leaves", async () => {
    const f = fixture();
    await f.service.initialize();
    await expect(f.service.startupNews("blocked")).resolves.toBe(true);

    f.setAccount(accountB);
    f.service.syncAccount();
    await expect(f.service.startupNews("blocked")).resolves.toBe(true);
    await expect(f.service.startupNews("blocked")).resolves.toBe(false);
  });

  it.each([
    ["a text", "blocked"],
    ["an outcome which is none", { owner: "owner-a", outcome: 7 }],
    ["an owner which is none", { owner: 7, outcome: "blocked" }],
  ])("ignores a stored start-up outcome which is %s", async (_name, stored) => {
    const f = fixture();
    f.session[DIAGNOSTIC_DRAFTS_KEY] = { drafts: [], incidents: [], startup: stored };
    await f.service.initialize();

    await expect(f.service.startupNews("blocked")).resolves.toBe(true);
  });

  it("wakes to remove expired history from session storage without a report or new event", async () => {
    const f = fixture();
    await f.service.initialize();
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
    f.service.record("runtime.onStartup", { ok: true });
    await f.settle();
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 600_001);
    f.setNow(NOW + 600_001);
    await f.service.historyAlarm();
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]).toEqual({
      owner: "owner-a",
      id: expect.any(String) as string,
      items: [],
      losses: [],
    });
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("replans for remaining events and clears the history alarm on an account boundary", async () => {
    const f = fixture();
    await f.service.initialize();
    f.service.record("runtime.onStartup", { ok: true });
    await f.settle();
    f.setNow(NOW + 5_000);
    f.service.record("runtime.onStartup", { ok: true });
    await f.settle();
    f.setNow(NOW + 600_001);
    await f.service.historyAlarm();
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 605_001);
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1);
    f.setAccount(accountB);
    f.service.syncAccount(true);
    await f.settle();
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]).toEqual({
      owner: "owner-b",
      id: expect.any(String) as string,
      items: [],
      losses: [],
    });
  });

  it("restores the history deadline and persists an account mismatch purge on startup", async () => {
    const f = fixture();
    await f.service.initialize();
    f.service.record("runtime.onStartup", { ok: true });
    await f.settle();
    f.alarms.clear();
    await f.restart().initialize();
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 600_001);
    f.setAccount(accountB);
    await f.restart().initialize();
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]).toEqual({
      owner: "owner-b",
      id: expect.any(String) as string,
      items: [],
      losses: [],
    });
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
  });

  it("uses the same housekeeping alarm to purge a retained draft after 24 hours", async () => {
    const f = fixture(false);
    await f.send({ type: "diagnostics_run" });
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 86_400_000);
    f.setNow(NOW + 86_400_000);
    await f.service.historyAlarm();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toEqual({ drafts: [], incidents: [] });
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("purges already expired persisted drafts when restarting after their missed deadline", async () => {
    const f = fixture(false);
    await f.send({ type: "diagnostics_run" });
    f.setNow(NOW + 86_400_000);
    f.alarms.clear();
    const restarted = f.restart();
    await restarted.initialize();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toEqual({ drafts: [], incidents: [] });
    expect(restarted.state().reports).toEqual([]);
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
  });

  it("keeps a bounded retry alarm when an expired history purge cannot be persisted", async () => {
    const f = fixture();
    await f.service.initialize();
    f.service.record("runtime.onStartup", { ok: true });
    await f.settle();
    f.setNow(NOW + 600_001);
    const write = f.storage.session.set.getMockImplementation()!;
    f.storage.session.set.mockRejectedValue(new Error("synthetic-storage-failure"));
    await expect(f.service.historyAlarm()).rejects.toThrow("synthetic-storage-failure");
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 660_001);
    f.storage.session.set.mockImplementation(write);
    await f.service.historyAlarm();
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]).toEqual({
      owner: "owner-a",
      id: expect.any(String) as string,
      items: [],
      losses: [],
    });
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
  });

  it("prepares, views and exports a local report without an account or upload", async () => {
    const f = fixture(false);
    const prepared = await f.send({ type: "diagnostics_run" });
    expect(prepared.ok).toBe(true);
    expect(prepared.state.reports).toHaveLength(1);
    expect(prepared.state.reports[0]).toMatchObject({ status: "ready", canSend: false });
    const viewed = await f.send({
      type: "diagnostics_report",
      reportId: prepared.reportId,
    });
    expect(viewed.ok).toBe(true);
    expect(serializeDiagnosticReport(viewed.report)).toContain('"report_type":"full"');
    expect(
      await f.send({
        type: "diagnostics_send",
        reportId: prepared.reportId,
        consent: true,
        noticeVersion: 1,
      }),
    ).toMatchObject({ ok: false, error: "session_required" });
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { type: "diagnostics_send", consent: false, noticeVersion: 1 },
    { type: "diagnostics_send", noticeVersion: 1 },
    { type: "diagnostics_send", consent: true, noticeVersion: 2 },
    { type: "diagnostics_send", consent: true, noticeVersion: 1, ownerId: "owner-b" },
  ])("rejects a forged send request %j before uploading", async (request) => {
    const f = fixture();
    const prepared = await f.send({ type: "diagnostics_run" });
    expect(await f.send({ ...request, reportId: prepared.reportId })).toMatchObject({
      ok: false,
      error: "invalid_report",
    });
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("sends the frozen manual report once under its owning account despite two concurrent clicks", async () => {
    const f = fixture();
    const prepared = await f.send({ type: "diagnostics_run" });
    const viewed = await f.send({
      type: "diagnostics_report",
      reportId: prepared.reportId,
    });
    const frozen = serializeDiagnosticReport(viewed.report);
    f.model.snapshot.error = "network_error";
    f.setNow(NOW + 5_000);
    const request = {
      type: "diagnostics_send",
      reportId: prepared.reportId,
      consent: true,
      noticeVersion: 1,
    };
    await Promise.all([f.send(request), f.send(request)]);
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.fetcher.mock.calls[0]![1]!.body).toBe(frozen);
    expect(new Headers(f.fetcher.mock.calls[0]![1]!.headers).get("Authorization")).toBe(
      "Bearer synthetic-token-a",
    );
    expect(f.service.state().reports).toHaveLength(1);
    expect(f.service.state().reports[0]!.status).toBe("received");
    expect(JSON.stringify({ local: f.local, session: f.session })).not.toContain(
      "synthetic-token-a",
    );
  });

  it("accepts a durable send despite one alarm failure and schedules the normal HTTP retry", async () => {
    const f = fixture();
    const prepared = await f.send({ type: "diagnostics_run" });
    await f.settle();
    let failed = false;
    f.createAlarm.mockImplementation((name, info) => {
      if (name === DIAGNOSTIC_ALARM && !failed) {
        failed = true;
        throw new Error("synthetic-alarm-failure");
      }
      f.alarms.set(name, info.when);
    });
    f.fetcher.mockResolvedValueOnce(new Response("{}", { status: 503 }));
    const sent = await f.send({
      type: "diagnostics_send",
      reportId: prepared.reportId,
      consent: true,
      noticeVersion: 1,
    });
    expect(sent.ok).toBe(true);
    expect(sent.error).toBeUndefined();
    // Do not explicitly pump here: the accepted send must start its own work.
    await vi.waitFor(() => {
      expect(f.fetcher).toHaveBeenCalledOnce();
      expect(f.service.state().reports[0]).toMatchObject({ status: "pending", attempts: 1 });
      expect(f.alarms.get(DIAGNOSTIC_ALARM)).toBeGreaterThanOrEqual(NOW + 60_000);
      expect(f.alarms.get(DIAGNOSTIC_ALARM)).toBeLessThanOrEqual(NOW + 72_000);
    });
    expect(failed).toBe(true);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toEqual([]);
    const state = await f.send({ type: "diagnostics_state" });
    expect(state.ok).toBe(true);
    const firstBody = requestBody(f.fetcher.mock.calls[0]![1]);
    f.setNow(f.alarms.get(DIAGNOSTIC_ALARM)!);
    await f.service.alarm();
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(requestBody(f.fetcher.mock.calls[1]![1])).toBe(firstBody);
    expect(f.service.state().reports[0]?.status).toBe("received");
  });

  it("does not report an accepted send as failed when cleanup of its draft cannot be persisted", async () => {
    const f = fixture();
    const prepared = await f.send({ type: "diagnostics_run" });
    await f.settle();
    f.storage.session.set.mockRejectedValueOnce(new Error("synthetic-draft-cleanup-failure"));
    const sent = await f.send({
      type: "diagnostics_send",
      reportId: prepared.reportId,
      consent: true,
      noticeVersion: 1,
    });
    expect(sent.ok).toBe(true);
    expect(sent.error).toBeUndefined();
    await vi.waitFor(() => expect(f.service.state().reports[0]?.status).toBe("received"));
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 60_000);
    f.setNow(NOW + 60_000);
    await f.service.historyAlarm();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toEqual([]);
    expect(f.fetcher).toHaveBeenCalledOnce();
  });

  it("never publishes old-account reports during synchronous account change notifications", async () => {
    const f = fixture();
    const prepared = await f.send({ type: "diagnostics_run" });
    f.changes.length = 0;
    f.setAccount(accountB);
    f.service.syncAccount(true);
    await f.settle();
    expect(f.changes.length).toBeGreaterThan(0);
    expect(
      f.changes.every((state) => state.reports.every((report) => report.id !== prepared.reportId)),
    ).toBe(true);
    expect(await f.send({ type: "diagnostics_report", reportId: prepared.reportId })).toMatchObject(
      { ok: false, error: "not_found" },
    );
    f.setAccount(accountA);
    f.service.syncAccount(true);
    expect((await f.send({ type: "diagnostics_report", reportId: prepared.reportId })).ok).toBe(
      true,
    );
  });

  it("releases manual preparation before a stalled native read returns", async () => {
    const f = fixture();
    await f.service.initialize();
    await f.settle();
    const held = deferred<boolean>();
    const inspect = vi.spyOn(f.dependencies, "inspectWebRtc").mockReturnValueOnce(held.promise);
    vi.useFakeTimers();
    try {
      const pending = f.send({ type: "diagnostics_run" });
      await vi.advanceTimersByTimeAsync(1);
      expect(f.service.state().preparing).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      const first = await pending;
      expect(first).toMatchObject({ ok: true, state: { preparing: false } });
      const second = await f.send({ type: "diagnostics_run" });
      expect(second).toMatchObject({ ok: true, state: { preparing: false } });
      expect(second.reportId).not.toBe(first.reportId);
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(f.dependencies.probe).toHaveBeenCalledTimes(2);
      held.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.service.state().reports).toHaveLength(2);
    } finally {
      held.resolve(true);
      inspect.mockRestore();
      vi.useRealTimers();
    }
  });

  it("discards a manual preparation when its account changes during the probe", async () => {
    const f = fixture();
    await f.service.initialize();
    const probe = deferred<typeof EMPTY_NETWORK_OBSERVATION>();
    f.dependencies.probe.mockReturnValueOnce(probe.promise);
    const preparing = f.send({ type: "diagnostics_run" });
    await vi.waitFor(() => expect(f.dependencies.probe).toHaveBeenCalledOnce());
    f.setAccount(accountB);
    f.service.syncAccount(true);
    probe.resolve({ ...EMPTY_NETWORK_OBSERVATION });
    expect(await preparing).toMatchObject({ ok: false, error: "session_required" });
    expect(f.service.state().reports).toEqual([]);
    f.setAccount(accountA);
    f.service.syncAccount(true);
    expect(f.service.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("does not attach an anonymous preparation to an account that later signs in", async () => {
    const f = fixture(false);
    const prepared = await f.send({ type: "diagnostics_run" });
    f.setAccount(accountA);
    f.service.syncAccount(true);
    expect(
      await f.send({
        type: "diagnostics_send",
        reportId: prepared.reportId,
        consent: true,
        noticeVersion: 1,
      }),
    ).toMatchObject({ ok: false });
    expect(f.service.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("deleting an uploaded diagnostic before session cleanup", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function sentDraft(origin: "primary" | "recovery", count = 1, failCleanup = true) {
    const f = fixture();
    await f.service.initialize();
    await f.settle();
    const write = f.storage.session.set.getMockImplementation()!;
    const refusePrimary = () => {
      f.storage.session.set.mockImplementation(async (values) => {
        if (DIAGNOSTIC_DRAFTS_KEY in values) throw new Error("primary unavailable");
        await write(values);
      });
    };
    if (origin === "recovery") refusePrimary();
    const first = await f.send({ type: "diagnostics_run" });
    if (!first.ok || !first.reportId) throw new Error("missing draft");
    const reportId = first.reportId;
    for (let i = 1; i < count; i++)
      expect((await f.send({ type: "diagnostics_run" })).ok).toBe(true);
    const others = f.service
      .state()
      .reports.map((item) => item.id)
      .filter((id) => id !== reportId);
    const restore = () => f.storage.session.set.mockImplementation(write);
    if (failCleanup) refusePrimary();
    else restore();
    expect(
      await f.send({ type: "diagnostics_send", reportId, consent: true, noticeVersion: 1 }),
    ).toMatchObject({ ok: true });
    if (failCleanup) {
      expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 60_000);
    }
    await f.settle();
    expect(f.service.state().reports).toContainEqual(
      expect.objectContaining({ id: reportId, status: "received" }),
    );
    if (failCleanup) {
      const stale =
        origin === "primary"
          ? f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts
          : f.session[DIAGNOSTIC_RECOVERY_KEY];
      expect(stale).toHaveProperty([0, "report", "report_id"], reportId);
    }
    const remove = { type: "diagnostics_delete", reportId };
    return { ...f, reportId, remove, restore, others };
  }

  async function verifyRemoval(
    f: Awaited<ReturnType<typeof sentDraft>>,
    delay: number,
    replacement?: string,
  ) {
    f.restore();
    const result = await f.send(f.remove);
    expect(result.ok).toBe(true);
    expect(result.state.reports.some((item) => item.id === f.reportId)).toBe(false);
    await f.settle();
    f.setNow(NOW + delay);
    for (let i = 0; i < 2; i++) {
      const worker = f.restart();
      await worker.initialize();
      await f.settle(worker);
      const ready = worker.state().reports;
      expect(ready.map((item) => item.id).sort()).toEqual(
        replacement ? [...f.others, replacement].sort() : f.others.slice().sort(),
      );
      expect(
        await sendTo(worker, { type: "diagnostics_report", reportId: f.reportId }),
      ).toMatchObject({ ok: false, error: "not_found" });
      if (replacement) {
        expect(
          await sendTo(worker, { type: "diagnostics_report", reportId: replacement }),
        ).toMatchObject({ ok: true, report: { report_id: replacement } });
      }
      expect(f.session[DIAGNOSTIC_RECOVERY_KEY] ?? null).toBeNull();
      expect(f.fetcher).toHaveBeenCalledOnce();
    }
  }

  it.each(["primary", "recovery"] as const)(
    "OK DG5 deleting the receipt before retry clears the %s draft",
    async (origin) => {
      for (const delay of [1_000, 45_000]) await verifyRemoval(await sentDraft(origin), delay);
    },
  );

  it.each(["primary", "recovery"] as const)(
    "removes a %s receipt after normal cleanup",
    async (origin) => verifyRemoval(await sentDraft(origin, 1, false), 1_000),
  );

  it("OK DG5 a failed cleanup keeps the receipt until an explicit retry", async () => {
    const f = await sentDraft("primary");
    expect(await f.send(f.remove)).toMatchObject({
      ok: false,
      error: "storage_unavailable",
      state: { reports: [{ id: f.reportId, status: "received", canSend: false }] },
    });
    expect(f.local[DIAGNOSTIC_DELIVERY_KEY]).toMatchObject({ reports: [{ id: f.reportId }] });
    f.setAccount(accountB);
    f.service.syncAccount();
    await f.settle();
    expect(f.service.state().reports).toEqual([]);
    f.setAccount(accountA);
    f.service.syncAccount();
    await f.settle();
    expect(f.service.state().reports).toMatchObject([{ id: f.reportId, status: "received" }]);
    await verifyRemoval(f, 45_000);
  });

  it("OK DG5 a late cleanup cannot finish a timed out deletion", async () => {
    const f = await sentDraft("primary");
    f.restore();
    const write = f.storage.session.set.getMockImplementation()!;
    const release = deferred<undefined>();
    f.storage.session.set.mockImplementationOnce(async (values) => {
      await release.promise;
      await write(values);
    });
    vi.useFakeTimers();
    try {
      const deletion = f.send(f.remove);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await deletion).toMatchObject({ ok: false, error: "storage_unavailable" });
    } finally {
      release.resolve(undefined);
      vi.useRealTimers();
    }
    await f.settle();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toEqual([]);
    expect(f.service.state().reports).toMatchObject([{ id: f.reportId, status: "received" }]);
    await verifyRemoval(f, 1_000);
  });

  it("OK DG5 an earlier session write cannot confirm a later send", async () => {
    const f = fixture();
    await f.service.initialize();
    const { reportId } = await f.send({ type: "diagnostics_run" });
    if (!reportId) throw new Error("missing draft");
    const write = f.storage.session.set.getMockImplementation()!;
    const started = deferred<undefined>();
    const release = deferred<undefined>();
    let first = true;
    f.storage.session.set.mockImplementation(async (values) => {
      if (DIAGNOSTIC_DRAFTS_KEY in values) {
        if (!first) throw new Error("primary unavailable");
        first = false;
        started.resolve(undefined);
        await release.promise;
      }
      await write(values);
    });
    const alarm = f.service.historyAlarm();
    await started.promise;
    const sent = f.send({ type: "diagnostics_send", reportId, consent: true, noticeVersion: 1 });
    await f.settle();
    release.resolve(undefined);
    expect(f.service.state().reports).toMatchObject([{ id: reportId, status: "received" }]);
    await alarm;
    expect(await sent).toMatchObject({ ok: true });
    const remove = { type: "diagnostics_delete", reportId };
    expect(await f.send(remove)).toMatchObject({ ok: false, error: "storage_unavailable" });
    const restore = () => f.storage.session.set.mockImplementation(write);
    await verifyRemoval({ ...f, reportId, remove, restore, others: [] }, 1_000);
  });

  it("OK DG5 keeps the receipt when local deletion fails after session cleanup", async () => {
    const f = await sentDraft("primary");
    f.restore();
    f.storage.local.set.mockRejectedValueOnce(new Error("delivery unavailable"));
    expect(await f.send(f.remove)).toMatchObject({
      ok: false,
      error: "storage_unavailable",
      state: { reports: [{ id: f.reportId, status: "received", canSend: false }] },
    });
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toEqual([]);
    await verifyRemoval(f, 1_000);
  });

  it("OK DG113 deleting a receipt at quota preserves its replacement across restarts", async () => {
    for (const delay of [1_000, 45_000, 61_000]) {
      const f = await sentDraft("primary", 20);
      const replacement = await f.send({ type: "diagnostics_run" });
      if (!replacement.ok || !replacement.reportId) throw new Error("missing replacement");
      expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toMatchObject([
        { report: { report_id: replacement.reportId } },
      ]);
      if (delay > 60_000) {
        f.restore();
        f.setNow(NOW + 60_000);
        await f.service.historyAlarm();
      }
      await verifyRemoval(f, delay, replacement.reportId);
    }
  });
});

describe("the queue of reports", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Prepares a report and sends it with the user's consent. */
  async function sendOne(f: ReturnType<typeof fixture>) {
    const prepared = await f.send({ type: "diagnostics_run" });
    expect(prepared.ok).toBe(true);
    const sent = await f.send({
      type: "diagnostics_send",
      reportId: prepared.reportId,
      consent: true,
      noticeVersion: 1,
    });
    await f.settle();
    return { ...sent, reportId: prepared.reportId };
  }

  it("OK DG5 eviction waits for cleanup of the oldest receipt in the same worker", async () => {
    const f = fixture();
    f.setAccount(LASTING_ACCOUNT);
    await f.service.initialize();
    const first = await f.send({ type: "diagnostics_run" });
    if (!first.ok || !first.reportId) throw new Error("missing draft");
    const write = f.storage.session.set.getMockImplementation()!;
    f.storage.session.set.mockImplementation(async (values) => {
      if (DIAGNOSTIC_DRAFTS_KEY in values) throw new Error("primary unavailable");
      await write(values);
    });
    expect(
      await f.send({
        type: "diagnostics_send",
        reportId: first.reportId,
        consent: true,
        noticeVersion: 1,
      }),
    ).toMatchObject({ ok: true });
    await f.settle();
    for (let index = 1; index < 20; index++) {
      if (index === 10) f.setNow(NOW + 3_600_001);
      expect(await sendOne(f)).toMatchObject({ ok: true });
    }
    f.setNow(NOW + 2 * 3_600_001);
    const blocked = await sendOne(f);
    expect(blocked).toMatchObject({ ok: false, error: "storage_unavailable" });
    expect(f.service.state().reports).toContainEqual(
      expect.objectContaining({ id: first.reportId, status: "received" }),
    );
    expect(f.fetcher).toHaveBeenCalledTimes(20);
    f.storage.session.set.mockImplementation(write);
    expect(
      await f.send({
        type: "diagnostics_send",
        reportId: blocked.reportId,
        consent: true,
        noticeVersion: 1,
      }),
    ).toMatchObject({ ok: true });
    await f.settle();
    const worker = f.restart();
    await worker.initialize();
    await f.settle(worker);
    const kept = worker.state().reports;
    expect(kept).toHaveLength(20);
    expect(kept.map((item) => item.id)).not.toContain(first.reportId);
    expect(kept).toContainEqual(
      expect.objectContaining({ id: blocked.reportId, status: "received" }),
    );
    expect(f.fetcher).toHaveBeenCalledTimes(21);
  });

  it("makes room for a new report by dropping the oldest one which is over", async () => {
    const f = fixture();
    f.setAccount(LASTING_ACCOUNT);
    await f.service.initialize();
    // Twenty reports received by the server within the day, ten uploads an hour at most.
    let first: string | undefined;
    for (let index = 0; index < 20; index++) {
      if (index === 10) f.setNow(NOW + 3_600_001);
      const sent = await sendOne(f);
      expect(sent).toMatchObject({ ok: true });
      first ??= sent.reportId;
    }
    const kept = f.service.state().reports;
    expect(kept).toHaveLength(20);
    expect(kept.every((report) => report.status === "received")).toBe(true);

    f.setNow(NOW + 2 * 3_600_001);
    expect(await sendOne(f)).toMatchObject({ ok: true });

    const after = f.service.state().reports;
    expect(after).toHaveLength(20);
    // The oldest receipt gave its place; the new report was received in its turn.
    expect(kept.map((report) => report.id)).toContain(first);
    expect(after.map((report) => report.id)).not.toContain(first);
    expect(after.every((report) => report.status === "received")).toBe(true);
    expect(f.fetcher).toHaveBeenCalledTimes(21);
  });

  it("is full only of reports which are still to be sent", async () => {
    const f = fixture();
    f.setAccount(LASTING_ACCOUNT);
    await f.service.initialize();
    // The server refuses every upload for now: each report waits for its next attempt.
    f.fetcher.mockImplementation(async () =>
      Response.json({ error: "synthetic-server-failure" }, { status: 503 }),
    );
    for (let index = 0; index < 20; index++) {
      if (index === 10) f.setNow(NOW + 3_600_001);
      expect(await sendOne(f)).toMatchObject({ ok: true });
    }
    expect(f.service.state().reports.filter((report) => report.status === "pending")).toHaveLength(
      20,
    );

    expect(await sendOne(f)).toMatchObject({ ok: false, error: "queue_full" });
    expect(f.service.state().reports.filter((report) => report.status === "pending")).toHaveLength(
      20,
    );
  });
});

describe("diagnostic service automatic incident policy", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("records a full server as invalid_location without an automatic report even after repeated refusals", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    for (let index = 0; index < 4; index++)
      f.service.record("connect", { ok: false, commandError: "server_full" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(4);
    expect(f.service.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
    const history = f.session[DIAGNOSTIC_HISTORY_KEY];
    expect(history?.items.map((item) => item.event.code)).toEqual(
      Array(4).fill("invalid_location"),
    );
    expect(JSON.stringify(f.session)).not.toContain("server_full");
    const restarted = f.restart();
    await restarted.initialize();
    expect(restarted.state().autoReporting).toBe(true);
    expect(restarted.state().historyCount).toBe(4);
    expect(restarted.state().reports).toEqual([]);
  });

  it("shares the repeated proxy counter across capacity refusals, existing errors and a worker restart", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.service.record("connect", { ok: false, commandError: "proxy_unavailable" });
    f.service.record("connect", { ok: false, commandError: "capacity_unavailable" });
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      incidents: [{ code: "proxy_unavailable", operation: "connect", count: 2 }],
    });
    expect(JSON.stringify(f.session)).not.toContain("capacity_unavailable");
    const restarted = f.restart();
    await restarted.initialize();
    restarted.record("connect", { ok: false, commandError: "capacity_unavailable" });
    await f.settle(restarted);
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(requestBody(f.fetcher.mock.calls[0]![1]))).toMatchObject({
      report_type: "simple",
      occurrences: 3,
      consent: { mode: "automatic_opt_in" },
      error: { code: "proxy_unavailable", operation: "connect" },
    });
    restarted.record("connect", { ok: false, commandError: "capacity_unavailable" });
    await f.settle(restarted);
    expect(f.fetcher).toHaveBeenCalledOnce();
  });

  it("does not upload repeated capacity refusals without automatic consent", async () => {
    const f = fixture();
    await f.service.initialize();
    for (let index = 0; index < 4; index++)
      f.service.record("connect", { ok: false, commandError: "capacity_unavailable" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(4);
    expect(f.service.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(JSON.stringify(f.session)).not.toContain("capacity_unavailable");
  });

  it.each(["operation", "window"] as const)(
    "keeps the existing capacity incident %s boundary before automatic delivery",
    async (boundary) => {
      const f = fixture();
      await f.send({ type: "diagnostics_set_auto", enabled: true });
      f.service.record("connect", { ok: false, commandError: "capacity_unavailable" });
      f.service.record("connect", { ok: false, commandError: "capacity_unavailable" });
      await f.settle();
      if (boundary === "window") f.setNow(NOW + 600_001);
      const operation = boundary === "operation" ? "refresh_proxy_session" : "connect";
      f.service.record(operation, { ok: false, commandError: "capacity_unavailable" });
      await f.settle();
      expect(f.fetcher).not.toHaveBeenCalled();
      for (let index = 0; index < 2; index++)
        f.service.record(operation, { ok: false, commandError: "capacity_unavailable" });
      await f.settle();
      expect(f.fetcher).toHaveBeenCalledOnce();
      expect(JSON.parse(requestBody(f.fetcher.mock.calls[0]![1]))).toMatchObject({
        occurrences: 3,
        error: {
          code: "proxy_unavailable",
          operation: boundary === "operation" ? "refresh" : "connect",
        },
      });
    },
  );

  it.each([
    ["server_full", "invalid_location"],
    ["capacity_unavailable", "proxy_unavailable"],
  ] as const)(
    "exports only the compatible %s alias without local location metadata",
    async (code, normalized) => {
      const f = fixture();
      f.model.snapshot.error = code;
      Object.assign(f.model.snapshot, {
        activeLocation: {
          id: "private-active-location",
          city: "PrivateActiveCity",
          displayName: "PrivateActiveDisplay",
          countryCode: "FR",
          supportedProtocols: ["browser_proxy"],
        },
        capacityBlockedLocationId: "private-blocked-location",
      });
      await f.service.initialize();
      f.service.record("connect", { ok: false, commandError: code });
      await f.settle();
      const prepared = await f.send({ type: "diagnostics_run" });
      const viewed = await f.send({
        type: "diagnostics_report",
        reportId: prepared.reportId,
      });
      expect(viewed.report).toMatchObject({
        error: { code: normalized },
        events: [{ code: normalized }],
      });
      const encoded = serializeDiagnosticReport(viewed.report);
      for (const privateValue of [
        code,
        "activeLocation",
        "private-active-location",
        "PrivateActiveCity",
        "PrivateActiveDisplay",
        "capacityBlockedLocationId",
        "private-blocked-location",
      ])
        expect(encoded).not.toContain(privateValue);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(
        await f.send({
          type: "diagnostics_send",
          reportId: prepared.reportId,
          consent: true,
          noticeVersion: 1,
        }),
      ).toMatchObject({ ok: true });
      await f.settle();
      expect(f.fetcher).toHaveBeenCalledOnce();
      expect(requestBody(f.fetcher.mock.calls[0]![1])).toBe(encoded);
    },
  );

  it("keeps a contextual device quota error out of automatic reports after normalization", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.service.record("connect", { ok: false, commandError: "device_revoked_limit" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(1);
    expect(f.service.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]).toMatchObject({
      items: [{ event: { event: "error", code: "device_limit" } }],
    });
    expect(JSON.stringify(f.session)).not.toContain("device_revoked_limit");
    const restarted = f.restart();
    await restarted.initialize();
    expect(restarted.state().autoReporting).toBe(true);
    expect(restarted.state().historyCount).toBe(1);
    expect(restarted.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("exports and sends only the normalized quota code without local repair context", async () => {
    const f = fixture();
    f.model.snapshot.error = "device_revoked_limit";
    // The collector must select allowed fields even if its local read model grows.
    Object.assign(f.model.snapshot, {
      pendingRepair: { ownerId: "private-repair-owner", deviceId: "private-repair-device" },
    });
    await f.service.initialize();
    f.service.record("connect", { ok: false, commandError: "device_revoked_limit" });
    await f.settle();
    const prepared = await f.send({ type: "diagnostics_run" });
    expect(prepared.ok).toBe(true);
    const viewed = await f.send({
      type: "diagnostics_report",
      reportId: prepared.reportId,
    });
    expect(viewed.report).toMatchObject({
      error: { code: "device_limit" },
      events: [{ code: "device_limit" }],
    });
    const encoded = serializeDiagnosticReport(viewed.report);
    for (const privateValue of [
      "device_revoked_limit",
      "pendingRepair",
      "private-repair-owner",
      "private-repair-device",
      "owner-a",
      "sensitive@example.invalid",
      "synthetic-token-a",
    ])
      expect(encoded).not.toContain(privateValue);
    expect(f.fetcher).not.toHaveBeenCalled();
    const sent = await f.send({
      type: "diagnostics_send",
      reportId: prepared.reportId,
      consent: true,
      noticeVersion: 1,
    });
    expect(sent.ok).toBe(true);
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(requestBody(f.fetcher.mock.calls[0]![1])).toBe(encoded);
  });

  it("defaults OFF and never uploads terminal or repeated failures without opt-in", async () => {
    const f = fixture();
    await f.service.initialize();
    expect(f.service.state().autoReporting).toBe(false);
    for (let index = 0; index < 3; index++)
      f.service.record("connect", { ok: false, commandError: "network_error" });
    f.service.record("connect", { ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(4);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("keeps automatic consent isolated per account and restores the original preference", async () => {
    const f = fixture();
    expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
    f.setAccount(accountB);
    f.service.syncAccount(true);
    expect(f.service.state().autoReporting).toBe(false);
    f.service.record("connect", { ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
    f.setAccount(accountA);
    f.service.syncAccount(true);
    expect(f.service.state().autoReporting).toBe(true);
  });

  it("groups three consecutive network failures before one automatic report", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    for (let index = 0; index < 2; index++) {
      f.service.record("connect", { ok: false, commandError: "network_error" });
      await f.settle();
      expect(f.fetcher).not.toHaveBeenCalled();
    }
    f.service.record("connect", { ok: false, commandError: "network_error" });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    const body = JSON.parse(requestBody(f.fetcher.mock.calls[0]![1])) as Record<string, unknown>;
    expect(body).toMatchObject({
      report_type: "simple",
      occurrences: 3,
      consent: { mode: "automatic_opt_in" },
      error: { code: "network_error" },
    });
    expect(body).not.toHaveProperty("events");
    f.service.record("connect", { ok: false, commandError: "network_error" });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
  });

  it("reports a failure which lasts once, not again every ten minutes", async () => {
    const f = fixture();
    f.setAccount(LASTING_ACCOUNT);
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.service.record("connect", { ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();

    // The failure is still there eleven minutes later, then an hour later.
    for (const later of [11 * 60_000, 61 * 60_000, 6 * 3_600_000]) {
      f.setNow(NOW + later);
      await f.service.historyAlarm();
      f.service.record("connect", { ok: false, commandError: "traffic_guard_failed" });
      await f.settle();
    }
    expect(f.fetcher).toHaveBeenCalledOnce();

    // Another failure is another report.
    f.service.record("connect", { ok: false, commandError: "webrtc_control_unavailable" });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledTimes(2);

    // A day later the first report is no longer kept: the failure, still there, is news.
    f.setNow(NOW + 25 * 3_600_000);
    await f.service.historyAlarm();
    f.service.record("connect", { ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledTimes(3);
  });

  it("resets repeated network incidents after a successful operation", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.service.record("connect", { ok: false, commandError: "network_error" });
    f.service.record("connect", { ok: false, commandError: "network_error" });
    f.service.record("connect", { ok: true });
    f.service.record("connect", { ok: false, commandError: "network_error" });
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("reports a terminal failure once and never turns delivery errors into new incidents", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.fetcher.mockResolvedValue(
      Response.json({ error: "synthetic-server-failure" }, { status: 503 }),
    );
    f.service.record("connect", { ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.service.state().historyCount).toBe(1);
    expect(f.service.state().reports).toHaveLength(1);
    expect(f.service.state().reports[0]!.status).toBe("pending");
    await f.send({ type: "diagnostics_set_auto", enabled: false });
    f.setNow(NOW + 3_600_000);
    await f.service.alarm();
    expect(f.fetcher).toHaveBeenCalledOnce();
  });

  it("rejects diagnostic commands from the business incident recorder", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.service.record("diagnostics_send", { ok: false, commandError: "unknown_error" });
    f.service.record("diagnostics_run", { ok: false, commandError: "storage_unavailable" });
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.service.state().historyCount).toBe(0);
  });

  it("records and automatically reports a captured terminal error within the same account epoch", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    const complete = f.service.capture("connect");
    expect(complete({ ok: false, commandError: "traffic_guard_failed" }, 25)).toBeUndefined();
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(requestBody(f.fetcher.mock.calls[0]![1]))).toMatchObject({
      report_type: "simple",
      occurrences: 1,
      error: { code: "traffic_guard_failed", operation: "connect" },
    });
    expect(f.service.state().historyCount).toBe(1);
    expect(new Headers(f.fetcher.mock.calls[0]![1]!.headers).get("Authorization")).toBe(
      "Bearer synthetic-token-a",
    );
  });

  it("drops captured completions across account changes even after returning to the original account", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    const completesOnB = f.service.capture("connect");
    const completesBackOnA = f.service.capture("connect");
    f.setAccount(accountB);
    f.service.syncAccount(true);
    completesOnB({ ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(0);
    expect(f.fetcher).not.toHaveBeenCalled();
    f.setAccount(accountA);
    f.service.syncAccount(true);
    completesBackOnA({ ok: false, commandError: "traffic_guard_failed" });
    await f.settle();
    expect(f.service.state().historyCount).toBe(0);
    expect(f.service.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("returns immediately from a captured completion and contains a later storage rejection", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    await f.settle();
    const writing = deferred<undefined>();
    let writeStarted = false;
    f.storage.session.set.mockImplementationOnce(async () => {
      writeStarted = true;
      await writing.promise;
      throw new Error("synthetic-history-storage-failure");
    });
    const complete = f.service.capture("connect");
    expect(complete({ ok: false, commandError: "traffic_guard_failed" })).toBeUndefined();
    expect(writeStarted).toBe(false);
    await vi.waitFor(() => expect(writeStarted).toBe(true));
    expect(f.fetcher).not.toHaveBeenCalled();
    writing.resolve(undefined);
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.model.snapshot.error).toBeNull();
    expect(f.service.capture("disconnect")({ ok: true })).toBeUndefined();
    await f.settle();
    expect(f.service.state().historyCount).toBe(2);
  });

  it("never attributes a queued incident to another account after its history write was delayed", async () => {
    const f = fixture();
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.setAccount(accountB);
    f.service.syncAccount(true);
    await f.send({ type: "diagnostics_set_auto", enabled: true });
    f.setAccount(accountA);
    f.service.syncAccount(true);
    await f.settle();
    const writing = deferred<undefined>();
    let historyWriteStarted = false;
    f.storage.session.set.mockImplementationOnce(async (value) => {
      expect(value).toHaveProperty(DIAGNOSTIC_HISTORY_KEY);
      historyWriteStarted = true;
      await writing.promise;
      Object.assign(f.session, structuredClone(value));
    });
    f.service.record("connect", { ok: false, commandError: "traffic_guard_failed" });
    await vi.waitFor(() => expect(historyWriteStarted).toBe(true));
    f.setAccount(accountB);
    f.service.syncAccount(true);
    writing.resolve(undefined);
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.service.state().reports).toEqual([]);
  });
});

describe("diagnostic service worker restart and failed storage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("OK DG113 restores a rejected batch from session storage before the first retry", async () => {
    const f = fixture(false);
    const first = await f.send({ type: "diagnostics_run" });
    const write = f.storage.session.set.getMockImplementation()!;
    f.storage.session.set.mockImplementation(async (values) => {
      if (DIAGNOSTIC_DRAFTS_KEY in values) throw new Error("primary batch refused");
      await write(values);
    });
    const second = await f.send({ type: "diagnostics_run" });
    const third = await f.send({ type: "diagnostics_run" });
    expect(second.ok && third.ok).toBe(true);
    expect(third.state.reports.every((item) => !item.temporary)).toBe(true);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toHaveLength(1);
    expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toMatchObject([
      { report: { report_id: second.reportId } },
      { report: { report_id: third.reportId } },
    ]);
    expect(JSON.stringify(f.local)).not.toContain(second.reportId!);
    f.setNow(NOW + 1000);
    f.storage.session.set.mockImplementation(write);
    const worker = f.restart();
    await worker.initialize();
    expect(worker.state().reports.map((item) => item.id)).toEqual([
      first.reportId,
      second.reportId,
      third.reportId,
    ]);
    expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toBeNull();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toHaveLength(3);
    expect(
      (await sendTo(worker, { type: "diagnostics_report", reportId: second.reportId })).report
        ?.report_id,
    ).toBe(second.reportId);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("keeps a recovered draft with its owner and never restores it after confirmed deletion", async () => {
    const f = fixture();
    await f.service.initialize();
    await f.settle();
    f.storage.session.set.mockRejectedValueOnce(new Error("primary batch refused"));
    const draft = await f.send({ type: "diagnostics_run" });
    expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toHaveLength(1);
    const recovery = structuredClone(f.session[DIAGNOSTIC_RECOVERY_KEY]);
    f.setAccount(accountB);
    const other = f.restart();
    await other.initialize();
    expect(other.state().reports).toEqual([]);
    expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toBeNull();
    f.setAccount(accountA);
    // A duplicated or malformed recovery entry must not reintroduce a duplicate.
    f.session[DIAGNOSTIC_RECOVERY_KEY] = [null, ...(recovery as unknown[]), { report: {} }];
    const back = f.restart();
    await back.initialize();
    expect(back.state().reports.map((item) => item.id)).toEqual([draft.reportId]);
    expect((await sendTo(back, { type: "diagnostics_delete", reportId: draft.reportId })).ok).toBe(
      true,
    );
    const finalWorker = f.restart();
    await finalWorker.initialize();
    expect(finalWorker.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("retries an unconfirmed draft on read when both session writes had failed", async () => {
    const f = fixture(false);
    await f.service.initialize();
    await f.settle();
    f.storage.session.set
      .mockRejectedValueOnce(new Error("primary"))
      .mockRejectedValueOnce(new Error("recovery"));
    const draft = await f.send({ type: "diagnostics_run" });
    expect(draft.state.reports[0]?.temporary).toBe(true);
    const view = await f.send({ type: "diagnostics_report", reportId: draft.reportId });
    expect(view.report?.report_id).toBe(draft.reportId);
    await f.settle();
    expect(f.service.state().reports[0]?.temporary).toBeUndefined();
    const worker = f.restart();
    await worker.initialize();
    expect(worker.state().reports.map((item) => item.id)).toEqual([draft.reportId]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "marks only the unwritten draft as temporary until restart (retry: %s)",
    async (retry) => {
      const f = fixture(false);
      const first = await f.send({ type: "diagnostics_run" });
      expect(first.state.reports[0]).not.toHaveProperty("temporary");
      const write = f.storage.session.set.getMockImplementation()!;
      f.storage.session.set.mockRejectedValue(new Error("session unavailable"));
      const second = await f.send({ type: "diagnostics_run" });
      expect(second.ok).toBe(true);
      const temporary = (state: DiagnosticUiState) =>
        state.reports.filter((item) => item.temporary).map((item) => item.id);
      expect(temporary(second.state)).toEqual([second.reportId]);
      const viewed = await f.send({ type: "diagnostics_report", reportId: second.reportId });
      expect(viewed.report?.report_id).toBe(second.reportId);
      expect(viewed.state.reports.find((item) => item.id === second.reportId)).toMatchObject({
        status: "ready",
        temporary: true,
      });
      expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toHaveLength(1);
      expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 60_000);
      await f.settle();
      f.storage.session.set.mockImplementation(write);
      if (retry) {
        f.changes.length = 0;
        f.setNow(NOW + 60_000);
        await f.service.historyAlarm();
        expect(f.changes.at(-1)?.reports).toHaveLength(2);
        expect(temporary(f.changes.at(-1)!)).toEqual([]);
        expect(temporary(f.service.state())).toEqual([]);
      }
      f.setNow(NOW + (retry ? 61_000 : 1_000));
      const restarted = f.restart();
      await restarted.initialize();
      expect(restarted.state().reports.map((item) => item.id)).toEqual(
        retry ? [first.reportId, second.reportId] : [first.reportId],
      );
      expect(temporary(restarted.state())).toEqual([]);
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("OK DG101 une écriture antérieure ne confirme pas un nouveau brouillon temporaire", async () => {
    const f = fixture(false);
    await f.service.initialize();
    await f.settle();
    const started = deferred<undefined>();
    const release = deferred<undefined>();
    const write = f.storage.session.set.getMockImplementation()!;
    f.storage.session.set
      .mockImplementationOnce(async (value) => {
        started.resolve(undefined);
        await release.promise;
        return write(value);
      })
      .mockRejectedValueOnce(new Error("new draft"))
      .mockRejectedValueOnce(new Error("recovery copy"));
    const earlier = f.service.startupNews("disconnected");
    await started.promise;
    const creating = f.send({ type: "diagnostics_run" });
    await vi.waitFor(() => expect(f.service.state().reports).toMatchObject([{ temporary: true }]));
    release.resolve(undefined);
    await earlier;
    expect(await creating).toMatchObject({
      ok: true,
      state: { reports: [{ status: "ready", temporary: true }] },
    });
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toEqual([]);
  });

  it("does not revive a recovered draft deleted before the first restart", async () => {
    const f = fixture(false);
    await f.service.initialize();
    await f.settle();
    f.storage.session.set.mockRejectedValueOnce(new Error("primary"));
    const draft = await f.send({ type: "diagnostics_run" });
    expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toHaveLength(1);
    expect((await f.send({ type: "diagnostics_delete", reportId: draft.reportId })).ok).toBe(true);
    expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toBeNull();
    const worker = f.restart();
    await worker.initialize();
    expect(worker.state().reports).toEqual([]);
  });

  it.each([false, true])(
    "keeps the replacement for a sent draft at quota across restart (delayed receipts: %s)",
    async (delayed) => {
      const f = fixture();
      const first = await f.send({ type: "diagnostics_run" });
      for (let i = 1; i < 20; i++)
        expect((await f.send({ type: "diagnostics_run" })).ok).toBe(true);
      const write = f.storage.session.set.getMockImplementation()!;
      f.storage.session.set.mockImplementation(async (values) => {
        if (DIAGNOSTIC_DRAFTS_KEY in values) throw new Error("primary");
        await write(values);
      });
      expect(
        (
          await f.send({
            type: "diagnostics_send",
            reportId: first.reportId,
            consent: true,
            noticeVersion: 1,
          })
        ).ok,
      ).toBe(true);
      await f.settle();
      const replacement = await f.send({ type: "diagnostics_run" });
      expect(replacement.ok).toBe(true);
      expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toHaveLength(1);
      f.storage.session.set.mockImplementation(write);
      const worker = f.restart();
      if (delayed) {
        f.storage.local.get.mockRejectedValueOnce(new Error("receipts unavailable"));
        await expect(worker.initialize()).rejects.toThrow();
        expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toHaveLength(1);
      }
      await worker.initialize();
      const ready = worker.state().reports.filter((item) => item.status === "ready");
      expect(ready).toHaveLength(20);
      expect(ready.map((x) => x.id)).toContain(replacement.reportId);
      expect(ready.map((x) => x.id)).not.toContain(first.reportId);
      expect(f.session[DIAGNOSTIC_RECOVERY_KEY]).toBeNull();
      expect(f.fetcher).toHaveBeenCalledOnce();
    },
  );

  it("drops the previous owner's in-memory events even if a partial load never completed", async () => {
    const f = fixture();
    await f.service.initialize();
    f.service.record("refresh_account", { ok: false, commandError: "network_error" }, 1324);
    await f.settle();
    const restored = f.restart();
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementationOnce(read).mockRejectedValue(new Error("storage"));
    await expect(restored.initialize()).rejects.toThrow("storage");
    expect(restored.state().historyCount).toBe(1);
    f.setAccount(accountB);
    restored.syncAccount(true);
    expect(restored.state().historyCount).toBe(0);
    const created = await sendTo(restored, { type: "diagnostics_run" });
    expect(created.ok).toBe(true);
    f.storage.session.get.mockImplementation(read);
    const viewed = await restored.handle({
      type: "diagnostics_report",
      reportId: created.reportId,
    });
    expect(viewed.ok).toBe(true);
    expect(viewed.report?.events ?? []).toEqual([]);
    expect(viewed.state.reports).toMatchObject([{ id: created.reportId, canSend: true }]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("never overwrites unread drafts and merges in-memory exports after storage recovery", async () => {
    const f = fixture();
    const first = await f.send({ type: "diagnostics_run" });
    const original = structuredClone(f.session[DIAGNOSTIC_DRAFTS_KEY]);
    expect(original).toMatchObject({ drafts: [{ owner: accountA.ownerId }] });
    f.setAccount(accountB);
    const restored = f.restart();
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementationOnce(read).mockRejectedValueOnce(new Error("drafts"));
    const second = await sendTo(restored, { type: "diagnostics_run" });
    expect(second).toMatchObject({
      ok: true,
      state: { reports: [{ canSend: false, temporary: true }] },
    });
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toEqual(original);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 60_000);
    await restored.historyAlarm();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      drafts: [
        { owner: accountA.ownerId, report: { report_id: first.reportId } },
        { owner: accountB.ownerId, report: { report_id: second.reportId } },
      ],
    });
    expect(restored.state().reports).toMatchObject([{ id: second.reportId, canSend: true }]);
    expect(restored.state().reports[0]).not.toHaveProperty("temporary");
    f.setAccount(accountA);
    const again = f.restart();
    expect(
      await again.handle({ type: "diagnostics_report", reportId: first.reportId }),
    ).toMatchObject({ ok: true, state: { reports: [{ id: first.reportId }] } });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("counts recovered in-memory drafts towards the owner limit without evicting earlier ones", async () => {
    const f = fixture();
    for (let index = 0; index < 19; index++)
      expect((await f.send({ type: "diagnostics_run" })).ok).toBe(true);
    const saved = f.service.state().reports.map((draft) => draft.id);
    const restored = f.restart();
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementationOnce(read).mockRejectedValueOnce(new Error("drafts"));
    const transient = await sendTo(restored, { type: "diagnostics_run" });
    expect(transient.ok).toBe(true);
    expect(await sendTo(restored, { type: "diagnostics_run" })).toMatchObject({
      ok: false,
      error: "draft_limit",
    });
    const again = f.restart();
    await again.initialize();
    expect(again.state().reports.map((draft) => draft.id)).toEqual([...saved, transient.reportId]);
  });

  it("keeps an accepted export when recovery reveals a full store without replacing a saved draft", async () => {
    const f = fixture();
    for (let index = 0; index < 20; index++)
      expect((await f.send({ type: "diagnostics_run" })).ok).toBe(true);
    const saved = structuredClone(f.session[DIAGNOSTIC_DRAFTS_KEY]);
    const restored = f.restart();
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementationOnce(read).mockRejectedValueOnce(new Error("drafts"));
    const transient = await sendTo(restored, { type: "diagnostics_run" });
    expect(transient.ok).toBe(true);
    const reportId = transient.reportId;
    const retrieve = () => restored.handle({ type: "diagnostics_report", reportId });
    const viewed = await retrieve();
    expect(viewed).toMatchObject({ ok: true, report: { report_id: reportId } });
    expect(viewed.state.reports).toHaveLength(21);
    expect(viewed.state.reports.filter((item) => item.temporary)).toMatchObject([{ id: reportId }]);
    expect(serializeDiagnosticReport(viewed.report)).toContain(reportId!);
    expect(await sendTo(restored, { type: "diagnostics_run" })).toMatchObject({
      ok: false,
      error: "draft_limit",
    });
    f.setAccount(accountB);
    restored.syncAccount(true);
    expect(await retrieve()).toMatchObject({
      ok: false,
      error: "not_found",
      state: { reports: [] },
    });
    f.setAccount(accountA);
    restored.syncAccount(true);
    expect(await retrieve()).toMatchObject({ ok: true });
    expect(await restored.handle({ type: "diagnostics_delete", reportId })).toMatchObject({
      ok: true,
    });
    expect(await retrieve()).toMatchObject({ ok: false, error: "not_found" });
    await f.settle(restored);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toEqual(saved);
    expect(restored.state().reports).toHaveLength(20);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("promotes an overflow draft only after the deletion freeing its slot succeeds", async () => {
    const f = fixture(false);
    const first = await f.send({ type: "diagnostics_run" });
    for (let i = 1; i < 20; i++) expect((await f.send({ type: "diagnostics_run" })).ok).toBe(true);
    const restored = f.restart();
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementationOnce(read).mockRejectedValueOnce(new Error("drafts"));
    const transient = await sendTo(restored, { type: "diagnostics_run" });
    await restored.initialize();
    await f.settle(restored);
    const remove = { type: "diagnostics_delete", reportId: first.reportId };
    f.storage.session.set.mockRejectedValueOnce(new Error("deletion"));
    expect((await sendTo(restored, remove)).ok).toBe(false);
    expect(
      restored
        .state()
        .reports.filter((r) => r.temporary)
        .map((r) => r.id),
    ).toEqual([transient.reportId]);
    expect((await sendTo(restored, remove)).ok).toBe(true);
    const next = f.restart();
    await next.initialize();
    const ids = next.state().reports.map((r) => r.id);
    expect(ids).toHaveLength(20);
    expect(ids).toContain(transient.reportId);
    expect(ids).not.toContain(first.reportId);
  });

  it("keeps the byte budget on recovery even when the last export fits the count budget", async () => {
    const f = fixture();
    // Include JSON escaping in the stored owner size.
    const owner = "\u0001".repeat(256);
    f.setAccount({ ...accountA, ownerId: owner });
    const template = await f.send({ type: "diagnostics_run" });
    const { report } = await f.send({ type: "diagnostics_report", reportId: template.reportId });
    const event = {
      source: "controller",
      stage: "certificate_renewal",
      event: "cancelled",
      offset_ms: 600_000,
      duration_ms: 604_800_000,
      code: "proxy_controlled_by_extension",
      http_status: 599,
      span_id: 2000,
      parent_span_id: 2000,
    };
    const drafts = Array.from({ length: 19 }, (_, index) => ({
      owner,
      report: {
        ...report,
        report_id: `b1000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
        error: {
          domain: "protection",
          code: event.code,
          operation: "authenticate",
          stage: event.stage,
          http_status: 599,
        },
        environment: {
          architecture: "unknown",
          os_family: "windows",
          os_major: 10,
          network_type: "ethernet",
          browser_name: "chrome",
          browser_version: "140.0.0.0",
        },
        snapshot: {
          ...report!.snapshot,
          phase: event.stage,
          ip_families: ["ipv4", "ipv6"],
          handshake_age_ms: 604_800_000,
          connection_duration_ms: 604_800_000,
          freshness_ms: 604_800_000,
          bytes_sent: Number.MAX_SAFE_INTEGER,
          bytes_received: Number.MAX_SAFE_INTEGER,
          certificate_state: "renewing",
          cleanup_state: "not_requested",
        },
        checks: Array.from({ length: 64 }, () => ({
          id: "service_availability",
          result: "unknown",
          code: event.code,
          duration_ms: 604_800_000,
          age_ms: 604_800_000,
        })),
        events: Array.from({ length: 200 }, () => ({ ...event })),
      },
    }));
    f.session[DIAGNOSTIC_DRAFTS_KEY] = { drafts, incidents: [] };
    f.session[DIAGNOSTIC_HISTORY_KEY] = {
      owner,
      items: Array.from({ length: 200 }, (_, i) => ({ at: NOW - 200_000 + i, event })),
    };
    const restored = f.restart();
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementationOnce(read).mockRejectedValueOnce(new Error("drafts"));
    const transient = await sendTo(restored, { type: "diagnostics_run" });
    expect(transient.ok).toBe(true);
    const viewed = await restored.handle({
      type: "diagnostics_report",
      reportId: transient.reportId,
    });
    expect(viewed.ok).toBe(true);
    expect(viewed.state.reports).toHaveLength(20);
    expect(viewed.state.reports.filter((item) => item.temporary)).toMatchObject([
      { id: transient.reportId },
    ]);
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    expect(bytes(drafts)).toBeLessThanOrEqual(1_048_576);
    expect(bytes([...drafts, { owner, report: viewed.report }])).toBeGreaterThan(1_048_576);
    const saved = f.session[DIAGNOSTIC_DRAFTS_KEY].drafts;
    expect(saved).toHaveLength(19);
    expect(bytes(saved)).toBeLessThanOrEqual(1_048_576);
  });

  it.each(["refused", "pending"] as const)(
    "withdraws automatic consent while session storage is %s",
    async (failure) => {
      const f = fixture();
      expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
      f.fetcher.mockResolvedValueOnce(new Response("{}", { status: 503 }));
      f.service.record("connect", { ok: false, commandError: "unknown_error" });
      await f.settle();
      const report = f.service.state().reports[0]!;
      expect(report).toMatchObject({ status: "pending", attempts: 1 });
      const restored = f.restart();
      const read = f.storage.session.get.getMockImplementation()!;
      const gate = deferred<undefined>();
      const blocked = deferred<undefined>();
      f.storage.session.get.mockImplementationOnce(async (key) => {
        blocked.resolve(undefined);
        if (failure === "refused") throw new Error("session");
        await gate.promise;
        return read(key);
      });
      restored.establishAccount();
      await f.settle(restored);
      const loading = restored.handle({ type: "diagnostics_state" });
      await blocked.promise;
      const state = restored.state();
      expect(state.autoReporting).toBe(true);
      const off = restored.handle({
        type: "diagnostics_set_auto",
        enabled: false,
        workerId: state.workerId,
        accountEpoch: state.accountEpoch,
      });
      expect(restored.delivery.allowsAutomatic(accountA.ownerId)).toBe(false);
      expect(await off).toMatchObject({ ok: true, state: { autoReporting: false } });
      gate.resolve(undefined);
      await loading;
      f.setNow(report.nextAttemptAt!);
      await restored.alarm();
      await f.settle(restored);
      const next = f.restart();
      await next.initialize();
      await f.settle(next);
      expect(f.fetcher).toHaveBeenCalledOnce();
      expect(next.state()).toMatchObject({ autoReporting: false, reports: [] });
    },
  );

  it("marks the automatic choice unknown while local storage is unreadable", async () => {
    const f = fixture();
    expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
    await f.settle();
    const restored = f.restart();
    const read = f.storage.local.get.getMockImplementation()!;
    f.storage.local.get.mockRejectedValue(new Error("read"));
    restored.establishAccount();
    await f.settle(restored);
    expect(await restored.handle({ type: "diagnostics_state" })).toMatchObject({
      ok: false,
      error: "storage_unavailable",
      state: { signedIn: true, autoReportingUnavailable: true },
    });
    f.storage.local.get.mockImplementation(read);
    const result = await restored.handle({ type: "diagnostics_state" });
    expect(result).toMatchObject({ ok: true, state: { autoReporting: true } });
    expect(result.state.autoReportingUnavailable).toBeUndefined();
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("keeps a rejected draft deletion retryable without losing another report", async () => {
    const f = fixture();
    const first = await f.send({ type: "diagnostics_run" });
    const second = await f.send({ type: "diagnostics_run" });
    f.storage.session.set.mockRejectedValueOnce(new Error("quota"));
    const remove = { type: "diagnostics_delete", reportId: first.reportId };
    const rejected = await f.send(remove);
    expect(rejected).toMatchObject({ ok: false, error: "storage_unavailable" });
    expect(rejected.state.reports.map((r) => r.id)).toEqual([first.reportId, second.reportId]);
    expect((await f.send({ type: "diagnostics_report", reportId: first.reportId })).ok).toBe(true);
    expect(await f.send(remove)).toMatchObject({ ok: true });
    const restored = f.restart();
    await restored.initialize();
    expect(restored.state().reports).toMatchObject([{ id: second.reportId }]);
  });

  it("waits for the worker's existing startup before deciding the owner of restored history", async () => {
    const f = fixture();
    await f.service.initialize();
    f.service.record("refresh_account", { ok: false, commandError: "network_error" });
    await vi.waitFor(() => expect(f.service.state().historyCount).toBe(1));
    await f.settle();
    const stored = structuredClone(f.session[DIAGNOSTIC_HISTORY_KEY]);
    const startup = deferred<undefined>();
    f.setAccount(null);
    const restored = new DiagnosticService({ ...f.dependencies, whenReady: () => startup.promise });
    const initializing = restored.initialize();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]).toEqual(stored);
    f.setAccount(accountA);
    startup.resolve(undefined);
    await initializing;
    expect(restored.state().historyCount).toBe(1);
    const prepared = await sendTo(restored, { type: "diagnostics_run" });
    const viewed = await restored.handle({
      type: "diagnostics_report",
      reportId: prepared.reportId,
    });
    expect(viewed.report!.events).toEqual([expect.objectContaining({ code: "network_error" })]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each(["none", "delivery", "drafts"])(
    "discards restored old-owner history when the account changes during initialization with %s storage failure",
    async (failure) => {
      const f = fixture();
      const storedHistory = {
        owner: "owner-a",
        items: [
          {
            at: NOW,
            event: {
              source: "controller",
              stage: "storage",
              event: "error",
              offset_ms: 0,
              code: "storage_unavailable",
            },
          },
        ],
        losses: [],
      };
      const reading = deferred<Record<string, unknown>>();
      f.storage.session.get.mockReturnValueOnce(reading.promise);
      if (failure === "drafts")
        f.storage.session.get.mockRejectedValueOnce(new Error("synthetic-storage-failure"));
      if (failure === "delivery")
        f.storage.local.get.mockRejectedValueOnce(new Error("synthetic-storage-failure"));
      const initializing = f.send({ type: "diagnostics_state" });
      await vi.waitFor(() =>
        expect(f.storage.session.get).toHaveBeenCalledWith(DIAGNOSTIC_HISTORY_KEY),
      );
      f.setAccount(accountB);
      f.service.syncAccount(true);
      reading.resolve({ [DIAGNOSTIC_HISTORY_KEY]: storedHistory });
      const response = await initializing;
      expect(response.ok).toBe(true);
      expect(response.state.historyCount).toBe(0);
      const prepared = await f.send({ type: "diagnostics_run" });
      const viewed = await f.send({
        type: "diagnostics_report",
        reportId: prepared.reportId,
      });
      expect(viewed.report).not.toHaveProperty("events");
    },
  );

  it("restores a bounded ten-minute history after a worker restart", async () => {
    const f = fixture();
    await f.service.initialize();
    for (let index = 0; index < 205; index++)
      f.service.record("runtime.onStartup", { ok: true }, index);
    await vi.waitFor(() => expect(f.service.state().historyCount).toBe(200));
    await f.settle();
    const restored = f.restart();
    await restored.initialize();
    expect(restored.state().historyCount).toBe(200);
    const prepared = await sendTo(restored, { type: "diagnostics_run" });
    const viewed = await restored.handle({
      type: "diagnostics_report",
      reportId: prepared.reportId,
    });
    expect(viewed.report).toMatchObject({ truncated: true, dropped_events: 5 });
    expect(viewed.report!.events).toHaveLength(200);
    f.setNow(NOW + 600_001);
    expect(restored.state().historyCount).toBe(0);
    expect(
      await restored.handle({
        type: "diagnostics_clear_history",
        workerId: restored.state().workerId,
        accountEpoch: restored.state().accountEpoch,
      }),
    ).toMatchObject({ ok: true });
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("keeps a sanitized manual report available in memory when storage cannot initialize or write", async () => {
    const f = fixture(false);
    f.storage.local.get.mockRejectedValue(new Error("synthetic-storage-failure"));
    f.storage.session.set.mockRejectedValue(new Error("synthetic-storage-failure"));
    const prepared = await f.send({ type: "diagnostics_run" });
    expect(prepared.ok).toBe(true);
    const viewed = await f.send({
      type: "diagnostics_report",
      reportId: prepared.reportId,
    });
    expect(viewed.ok).toBe(true);
    expect(serializeDiagnosticReport(viewed.report)).not.toContain("synthetic-storage-failure");
    expect(f.service.state().reports).toHaveLength(1);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("does not duplicate restored drafts across repeated partial storage initialization failures", async () => {
    const f = fixture();
    const prepared = await f.send({ type: "diagnostics_run" });
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toBeDefined();
    f.storage.local.get.mockRejectedValue(new Error("synthetic-storage-failure"));
    const restored = f.restart();
    for (let index = 0; index < 3; index++) {
      expect(
        (await restored.handle({ type: "diagnostics_report", reportId: prepared.reportId })).ok,
      ).toBe(true);
      expect(restored.state().reports).toHaveLength(1);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("DiagnosticService en usage depuis une page ou après redémarrage", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function expectPrepared(
    response: DiagnosticResponse | null,
  ): asserts response is DiagnosticResponse & { ok: true; reportId: string } {
    expect(response?.ok).toBe(true);
    expect(response?.reportId).toBeTypeOf("string");
  }

  async function currentClient(service: DiagnosticService) {
    const client = new DiagnosticConnection(
      () => {},
      (request) => service.handle(request),
    );
    expect(await client.request({ type: "diagnostics_state" })).toMatchObject({ ok: true });
    return client;
  }

  it.each([DIAGNOSTIC_HISTORY_KEY, DIAGNOSTIC_DRAFTS_KEY])(
    "OK DG1 la page peut retirer le consentement malgré la lecture suspendue de %s",
    async (key) => {
      const f = fixture();
      expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
      await f.settle();
      const held = deferred<undefined>();
      const read = f.storage.session.get.getMockImplementation()!;
      const reads = vi.fn(async (id: string) => {
        if (id === key) await held.promise;
        return read(id);
      });
      f.storage.session.get.mockImplementation(reads);
      const client = new DiagnosticConnection(
        () => {},
        (request) => restored.handle(request),
      );
      const restored = new DiagnosticService({
        ...f.dependencies,
        onChanged: (state) => client.receive({ type: "diagnostics_changed", state }),
      });
      restored.establishAccount();
      await f.settle(restored);
      expect(restored.delivery.allowsAutomatic(accountA.ownerId)).toBe(true);
      vi.useFakeTimers();
      try {
        // La page dépend des messages publics du service pour connaître son contexte.
        void client.request({ type: "diagnostics_state" });
        await vi.advanceTimersByTimeAsync(15_001);
        expect(reads).toHaveBeenCalledWith(key);
        expect(client.available).toBe(true);
        expect(client.state).toMatchObject({ signedIn: true, autoReporting: true });
        expect(client.state?.autoReportingUnavailable).not.toBe(true);
        const withdrawal = client.request({ type: "diagnostics_set_auto", enabled: false });
        await vi.advanceTimersByTimeAsync(15_001);
        expect(await withdrawal).toMatchObject({ ok: true, state: { autoReporting: false } });
        expect(restored.delivery.allowsAutomatic(accountA.ownerId)).toBe(false);
        // Le retour tardif de l'ancienne lecture doit préserver ce choix.
        held.resolve(undefined);
        f.storage.session.get.mockImplementation(read);
        await vi.advanceTimersByTimeAsync(0);
        expect(restored.delivery.allowsAutomatic(accountA.ownerId)).toBe(false);
        const next = f.restart();
        await next.initialize();
        expect(next.state().autoReporting).toBe(false);
        expect(f.fetcher).not.toHaveBeenCalled();
      } finally {
        held.resolve(undefined);
        f.storage.session.get.mockImplementation(read);
      }
    },
  );

  // Respecte les réveils réellement programmés, sans déclencher de lecture utilisateur.
  async function advanceDraftRecovery(
    f: ReturnType<typeof fixture>,
    service: DiagnosticService,
    from: number,
  ) {
    const until = from + 60_000;
    f.setNow(until);
    await vi.advanceTimersByTimeAsync(60_000);
    const due = f.alarms.get(DIAGNOSTIC_HISTORY_ALARM);
    if (due !== undefined && due <= until) {
      f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
      await service.historyAlarm();
      await vi.advanceTimersByTimeAsync(0);
    }
  }

  it("OK DG2 la page retrouve le brouillon après un refus transitoire sans nouvelle collecte", async () => {
    const f = fixture();
    const creator = await currentClient(f.service);
    const created = await creator.request({ type: "diagnostics_run" });
    expectPrepared(created);
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementation(async (id) => {
      if (id === DIAGNOSTIC_DRAFTS_KEY) throw new Error("drafts");
      return read(id);
    });
    const client = new DiagnosticConnection(
      () => {},
      (request) => restored.handle(request),
    );
    const restored = new DiagnosticService({
      ...f.dependencies,
      onChanged: (state) => client.receive({ type: "diagnostics_changed", state }),
    });
    restored.establishAccount();
    await f.settle(restored);
    vi.useFakeTimers();
    // L'échec du premier démarrage est toléré. Le critère porte sur la reprise.
    const startup = restored.startupNews("disconnected").catch(() => undefined);
    const opening = client.request({ type: "diagnostics_state" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.storage.session.get).toHaveBeenCalledWith(DIAGNOSTIC_DRAFTS_KEY);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      drafts: [{ report: { report_id: created.reportId } }],
    });
    f.storage.session.get.mockImplementation(read);
    await advanceDraftRecovery(f, restored, NOW);
    expect(client.state?.reports).toMatchObject([{ id: created.reportId, status: "ready" }]);
    expect(client.available).toBe(true);
    expect(f.dependencies.probe).toHaveBeenCalledOnce();
    expect(f.fetcher).not.toHaveBeenCalled();
    await Promise.all([startup, opening]);
  });

  it("OK DG2 le nettoyage rattrape une lecture refusée à l’échéance sans intervention", async () => {
    const f = fixture();
    f.setAccount(LASTING_ACCOUNT);
    const client = await currentClient(f.service);
    const draft = await client.request({ type: "diagnostics_run" });
    expect(draft?.ok).toBe(true);
    const expiry = NOW + 86_400_000;
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(expiry);
    f.setNow(expiry);
    f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementation(async (id) => {
      if (id === DIAGNOSTIC_DRAFTS_KEY) throw new Error("drafts");
      return read(id);
    });
    const restored = f.restart();
    restored.establishAccount();
    await f.settle(restored);
    vi.useFakeTimers();
    const first = Promise.allSettled([
      restored.historyAlarm(),
      restored.startupNews("disconnected"),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toHaveLength(1);
    f.storage.session.get.mockImplementation(read);
    await advanceDraftRecovery(f, restored, expiry);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts ?? []).toHaveLength(0);
    expect(f.fetcher).not.toHaveBeenCalled();
    await first;
  });

  it("OK LIV5 the worker says that it cannot read the reports, until it has read them", async () => {
    const f = fixture();
    const created = await f.send({ type: "diagnostics_run" });
    expectPrepared(created);
    await f.settle();
    const read = f.storage.session.get.getMockImplementation()!;
    f.storage.session.get.mockImplementation(async (id) => {
      if (id === DIAGNOSTIC_DRAFTS_KEY) throw new Error("drafts");
      return read(id);
    });
    const restored = f.restart();
    restored.establishAccount();
    // Without this mark an empty list means that nothing was ever prepared.
    expect((await restored.handle({ type: "diagnostics_state" })).state).toMatchObject({
      reports: [],
      draftsUnavailable: true,
    });
    f.storage.session.get.mockImplementation(read);
    await restored.initialize();
    const { state } = await restored.handle({ type: "diagnostics_state" });
    expect(state.reports).toMatchObject([{ id: created.reportId, status: "ready" }]);
    expect(state).not.toHaveProperty("draftsUnavailable");
  });

  it("OK DG3 la suppression durable est confirmée même si la reprogrammation échoue", async () => {
    const f = fixture();
    const client = await currentClient(f.service);
    const first = await client.request({ type: "diagnostics_run" });
    f.setNow(NOW + 1_000);
    const second = await client.request({ type: "diagnostics_run" });
    expectPrepared(first);
    expectPrepared(second);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 86_400_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.createAlarm.mockImplementationOnce(() => {
      throw new Error("alarm");
    });
    const removed = await client.request({
      type: "diagnostics_delete",
      reportId: first.reportId,
    });
    expect(f.createAlarm).toHaveBeenCalledWith(DIAGNOSTIC_HISTORY_ALARM, {
      when: NOW + 86_401_000,
    });
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      drafts: [{ report: { report_id: second.reportId } }],
    });
    expect(removed).toMatchObject({ ok: true, state: { reports: [{ id: second.reportId }] } });
    expect(client.error).toBeNull();
    expect(client.state?.reports).toMatchObject([{ id: second.reportId }]);
    // La reprise doit reprogrammer la purge avant le redémarrage du service.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 86_401_000);
    const next = f.restart();
    await next.initialize();
    expect(next.state().reports).toMatchObject([{ id: second.reportId }]);
    expect(
      await next.handle({ type: "diagnostics_report", reportId: first.reportId }),
    ).toMatchObject({ ok: false, error: "not_found" });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK DG4 une vue périmée ne lance aucune sonde et ne crée aucun brouillon chez B", async () => {
    const f = fixture();
    const client = await currentClient(f.service);
    const old = client.state!;
    expect(old.signedIn).toBe(true);
    // B a remplacé A. La notification n'a pas encore atteint le client.
    f.setAccount(accountB);
    f.service.syncAccount(true);
    await f.settle();
    expect(client.state!.accountEpoch).toBe(old.accountEpoch);
    expect(f.service.state().accountEpoch).not.toBe(old.accountEpoch);
    const stale = await client.request({ type: "diagnostics_run" });
    await f.settle();
    expect(f.dependencies.probe).not.toHaveBeenCalled();
    expect(stale?.ok).not.toBe(true);
    expect(f.service.state().reports).toEqual([]);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({ drafts: [] });
    expect(f.fetcher).not.toHaveBeenCalled();

    // Le même client peut redemander une collecte après actualisation explicite.
    expect(await client.request({ type: "diagnostics_state" })).toMatchObject({ ok: true });
    const result = await client.request({ type: "diagnostics_run" });
    expectPrepared(result);
    expect(f.dependencies.probe).toHaveBeenCalledOnce();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      drafts: [{ owner: accountB.ownerId, report: { report_id: result.reportId } }],
    });
    const restored = f.restart();
    await restored.initialize();
    expect(restored.state().reports).toMatchObject([{ id: result.reportId, canSend: true }]);
    f.setAccount(accountA);
    restored.syncAccount(true);
    expect(restored.state().reports).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK DG5 un rapport reçu ne bloque pas la vingtième place de brouillon après reprise", async () => {
    const f = fixture();
    const client = await currentClient(f.service);
    const first = await client.request({ type: "diagnostics_run" });
    expectPrepared(first);
    for (let i = 1; i < 20; i++) {
      expect(await client.request({ type: "diagnostics_run" })).toMatchObject({ ok: true });
    }
    const others = f.service
      .state()
      .reports.filter((item) => item.id !== first.reportId)
      .map((item) => item.id);
    expect(others).toHaveLength(19);
    f.storage.session.set.mockRejectedValueOnce(new Error("cleanup"));
    expect(
      await f.send({
        type: "diagnostics_send",
        reportId: first.reportId,
        consent: true,
        noticeVersion: 1,
      }),
    ).toMatchObject({ ok: true });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.service.state().reports.filter((item) => item.status === "received")).toMatchObject([
      { id: first.reportId },
    ]);
    const restored = f.restart();
    f.setNow(NOW + 60_000);
    await restored.historyAlarm();
    await f.settle(restored);
    expect(restored.state().reports.filter((item) => item.status === "ready")).toHaveLength(19);
    expect(restored.state().reports.filter((item) => item.status === "received")).toMatchObject([
      { id: first.reportId },
    ]);
    const current = await currentClient(restored);
    const replacement = await current.request({ type: "diagnostics_run" });
    expectPrepared(replacement);
    const kept = f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts.map((item) => item.report.report_id);
    expect(kept).toHaveLength(20);
    expect(kept).not.toContain(first.reportId);
    expect(kept).toEqual(expect.arrayContaining([...others, replacement.reportId]));
    expect(await current.request({ type: "diagnostics_run" })).toMatchObject({
      ok: false,
      error: "draft_limit",
    });
    expect(f.fetcher).toHaveBeenCalledOnce();
  });

  it("OK DG5 l’éviction du reçu ne ressuscite pas le rapport envoyé", async () => {
    const f = fixture();
    f.setAccount(LASTING_ACCOUNT);
    const client = await currentClient(f.service);
    const first = await client.request({ type: "diagnostics_run" });
    expectPrepared(first);
    f.storage.session.set.mockRejectedValueOnce(new Error("cleanup"));
    expect(
      await f.send({
        type: "diagnostics_send",
        reportId: first.reportId,
        consent: true,
        noticeVersion: 1,
      }),
    ).toMatchObject({ ok: true });
    await f.settle();
    expect(f.service.state().reports).toMatchObject([{ id: first.reportId, status: "received" }]);
    const next = f.restart();
    f.setNow(NOW + 60_000);
    await next.historyAlarm();
    await f.settle(next);
    const current = await currentClient(next);
    for (let i = 1; i <= 20; i++) {
      if (i % 10 === 0) f.setNow(NOW + (i / 10) * 3_600_001);
      const report = await current.request({ type: "diagnostics_run" });
      expectPrepared(report);
      const context = next.state();
      expect(
        await next.handle({
          type: "diagnostics_send",
          reportId: report.reportId,
          consent: true,
          noticeVersion: 1,
          workerId: context.workerId,
          accountEpoch: context.accountEpoch,
        }),
      ).toMatchObject({ ok: true });
      await f.settle(next);
    }
    expect(f.fetcher).toHaveBeenCalledTimes(21);
    expect(next.state().reports.filter((item) => item.status === "received")).toHaveLength(20);
    expect(next.state().reports.filter((item) => item.status === "ready")).toEqual([]);
    expect(next.state().reports.map((item) => item.id)).not.toContain(first.reportId);
    const again = f.restart();
    await again.initialize();
    expect(again.state().reports.map((item) => item.id)).not.toContain(first.reportId);
    expect(f.fetcher).toHaveBeenCalledTimes(21);
  });

  it("OK DG6 un recul d’une seconde après la création conserve le rapport en session", async () => {
    const f = fixture();
    const client = await currentClient(f.service);
    const draft = await client.request({ type: "diagnostics_run" });
    expectPrepared(draft);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toHaveLength(1);
    f.setNow(NOW - 1_000);
    const state = await client.request({ type: "diagnostics_state" });
    await f.settle();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      drafts: [{ report: { report_id: draft.reportId } }],
    });
    expect(state).toMatchObject({
      ok: true,
      state: { reports: [{ id: draft.reportId, status: "ready" }] },
    });
    f.setNow(NOW + 1_000);
    const restored = f.restart();
    expect(
      await restored.handle({ type: "diagnostics_report", reportId: draft.reportId }),
    ).toMatchObject({
      ok: true,
      report: { report_id: draft.reportId },
    });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK DG6 a clock set back one second before a restart keeps the report", async () => {
    const f = fixture();
    const client = await currentClient(f.service);
    const draft = await client.request({ type: "diagnostics_run" });
    expectPrepared(draft);
    await f.settle();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.drafts).toHaveLength(1);
    f.setNow(NOW - 1_000);
    const restored = f.restart();
    expect(
      await restored.handle({ type: "diagnostics_report", reportId: draft.reportId }),
    ).toMatchObject({ ok: true, report: { report_id: draft.reportId } });
  });

  it("OK DG6 un recul pendant la sonde laisse l’identifiant confirmé immédiatement consultable", async () => {
    const f = fixture();
    const client = await currentClient(f.service);
    f.dependencies.probe.mockImplementationOnce(async () => {
      f.setNow(NOW - 1_000);
      return { ...EMPTY_NETWORK_OBSERVATION };
    });
    const result = await client.request({ type: "diagnostics_run" });
    expectPrepared(result);
    expect(result.state.reports).toMatchObject([{ id: result.reportId, status: "ready" }]);
    expect(
      await client.request({ type: "diagnostics_report", reportId: result.reportId }),
    ).toMatchObject({
      ok: true,
      report: { report_id: result.reportId },
    });
    await f.settle();
    f.setNow(NOW + 1_000);
    expect(await f.send({ type: "diagnostics_report", reportId: result.reportId })).toMatchObject({
      ok: true,
      report: { report_id: result.reportId },
    });
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      drafts: [{ report: { report_id: result.reportId } }],
    });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("Réutilisation du brouillon après un refus de suppression", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("OK FI1 - une nouvelle demande explicite envoie le brouillon sans redémarrage", async () => {
    const f = fixture();
    const draft = await f.send({ type: "diagnostics_run" });
    const reportId = draft.reportId;
    expect(draft).toMatchObject({
      ok: true,
      state: { reports: [{ id: reportId, canSend: true }] },
    });
    f.storage.session.set.mockRejectedValueOnce(new Error("quota"));
    const deletion = await f.send({ type: "diagnostics_delete", reportId });
    expect(deletion).toMatchObject({
      ok: false,
      error: "storage_unavailable",
      state: { reports: [{ id: reportId, status: "ready", canSend: true }] },
    });
    await f.service.historyAlarm();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]).toMatchObject({
      drafts: [{ report: { report_id: reportId } }],
    });
    const viewed = await f.send({ type: "diagnostics_report", reportId });
    expect(viewed).toMatchObject({ ok: true, report: { report_id: reportId } });
    expect(f.fetcher).not.toHaveBeenCalled();
    const sent = await f.send({
      type: "diagnostics_send",
      reportId,
      consent: true,
      noticeVersion: 1,
    });
    expect(sent).toMatchObject({ ok: true });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(requestBody(f.fetcher.mock.calls[0]![1])).toBe(serializeDiagnosticReport(viewed.report));
    expect(f.service.state().reports).toMatchObject([{ id: reportId, status: "received" }]);
  });
});

describe("Purge et chronologie des diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("OK JR1 - l’historique accessible est purgé pendant l’attente du journal", async () => {
    const f = fixture();
    const held = deferred<undefined>();
    const started = deferred<undefined>();
    let hold = false;
    let durable: readonly ConnectionEvent[] = [];
    const journal = new ConnectionJournal({
      storage: {
        read: async () => undefined,
        write: async (events) => {
          if (hold) {
            started.resolve(undefined);
            await held.promise;
          }
          durable = structuredClone(events);
        },
      },
      now: f.dependencies.now,
      onChanged: () => service.connectionHistoryChanged(),
    });
    const service = new DiagnosticService({ ...f.dependencies, connectionHistory: journal });
    await service.initialize();
    journal.record({ event: "state", status: "disconnected" });
    service.record("refresh_locations", { ok: true });
    await f.settle(service);
    expect(durable).toHaveLength(1);
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 600_001);
    f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
    f.setNow(NOW + 600_001);
    hold = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    // Une purge partiellement refusée peut être signalée par le service.
    // Le critère porte sur les écritures effectives de chaque clé.
    const pending = service.historyAlarm().catch(() => undefined);
    let remaining;
    try {
      await started.promise;
      f.setNow(NOW + 1_200_001);
      await vi.advanceTimersByTimeAsync(600_000);
      remaining = structuredClone(f.session[DIAGNOSTIC_HISTORY_KEY]?.items ?? []);
      expect(durable).toHaveLength(1);
    } finally {
      hold = false;
      held.resolve(undefined);
      vi.useRealTimers();
    }
    await pending;
    await f.settle(service);
    expect(remaining, "La clé de diagnostic était disponible pendant toute la purge").toEqual([]);
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items ?? []).toEqual([]);
    expect(durable).toEqual([]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK JR3 - une actualisation réussie interrompt la série malgré le refus de sa trace", async () => {
    const f = fixture();
    expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
    const failed = () =>
      f.service.record("refresh_locations", { ok: false, commandError: "network_error" });
    failed();
    failed();
    await f.settle();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([
      { count: 2, operation: "refresh" },
    ]);
    const write = f.storage.session.set.getMockImplementation()!;
    let refused = false;
    f.storage.session.set.mockImplementation(async (change) => {
      if (!refused && change[DIAGNOSTIC_HISTORY_KEY]?.items.at(-1)?.event.event === "end") {
        refused = true;
        throw new Error("refus ponctuel");
      }
      await write(change);
    });
    f.service.record("refresh_locations", { ok: true });
    await f.settle();
    expect(refused).toBe(true);
    expect(f.fetcher).not.toHaveBeenCalled();
    failed();
    await f.settle();
    expect(f.fetcher, "Un seul échec est survenu depuis la réussite").not.toHaveBeenCalled();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([
      { count: 1, operation: "refresh", code: "network_error" },
    ]);
    const restarted = f.restart();
    await restarted.initialize();
    await f.settle(restarted);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([
      { count: 1, operation: "refresh" },
    ]);
  });

  it("OK JR7 - après un refus isolé de l’alarme, le stockage est purgé sans nouvelle commande", async () => {
    const f = fixture();
    await f.service.initialize();
    await f.settle();
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
    f.createAlarm.mockClear();
    let refused;
    f.createAlarm.mockImplementationOnce((name) => {
      refused = name;
      throw new Error("refus ponctuel");
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      f.service.record("refresh_devices", { ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(refused).toBe(DIAGNOSTIC_HISTORY_ALARM);
      expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1);
      // Le faux navigateur ne remet que les alarmes réellement inscrites et échues.
      // Aucune lecture d’état ne doit déclencher elle-même le nettoyage attendu.
      let elapsed = 0;
      while (elapsed < 1_200_002) {
        const now = NOW + elapsed;
        const due = f.alarms.get(DIAGNOSTIC_HISTORY_ALARM);
        const step = Math.min(30_000, 1_200_002 - elapsed, Math.max(1, (due ?? Infinity) - now));
        elapsed += step;
        f.setNow(NOW + elapsed);
        await vi.advanceTimersByTimeAsync(step);
        const when = f.alarms.get(DIAGNOSTIC_HISTORY_ALARM);
        if (when !== undefined && when <= NOW + elapsed) {
          f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
          await f.service.historyAlarm();
        }
      }
      expect(
        f.session[DIAGNOSTIC_HISTORY_KEY]?.items ?? [],
        "Événement encore stocké après vingt minutes",
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK JR8 - le rapport retient l’heure des incidents malgré neuf secondes d’attente", async () => {
    const f = fixture();
    expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
    const held = deferred<undefined>();
    const started = deferred<undefined>();
    const write = f.storage.session.set.getMockImplementation()!;
    f.storage.session.set.mockImplementationOnce(async (change) => {
      started.resolve(undefined);
      await held.promise;
      return write(change);
    });
    f.service.record("refresh_devices", { ok: true });
    await started.promise;
    for (const delay of [1000, 3000, 5000]) {
      f.setNow(NOW + delay);
      f.service.record("refresh_locations", { ok: false, commandError: "network_error" });
    }
    f.setNow(NOW + 9000);
    held.resolve(undefined);
    await f.settle();
    const stamps = f.session[DIAGNOSTIC_HISTORY_KEY]?.items
      .filter((item) => item.event.code === "network_error")
      .map((item) => item.at);
    expect(stamps).toHaveLength(3);
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(requestBody(f.fetcher.mock.calls[0]![1]))).toMatchObject({
      report_type: "simple",
      error: { code: "network_error", operation: "refresh" },
      occurrences: 3,
    });
    f.setNow(NOW + 600_001);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 600_001);
    f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
    await f.service.historyAlarm();
    f.setNow(NOW + 606_000);
    const prepared = await f.send({ type: "diagnostics_run" });
    expect(prepared.ok).toBe(true);
    const viewed = await f.send({ type: "diagnostics_report", reportId: prepared.reportId });
    expect(viewed.ok).toBe(true);
    expect(viewed.report!.report_id).toBe(prepared.reportId);
    expect(
      (viewed.report!.events ?? []).filter((e) => e.code === "network_error"),
      "Le dernier échec remonte à 601 secondes",
    ).toEqual([]);
    expect(stamps).toEqual([NOW + 1000, NOW + 3000, NOW + 5000]);
  });
});

describe("DiagnosticService et plafond des favoris", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("OK DG7 le plafond des favoris préserve les tentatives et laisse passer une vraie panne", async () => {
    const f = fixture();
    expect(await f.send({ type: "diagnostics_set_auto", enabled: true })).toMatchObject({
      ok: true,
      state: { autoReporting: true },
    });
    await f.settle();
    const favoriteIds = Array.from({ length: 100 }, (_, i) => `location-${i.toString()}`);
    const write = vi.fn(async () => undefined);
    const preferences = new LocationPreferences({
      storage: {
        read: async () => ({ favoriteIds, recentIds: [], automatic: false }),
        write,
      },
      onChanged() {},
    });
    await preferences.initialize();
    const change = async (id: string, value: boolean) => {
      const completed = f.service.capture("set_location_favorite");
      const result = await preferences
        .setFavorite(id, value)
        .then(() => ({ ok: true }), failedCommand);
      completed(result);
      await f.settle();
      return result;
    };
    const quotas = () => {
      const owner = f.local[DIAGNOSTIC_DELIVERY_KEY]?.accounts.find(
        (item) => item.ownerId === accountA.ownerId,
      );
      if (!owner) throw new Error("Missing diagnostic account");
      return { requests: owner.attempts.length, automatic: owner.automaticReports.length };
    };
    expect(quotas()).toEqual({ requests: 0, automatic: 0 });
    expect(await change("location-101", true)).toEqual({
      ok: false,
      commandError: "location_favorites_limit",
    });
    expect(write).not.toHaveBeenCalled();
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.service.state()).toMatchObject({ autoReporting: true, reports: [] });
    expect(quotas()).toEqual({ requests: 0, automatic: 0 });

    // Libérer une place et réessayer doit conserver le fonctionnement normal du réglage.
    expect(await change(favoriteIds[0]!, false)).toEqual({ ok: true });
    expect(await change("location-101", true)).toEqual({ ok: true });
    const saved = preferences.getState([]).unavailableFavoriteIds;
    expect(saved).toHaveLength(100);
    expect(saved).toContain("location-101");
    expect(saved).not.toContain(favoriteIds[0]);
    expect(f.fetcher).not.toHaveBeenCalled();

    // Le traitement des erreurs techniques inconnues demeure actif sous le même accord.
    f.service.capture("connect")({ ok: false, commandError: "unknown_error" });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(requestBody(f.fetcher.mock.calls[0]![1]))).toMatchObject({
      report_type: "simple",
      consent: { mode: "automatic_opt_in" },
      occurrences: 1,
      error: { code: "unknown_error", operation: "connect" },
    });
    expect(f.service.state().reports).toMatchObject([
      { type: "simple", status: "received", attempts: 1 },
    ]);
    expect(quotas()).toEqual({ requests: 1, automatic: 1 });
  });
});

describe("Reprise autonome de la file au démarrage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("OK FI4 - une lecture initiale refusée préserve le réveil qui permet de livrer le rapport", async () => {
    const f = fixture();
    const draft = await f.send({ type: "diagnostics_run" });
    f.fetcher.mockResolvedValueOnce(new Response("{}", { status: 503 }));
    expect(
      await f.send({
        type: "diagnostics_send",
        reportId: draft.reportId,
        consent: true,
        noticeVersion: 1,
      }),
    ).toMatchObject({ ok: true });
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    const firstBody = requestBody(f.fetcher.mock.calls[0]![1]);
    const report = f.service.state().reports[0]!;
    expect(report).toMatchObject({ id: draft.reportId, status: "pending", attempts: 1 });
    const retryAt = report.nextAttemptAt!;
    expect(retryAt).toBeGreaterThan(NOW + 30_000);
    expect(f.alarms.get(DIAGNOSTIC_ALARM)).toBe(retryAt);
    const snapshot = structuredClone(f.local);

    // La restauration du compte et le chargement du service partagent le refus.
    f.setNow(NOW + 30_000);
    const reading = deferred<undefined>();
    const release = deferred<undefined>();
    let failures = 0;
    f.storage.local.get.mockClear().mockImplementationOnce(async () => {
      reading.resolve(undefined);
      await release.promise;
      failures++;
      throw new Error("storage");
    });
    const restored = f.restart();
    const start = restored.initialize();
    restored.establishAccount();
    const status = restored.startupNews("unchanged");
    await reading.promise;
    await new Promise<void>((done) => setTimeout(done, 0));
    release.resolve(undefined);
    await Promise.allSettled([start, status]);
    await new Promise<void>((done) => setTimeout(done, 0));
    expect(failures).toBe(1);
    expect(f.local).toEqual(snapshot);
    expect(f.fetcher).toHaveBeenCalledTimes(1);

    // Seuls les réveils effectivement conservés ou demandés peuvent relancer
    // la file. Une vérification anticipée ne doit pas avancer le prochain POST.
    let now = NOW + 30_000;
    while (now < retryAt) {
      const wake = f.alarms.get(DIAGNOSTIC_ALARM);
      expect(wake, "La file doit encore avoir un réveil après le refus de lecture").toEqual(
        expect.any(Number),
      );
      expect(wake).toBeGreaterThan(now);
      expect(wake).toBeLessThanOrEqual(retryAt);
      now = wake!;
      f.setNow(now);
      f.alarms.delete(DIAGNOSTIC_ALARM);
      await restored.alarm();
      await new Promise<void>((done) => setTimeout(done, 0));
      if (now < retryAt) expect(f.fetcher).toHaveBeenCalledTimes(1);
    }

    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(requestBody(f.fetcher.mock.calls[1]![1])).toBe(firstBody);
    expect(restored.state().reports).toMatchObject([
      { id: draft.reportId, status: "received", attempts: 2, nextAttemptAt: null },
    ]);
  });
});

describe("Reprise, compteurs et notifications des historiques", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("OK JR2 - le compteur expiré ne raccourcit pas le délai de reprise de la purge", async () => {
    const f = fixture();
    expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
    f.service.record("refresh_locations", { ok: false, commandError: "network_error" });
    await f.settle();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([{ count: 1, first: NOW }]);
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 600_001);
    const write = f.storage.session.set.getMockImplementation()!;
    let refusals = 0;
    f.storage.session.set.mockImplementation(async (change) => {
      if (DIAGNOSTIC_HISTORY_KEY in change) {
        refusals++;
        throw new Error("refus historique");
      }
      await write(change);
    });
    for (let n = 0; n < 3; n++) {
      const now = NOW + 600_001 + n * 60_000;
      f.setNow(now);
      f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
      const before = refusals;
      // Le service peut signaler le refus ou le traiter en interne.
      await f.service.historyAlarm().catch((error: unknown) => {
        expect(error).toMatchObject({ message: "refus historique" });
      });
      expect(refusals).toBeGreaterThan(before);
      expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1);
      expect(
        f.alarms.get(DIAGNOSTIC_HISTORY_ALARM),
        "Aucune autre échéance ne justifie une reprise avant une minute",
      ).toBe(now + 60_000);
    }
    f.storage.session.set.mockImplementation(write);
    f.setNow(NOW + 780_001);
    f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
    await f.service.historyAlarm();
    await f.settle();
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items ?? []).toEqual([]);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents ?? []).toEqual([]);
    expect(f.alarms.has(DIAGNOSTIC_HISTORY_ALARM)).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK JR4 - après un recul de l’heure et vingt minutes, une nouvelle série commence à un", async () => {
    const f = fixture();
    expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
    const failure = { ok: false, commandError: "network_error" } as const;
    const fail = () => f.service.record("refresh_locations", failure);
    fail();
    fail();
    await f.settle();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([{ count: 2, first: NOW }]);
    expect(f.fetcher).not.toHaveBeenCalled();
    f.setNow(NOW - 7_200_000);
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
    });
    const corrected = NOW - 6_000_000;
    try {
      await vi.advanceTimersByTimeAsync(1_200_000);
      f.setNow(corrected);
    } finally {
      vi.useRealTimers();
    }
    fail();
    await f.settle();
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1);
    expect(
      f.fetcher,
      "Deux anciennes erreurs ne peuvent pas compléter la nouvelle série",
    ).not.toHaveBeenCalled();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([
      { count: 1, first: corrected, code: "network_error", operation: "refresh" },
    ]);
    // Deux erreurs supplémentaires doivent toujours déclencher le rapport prévu.
    f.setNow(corrected + 1000);
    fail();
    await f.settle();
    expect(f.fetcher).not.toHaveBeenCalled();
    f.setNow(corrected + 2000);
    fail();
    await f.settle();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(JSON.parse(requestBody(f.fetcher.mock.calls[0]![1]))).toMatchObject({
      report_type: "simple",
      error: { code: "network_error", operation: "refresh" },
      occurrences: 3,
    });
  });

  it("JR4 garde l’âge acquis avant restauration avec une petite correction de l’heure", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const f = fixture();
    expect((await f.send({ type: "diagnostics_set_auto", enabled: true })).ok).toBe(true);
    const failed = (service: DiagnosticService) =>
      service.record("refresh_locations", { ok: false, commandError: "network_error" });
    failed(f.service);
    failed(f.service);
    await f.settle();
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([{ count: 2, first: NOW }]);

    vi.advanceTimersByTime(540_000);
    f.setNow(NOW + 540_000);
    const restarted = f.restart();
    await restarted.initialize();
    await f.settle(restarted);
    expect(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents).toMatchObject([{ count: 2, first: NOW }]);

    // Onze minutes se sont écoulées, mais l’horloge système a reculé de 90 secondes.
    vi.advanceTimersByTime(120_000);
    f.setNow(NOW + 570_000);
    failed(restarted);
    await f.settle(restarted);
    expect
      .soft(f.session[DIAGNOSTIC_DRAFTS_KEY]?.incidents)
      .toMatchObject([{ count: 1, first: NOW + 570_000 }]);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("OK JR5 - une nouvelle entrée donne une seule publication et conserve la bonne échéance", async () => {
    const f = fixture();
    let durable: readonly ConnectionEvent[] = [];
    const journal = new ConnectionJournal({
      storage: {
        read: async () => undefined,
        write: async (events) => {
          durable = structuredClone(events);
        },
      },
      now: f.dependencies.now,
      onChanged: () => service.connectionHistoryChanged(),
    });
    const service = new DiagnosticService({ ...f.dependencies, connectionHistory: journal });
    await service.initialize();
    await f.settle(service);
    f.changes.length = 0;
    journal.record({ event: "state", status: "disconnected" });
    await f.settle(service);
    expect(durable).toMatchObject([{ event: "state", status: "disconnected" }]);
    expect(
      f.changes.map((s) => s.connectionHistoryCount),
      "La confirmation de sauvegarde ne change pas le compteur affiché",
    ).toEqual([1]);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 600_001);
    f.setNow(NOW + 5000);
    journal.record({ event: "state", status: "connecting" });
    await f.settle(service);
    expect(durable).toHaveLength(2);
    expect(f.changes.map((s) => s.connectionHistoryCount)).toEqual([1, 2]);
    expect(f.changes[1]!.revision).toBeGreaterThan(f.changes[0]!.revision);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(NOW + 600_001);
  });
});

describe("a deletion of the technical history which storage first refused", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["the planned retry", "alarm"],
    ["another command", "command"],
  ] as const)("OK E4 The deletion warning is lifted once %s has emptied storage", async (_, by) => {
    const f = fixture();
    let stored: unknown;
    const journal = new ConnectionJournal({
      storage: {
        read: async () => stored,
        write: async (events) => {
          stored = structuredClone(events);
        },
      },
      now: f.dependencies.now,
    });
    const service = new DiagnosticService({ ...f.dependencies, connectionHistory: journal });
    await service.initialize();
    service.capture("connect")({ ok: false, commandError: "network_error" });
    await vi.waitFor(() => expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1));

    const write = f.storage.session.set.getMockImplementation()!;
    f.storage.session.set.mockImplementation(async (value) => {
      if (DIAGNOSTIC_HISTORY_KEY in value) throw new Error("storage");
      return write(value);
    });
    expect(await sendTo(service, { type: "diagnostics_clear_history" })).toMatchObject({
      ok: false,
      error: "storage_unavailable",
      state: { historyClearPending: true },
    });
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toHaveLength(1);

    // The warning stays for as long as the history is still stored.
    f.setNow(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)!);
    f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
    await service.historyAlarm().catch(() => undefined);
    expect(service.state().historyClearPending).toBe(true);

    f.storage.session.set.mockImplementation(write);
    f.changes.length = 0;
    if (by === "command")
      expect(await sendTo(service, { type: "diagnostics_clear_history" })).toMatchObject({
        ok: true,
      });
    else {
      f.setNow(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)!);
      f.alarms.delete(DIAGNOSTIC_HISTORY_ALARM);
      await service.historyAlarm();
    }
    expect(f.session[DIAGNOSTIC_HISTORY_KEY]?.items).toEqual([]);
    expect(service.state().historyClearPending ?? false).toBe(false);
    // The open pages are told, without having to ask.
    expect(f.changes.at(-1)?.historyClearPending ?? false).toBe(false);
    expect(f.changes.length).toBeGreaterThan(0);
  });
});

describe("a browser which never answers a diagnostic operation", () => {
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  type AlarmMock = ReturnType<typeof vi.fn<(name: string) => Promise<unknown>>>;
  const never = () => new Promise<never>(() => undefined);
  const nativeAlarms = () =>
    (browser as unknown as { alarms: Record<"create" | "get" | "clear", AlarmMock> }).alarms;
  /** What a page receives before it gives the worker up. */
  async function answered<T>(reply: Promise<T>): Promise<T | "unanswered"> {
    let value: T | "unanswered" = "unanswered";
    void reply.then((result) => {
      value = result;
    });
    await vi.advanceTimersByTimeAsync(15_000);
    return value;
  }

  it.each(["create", "get"] as const)(
    "OK ECH4 Reports are still prepared while alarms.%s never answers",
    async (method) => {
      const f = fixture();
      nativeAlarms()[method].mockImplementation(never);
      expect(await answered(f.send({ type: "diagnostics_run" }))).toMatchObject({ ok: true });
      expect(nativeAlarms()[method]).toHaveBeenCalled();
      expect(f.service.state().preparing).toBe(false);
      expect(await answered(f.send({ type: "diagnostics_run" }))).toMatchObject({ ok: true });
      expect(f.service.state().reports).toHaveLength(2);
    },
  );

  it("OK ECH4 The diagnostics page still gets its state while alarms.clear never answers", async () => {
    const f = fixture();
    nativeAlarms().clear.mockImplementation(never);
    expect(await answered(f.send({ type: "diagnostics_state" }))).toMatchObject({ ok: true });
    expect(nativeAlarms().clear).toHaveBeenCalled();
  });

  it("OK ECH4 A report stays available for export while its storage never answers", async () => {
    const f = fixture();
    await answered(f.service.initialize());
    f.storage.session.set.mockImplementation(never);
    const answer = await answered(f.send({ type: "diagnostics_run" }));
    expect(answer).toMatchObject({ ok: true, state: { reports: [{ temporary: true }] } });
    expect(f.service.state().preparing).toBe(false);
  });

  it("OK ECH4 Incidents are still recorded after a data consent read which never answered", async () => {
    const f = fixture();
    expect(await answered(f.send({ type: "diagnostics_set_auto", enabled: true }))).toMatchObject({
      ok: true,
    });
    f.dependencies.canSendDiagnostics.mockImplementationOnce(never);
    f.service.record("connect", { ok: false, commandError: "unknown_error" });
    await vi.advanceTimersByTimeAsync(15_000);
    f.service.record("logout", { ok: false, commandError: "unknown_error" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.service.state().historyCount).toBe(2);
    expect(f.service.state().reports).toHaveLength(1);
  });

  it("OK ECH4 An alarm answer which comes too late never delays the purge of the history", async () => {
    const f = fixture();
    await answered(f.service.initialize());
    // The first removal is only carried out a minute later.
    const { clear } = nativeAlarms();
    const remove = clear.getMockImplementation()!;
    const stalled = deferred<undefined>();
    f.service.record("connect", { ok: false, commandError: "unknown_error" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBeDefined();
    clear.mockImplementationOnce(async (name: string) => {
      await stalled.promise;
      return remove(name);
    });
    expect(await answered(f.send({ type: "diagnostics_clear_history" }))).toMatchObject({
      ok: true,
    });
    expect(clear).toHaveBeenCalled();
    f.service.record("connect", { ok: false, commandError: "unknown_error" });
    await vi.advanceTimersByTimeAsync(0);
    const purge = f.alarms.get(DIAGNOSTIC_HISTORY_ALARM);
    expect(purge).toBeDefined();
    stalled.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.alarms.get(DIAGNOSTIC_HISTORY_ALARM)).toBe(purge);
  });
});
