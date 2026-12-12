// SPDX-License-Identifier: MPL-2.0

import { extensionApi, configureTrustedStorage } from "@platform/bridge";
import type { CommandResult } from "../shared/messages";
import type { Language } from "../shared/language";
import {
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
} from "../shared/diagnostics-ui";
import { isDiagnosticRequest } from "../shared/diagnostics-ui";
import {
  DiagnosticDelivery,
  DiagnosticDeliveryError,
  type DiagnosticAccount,
  type DiagnosticFetch,
} from "./delivery";
import { DiagnosticHistory } from "./history";
import { withReadDeadline } from "../shared/read-deadline";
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
export const DIAGNOSTIC_DELIVERY_KEY = "fuzevpnDiagnosticDelivery";
const TTL = 86_400_000;
const HISTORY_CONFIRMATION_MS = 5_000;
// Drafts are retained for their owner across sign-out. Bound both each owner's
// share and the whole session, without discarding another owner's drafts.
const DRAFTS_PER_OWNER = 20;
const DRAFT_BYTES_PER_OWNER = 1_048_576;
const MAX_DRAFTS = 4 * DRAFTS_PER_OWNER;
const MAX_DRAFT_BYTES = 4 * DRAFT_BYTES_PER_OWNER;
/** Lifetime of a repeated-error counter, measured from its first occurrence. */
const INCIDENT_WINDOW_MS = 600_000;
/** Commands a page repeats on a timer: their success is no event of the technical history. */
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
  code: string;
  operation: string;
  count: number;
  first: number;
  reported: boolean;
  /** History window the incident was counted in; a history reset invalidates it. */
  history: string;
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
  // Only the first successful read can overflow. The pending batch and the
  // restored one were each admitted under the same owner and session quotas.
  private readonly memoryOnly = new WeakSet<Draft>();
  private readonly deleting = new Set<Draft>();
  private readonly draftSizes = new WeakMap<Draft, number>();
  private incidents: Incident[] = [];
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
  private draftRevision = 0;
  private persistedDraftRevision = 0;
  /**
   * The purge alarm as this worker last left it: the time it was set and verified for,
   * null once removed, undefined while that is not known.
   */
  private housekeepingAlarm: number | null | undefined;
  /** Bumped when the alarm fires: what was known of it before no longer holds. */
  private housekeepingFirings = 0;
  /** The state last sent to open pages, without its revision. */
  private sentState: string | null = null;

  constructor(private readonly dependencies: ServiceDependencies) {
    this.history = new DiagnosticHistory({
      read: async (): Promise<unknown> =>
        (await extensionApi.storage.session.get(DIAGNOSTIC_HISTORY_KEY))[DIAGNOSTIC_HISTORY_KEY],
      write: async (value) => extensionApi.storage.session.set({ [DIAGNOSTIC_HISTORY_KEY]: value }),
      now: () => dependencies.now(),
    });
    this.delivery = new DiagnosticDelivery({
      read: async (): Promise<unknown> =>
        (await extensionApi.storage.local.get(DIAGNOSTIC_DELIVERY_KEY))[DIAGNOSTIC_DELIVERY_KEY],
      write: async (value) => extensionApi.storage.local.set({ [DIAGNOSTIC_DELIVERY_KEY]: value }),
      getAccount: () => dependencies.getAccount(),
      ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
      canSendDiagnostics: () => dependencies.canSendDiagnostics?.() ?? canSendDiagnostics(),
      now: () => dependencies.now(),
      onChanged: () => this.changed(),
      schedule: async (when) => {
        if (when === null) {
          await extensionApi.alarms.clear(DIAGNOSTIC_ALARM);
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
    await configureTrustedStorage();
    // Firefox does not expose setAccessLevel. Session storage is trusted-only;
    // the manifest and package audit prohibit content scripts and injection.
    if (this.ownerEstablished && this.owner !== this.currentOwner()) this.syncAccount();
    this.owner = this.currentOwner();
    this.ownerEstablished = true;
    let historyEpoch = this.epoch;
    try {
      await this.history.initialize(this.owner);
      if (!this.draftsLoaded) {
        const stored: unknown = (await extensionApi.storage.session.get(DIAGNOSTIC_DRAFTS_KEY))[
          DIAGNOSTIC_DRAFTS_KEY
        ];
        // Local exports may have been prepared while the store was inaccessible.
        // Restore existing drafts first so a partial view can never evict another owner.
        const localDrafts = this.drafts;
        this.drafts = [];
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
          if (Array.isArray(data.drafts))
            for (const value of data.drafts.slice(-MAX_DRAFTS)) {
              try {
                if (!value || typeof value !== "object") continue;
                const item = value as Draft;
                if (
                  item.owner !== null &&
                  (typeof item.owner !== "string" || item.owner.length > 256)
                )
                  continue;
                const report = parseDiagnosticReport(item.report);
                const candidate = { owner: item.owner, report };
                if (
                  report.report_type === "full" &&
                  this.isFresh(report) &&
                  !this.drafts.some(
                    (draft) =>
                      draft.owner === item.owner && draft.report.report_id === report.report_id,
                  ) &&
                  this.hasDraftSpace(candidate)
                )
                  this.drafts.push(candidate);
              } catch {
                /* Invalid diagnostic drafts never affect the account. */
              }
            }
          if (Array.isArray(data.incidents))
            for (const value of data.incidents.slice(-100)) {
              if (!value || typeof value !== "object") continue;
              const item = value as Incident;
              if (
                historyEpoch !== this.epoch ||
                item.owner !== this.owner ||
                typeof item.owner !== "string" ||
                typeof item.code !== "string" ||
                typeof item.operation !== "string" ||
                !Number.isSafeInteger(item.count) ||
                item.count < 1 ||
                !Number.isFinite(item.first) ||
                typeof item.reported !== "boolean" ||
                item.history !== this.history.id() ||
                item.first > this.dependencies.now() ||
                item.first < this.dependencies.now() - INCIDENT_WINDOW_MS
              )
                continue;
              const safe = diagnosticError(
                item.code,
                item.operation as DiagnosticError["operation"],
              );
              if (
                safe.code !== item.code ||
                ![
                  "unknown",
                  "startup",
                  "authenticate",
                  "register",
                  "connect",
                  "disconnect",
                  "refresh",
                  "probe",
                  "restore",
                  "renew",
                  "update",
                  "repair",
                ].includes(item.operation)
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
              this.incidents.push({
                owner: item.owner,
                code: safe.code,
                operation: item.operation,
                count: Math.min(item.count, 1_000_000),
                first: item.first,
                reported: item.reported,
                history: item.history,
              });
            }
        }
        for (const draft of localDrafts) {
          if (
            !this.isFresh(draft.report) ||
            this.drafts.some(
              (item) =>
                item.owner === draft.owner && item.report.report_id === draft.report.report_id,
            )
          )
            continue;
          // A report already promised to the user stays available for export
          // until removal or expiry, even if the restored store has no room.
          if (!this.hasDraftSpace(draft)) this.memoryOnly.add(draft);
          this.drafts.push(draft);
        }
        this.draftsLoaded = true;
      }
      // Rewrite the accepted drafts as well: an overdue alarm may have been
      // missed while this worker was suspended, so filtering memory is not enough.
      await this.persist();
      await this.delivery.initialize();
    } finally {
      // This also runs when delivery storage fails: local export must never use the
      // history of an account that changed while initialization was awaiting storage.
      while (historyEpoch !== this.epoch || this.owner !== this.currentOwner()) {
        this.syncAccount();
        historyEpoch = this.epoch;
        this.incidents = [];
        await this.history.clear(this.owner);
      }
      await this.scheduleHousekeeping();
    }
    this.loaded = true;
    // Sent once: the account boundary above has just sent it if anything was to say.
    this.syncAccount();
    this.changed(true);
    void this.delivery.pump().catch(() => undefined);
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
    if (this.loaded) this.changed(true);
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
    this.changed();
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
      preparing: this.preparing,
      historyCount: this.history.snapshot().events.length,
      ...(this.historyClearPending ? { historyClearPending: true } : {}),
      ...(this.dependencies.connectionHistory
        ? { connectionHistoryCount: this.dependencies.connectionHistory.count() }
        : {}),
      reports: [...drafts, ...queued].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
  }

  async handle(request: unknown): Promise<DiagnosticResponse> {
    try {
      if (!isDiagnosticRequest(request)) throw new DiagnosticDeliveryError("invalid_report");
      const generationAtRequest = this.automaticGeneration;
      // A withdrawal only needs the delivery store. Even a stalled session read
      // must not postpone suspension of pending automatic uploads.
      if (request.type !== "diagnostics_set_auto" || request.enabled) {
        await this.initialize().catch(() => {
          if (
            !["diagnostics_state", "diagnostics_run", "diagnostics_report"].includes(request.type)
          )
            throw new DiagnosticDeliveryError("storage_unavailable");
        });
      }
      this.syncAccount();
      let report: DiagnosticReport | undefined;
      let reportId: string | undefined;
      switch (request.type) {
        case "diagnostics_state":
          if (this.dependencies.getAccount() && !this.delivery.isInitialized())
            throw new DiagnosticDeliveryError("storage_unavailable");
          break;
        case "diagnostics_set_auto": {
          const account = this.requireConsentContext(request, !request.enabled);
          if (request.enabled && generationAtRequest !== this.automaticGeneration)
            throw new DiagnosticDeliveryError("invalid_report");
          // An opt-in covers only incidents counted under it: OFF/ON must not
          // revive pending automatic work or repeated-error counts of an older one.
          const generation = ++this.automaticGeneration;
          if (request.enabled) {
            // A restart restores stored counts, and the purge by OFF may have failed
            // to persist: ON is accepted only once a purge has reached storage.
            this.incidents = [];
            const purge = this.persist();
            const revision = this.draftRevision;
            await purge.catch(() => undefined);
            if (this.persistedDraftRevision < revision)
              throw new DiagnosticDeliveryError("storage_unavailable");
          } else if (this.incidents.length) {
            // Opting out never depends on this store; nothing is counted while OFF.
            this.incidents = [];
            void this.persist().catch(() => undefined);
          }
          await this.delivery.setAuto(account.ownerId, request.enabled, () => {
            this.requireConsentContext(request, !request.enabled);
            // An earlier grant may still be waiting for its incident purge or
            // permission lookup when a later withdrawal reaches the queue.
            if (request.enabled && generation !== this.automaticGeneration)
              throw new DiagnosticDeliveryError("invalid_report");
          });
          break;
        }
        case "diagnostics_run":
          reportId = await this.run();
          break;
        case "diagnostics_report":
          report = this.findReport(request.reportId);
          break;
        case "diagnostics_send": {
          const account = this.requireConsentContext(request);
          report = this.findReport(request.reportId);
          const draft = this.drafts.find(
            (item) => item.owner === account.ownerId && item.report.report_id === request.reportId,
          );
          if (draft?.owner !== account.ownerId)
            throw new DiagnosticDeliveryError("session_required");
          await this.delivery.enqueue(report, account.ownerId, () => {
            this.requireConsentContext(request);
            // The request keeps a parsed copy across permission/storage waits.
            // Only the original, still-retained draft can authorize its enqueue.
            if (
              !this.drafts.includes(draft) ||
              this.deleting.has(draft) ||
              !this.isFresh(draft.report)
            )
              throw new DiagnosticDeliveryError("not_found");
          });
          this.drafts = this.drafts.filter((item) => item !== draft);
          // Delivery is already durable. A failed draft cleanup is retried by
          // housekeeping and must not turn the accepted send into a failure.
          await this.persist().catch(() => undefined);
          break;
        }
        case "diagnostics_cancel":
          if (this.owner === null) throw new DiagnosticDeliveryError("not_found");
          await this.delivery.cancel(request.reportId, this.owner);
          break;
        case "diagnostics_delete": {
          const owner = this.owner;
          const draft = this.drafts.find(
            (item) => item.owner === owner && item.report.report_id === request.reportId,
          );
          // Invalidate a concurrent send immediately. Only retire the draft
          // from memory once its deletion is acknowledged by storage.
          if (draft && this.deleting.has(draft)) throw new DiagnosticDeliveryError("unavailable");
          if (draft) this.deleting.add(draft);
          try {
            if (owner !== null) await this.delivery.remove(request.reportId, owner);
            if (draft) await this.persist(draft);
          } catch (error) {
            if (error instanceof DiagnosticDeliveryError) throw error;
            throw new DiagnosticDeliveryError("storage_unavailable");
          } finally {
            if (draft) this.deleting.delete(draft);
            this.changed(true);
          }
          break;
        }
        case "diagnostics_clear_history":
          if (request.workerId !== this.workerId || request.accountEpoch !== this.epoch)
            throw new DiagnosticDeliveryError("invalid_report");
          await this.clearHistory();
          break;
      }
      // The answer carries the state. The other pages are told when it differs from what
      // they were last sent: a request which only reads it changes nothing for them.
      this.changed(true);
      return {
        diagnosticsVersion: 1,
        ok: true,
        state: this.state(),
        ...(report ? { report } : {}),
        ...(reportId ? { reportId } : {}),
      };
    } catch (error) {
      return {
        diagnosticsVersion: 1,
        ok: false,
        state: this.state(),
        error: error instanceof DiagnosticDeliveryError ? error.code : "unavailable",
      };
    }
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
      const writes = await withReadDeadline(HISTORY_CONFIRMATION_MS, (wait) =>
        wait(
          Promise.allSettled([
            this.history.clear(this.owner),
            this.dependencies.connectionHistory?.confirmPersistence(),
          ]),
        ),
      );
      if (writes.some((write) => write.status === "rejected"))
        throw new DiagnosticDeliveryError("storage_unavailable");
      if (this.epoch === epoch) this.historyClearPending = false;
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

  async alarm(): Promise<void> {
    await this.initialize();
    this.syncAccount();
    await this.delivery.pump();
  }

  async historyAlarm(): Promise<void> {
    // The browser removed the alarm when it delivered it.
    this.housekeepingFirings += 1;
    this.housekeepingAlarm = undefined;
    try {
      // Journal retention must still run if another diagnostic store cannot load.
      await this.dependencies.connectionHistory?.pruneExpired();
      await this.initialize();
      this.syncAccount();
      await this.history.pruneExpired();
      this.pruneDrafts();
      this.pruneIncidents();
      await this.persist();
      this.changed();
    } finally {
      await this.scheduleHousekeeping();
    }
  }

  /**
   * Whether a start-up left something other than the previous one did, for the same
   * account. A worker starts at the first request after each pause and finds again what
   * the previous one left: that is no event. What it finds changed is one, whatever
   * started it. The outcome is remembered for the browser session.
   */
  startupNews(outcome: string): Promise<boolean> {
    const answer = this.work
      .catch(() => undefined)
      .then(async () => {
        await this.initialize();
        const owner = this.owner;
        if (this.startup?.owner === owner && this.startup.outcome === outcome) return false;
        this.startup = { owner, outcome: outcome.slice(0, 256) };
        await this.persist().catch(() => undefined);
        return true;
      });
    this.work = answer.then(
      () => undefined,
      () => undefined,
    );
    return answer;
  }

  /** Never awaited by a business operation. No command arguments enter this path. */
  capture(command: string): (result: CommandResult, elapsed?: number) => void {
    const epoch = this.epoch;
    return (result, elapsed = 0) => {
      if (epoch === this.epoch) this.record(command, result, elapsed);
    };
  }

  record(command: string, result: CommandResult, elapsed = 0): void {
    if (command.startsWith("diagnostics_")) return;
    const operation = diagnosticOperation(command);
    const epoch = this.epoch;
    const generation = this.automaticGeneration;
    const routine = ROUTINE_COMMANDS.has(command) && !result.commandError && !result.superseded;
    this.work = this.work
      .catch(() => undefined)
      .then(async () => {
        await this.initialize();
        if (epoch !== this.epoch) return;
        const error = result.commandError ? diagnosticError(result.commandError, operation) : null;
        if (!routine) {
          await this.history
            .record({
              source: "controller",
              stage: error?.stage ?? operationStage(operation),
              event: result.superseded ? "cancelled" : error ? "error" : "end",
              offset_ms: 0,
              ...(error ? { code: error.code } : {}),
              duration_ms: Math.min(604_800_000, Math.max(0, Math.round(elapsed))),
            })
            .finally(() => this.scheduleHousekeeping());
          if (epoch !== this.epoch) return;
        }
        if (result.superseded) return;
        if (error) await this.maybeAutomatic(error, generation);
        else {
          // A success ends the count of the failures of its operation, when there is one.
          const counted = this.incidents.filter((incident) => incident.operation !== operation);
          if (counted.length !== this.incidents.length) {
            this.incidents = counted;
            await this.persist();
          } else if (routine) return;
        }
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
    this.changed();
    try {
      const base = reportBase(
        this.uuid(),
        this.dependencies.now(),
        this.dependencies.version(),
        this.dependencies.read().snapshot.status,
        "full",
        await this.environment(),
      );
      const report = await collectDiagnostic(this.dependencies, base, this.history.snapshot());
      if (epoch !== this.epoch || owner !== this.currentOwner())
        throw new DiagnosticDeliveryError("session_required");
      this.pruneDrafts();
      serializeDiagnosticReport(report);
      const draft = { owner, report };
      if (!this.hasDraftSpace(draft)) throw new DiagnosticDeliveryError("queue_full");
      this.drafts.push(draft);
      // A storage failure still leaves a sanitized in-memory report available to export.
      await this.persist().catch(() => undefined);
      return report.report_id;
    } finally {
      this.preparing = false;
      this.changed();
    }
  }

  private async maybeAutomatic(error: DiagnosticError, generation: number): Promise<void> {
    const epoch = this.epoch;
    const account = this.dependencies.getAccount();
    if (!account || !this.delivery.allowsAutomatic(account.ownerId)) return;
    const assertContext = () => {
      if (
        epoch !== this.epoch ||
        generation !== this.automaticGeneration ||
        this.currentOwner() !== account.ownerId ||
        this.dependencies.getAccount()?.ownerId !== account.ownerId ||
        !this.delivery.allowsAutomatic(account.ownerId)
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
    const now = this.dependencies.now();
    this.incidents = this.incidents.filter(
      (item) => item.owner === account.ownerId && item.first >= now - INCIDENT_WINDOW_MS,
    );
    let incident = this.incidents.find(
      (item) => item.code === error.code && item.operation === error.operation,
    );
    if (!incident) {
      incident = {
        owner: account.ownerId,
        code: error.code,
        operation: error.operation,
        first: now,
        count: 0,
        reported: false,
        history: this.history.id(),
      };
      this.incidents.push(incident);
    }
    incident.count = Math.min(1_000_000, incident.count + 1);
    if (incident.reported || (repeated && incident.count < 3)) {
      await this.persist();
      return;
    }
    // A failure which lasts is counted again every ten minutes. While the report of the
    // same failure is still kept, within the day, another one would say nothing more.
    if (this.delivery.reportedAutomatically(account.ownerId, error.code, error.operation)) {
      incident.reported = true;
      await this.persist();
      return;
    }
    const environment = await this.environment();
    assertContext();
    if (!(await this.nativeConsentGranted())) return;
    assertContext();
    const report = parseDiagnosticReport({
      ...reportBase(
        this.uuid(),
        now,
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
    await this.persist();
  }

  private findReport(id: string): DiagnosticReport {
    const draft = this.drafts.find(
      (item) =>
        item.owner === this.owner && !this.deleting.has(item) && item.report.report_id === id,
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
    return created <= this.dependencies.now() && created > this.dependencies.now() - TTL;
  }
  private hasDraftSpace(draft: Draft): boolean {
    const stored = this.drafts.filter((item) => !this.memoryOnly.has(item));
    const own = stored.filter((item) => item.owner === draft.owner);
    // Drafts are immutable. Count each UTF-8 body once during restoration,
    // with two array brackets and one comma for every preceding draft.
    const size = new TextEncoder().encode(JSON.stringify(draft)).length;
    this.draftSizes.set(draft, size);
    const bytes = (items: Draft[]) =>
      items.reduce((total, item) => total + 1 + (this.draftSizes.get(item) ?? Infinity), 2 + size);
    return (
      stored.length < MAX_DRAFTS &&
      own.length < DRAFTS_PER_OWNER &&
      bytes(own) <= DRAFT_BYTES_PER_OWNER &&
      bytes(stored) <= MAX_DRAFT_BYTES
    );
  }
  private pruneDrafts(): void {
    const fresh = this.drafts.filter((item) => this.isFresh(item.report));
    if (fresh.length === this.drafts.length) return;
    this.drafts = fresh;
    void this.persist().catch(() => undefined);
  }
  /**
   * Repeated-error counters keep the same ten-minute duration as the technical
   * history, to the millisecond rather than on its whole-second boundaries.
   */
  private pruneIncidents(): void {
    const now = this.dependencies.now();
    this.incidents = this.incidents.filter(
      (item) => item.first <= now && item.first >= now - INCIDENT_WINDOW_MS,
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
      return await (this.dependencies.canSendDiagnostics?.() ?? canSendDiagnostics());
    } catch {
      return false;
    }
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
        try {
          await extensionApi.storage.session.set({
            [DIAGNOSTIC_DRAFTS_KEY]: {
              drafts: structuredClone(
                this.drafts.filter((item) => item !== remove && !this.memoryOnly.has(item)),
              ),
              incidents: structuredClone(this.incidents),
              ...(this.startup ? { startup: { ...this.startup } } : {}),
            },
          });
          if (remove) this.drafts = this.drafts.filter((item) => item !== remove);
          this.persistedDraftRevision = revision;
        } finally {
          await this.scheduleHousekeeping();
        }
      });
    return this.writes;
  }

  private scheduleHousekeeping(): Promise<void> {
    this.housekeepingUpdates = this.housekeepingUpdates
      .catch(() => undefined)
      .then(async () => {
        const historyExpiry = this.history.nextExpiry();
        const connectionExpiry = this.dependencies.connectionHistory?.nextExpiry();
        const deadlines = this.drafts.map((draft) => Date.parse(draft.report.created_at) + TTL);
        for (const incident of this.incidents)
          deadlines.push(incident.first + INCIDENT_WINDOW_MS + 1);
        if (historyExpiry !== null) deadlines.push(historyExpiry);
        if (connectionExpiry !== null && connectionExpiry !== undefined)
          deadlines.push(connectionExpiry);
        if (this.draftRevision !== this.persistedDraftRevision)
          deadlines.push(this.dependencies.now() + 60_000);
        const firings = this.housekeepingFirings;
        if (!deadlines.length) {
          if (this.housekeepingAlarm === null) return;
          this.housekeepingAlarm = undefined;
          await extensionApi.alarms.clear(DIAGNOSTIC_HISTORY_ALARM);
          if (firings === this.housekeepingFirings) this.housekeepingAlarm = null;
          return;
        }
        const when = Math.max(this.dependencies.now() + 1_000, Math.min(...deadlines));
        // Most changes leave the earliest deadline where it was: the alarm stands.
        if (this.housekeepingAlarm === when) return;
        this.housekeepingAlarm = undefined;
        await extensionApi.alarms.create(DIAGNOSTIC_HISTORY_ALARM, { when });
        if (!(await extensionApi.alarms.get(DIAGNOSTIC_HISTORY_ALARM)))
          throw new Error("diagnostic_history_alarm_unavailable");
        // Known only once verified, and only if it has not fired in the meantime.
        if (firings === this.housekeepingFirings) this.housekeepingAlarm = when;
      });
    return this.housekeepingUpdates;
  }
  /** Sends the state to open pages; `unlessSame` skips one they were already sent. */
  private changed(unlessSame = false): void {
    if (unlessSame && this.loaded) {
      try {
        if (stateSignature(this.state()) === this.sentState) return;
      } catch {
        /* A state which cannot be compared is sent. */
      }
    }
    this.revision += 1;
    if (!this.loaded) return;
    try {
      const state = this.state();
      this.sentState = stateSignature(state);
      this.dependencies.onChanged(state);
    } catch {
      /* UI is optional. */
    }
  }
}
