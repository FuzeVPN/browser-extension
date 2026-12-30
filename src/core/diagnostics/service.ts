// SPDX-License-Identifier: MPL-2.0

import { extensionApi, configureTrustedStorage } from "@platform/bridge";
import type { CommandResult } from "../shared/messages";
import type { Language } from "../shared/language";
import {
  isDiagnosticCode,
  isDiagnosticOperation,
  parseDiagnosticReport,
  serializeDiagnosticReport,
  type DiagnosticReport,
  type DiagnosticEnvironment,
  type DiagnosticError,
} from "../shared/diagnostic-report";
import type {
  DiagnosticResponse,
  DiagnosticUiState,
  DiagnosticReportSummary,
  DiagnosticConsentContext,
  DiagnosticWorkerRequest,
} from "../shared/diagnostics-ui";
import { isDiagnosticRequest } from "../shared/diagnostics-ui";
import {
  DiagnosticDelivery,
  DiagnosticDeliveryError,
  NATIVE_TIMEOUT_MS,
  type DiagnosticAccount,
  type DiagnosticFetch,
} from "./delivery";
import { DiagnosticHistory } from "./history";
import { boundedRead, withReadDeadline } from "../shared/read-deadline";
import { canSendDiagnostics } from "../shared/data-consent";
import {
  collectDiagnostic,
  diagnosticError,
  diagnosticEnvironment,
  diagnosticOperation,
  operationStage,
  reportBase,
  type CollectorDependencies,
} from "./collector";

export const DIAGNOSTIC_ALARM = "fuzevpn-diagnostics-delivery";
export const DIAGNOSTIC_HISTORY_ALARM = "fuzevpn-diagnostics-history";
export const DIAGNOSTIC_HISTORY_KEY = "fuzevpnDiagnosticHistory";
export const DIAGNOSTIC_DRAFTS_KEY = "fuzevpnDiagnosticDrafts";
export const DIAGNOSTIC_RECOVERY_KEY = "fuzevpnDiagnosticDraftRecovery";
export const DIAGNOSTIC_DELIVERY_KEY = "fuzevpnDiagnosticDelivery";
const TTL = 86_400_000;
const MAX_RESTORED_CLOCK_SKEW_MS = 60_000;
const HISTORY_CONFIRMATION_MS = 5_000;
// Preparing a report may take 12 s: it must still be answered within the page's 15 s.
const DRAFT_CONFIRMATION_MS = 2_000;
// Drafts are retained for their owner across sign-out. Bound both each owner's
// share and the whole session, without discarding another owner's drafts.
const DRAFTS_PER_OWNER = 20;
const DRAFT_BYTES_PER_OWNER = 1_048_576;
const MAX_DRAFTS = 4 * DRAFTS_PER_OWNER;
const MAX_DRAFT_BYTES = 4 * DRAFT_BYTES_PER_OWNER;
/** Lifetime of a repeated-error counter, measured from its first occurrence. */
const INCIDENT_WINDOW_MS = 600_000;

/** Reject future dates as well as work that expired while waiting for storage. */
function recentIncident(first: number, now: number, tick?: number): boolean {
  return (
    first <= now &&
    first >= now - INCIDENT_WINDOW_MS &&
    (tick === undefined || Math.floor(performance.now() - tick) <= INCIDENT_WINDOW_MS)
  );
}

/** Wait for the independent stores even when one of them rejects immediately. */
async function confirmWrites(writes: (Promise<void> | undefined)[]): Promise<void> {
  const results = await Promise.allSettled(writes.filter((write) => write !== undefined));
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/**
 * Bound the wait, never the write: each store keeps its own queue of ordered writes, and
 * its dirty revision keeps a retry due even if a write never returns.
 */
function confirmed(write: Promise<void>, timeoutMs = NATIVE_TIMEOUT_MS): Promise<void> {
  return withReadDeadline(timeoutMs, (wait) => wait(write));
}

/**
 * Commands whose success is no event. The popup asks for the network state every few
 * seconds, and a worker starts at the first request after each pause: recorded, their
 * successes would fill the history and each need a purge of its own. Their failures
 * are recorded, and their successes still end the count of earlier failures.
 */
const ROUTINE_COMMANDS: ReadonlySet<string> = new Set(["refresh_network", "initialize"]);

/** What the state tells a page, whatever revision it is sent under. */
function stateSignature(state: DiagnosticUiState): string {
  return JSON.stringify({ ...state, revision: 0 });
}
interface Draft {
  owner: string | null;
  report: DiagnosticReport;
}
interface Incident {
  owner: string;
  code: DiagnosticError["code"];
  operation: DiagnosticError["operation"];
  count: number;
  first: number;
  reported: boolean;
  /** History window the incident was counted in; a history reset invalidates it. */
  history: string;
}

interface ResultTime {
  at: number;
  tick: number;
}

interface ServiceDependencies extends CollectorDependencies {
  /** Await only startup work already started by the worker, never initiate account restoration. */
  whenReady?(): Promise<void>;
  getAccount(): DiagnosticAccount | null;
  language(): Language;
  version(): string;
  onChanged(state: DiagnosticUiState): void;
  uuid?(): string;
  environment?(): Promise<DiagnosticEnvironment>;
  canSendDiagnostics?(): Promise<boolean>;
  /** Sends reports; the worker supplies one which presents the current account token. */
  fetch?: DiagnosticFetch;
  connectionHistory?: {
    initialize(): Promise<void>;
    clear(): void;
    confirmPersistence(): Promise<void>;
    /** Drops what was restored without an owner, and keeps what this worker recorded. */
    establish?(): void;
    count(): number;
    pruneExpired(): Promise<void>;
    nextExpiry(): number | null;
  };
}

/** Keeps diagnostics entirely outside the VPN command/error state machine. */
export class DiagnosticService {
  readonly delivery: DiagnosticDelivery;
  private readonly history: DiagnosticHistory;
  private initialization: Promise<void> | null = null;
  private loaded = false;
  private owner: string | null = null;
  private ownerEstablished = false;
  private drafts: Draft[] = [];
  private draftsLoaded = false;
  private readonly draftStarts = new WeakMap<DiagnosticReport, number>();
  // Restored drafts are already confirmed. New drafts stay temporary until a
  // successful write actually includes them, including after a partial load.
  private readonly unconfirmedDrafts = new WeakSet<Draft>();
  // Only the drafts missing from the primary batch need a session recovery copy.
  private recoveryDrafts: WeakSet<Draft> | undefined;
  // Only the first successful read can overflow. The pending batch and the
  // restored one were each admitted under the same owner and session quotas.
  private readonly memoryOnly = new WeakSet<Draft>();
  private readonly deleting = new Set<Draft>();
  private readonly deletionRevisions = new WeakMap<Draft, symbol>();
  private readonly draftSizes = new WeakMap<Draft, number>();
  private incidents: Incident[] = [];
  /** Elapsed time in this worker complements the dates kept in session storage. */
  private readonly incidentTicks = new WeakMap<Incident, number>();
  /** What the last start-up left, for the account it was restored for. */
  private startup: { owner: string | null; outcome: string } | null = null;
  private preparing = false;
  private epoch = 0;
  // Clearing history invalidates work that may include it. A withdrawal never
  // includes history, so only a new account boundary invalidates that decision.
  private ownerSinceEpoch = 0;
  private historyClearPending = false;
  /** Bumped by every automatic consent decision; older automatic work is void. */
  private automaticGeneration = 0;
  private revision = 0;
  private readonly workerId = crypto.randomUUID();
  private writes: Promise<void> = Promise.resolve();
  private work: Promise<void> = Promise.resolve();
  private housekeepingUpdates: Promise<void> = Promise.resolve();
  private housekeepingRetry: ReturnType<typeof setTimeout> | undefined;
  private draftRevision = 0;
  private persistedDraftRevision = 0;
  // Keep only identifiers. Until a full session write commits, the delivery
  // record may be the only evidence that a stored draft was already sent.
  private readonly pendingDraftRemovals: { owner: string; id: string }[] = [];
  /**
   * The purge alarm as this worker last left it: the time it was set and verified for,
   * null once removed, undefined while that is not known.
   */
  private housekeepingAlarm: number | null | undefined;
  /** The time last asked of the browser, whether or not it has answered. */
  private housekeepingTarget: number | null = null;
  /** Bumped when the alarm fires: what was known of it before no longer holds. */
  private housekeepingFirings = 0;
  /** The state last sent to open pages, without its revision. */
  private sentState: string | null = null;

  constructor(private readonly dependencies: ServiceDependencies) {
    this.history = new DiagnosticHistory({
      read: async (): Promise<unknown> =>
        (await boundedRead(extensionApi.storage.session.get(DIAGNOSTIC_HISTORY_KEY)))[
          DIAGNOSTIC_HISTORY_KEY
        ],
      write: async (value) => extensionApi.storage.session.set({ [DIAGNOSTIC_HISTORY_KEY]: value }),
      now: () => dependencies.now(),
    });
    this.delivery = new DiagnosticDelivery({
      read: async (): Promise<unknown> =>
        (await extensionApi.storage.local.get(DIAGNOSTIC_DELIVERY_KEY))[DIAGNOSTIC_DELIVERY_KEY],
      write: async (value) => extensionApi.storage.local.set({ [DIAGNOSTIC_DELIVERY_KEY]: value }),
      beforeDiscard: (owner, id) => this.confirmDraftRemoval(owner, id),
      getAccount: () => dependencies.getAccount(),
      ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
      canSendDiagnostics: () => dependencies.canSendDiagnostics?.() ?? canSendDiagnostics(),
      now: () => dependencies.now(),
      onChanged: () => this.changed(),
      schedule: async (when, preserveEarlier) => {
        if (when === null) {
          await extensionApi.alarms.clear(DIAGNOSTIC_ALARM);
          return;
        }
        if (preserveEarlier) {
          const current = await extensionApi.alarms.get(DIAGNOSTIC_ALARM);
          if (
            current &&
            current.scheduledTime > dependencies.now() &&
            current.scheduledTime <= when
          )
            return;
        }
        await extensionApi.alarms.create(DIAGNOSTIC_ALARM, {
          when: Math.max(dependencies.now() + 1_000, when),
        });
        if (!(await extensionApi.alarms.get(DIAGNOSTIC_ALARM)))
          throw new Error("diagnostic_alarm_unavailable");
      },
    });
  }

  async initialize(): Promise<void> {
    if (this.loaded) return;
    this.initialization ??= this.load().catch((error: unknown) => {
      this.initialization = null;
      throw error;
    });
    await this.initialization;
  }

  private async load(): Promise<void> {
    await this.dependencies.whenReady?.();
    await this.dependencies.connectionHistory?.initialize();
    // Without an answer nothing is read or written, as after a refusal.
    await confirmed(configureTrustedStorage());
    // Firefox does not expose setAccessLevel. Session storage is trusted-only;
    // the manifest and package audit prohibit content scripts and injection.
    if (this.ownerEstablished && this.owner !== this.currentOwner()) this.syncAccount();
    this.owner = this.currentOwner();
    this.ownerEstablished = true;
    // The local preference and its withdrawal do not depend on session reads.
    // Even when local storage fails, complete session restoration for exports.
    const deliveryReady = confirmed(this.delivery.initialize(), HISTORY_CONFIRMATION_MS).then(
      () => true,
      () => false,
    );
    let historyEpoch = this.epoch;
    try {
      await confirmed(this.history.initialize(this.owner));
      const ready = await deliveryReady;
      const alreadySent = ({ owner, report }: Draft) => {
        if (!ready || owner === null) return false;
        const queued = this.delivery.getReport(report.report_id, owner);
        return !!queued && serializeDiagnosticReport(queued) === serializeDiagnosticReport(report);
      };
      if (!this.draftsLoaded) {
        const [primary, backup] = await boundedRead(
          Promise.all([
            extensionApi.storage.session.get(DIAGNOSTIC_DRAFTS_KEY),
            extensionApi.storage.session.get(DIAGNOSTIC_RECOVERY_KEY),
          ]),
        );
        const stored = primary[DIAGNOSTIC_DRAFTS_KEY];
        const recovery = backup[DIAGNOSTIC_RECOVERY_KEY];
        this.restoreSession(stored, recovery, historyEpoch, alreadySent);
        // A failed post-send cleanup may leave a full primary store and a
        // replacement in recovery. Never commit a partial merge before we
        // can identify the already delivered report occupying its slot.
        this.draftsLoaded = ready || recovery == null;
      }
      // An accepted send and the removal of its draft use different stores.
      // Finish interrupted removals before quota checks or receipt eviction.
      if (ready) {
        this.drafts = this.drafts.filter((draft) => !alreadySent(draft));
      }
      // Rewrite the accepted drafts, including any overdue purge, even if the
      // local delivery store is unavailable.
      await confirmed(this.persist());
      if (!ready) throw new DiagnosticDeliveryError("storage_unavailable");
    } finally {
      await deliveryReady;
      // This also runs when delivery storage fails: local export must never use the
      // history of an account that changed while initialization was awaiting storage.
      while (historyEpoch !== this.epoch || this.owner !== this.currentOwner()) {
        this.syncAccount();
        historyEpoch = this.epoch;
        this.incidents = [];
        await confirmed(this.history.clear(this.owner));
      }
      await this.scheduleHousekeeping();
    }
    this.loaded = true;
    // Sent once: the account boundary above has just sent it if anything was to say.
    this.syncAccount();
    this.changed(true);
    void this.delivery.pump().catch(() => undefined);
  }

  private restoreSession(
    stored: unknown,
    recovery: unknown,
    historyEpoch: number,
    alreadySent: (draft: Draft) => boolean,
  ): void {
    // Restore existing drafts first so a partial view can never evict another owner.
    const localDrafts = this.drafts;
    this.drafts = [];
    this.recoveryDrafts = recovery == null ? undefined : new WeakSet<Draft>();
    const restore = (items: unknown, recovered = false) => {
      if (!Array.isArray(items)) return;
      for (const value of items.slice(-MAX_DRAFTS)) {
        const draft = this.readStoredDraft(value, alreadySent);
        if (!draft) continue;
        this.drafts.push(draft);
        if (recovered) this.recoveryDrafts?.add(draft);
      }
    };
    if (stored && typeof stored === "object") {
      const data = stored as { drafts?: unknown; incidents?: unknown; startup?: unknown };
      if (data.startup && typeof data.startup === "object") {
        const { owner, outcome } = data.startup as { owner?: unknown; outcome?: unknown };
        if (
          (owner === null || (typeof owner === "string" && owner.length <= 256)) &&
          typeof outcome === "string" &&
          outcome.length <= 256
        )
          this.startup = { owner, outcome };
      }
      restore(data.drafts);
      this.restoreIncidents(data.incidents, historyEpoch);
    }
    restore(recovery, true);

    // Reports promised during an outage remain available for export, even
    // when the restored store has no room to persist them yet.
    for (const draft of localDrafts) {
      if (!this.isFresh(draft.report) || this.findDraft(draft.owner, draft.report.report_id))
        continue;
      if (!this.hasDraftSpace(draft)) this.memoryOnly.add(draft);
      this.drafts.push(draft);
    }
  }

  private readStoredDraft(value: unknown, alreadySent: (draft: Draft) => boolean): Draft | null {
    if (!value || typeof value !== "object") return null;
    try {
      const { owner, report: raw } = value as { owner?: unknown; report?: unknown };
      if (owner !== null && (typeof owner !== "string" || owner.length > 256)) return null;
      const report = parseDiagnosticReport(raw);
      const candidate = { owner, report };
      if (report.report_type !== "full" || !this.isFresh(report) || alreadySent(candidate))
        return null;
      if (this.findDraft(owner, report.report_id) || !this.hasDraftSpace(candidate)) return null;
      return candidate;
    } catch {
      // A damaged draft never prevents recovery of the rest of the batch.
      return null;
    }
  }

  private restoreIncidents(items: unknown, historyEpoch: number): void {
    const restoredAt = this.dependencies.now();
    const restoredTick = performance.now();
    if (!Array.isArray(items) || historyEpoch !== this.epoch) return;
    for (const value of items.slice(-100)) {
      if (!value || typeof value !== "object") continue;
      const item = value as Partial<Incident>;
      if (
        item.owner !== this.owner ||
        typeof item.owner !== "string" ||
        !isDiagnosticCode(item.code) ||
        !isDiagnosticOperation(item.operation) ||
        typeof item.count !== "number" ||
        !Number.isSafeInteger(item.count) ||
        item.count < 1 ||
        typeof item.first !== "number" ||
        !Number.isFinite(item.first) ||
        typeof item.reported !== "boolean" ||
        item.history !== this.history.id() ||
        !recentIncident(item.first, restoredAt)
      )
        continue;
      if (
        this.incidents.some(
          (incident) =>
            incident.owner === item.owner &&
            incident.code === item.code &&
            incident.operation === item.operation,
        )
      )
        continue;
      const restored: Incident = {
        owner: item.owner,
        code: item.code,
        operation: item.operation,
        count: Math.min(item.count, 1_000_000),
        first: item.first,
        reported: item.reported,
        history: item.history,
      };
      // Keep the age already accrued before this worker restored the counter.
      this.incidentTicks.set(restored, restoredTick - (restoredAt - item.first));
      this.incidents.push(restored);
    }
  }

  private findDraft(owner: string | null, id: string): Draft | undefined {
    return this.drafts.find((item) => item.owner === owner && item.report.report_id === id);
  }

  /**
   * The first boundary of a worker: the account it has just restored. Unlike a change
   * of account, it keeps what this worker itself recorded before that account was known.
   */
  establishAccount(): void {
    this.syncAccount(true, true);
  }

  /** Called synchronously at account boundaries, before any network/storage await. */
  syncAccount(force = false, establishing = false): void {
    const owner = this.currentOwner();
    if (force || owner !== this.owner) {
      this.owner = owner;
      this.ownerEstablished = true;
      this.epoch += 1;
      this.ownerSinceEpoch = this.epoch;
      this.historyClearPending = false;
      this.incidents = [];
      const history = this.dependencies.connectionHistory;
      if (establishing && history?.establish) history.establish();
      else history?.clear();
      if (this.loaded) {
        void this.history
          .clear(owner)
          .finally(() => this.scheduleHousekeeping())
          .catch(() => undefined);
        void this.persist().catch(() => undefined);
      } else this.history.reset(owner);
    }
    this.delivery.syncAccount();
    // Called at every state publication: pages are told only what they do not know.
    if (this.loaded || this.delivery.isInitialized()) this.changed(true);
  }

  permissionsRemoved(): void {
    this.delivery.permissionsRemoved();
  }

  permissionsChanged(): void {
    this.delivery.permissionsChanged();
  }

  connectionHistoryChanged(): void {
    if (!this.loaded) return;
    void this.scheduleHousekeeping().catch(() => undefined);
    this.changed(true);
  }

  state(): DiagnosticUiState {
    this.pruneDrafts();
    const account = this.dependencies.getAccount();
    const queued = this.owner === null ? [] : this.delivery.list(this.owner);
    const queuedIds = new Set(queued.map((report) => report.id));
    const drafts: DiagnosticReportSummary[] = this.drafts
      .filter(
        (item) =>
          item.owner === this.owner &&
          !this.deleting.has(item) &&
          !queuedIds.has(item.report.report_id),
      )
      .map((item) => ({
        id: item.report.report_id,
        type: "full",
        createdAt: item.report.created_at,
        status: "ready",
        ...(this.unconfirmedDrafts.has(item) ? { temporary: true as const } : {}),
        attempts: 0,
        nextAttemptAt: null,
        canSend: this.loaded && account !== null && item.owner === account.ownerId,
      }));
    return {
      version: 1,
      workerId: this.workerId,
      revision: this.revision,
      accountEpoch: this.epoch,
      ownerEpoch: this.ownerSinceEpoch,
      language: this.dependencies.language(),
      signedIn: account !== null,
      autoReporting: account !== null && this.delivery.getAuto(account.ownerId),
      ...(account && !this.delivery.isInitialized() ? { autoReportingUnavailable: true } : {}),
      ...(!this.draftsLoaded ? { draftsUnavailable: true } : {}),
      preparing: this.preparing,
      historyCount: this.history.count(),
      ...(this.historyClearPending ? { historyClearPending: true } : {}),
      ...(this.dependencies.connectionHistory
        ? { connectionHistoryCount: this.dependencies.connectionHistory.count() }
        : {}),
      reports: [...drafts, ...queued].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
  }

  async handle(request: unknown): Promise<DiagnosticResponse> {
    try {
      const { action, generationAtRequest, loading } = this.beginRequest(request);
      if (loading) await loading;
      this.syncAccount();
      let report: DiagnosticReport | undefined;
      let reportId: string | undefined;
      switch (action.type) {
        case "diagnostics_state":
          this.requireStateAvailable();
          break;
        case "diagnostics_set_auto": {
          const change = this.beginAutomaticChange(action, generationAtRequest);
          if (change.purge) {
            await confirmed(change.purge.write, HISTORY_CONFIRMATION_MS).catch(() => undefined);
            if (this.persistedDraftRevision < change.purge.revision)
              throw new DiagnosticDeliveryError("storage_unavailable");
          }
          await this.delivery.setAuto(change.ownerId, action.enabled, change.assertCurrent);
          break;
        }
        case "diagnostics_run":
          reportId = await this.startCollection(action);
          break;
        case "diagnostics_report":
          report = this.readForExport(action.reportId);
          break;
        case "diagnostics_send": {
          const send = this.prepareManualSend(action);
          report = send.report;
          await this.delivery.enqueue(report, send.ownerId, send.assertCurrent);
          this.pendingDraftRemovals.push({ owner: send.ownerId, id: action.reportId });
          this.drafts = this.drafts.filter((item) => item !== send.draft);
          // Delivery is already durable. A failed draft cleanup is retried by
          // housekeeping and must not turn the accepted send into a failure.
          await confirmed(this.persist()).catch(() => undefined);
          break;
        }
        case "diagnostics_cancel":
          if (this.owner === null) throw new DiagnosticDeliveryError("not_found");
          await this.delivery.cancel(action.reportId, this.owner);
          break;
        case "diagnostics_delete": {
          const owner = this.owner;
          const draft = this.beginDeletion(owner, action.reportId);
          try {
            if (owner !== null) await this.delivery.remove(action.reportId, owner, !!draft);
            if (draft && this.drafts.includes(draft))
              await confirmed(this.persist(draft), HISTORY_CONFIRMATION_MS);
          } catch (error) {
            if (error instanceof DiagnosticDeliveryError) throw error;
            throw new DiagnosticDeliveryError("storage_unavailable");
          } finally {
            this.endDeletion(draft);
          }
          break;
        }
        case "diagnostics_clear_history":
          this.requireCurrentView(action);
          await this.clearHistory();
          break;
      }
      return this.successfulResponse(report, reportId);
    } catch (error) {
      return this.failedResponse(error);
    }
  }

  private beginRequest(action: unknown) {
    if (!isDiagnosticRequest(action)) throw new DiagnosticDeliveryError("invalid_report");
    const generationAtRequest = this.automaticGeneration;
    // A withdrawal only needs the delivery store. Even a stalled session read
    // must not postpone suspension of pending automatic uploads.
    let loading: Promise<void> | undefined;
    if (action.type !== "diagnostics_set_auto" || action.enabled) {
      loading = this.initialize().catch(() => {
        if (!["diagnostics_state", "diagnostics_run", "diagnostics_report"].includes(action.type))
          throw new DiagnosticDeliveryError("storage_unavailable");
      });
    }
    return { action, generationAtRequest, loading };
  }

  private requireStateAvailable(): void {
    if (this.dependencies.getAccount() && !this.delivery.isInitialized())
      throw new DiagnosticDeliveryError("storage_unavailable");
  }

  /** Collection and history clearing can both originate from a signed-out view. */
  private requireCurrentView(context: DiagnosticConsentContext): void {
    if (context.workerId !== this.workerId || context.accountEpoch !== this.epoch)
      throw new DiagnosticDeliveryError("invalid_report");
  }

  private startCollection(context: DiagnosticConsentContext): Promise<string> {
    // A full store is known without a probe, even on a worker restart.
    this.pruneDrafts();
    if (!this.hasDraftSpace()) throw new DiagnosticDeliveryError("draft_limit");
    this.requireCurrentView(context);
    return this.run();
  }

  private failedResponse(error: unknown): DiagnosticResponse {
    return {
      diagnosticsVersion: 1,
      ok: false,
      state: this.state(),
      error: error instanceof DiagnosticDeliveryError ? error.code : "unavailable",
    };
  }

  private successfulResponse(report?: DiagnosticReport, reportId?: string): DiagnosticResponse {
    // The answer carries the state. Other pages need an update only if it changed.
    this.changed(true);
    return {
      diagnosticsVersion: 1,
      ok: true,
      state: this.state(),
      ...(report ? { report } : {}),
      ...(reportId ? { reportId } : {}),
    };
  }

  private beginAutomaticChange(
    request: Extract<DiagnosticWorkerRequest, { type: "diagnostics_set_auto" }>,
    generationAtRequest: number,
  ) {
    const account = this.requireConsentContext(request, !request.enabled);
    if (request.enabled && generationAtRequest !== this.automaticGeneration)
      throw new DiagnosticDeliveryError("invalid_report");
    // OFF/ON must not revive automatic work or repeated-error counts of an older opt-in.
    const generation = ++this.automaticGeneration;
    const assertCurrent = () => {
      this.requireConsentContext(request, !request.enabled);
      // A withdrawal can arrive while a grant awaits its purge or permission lookup.
      if (request.enabled && generation !== this.automaticGeneration)
        throw new DiagnosticDeliveryError("invalid_report");
    };
    let purge: { write: Promise<void>; revision: number } | undefined;
    if (request.enabled) {
      // The previous OFF may have failed to persist. Require a durable purge before ON.
      this.incidents = [];
      const write = this.persist();
      purge = { write, revision: this.draftRevision };
    } else if (this.incidents.length) {
      // Opting out never waits for session storage.
      this.incidents = [];
      void this.persist().catch(() => undefined);
    }
    return { ownerId: account.ownerId, assertCurrent, purge };
  }

  private readForExport(id: string): DiagnosticReport {
    const report = this.findReport(id);
    // A manual read is an opportunity to save again before the worker sleeps.
    if (
      this.drafts.some(
        (item) =>
          item.owner === this.owner &&
          item.report.report_id === id &&
          this.unconfirmedDrafts.has(item),
      )
    )
      void this.persist().catch(() => undefined);
    return report;
  }

  private prepareManualSend(
    request: Extract<DiagnosticWorkerRequest, { type: "diagnostics_send" }>,
  ) {
    const account = this.requireConsentContext(request);
    const report = this.findReport(request.reportId);
    const draft = this.findDraft(account.ownerId, request.reportId);
    if (!draft) throw new DiagnosticDeliveryError("session_required");
    const deletionRevision = this.deletionRevisions.get(draft);
    const assertCurrent = () => {
      this.requireConsentContext(request);
      // Only the original, still-retained draft can authorize enqueue after a wait.
      if (
        !this.drafts.includes(draft) ||
        this.deleting.has(draft) ||
        this.deletionRevisions.get(draft) !== deletionRevision ||
        !this.isFresh(draft.report)
      )
        throw new DiagnosticDeliveryError("not_found");
    };
    return { ownerId: account.ownerId, draft, report, assertCurrent };
  }

  private beginDeletion(owner: string | null, id: string): Draft | undefined {
    const draft = this.findDraft(owner, id);
    if (!draft) return undefined;
    if (this.deleting.has(draft)) throw new DiagnosticDeliveryError("unavailable");
    // Invalidate a concurrent send immediately. Even a failed deletion must
    // prevent a send started before this point from resuming on the same draft.
    this.deleting.add(draft);
    this.deletionRevisions.set(draft, Symbol());
    return draft;
  }

  private endDeletion(draft: Draft | undefined): void {
    if (draft) this.deleting.delete(draft);
    this.changed(true);
  }

  private async clearHistory(): Promise<void> {
    // Invalidate completions that started before the user's deletion.
    const epoch = ++this.epoch;
    this.incidents = [];
    this.dependencies.connectionHistory?.clear();
    // If this write fails, a durable history reset still voids stored incidents.
    void this.persist().catch(() => undefined);
    try {
      // Only bound the wait for confirmation. Keep the writes serialized even if
      // a storage operation finishes late, so it cannot overwrite a later purge.
      const writes = confirmWrites([
        this.history.clear(this.owner),
        this.dependencies.connectionHistory?.confirmPersistence(),
      ]).then(() => this.historyCleared(epoch));
      await confirmed(writes, HISTORY_CONFIRMATION_MS);
    } catch {
      if (this.epoch === epoch) {
        this.historyClearPending = true;
        this.changed(true);
      }
      throw new DiagnosticDeliveryError("storage_unavailable");
    } finally {
      void this.scheduleHousekeeping().catch(() => undefined);
    }
  }

  /** The clear which bears this epoch reached storage, possibly after its command failed. */
  private historyCleared(epoch: number): void {
    if (epoch !== this.epoch || !this.historyClearPending) return;
    this.historyClearPending = false;
    this.changed(true);
  }

  async alarm(): Promise<void> {
    await this.initialize();
    this.syncAccount();
    await this.delivery.pump();
  }

  async historyAlarm(): Promise<void> {
    // The browser removed the alarm when it delivered it.
    this.housekeepingFirings += 1;
    this.housekeepingAlarm = undefined;
    const epoch = this.epoch;
    try {
      const writes = confirmWrites([
        this.dependencies.connectionHistory?.pruneExpired(),
        this.pruneDiagnosticHistory(),
      ]).then(async () => {
        if (!this.historyClearPending) return;
        // Unlike the purge above, this one tells whether the journal reached storage.
        await this.dependencies.connectionHistory?.confirmPersistence();
        this.historyCleared(epoch);
      });
      await confirmed(writes, HISTORY_CONFIRMATION_MS);
    } finally {
      await this.scheduleHousekeeping();
    }
  }

  private async pruneDiagnosticHistory(): Promise<void> {
    await this.initialize();
    this.syncAccount();
    const history = this.history.pruneExpired();
    this.pruneIncidents();
    this.pruneDrafts();
    const drafts = this.persist();
    this.changed(true);
    await confirmWrites([history, drafts]);
  }

  /**
   * Whether a start-up left something other than the previous one did, for the same
   * account. A worker starts at the first request after each pause and finds again what
   * the previous one left: that is no event. What it finds changed is one, whatever
   * started it. The outcome is remembered for the browser session.
   */
  startupNews(outcome: string): Promise<boolean> {
    const epoch = this.epoch;
    const answer = this.work
      .catch(() => undefined)
      .then(async () => {
        await this.initialize();
        if (epoch !== this.epoch) return false;
        const owner = this.owner;
        if (this.startup?.owner === owner && this.startup.outcome === outcome) return false;
        this.startup = { owner, outcome: outcome.slice(0, 256) };
        await confirmed(this.persist()).catch(() => undefined);
        return epoch === this.epoch;
      });
    this.work = answer.then(
      () => undefined,
      () => undefined,
    );
    return answer;
  }

  /** Never awaited by a business operation. No command arguments enter this path. */
  capture(
    command: string,
    received?: ResultTime,
  ): (result: CommandResult, elapsed?: number) => void {
    const epoch = this.epoch;
    return (result, elapsed = 0) => {
      if (epoch === this.epoch) this.record(command, result, elapsed, received);
    };
  }

  record(command: string, result: CommandResult, elapsed = 0, received?: ResultTime): void {
    // Keep an expected preference refusal out of the technical error vocabulary.
    if (command.startsWith("diagnostics_") || result.commandError === "location_favorites_limit")
      return;
    const at = received?.at ?? this.dependencies.now();
    const tick = received?.tick ?? performance.now();
    const operation = diagnosticOperation(command);
    const epoch = this.epoch;
    const generation = this.automaticGeneration;
    const routine = ROUTINE_COMMANDS.has(command) && !result.commandError && !result.superseded;
    this.work = this.work
      .catch(() => undefined)
      .then(async () => {
        await this.initialize();
        if (epoch !== this.epoch || !recentIncident(at, this.dependencies.now(), tick)) return;
        const error = result.commandError ? diagnosticError(result.commandError, operation) : null;
        // A successful operation ends its series even if recording the event fails.
        let reset: Promise<void> | undefined;
        if (!error && !result.superseded) {
          const counted = this.incidents.filter((incident) => incident.operation !== operation);
          if (counted.length !== this.incidents.length) {
            this.incidents = counted;
            reset = this.persist();
          } else if (routine) return;
        }
        let recorded: Promise<void> | undefined;
        if (!routine) {
          recorded = this.history
            .record(
              {
                source: "controller",
                stage: error?.stage ?? operationStage(operation),
                event: result.superseded ? "cancelled" : error ? "error" : "end",
                offset_ms: 0,
                ...(error ? { code: error.code } : {}),
                duration_ms: Math.min(604_800_000, Math.max(0, Math.round(elapsed))),
              },
              at,
            )
            .finally(() => this.scheduleHousekeeping());
        }
        await confirmed(confirmWrites([recorded, reset]));
        if (epoch !== this.epoch || result.superseded) return;
        if (error) await this.maybeAutomatic(error, generation, at, tick);
        this.changed();
      })
      .catch(() => undefined);
  }

  observeRecovery(): void {
    const snapshot = this.dependencies.read().snapshot;
    if (
      snapshot.status === "connected" &&
      snapshot.protected &&
      snapshot.error === null &&
      this.incidents.length
    ) {
      this.incidents = [];
      void this.persist().catch(() => undefined);
    }
  }

  private async run(): Promise<string> {
    if (this.preparing) throw new DiagnosticDeliveryError("unavailable");
    this.preparing = true;
    const epoch = this.epoch;
    const owner = this.owner;
    const assertCurrent = () => {
      if (epoch !== this.epoch || owner !== this.currentOwner())
        throw new DiagnosticDeliveryError("session_required");
    };
    this.changed();
    try {
      const environment = await this.environment();
      assertCurrent();
      const started = performance.now();
      const base = reportBase(
        this.uuid(),
        this.dependencies.now(),
        this.dependencies.version(),
        this.dependencies.read().snapshot.status,
        "full",
        environment,
      );
      const report = await collectDiagnostic(this.dependencies, base, this.history.snapshot());
      assertCurrent();
      this.pruneDrafts();
      serializeDiagnosticReport(report);
      this.draftStarts.set(report, started);
      if (!this.isFresh(report)) throw new DiagnosticDeliveryError("expired");
      const draft = { owner, report };
      if (!this.hasDraftSpace(draft)) throw new DiagnosticDeliveryError("draft_limit");
      this.unconfirmedDrafts.add(draft);
      this.drafts.push(draft);
      // A storage failure still leaves a sanitized in-memory report available to export.
      await confirmed(this.persist(), DRAFT_CONFIRMATION_MS).catch(() => undefined);
      assertCurrent();
      if (!this.isFresh(report) || !this.drafts.includes(draft))
        throw new DiagnosticDeliveryError("not_found");
      return report.report_id;
    } finally {
      this.preparing = false;
      this.changed();
    }
  }

  private async maybeAutomatic(
    error: DiagnosticError,
    generation: number,
    at: number,
    tick: number,
  ): Promise<void> {
    const epoch = this.epoch;
    const account = this.dependencies.getAccount();
    if (!account || !this.delivery.allowsAutomatic(account.ownerId)) return;
    const assertContext = () => {
      if (
        epoch !== this.epoch ||
        generation !== this.automaticGeneration ||
        this.currentOwner() !== account.ownerId ||
        this.dependencies.getAccount()?.ownerId !== account.ownerId ||
        !this.delivery.allowsAutomatic(account.ownerId) ||
        !recentIncident(at, this.dependencies.now(), tick)
      )
        throw new DiagnosticDeliveryError("invalid_report");
    };
    if (!(await this.nativeConsentGranted())) return;
    assertContext();
    const terminal = [
      "storage_unavailable",
      "traffic_guard_failed",
      "webrtc_control_unavailable",
      "invalid_response",
      "proxy_creation_uncertain",
      "proxy_authentication_failed",
      "proxy_certificate_invalid",
      "unknown_error",
    ].includes(error.code);
    const repeated = ["network_error", "request_timeout", "proxy_unavailable"].includes(error.code);
    if (!terminal && !repeated) return;
    this.pruneIncidents();
    let incident = this.incidents.find(
      (item) =>
        item.owner === account.ownerId &&
        item.code === error.code &&
        item.operation === error.operation,
    );
    if (!incident) {
      incident = {
        owner: account.ownerId,
        code: error.code,
        operation: error.operation,
        first: at,
        count: 0,
        reported: false,
        history: this.history.id(),
      };
      this.incidentTicks.set(incident, tick);
      this.incidents.push(incident);
    }
    incident.count = Math.min(1_000_000, incident.count + 1);
    if (incident.reported || (repeated && incident.count < 3)) {
      await confirmed(this.persist());
      return;
    }
    // A failure which lasts is counted again every ten minutes. While the report of the
    // same failure is still kept, within the day, another one would say nothing more.
    if (this.delivery.reportedAutomatically(account.ownerId, error.code, error.operation)) {
      incident.reported = true;
      await confirmed(this.persist());
      return;
    }
    const environment = await this.environment();
    assertContext();
    if (!(await this.nativeConsentGranted())) return;
    assertContext();
    const report = parseDiagnosticReport({
      ...reportBase(
        this.uuid(),
        at,
        this.dependencies.version(),
        this.dependencies.read().snapshot.status,
        "simple",
        environment,
      ),
      error,
      occurrences: incident.count,
    });
    await this.delivery.enqueue(report, account.ownerId, assertContext);
    incident.reported = true;
    await confirmed(this.persist());
  }

  private findReport(id: string): DiagnosticReport {
    const draft = this.drafts.find(
      (item) =>
        item.owner === this.owner &&
        !this.deleting.has(item) &&
        item.report.report_id === id &&
        this.isFresh(item.report),
    );
    const report =
      draft?.report ?? (this.owner === null ? null : this.delivery.getReport(id, this.owner));
    if (!report) throw new DiagnosticDeliveryError("not_found");
    return parseDiagnosticReport(report);
  }
  private requireAccount(): DiagnosticAccount {
    const account = this.dependencies.getAccount();
    if (!account) throw new DiagnosticDeliveryError("session_required");
    return account;
  }
  private requireConsentContext(
    context: DiagnosticConsentContext,
    withdrawing = false,
  ): DiagnosticAccount {
    this.syncAccount();
    const account = this.requireAccount();
    if (
      context.workerId !== this.workerId ||
      context.accountEpoch > this.epoch ||
      context.accountEpoch < (withdrawing ? this.ownerSinceEpoch : this.epoch)
    )
      throw new DiagnosticDeliveryError("invalid_report");
    return account;
  }
  private currentOwner(): string | null {
    return (
      this.dependencies.getAccount()?.ownerId ??
      this.dependencies.read().snapshot.profile?.userId ??
      null
    );
  }
  private isFresh(report: DiagnosticReport): boolean {
    const created = Date.parse(report.created_at);
    const age = this.dependencies.now() - created;
    if (!Number.isFinite(age) || age >= TTL) return false;
    let started = this.draftStarts.get(report);
    if (started === undefined) {
      // Only a restored report lacks a monotonic origin. A small correction
      // is possible across workers, but a distant future date is invalid.
      if (age < -MAX_RESTORED_CLOCK_SKEW_MS) return false;
      started = performance.now() - Math.max(0, age);
      this.draftStarts.set(report, started);
    }
    return performance.now() - started < TTL;
  }
  private draftExpiry(report: DiagnosticReport): number {
    const created = Date.parse(report.created_at);
    const started = this.draftStarts.get(report);
    if (started === undefined) return created + TTL;
    // Match the alarm's one-second granularity without moving the deadline
    // for subsecond differences between wall time and the monotonic timer.
    const elapsed = Math.floor((performance.now() - started) / 1_000) * 1_000;
    return Math.min(created, this.dependencies.now() - elapsed) + TTL;
  }
  private hasDraftSpace(
    draft?: Draft,
    stored = this.drafts.filter((item) => !this.memoryOnly.has(item)),
  ): boolean {
    const owner = draft ? draft.owner : this.owner;
    const own = stored.filter((item) => item.owner === owner);
    if (stored.length >= MAX_DRAFTS || own.length >= DRAFTS_PER_OWNER) return false;
    if (!draft) return true;
    // Drafts are immutable. Count each UTF-8 body once during restoration,
    // with two array brackets and one comma for every preceding draft.
    const size = new TextEncoder().encode(JSON.stringify(draft)).length;
    this.draftSizes.set(draft, size);
    const bytes = (items: Draft[]) =>
      items.reduce((total, item) => total + 1 + (this.draftSizes.get(item) ?? Infinity), 2 + size);
    return bytes(own) <= DRAFT_BYTES_PER_OWNER && bytes(stored) <= MAX_DRAFT_BYTES;
  }
  private pruneDrafts(): void {
    const fresh = this.drafts.filter((item) => this.isFresh(item.report));
    if (fresh.length === this.drafts.length) {
      // Re-arm an absolute browser alarm after a backwards clock correction.
      const alarm = this.housekeepingAlarm;
      if (alarm && fresh.some(({ report }) => this.draftExpiry(report) <= alarm - 1_000))
        void this.scheduleHousekeeping().catch(() => undefined);
      return;
    }
    this.drafts = fresh;
    void this.persist().catch(() => undefined);
  }
  /**
   * Repeated-error counters keep the same ten-minute duration as the technical
   * history, to the millisecond rather than on its whole-second boundaries.
   */
  private pruneIncidents(): void {
    const now = this.dependencies.now();
    this.incidents = this.incidents.filter((item) =>
      recentIncident(item.first, now, this.incidentTicks.get(item)),
    );
  }
  private uuid(): string {
    return this.dependencies.uuid?.() ?? crypto.randomUUID();
  }
  private environment(): Promise<DiagnosticEnvironment> {
    return this.dependencies.environment?.() ?? diagnosticEnvironment();
  }
  private async nativeConsentGranted(): Promise<boolean> {
    try {
      return await withReadDeadline(NATIVE_TIMEOUT_MS, (wait) =>
        wait(this.dependencies.canSendDiagnostics?.() ?? canSendDiagnostics()),
      );
    } catch {
      return false;
    }
  }

  private async confirmDraftRemoval(owner: string, id: string): Promise<void> {
    // A concurrent delete can also reach the delivery queue while the
    // original sender is still returning from enqueue().
    const draft = this.findDraft(owner, id);
    const pending = () =>
      this.pendingDraftRemovals.some((item) => item.owner === owner && item.id === id);
    if (!draft && !pending()) return;
    // Bound the wait inside the delivery queue. A late write can finish
    // cleanup but cannot discard a receipt after the caller saw a failure.
    await confirmed(this.persist(draft), HISTORY_CONFIRMATION_MS).catch(() => undefined);
    if ((draft && this.drafts.includes(draft)) || pending())
      throw new DiagnosticDeliveryError("storage_unavailable");
  }

  private confirmDrafts(drafts: Draft[]): void {
    let confirmed = false;
    for (const draft of drafts) {
      this.memoryOnly.delete(draft);
      if (this.unconfirmedDrafts.delete(draft)) confirmed = true;
    }
    if (confirmed && !this.preparing) this.changed(true);
  }

  private persist(remove?: Draft): Promise<void> {
    this.draftRevision++;
    // Unknown contents are never equivalent to an empty store. Housekeeping
    // retries initialization while a report remains exportable in memory.
    if (!this.draftsLoaded) return this.scheduleHousekeeping();
    this.writes = this.writes
      .catch(() => undefined)
      .then(async () => {
        const revision = this.draftRevision;
        const removals = this.pendingDraftRemovals.length;
        try {
          const drafts = this.drafts.filter(
            (item) => item !== remove && !this.memoryOnly.has(item),
          );
          // Use space freed by a deletion in the same commit. A rejected
          // write leaves both the deleted item and the overflow flags intact.
          for (const draft of this.drafts)
            if (draft !== remove && this.memoryOnly.has(draft) && this.hasDraftSpace(draft, drafts))
              drafts.push(draft);
          try {
            await extensionApi.storage.session.set({
              [DIAGNOSTIC_DRAFTS_KEY]: {
                drafts: structuredClone(drafts),
                incidents: structuredClone(this.incidents),
                ...(this.startup ? { startup: { ...this.startup } } : {}),
              },
              // Clear the recovery copy in the same write, including on deletion.
              ...(this.recoveryDrafts ? { [DIAGNOSTIC_RECOVERY_KEY]: null } : {}),
            });
          } catch (error) {
            // A smaller, independent write can succeed after a rejected batch.
            // A recovery copy cannot commit a deletion, an incident or a history reset.
            if (!remove && drafts.some((draft) => this.unconfirmedDrafts.has(draft))) {
              const pending = drafts.filter(
                (draft) => this.unconfirmedDrafts.has(draft) || this.recoveryDrafts?.has(draft),
              );
              await extensionApi.storage.session.set({
                [DIAGNOSTIC_RECOVERY_KEY]: structuredClone(pending),
              });
              this.recoveryDrafts = new WeakSet(pending);
              this.confirmDrafts(pending);
            }
            // Keep housekeeping scheduled until the complete batch is persisted.
            throw error;
          }
          this.recoveryDrafts = undefined;
          // A send that completed during this write still needs its own cleanup.
          this.pendingDraftRemovals.splice(0, removals);
          if (remove) this.drafts = this.drafts.filter((item) => item !== remove);
          this.persistedDraftRevision = revision;
          // A retry can complete while a page is idle. Publish the confirmation
          // here unless run() is about to publish the completed collection.
          this.confirmDrafts(drafts);
          // The command which asked for this removal may have stopped waiting for it.
          if (remove) this.changed(true);
        } finally {
          // Scheduling has its own retry. Only the storage write determines
          // whether deletion was committed.
          const schedule = this.scheduleHousekeeping();
          if (remove) void schedule.catch(() => undefined);
          else await schedule;
        }
      });
    return this.writes;
  }

  private scheduleHousekeeping(retry = true): Promise<void> {
    this.housekeepingUpdates = this.housekeepingUpdates
      .catch(() => undefined)
      .then(async () => {
        if (this.housekeepingRetry !== undefined) {
          clearTimeout(this.housekeepingRetry);
          this.housekeepingRetry = undefined;
        }
        const historyExpiry = this.history.nextExpiry();
        const connectionExpiry = this.dependencies.connectionHistory?.nextExpiry();
        const now = this.dependencies.now();
        const deadlines = this.drafts.map(({ report }) => this.draftExpiry(report));
        for (const incident of this.incidents)
          deadlines.push(incident.first + INCIDENT_WINDOW_MS + 1);
        if (historyExpiry !== null) deadlines.push(historyExpiry);
        if (connectionExpiry !== null && connectionExpiry !== undefined)
          deadlines.push(connectionExpiry);
        if (!this.draftsLoaded || this.draftRevision !== this.persistedDraftRevision)
          // Repeated reads during an outage cannot push an existing retry back.
          deadlines.push(Math.min(this.housekeepingAlarm ?? Infinity, now + 60_000));
        const when = deadlines.length
          ? Math.max(this.dependencies.now() + 1_000, Math.min(...deadlines))
          : null;
        // Most changes leave the earliest deadline where it was: the alarm stands.
        if (this.housekeepingAlarm === when) return;
        await confirmed(this.setHousekeepingAlarm(when));
      })
      .catch((error: unknown) => {
        // A transient refusal must not require another command to restore the
        // alarm. Retry once with current deadlines, without a permanent timer.
        if (retry)
          this.housekeepingRetry = setTimeout(() => {
            this.housekeepingRetry = undefined;
            void this.scheduleHousekeeping(false).catch(() => undefined);
          }, 1_000);
        throw error;
      });
    return this.housekeepingUpdates;
  }

  private async setHousekeepingAlarm(when: number | null): Promise<void> {
    const firings = this.housekeepingFirings;
    this.housekeepingAlarm = undefined;
    this.housekeepingTarget = when;
    if (when === null) await extensionApi.alarms.clear(DIAGNOSTIC_HISTORY_ALARM);
    else {
      await extensionApi.alarms.create(DIAGNOSTIC_HISTORY_ALARM, { when });
      if (!(await extensionApi.alarms.get(DIAGNOSTIC_HISTORY_ALARM)))
        throw new Error("diagnostic_history_alarm_unavailable");
    }
    const target = this.housekeepingTarget;
    if (target === when) {
      // Known only once verified, and only if it has not fired in the meantime.
      if (firings === this.housekeepingFirings) this.housekeepingAlarm = when;
    } else if (target !== null && (when === null || when > target)) {
      // Answered after its deadline, it may have replaced an earlier alarm set since.
      this.housekeepingAlarm = undefined;
      void this.scheduleHousekeeping().catch(() => undefined);
    }
  }

  /** Sends the state to open pages; `unlessSame` skips one they were already sent. */
  private changed(unlessSame = false): void {
    // A known preference can already be withdrawn while the session is
    // unavailable. Never publish a partial view under a different owner.
    const available =
      this.loaded ||
      (this.ownerEstablished &&
        this.delivery.isInitialized() &&
        this.owner === this.currentOwner());
    if (unlessSame && available) {
      try {
        if (stateSignature(this.state()) === this.sentState) return;
      } catch {
        /* A state which cannot be compared is sent. */
      }
    }
    this.revision += 1;
    if (!available) return;
    try {
      const state = this.state();
      this.sentState = stateSignature(state);
      this.dependencies.onChanged(state);
    } catch {
      /* UI is optional. */
    }
  }
}
