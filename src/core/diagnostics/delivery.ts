// SPDX-License-Identifier: MPL-2.0

import {
  isDiagnosticId,
  parseDiagnosticReport,
  serializeDiagnosticReport,
  type DiagnosticReport,
} from "../shared/diagnostic-report";
import type {
  DiagnosticDeliveryStatus,
  DiagnosticReceipt,
  DiagnosticReportSummary,
  DiagnosticUiError,
} from "../shared/diagnostics-ui";
import { canSendDiagnostics } from "../shared/data-consent";
import { withReadDeadline } from "../shared/read-deadline";

export const DIAGNOSTIC_DELIVERY_STORAGE_KEY = "fuzevpnDiagnosticDelivery";
const ENDPOINT = "https://api.fuzevpn.com/v1/diagnostics";
const HOUR = 60 * 60_000;
const TTL = 24 * HOUR;
const MAX_REPORTS = 20;
const MAX_STORAGE_BYTES = 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
export const NATIVE_TIMEOUT_MS = 3_000;
const SCHEDULE_RETRY_MS = 60_000;
const DELAYS = [0, 60_000, 5 * 60_000, 30 * 60_000, 2 * HOUR];
/** How many refused tokens an account remembers, the latest last. */
const MAX_REJECTED = 4;
/** The statuses of a report which nothing more will be done with. */
const OVER: ReadonlySet<string> = new Set(["received", "failed", "cancelled", "expired"]);

export interface DiagnosticAccount {
  ownerId: string;
  token: string;
  expiresAt: number;
  generation: number;
}

// A credential refresh may delay or replay an upload. The transport must know
// the same absolute deadline as the delivery queue and track actual dispatch.
export type DiagnosticFetch = (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  expiresAt?: number,
  upload?: { dispatched: boolean },
) => Promise<Response>;

interface DeliveryOptions {
  read(): Promise<unknown>;
  write(value: unknown): Promise<void>;
  /** Retire any session copy before losing a manual report's durable record. */
  beforeDiscard?(ownerId: string, id: string): Promise<void>;
  getAccount(): DiagnosticAccount | null;
  now(): number;
  random?(): number;
  fetch?: DiagnosticFetch;
  onChanged(): void;
  schedule(when: number | null, preserveEarlier?: boolean): Promise<void>;
  canSendDiagnostics?(): Promise<boolean>;
}

interface AccountSettings {
  ownerId: string;
  automatic: boolean;
  sessionRequired: boolean;
  /**
   * Digests of the tokens the server refused, the latest last. A worker which starts
   * knows from them whether the token it finds is one of those, or another one which
   * is worth an attempt. Absent from a state stored before they were kept.
   */
  rejected?: string[];
  attempts: number[];
  automaticReports: number[];
}

interface Entry {
  ownerId: string;
  id: string;
  readonly body: string;
  queuedAt: number;
  expiresAt: number;
  status: DiagnosticDeliveryStatus;
  attempts: number;
  nextAttemptAt: number | null;
  error?: DiagnosticUiError;
  receipt?: DiagnosticReceipt;
}

interface StoredDelivery {
  version: 1;
  accounts: AccountSettings[];
  reports: Entry[];
}

interface DeliveryDecision extends Pick<
  Entry,
  "queuedAt" | "attempts" | "status" | "nextAttemptAt"
> {
  key: string;
  error: DiagnosticUiError;
}

interface ActiveDelivery {
  key: string;
  automatic: boolean;
  account: DiagnosticAccount;
  abort: AbortController;
  generation: number;
  permissionRevision: number;
  attemptAt: number;
}

type Outcome =
  | { kind: "received"; receipt: DiagnosticReceipt }
  | { kind: "session" }
  | { kind: "stop"; error: DiagnosticUiError }
  | { kind: "retry"; notBefore?: number };

export class DiagnosticDeliveryError extends Error {
  constructor(readonly code: DiagnosticUiError) {
    super(code);
    this.name = "DiagnosticDeliveryError";
  }
}

/** Consent and immutable delivery records are independent of the VPN state machine.
 * The injected account is used only in memory; neither tokens nor raw errors are stored.
 * Of a token the server refused, only a digest is: enough to recognize it later. */
export class DiagnosticDelivery {
  private state: StoredDelivery = { version: 1, accounts: [], reports: [] };
  // Only immutable display fields. Every committed change replaces entries with
  // fresh objects, even if an identifier is later reused for another report.
  private readonly reportLabels = new WeakMap<
    Entry,
    Pick<DiagnosticReportSummary, "type" | "createdAt">
  >();
  private initialization: Promise<void> | null = null;
  private initialized = false;
  private changes: Promise<void> = Promise.resolve();
  /** A write which did not answer in time and may still take effect. */
  private unanswered: Promise<void> | null = null;
  private scheduling: Promise<void> = Promise.resolve();
  private desiredAlarm: { when: number | null; preserveEarlier: boolean } | null = null;
  private scheduleRetry: ReturnType<typeof setTimeout> | undefined;
  private storageRetryAt: number | null = null;
  private pumping: Promise<void> | null = null;
  private wakeRequested = false;
  private account: DiagnosticAccount | null = null;
  private generation = 0;
  private active: ActiveDelivery | null = null;
  // Dispatch is serial. A refused write stops the pump before another attempt
  // can be claimed, so only one retry or terminal decision can be outstanding.
  private pendingDecision: DeliveryDecision | null = null;
  // Undefined until the first check. A cold start may schedule that check
  // before knowing the answer, but only a positive answer permits dispatch.
  private nativeConsentGranted: boolean | undefined;
  private permissionRevision = 0;
  private readonly cancelled = new Set<string>();
  private readonly withdrawals = new Map<string, symbol>();
  private readonly observedAccounts = new Map<string, DiagnosticAccount>();
  private readonly rejectedTokens = new Map<string, Set<string>>();
  /** Tokens already compared with the stored digests and found to be none of them. */
  private readonly comparedTokens = new Set<string>();
  private readonly resumeAccounts = new Set<string>();
  private readonly waitingAccounts = new Set<string>();
  private readonly fetcher: DiagnosticFetch;

  constructor(private readonly options: DeliveryOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  initialize(): Promise<void> {
    if (!this.initialization) {
      const pending = (async () => {
        let stored: unknown;
        try {
          this.requireAnsweredWrite();
          stored = await withReadDeadline(NATIVE_TIMEOUT_MS, (wait) => wait(this.options.read()));
          this.state = decodeStored(stored);
          for (const account of this.state.accounts) {
            if (account.sessionRequired) this.waitingAccounts.add(account.ownerId);
          }
          for (const entry of this.state.reports) {
            if (entry.status === "session_required") this.waitingAccounts.add(entry.ownerId);
          }
        } catch {
          throw new DiagnosticDeliveryError("storage_unavailable");
        }
        // An interrupted request may already have reached the server. Keep its
        // body and attempt count; only an idempotent retry can establish receipt.
        await this.recoverInterrupted();
        this.initialized = true;
        this.storageRetryAt = null;
        this.notify();
        await this.reschedule();
      })();
      this.initialization = pending;
      void pending.catch(() => {
        if (this.initialization === pending) {
          this.initialization = null;
          this.initialized = false;
          if (!this.pumping) void this.reschedule(true).catch(() => undefined);
        }
      });
    }
    return this.initialization;
  }

  syncAccount(): void {
    const next = this.currentAccount();
    if (sameAccount(this.account, next)) return;
    this.account = next;
    this.generation++;
    this.active?.abort.abort();
    if (next) {
      const previous = this.observedAccounts.get(next.ownerId);
      this.observedAccounts.set(next.ownerId, { ...next });
      if (this.rejectedTokens.get(next.ownerId)?.has(next.token)) {
        this.waitingAccounts.add(next.ownerId);
        this.resumeAccounts.delete(next.ownerId);
      } else if (
        previous &&
        (previous.token !== next.token || previous.generation !== next.generation)
      )
        this.resumeAccounts.add(next.ownerId);
    }
    this.notify();
    this.kick();
  }

  /** Invalidate synchronously: a permission event must abort a live upload before any await. */
  permissionsRemoved(): void {
    this.permissionRevision++;
    this.nativeConsentGranted = false;
    this.active?.abort.abort();
    this.notify();
    void this.reschedule().catch(() => undefined);
  }

  permissionsChanged(): void {
    this.permissionRevision++;
    this.nativeConsentGranted = false;
    this.kick();
  }

  getAuto(ownerId: string): boolean {
    // The checkbox shows the persisted choice, including after a failed write.
    return this.state.accounts.some((account) => account.ownerId === ownerId && account.automatic);
  }

  allowsAutomatic(ownerId: string): boolean {
    return !this.withdrawals.has(ownerId) && this.getAuto(ownerId);
  }

  async setAuto(
    ownerId: string,
    enabled: boolean,
    assertContext: () => void = () => undefined,
  ): Promise<void> {
    assertContext();
    // Suspend immediately, before any storage wait. A failed withdrawal remains
    // suspended in this worker, but must never look durable in the interface.
    let withdrawal = this.withdrawals.get(ownerId);
    if (!enabled) {
      withdrawal = Symbol();
      this.withdrawals.set(ownerId, withdrawal);
      if (this.active?.automatic && this.active.account.ownerId === ownerId)
        this.active.abort.abort();
    }
    await this.initialize();
    assertContext();
    this.requireOwner(ownerId);
    if (enabled) await this.requireNativeConsent();
    await this.change(async (next) => {
      assertContext();
      this.requireOwner(ownerId);
      if (enabled) await this.requireNativeConsent();
      assertContext();
      this.requireOwner(ownerId);
      if (enabled && this.withdrawals.has(ownerId) && this.withdrawals.get(ownerId) !== withdrawal)
        throw new DiagnosticDeliveryError("consent_required");
      settings(next, ownerId).automatic = enabled;
      if (!enabled)
        next.reports = next.reports.filter(
          (entry) => !(entry.ownerId === ownerId && isQueued(entry) && isAutomatic(entry)),
        );
    }, assertContext);
    if (this.withdrawals.get(ownerId) === withdrawal) this.withdrawals.delete(ownerId);
    await this.reschedule();
    this.kick();
  }

  async enqueue(
    report: DiagnosticReport,
    ownerId: string,
    assertContext: () => void = () => undefined,
  ): Promise<void> {
    assertContext();
    let body: string;
    try {
      body = serializeDiagnosticReport(report);
    } catch {
      throw new DiagnosticDeliveryError("invalid_report");
    }
    const prepared = parseDiagnosticReport(body);
    await this.initialize();
    assertContext();
    this.requireOwner(ownerId);
    await this.requireNativeConsent();
    await this.change(async (next) => {
      assertContext();
      this.requireOwner(ownerId);
      await this.requireNativeConsent();
      assertContext();
      this.requireOwner(ownerId);
      const existing = next.reports.find(
        (entry) => entry.ownerId === ownerId && entry.id === prepared.report_id,
      );
      if (existing) {
        if (existing.body !== body) throw new DiagnosticDeliveryError("invalid_report");
        return;
      }
      if (this.cancelled.has(key(ownerId, prepared.report_id)))
        throw new DiagnosticDeliveryError("not_found");
      const automatic = prepared.consent.mode === "automatic_opt_in";
      const account = settings(next, ownerId);
      if (automatic && (!account.automatic || this.withdrawals.has(ownerId)))
        throw new DiagnosticDeliveryError("consent_required");
      if (automatic && account.automaticReports.length >= 5)
        throw new DiagnosticDeliveryError("queue_full");
      // Reports which are over are kept a day for their receipt. They do not fill the
      // queue: the oldest of them gives its place to a report which is still to be sent.
      while (next.reports.length >= MAX_REPORTS) {
        const over = next.reports.findIndex((entry) => OVER.has(entry.status));
        if (over < 0) throw new DiagnosticDeliveryError("queue_full");
        await this.discard(next, over);
        // Session cleanup may have waited for a prior write.
        await this.requireNativeConsent();
        assertContext();
        this.requireOwner(ownerId);
        if (this.cancelled.has(key(ownerId, prepared.report_id)))
          throw new DiagnosticDeliveryError("not_found");
        if (automatic && this.withdrawals.has(ownerId))
          throw new DiagnosticDeliveryError("consent_required");
      }
      const now = this.options.now();
      next.reports.push({
        ownerId,
        id: prepared.report_id,
        body,
        queuedAt: now,
        expiresAt: now + TTL,
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      });
      if (automatic) account.automaticReports.push(now);
    }, assertContext);
    // Once committed, enqueue has succeeded. Dispatch does not depend on the alarm API.
    this.kick();
    void this.reschedule().catch(() => undefined);
  }

  /**
   * Whether an automatic report of this failure is still kept for this account: queued,
   * or received within the day. A failure which lasts is then already reported.
   */
  reportedAutomatically(ownerId: string, code: string, operation: string): boolean {
    const now = this.options.now();
    return this.state.reports.some((entry) => {
      if (
        entry.ownerId !== ownerId ||
        entry.expiresAt <= now ||
        entry.status === "cancelled" ||
        entry.status === "failed" ||
        entry.status === "expired" ||
        this.cancelled.has(entryKey(entry))
      )
        return false;
      try {
        const report = parseDiagnosticReport(entry.body);
        return (
          report.report_type === "simple" &&
          report.consent.mode === "automatic_opt_in" &&
          report.error?.code === code &&
          report.error.operation === operation
        );
      } catch {
        return false;
      }
    });
  }

  list(ownerId: string): DiagnosticReportSummary[] {
    return this.state.reports
      .filter((entry) => entry.ownerId === ownerId && entry.expiresAt > this.options.now())
      .map((entry) => {
        let label = this.reportLabels.get(entry);
        if (!label) {
          const report = parseDiagnosticReport(entry.body);
          label = { type: report.report_type, createdAt: report.created_at };
          this.reportLabels.set(entry, label);
        }
        const status = this.cancelled.has(entryKey(entry))
          ? "cancelled"
          : entry.status === "pending" &&
              (this.currentAccount()?.ownerId !== ownerId || this.waitingAccounts.has(ownerId))
            ? "session_required"
            : entry.status;
        return {
          id: entry.id,
          ...label,
          status,
          attempts: entry.attempts,
          nextAttemptAt:
            status === "pending" && this.nativeConsentGranted ? entry.nextAttemptAt : null,
          canSend: false,
          ...(status === "pending" && !this.nativeConsentGranted
            ? { error: "data_collection_required" as const }
            : entry.error
              ? { error: entry.error }
              : {}),
          ...(status === "received" && entry.receipt ? { receipt: { ...entry.receipt } } : {}),
        };
      });
  }

  getReport(id: string, ownerId: string): DiagnosticReport | null {
    const entry = this.state.reports.find(
      (value) =>
        value.id === id && value.ownerId === ownerId && value.expiresAt > this.options.now(),
    );
    return entry ? parseDiagnosticReport(entry.body) : null;
  }

  async cancel(id: string, ownerId: string): Promise<void> {
    const target = key(ownerId, id);
    const held = this.cancelled.has(target);
    this.invalidate(target);
    try {
      await this.initialize();
      await this.change((next) => {
        const entry = next.reports.find((value) => value.id === id && value.ownerId === ownerId);
        if (!entry) throw new DiagnosticDeliveryError("not_found");
        if (entry.status === "received") return;
        entry.status = "cancelled";
        entry.nextAttemptAt = null;
        delete entry.error;
      });
    } catch (error) {
      this.reinstate(target, held, error);
      throw error;
    }
    if (
      this.state.reports.some(
        (entry) => entry.id === id && entry.ownerId === ownerId && entry.status === "received",
      )
    ) {
      this.cancelled.delete(key(ownerId, id));
      this.notify();
    }
    await this.reschedule();
  }

  private async discard(next: StoredDelivery, index: number): Promise<void> {
    const entry = next.reports[index];
    if (!entry) throw new DiagnosticDeliveryError("not_found");
    if (this.options.beforeDiscard && !isAutomatic(entry))
      await this.options.beforeDiscard(entry.ownerId, entry.id);
    next.reports.splice(index, 1);
  }

  async remove(id: string, ownerId: string, deletingDraft = false): Promise<void> {
    const target = key(ownerId, id);
    const held = this.cancelled.has(target);
    this.invalidate(target);
    try {
      await this.initialize();
      await this.change(async (next) => {
        const index = next.reports.findIndex(
          (entry) => entry.id === id && entry.ownerId === ownerId,
        );
        if (index >= 0) await this.discard(next, index);
      });
      // The service guards concurrent sends for a draft until session storage
      // confirms its removal. A failed deletion must allow fresh consent.
      if (deletingDraft) this.cancelled.delete(target);
    } catch (error) {
      this.reinstate(target, held, error);
      throw error;
    }
    await this.reschedule();
  }

  pump(): Promise<void> {
    if (this.pumping) {
      this.wakeRequested = true;
      return this.pumping;
    }
    const pending = (async () => {
      try {
        await this.initialize();
        await this.recoverInterrupted();
        do {
          this.wakeRequested = false;
          this.syncAccount();
          await this.resumeWaiting();
          for (;;) {
            const claimed = await this.claim();
            if (!claimed) break;
            await this.deliver(claimed.entry, claimed.active);
          }
        } while (this.needsAnotherPass());
        // The dispatch pass has drained. Another enqueue can start a fresh
        // pass while this caller is still waiting for its alarm confirmation.
        this.storageRetryAt = null;
        this.pumping = null;
        await this.reschedule();
      } catch (error) {
        // A storage failure must not leave an uncertain persisted attempt stuck
        // until the worker restarts, nor spin an immediately due alarm.
        await this.reschedule(true).catch(() => undefined);
        throw error;
      }
    })();
    this.pumping = pending;
    void pending
      .finally(() => {
        if (this.pumping === pending) {
          this.active?.abort.abort();
          this.active = null;
          this.pumping = null;
        }
      })
      .catch(() => undefined);
    return pending;
  }

  private async recoverInterrupted(): Promise<void> {
    await this.change((next) => {
      for (const entry of next.reports) {
        if (entry.status !== "sending") continue;
        const decision = this.decisionFor(entry);
        if (decision) {
          entry.status = decision.status;
          entry.error = decision.error;
          entry.nextAttemptAt = decision.nextAttemptAt;
          continue;
        }
        if (this.waitingAccounts.has(entry.ownerId)) {
          settings(next, entry.ownerId).sessionRequired = true;
          entry.status = "session_required";
          entry.error = "session_required";
          entry.nextAttemptAt = null;
          continue;
        }
        entry.status = entry.attempts >= DELAYS.length ? "failed" : "pending";
        entry.error = "delivery_failed";
        entry.nextAttemptAt = entry.status === "pending" ? this.retryAt(entry.attempts) : null;
      }
    });
    // A second storage refusal must keep the original absolute deadline.
    this.pendingDecision = null;
  }

  private decisionFor(entry: Entry): DeliveryDecision | null {
    const decision = this.pendingDecision;
    return entry.status === "sending" &&
      decision?.key === entryKey(entry) &&
      decision.queuedAt === entry.queuedAt &&
      decision.attempts === entry.attempts
      ? decision
      : null;
  }

  /**
   * What an earlier worker stored of a refusal, for the account this one finds. The
   * refused token is recognized by its digest and stays refused. Any other token is
   * worth one attempt: the refusal was not its own. So is the current one when the
   * state dates from a version which kept no digest, since nothing says which token
   * was refused; a refusal of that attempt is then stored with its digest.
   */
  private async recallRejection(account: DiagnosticAccount): Promise<void> {
    const owner = account.ownerId;
    if (this.rejectedTokens.get(owner)?.has(account.token)) return;
    const known = this.state.accounts.find((value) => value.ownerId === owner)?.rejected;
    const compared = key(owner, account.token);
    if (known?.length && !this.comparedTokens.has(compared)) {
      const digest = await rejectionDigest(account).catch(() => null);
      if (!sameAccount(account, this.account)) return;
      // Without a digest nothing is known: the account waits, as it did.
      if (digest === null) return;
      if (known.includes(digest)) {
        const rejected = this.rejectedTokens.get(owner) ?? new Set<string>();
        rejected.add(account.token);
        this.rejectedTokens.set(owner, rejected);
        this.waitingAccounts.add(owner);
        this.resumeAccounts.delete(owner);
        return;
      }
      this.comparedTokens.add(compared);
    }
    if (this.waitingAccounts.has(owner)) this.resumeAccounts.add(owner);
  }

  private async resumeWaiting(): Promise<void> {
    const account = this.account;
    const owner = account?.ownerId;
    if (account) await this.recallRejection(account);
    if (owner && this.rejectedTokens.get(owner)?.has(account.token)) {
      await this.change((next) => {
        settings(next, owner).sessionRequired = true;
      });
      return;
    }
    if (!owner || !this.resumeAccounts.delete(owner)) return;
    try {
      await this.change((next) => {
        if (!sameAccount(account, this.currentAccount())) return;
        settings(next, owner).sessionRequired = false;
        for (const entry of next.reports) {
          if (entry.ownerId !== owner || entry.status !== "session_required") continue;
          entry.status = entry.attempts >= DELAYS.length ? "failed" : "pending";
          entry.nextAttemptAt = entry.status === "pending" ? this.options.now() : null;
          delete entry.error;
        }
      });
      if (sameAccount(account, this.currentAccount())) this.waitingAccounts.delete(owner);
    } catch (error) {
      this.resumeAccounts.add(owner);
      throw error;
    }
  }

  private async claim(): Promise<{ entry: Entry; active: ActiveDelivery } | null> {
    let claimed: { entry: Entry; active: ActiveDelivery } | null = null;
    await this.change(async (next) => {
      if (!next.reports.some((entry) => entry.status === "pending")) return;
      if (!(await this.hasNativeConsent())) return;
      const account = this.currentAccount();
      if (
        !account ||
        !sameAccount(account, this.account) ||
        this.rejectedTokens.get(account.ownerId)?.has(account.token) ||
        this.waitingAccounts.has(account.ownerId)
      )
        return;
      const now = this.options.now();
      // Retention can lapse while native consent is awaited: purge, never claim, expired reports.
      next.reports = next.reports.filter((candidate) => candidate.expiresAt > now);
      const entry = next.reports.find(
        (candidate) =>
          candidate.ownerId === account.ownerId &&
          candidate.status === "pending" &&
          (candidate.nextAttemptAt ?? now) <= now &&
          !this.cancelled.has(entryKey(candidate)) &&
          !(isAutomatic(candidate) && !this.allowsAutomatic(account.ownerId)),
      );
      if (!entry) return;
      const limits = settings(next, account.ownerId);
      if (entry.attempts >= DELAYS.length) {
        entry.status = "failed";
        entry.error = "delivery_failed";
        entry.nextAttemptAt = null;
        this.wakeRequested = true;
        return;
      }
      if (limits.attempts.length >= 10) {
        for (const pending of next.reports) {
          if (pending.ownerId === account.ownerId && pending.status === "pending")
            pending.nextAttemptAt = Math.max(
              pending.nextAttemptAt ?? now,
              (limits.attempts[0] ?? now) + HOUR,
            );
        }
        return;
      }
      const active: ActiveDelivery = {
        key: entryKey(entry),
        automatic: isAutomatic(entry),
        account: { ...account },
        abort: new AbortController(),
        generation: this.generation,
        permissionRevision: this.permissionRevision,
        attemptAt: now,
      };
      this.active = active;
      entry.status = "sending";
      entry.attempts++;
      entry.nextAttemptAt = null;
      delete entry.error;
      limits.attempts.push(now);
      claimed = { entry: { ...entry }, active };
    });
    return claimed;
  }

  private async deliver(entry: Entry, active: ActiveDelivery): Promise<void> {
    let outcome: Outcome = { kind: "retry" };
    let attempted = false;
    const upload = { dispatched: false };
    try {
      // Retention is checked after the last await, in the turn that invokes fetch: the
      // claim write or a consent read may outlast the 24-hour window.
      if (
        (await this.hasNativeConsent()) &&
        this.isCurrent(active) &&
        entry.expiresAt > this.options.now()
      ) {
        // A failed credential lookup still needs normal backoff, even if it
        // never dispatches an upload and therefore owes no HTTP quota.
        attempted = true;
        outcome = await sendReport(
          this.fetcher,
          entry,
          active.account.token,
          active.abort.signal,
          () => this.options.now(),
          upload,
        );
      }
    } finally {
      const current = this.isCurrent(active);
      let refused: string | null = null;
      if (outcome.kind === "session" && current) {
        const rejected = this.rejectedTokens.get(entry.ownerId) ?? new Set<string>();
        rejected.add(active.account.token);
        this.rejectedTokens.set(entry.ownerId, rejected);
        this.waitingAccounts.add(entry.ownerId);
        this.resumeAccounts.delete(entry.ownerId);
        refused = await rejectionDigest(active.account).catch(() => null);
      }
      await this.change((next) => {
        const saved = next.reports.find((candidate) => entryKey(candidate) === active.key);
        if (!upload.dispatched) {
          // No request left the extension: the claim must not consume the hourly upload
          // quota, even when its report was cancelled or purged on expiry meanwhile.
          const limits = settings(next, entry.ownerId);
          const reserved = limits.attempts.lastIndexOf(active.attemptAt);
          if (reserved >= 0) limits.attempts.splice(reserved, 1);
        }
        if (saved?.status !== "sending" || this.cancelled.has(active.key)) return;
        if (!attempted) {
          // Nor an HTTP attempt, e.g. after permission loss while persisting the claim.
          saved.attempts = Math.max(0, saved.attempts - 1);
          saved.status = "pending";
          saved.nextAttemptAt = this.options.now();
          return;
        }
        if (!current || !this.isCurrent(active)) {
          saved.status = saved.attempts >= DELAYS.length ? "failed" : "pending";
          saved.nextAttemptAt = saved.status === "pending" ? this.retryAt(saved.attempts) : null;
          return;
        }
        this.applyOutcome(next, saved, entry, outcome, refused);
        if ((outcome.kind === "stop" || outcome.kind === "retry") && saved.error) {
          this.pendingDecision = {
            key: active.key,
            queuedAt: saved.queuedAt,
            attempts: saved.attempts,
            status: saved.status,
            error: saved.error,
            nextAttemptAt: saved.nextAttemptAt,
          };
        }
      });
      this.pendingDecision = null;
      if (this.active === active) this.active = null;
    }
  }

  /** Only the current, uncancelled attempt can commit its outcome. */
  private applyOutcome(
    next: StoredDelivery,
    saved: Entry,
    entry: Readonly<Pick<Entry, "ownerId">>,
    outcome: Outcome,
    refused: string | null,
  ): void {
    if (outcome.kind === "received") {
      saved.status = "received";
      saved.receipt = outcome.receipt;
      saved.nextAttemptAt = null;
      delete saved.error;
    } else if (outcome.kind === "session") {
      const account = settings(next, entry.ownerId);
      account.sessionRequired = true;
      rememberRejection(account, refused);
      saved.status = "session_required";
      saved.nextAttemptAt = null;
      saved.error = "session_required";
    } else if (outcome.kind === "stop" || saved.attempts >= DELAYS.length) {
      saved.status = outcome.kind === "stop" && outcome.error === "expired" ? "expired" : "failed";
      saved.nextAttemptAt = null;
      saved.error = outcome.kind === "stop" ? outcome.error : "delivery_failed";
    } else {
      saved.nextAttemptAt = Math.max(this.retryAt(saved.attempts), outcome.notBefore ?? 0);
      saved.status = saved.nextAttemptAt >= saved.expiresAt ? "expired" : "pending";
      saved.error = saved.status === "expired" ? "expired" : "delivery_failed";
      if (saved.status === "expired") saved.nextAttemptAt = null;
    }
  }

  private retryAt(attempts: number): number {
    const delay = DELAYS[attempts] ?? 2 * HOUR;
    const random = Math.max(0, Math.min(1, this.options.random?.() ?? Math.random()));
    return this.options.now() + delay + Math.floor(delay * 0.2 * random);
  }

  private currentAccount(): DiagnosticAccount | null {
    const account = this.options.getAccount();
    return account &&
      validOwner(account.ownerId) &&
      typeof account.token === "string" &&
      account.token.trim() &&
      Number.isFinite(account.expiresAt) &&
      account.expiresAt > this.options.now() &&
      Number.isSafeInteger(account.generation)
      ? { ...account }
      : null;
  }

  private requireOwner(ownerId: string): void {
    if (!validOwner(ownerId) || this.currentAccount()?.ownerId !== ownerId)
      throw new DiagnosticDeliveryError("session_required");
  }

  private isCurrent(active: ActiveDelivery): boolean {
    return (
      !active.abort.signal.aborted &&
      this.nativeConsentGranted === true &&
      active.permissionRevision === this.permissionRevision &&
      active.generation === this.generation &&
      !this.cancelled.has(active.key) &&
      sameAccount(active.account, this.currentAccount())
    );
  }

  private async hasNativeConsent(): Promise<boolean> {
    const revision = this.permissionRevision;
    let allowed = false;
    try {
      allowed = await withReadDeadline(NATIVE_TIMEOUT_MS, (wait) =>
        wait(this.options.canSendDiagnostics?.() ?? canSendDiagnostics()),
      );
    } catch {
      // Native permission errors never authorize a diagnostic upload.
    }
    if (revision !== this.permissionRevision) return false;
    const changed = allowed !== this.nativeConsentGranted;
    this.nativeConsentGranted = allowed;
    if (!allowed) this.active?.abort.abort();
    if (changed) this.notify();
    return allowed;
  }

  private async requireNativeConsent(): Promise<void> {
    if (!(await this.hasNativeConsent()))
      throw new DiagnosticDeliveryError("data_collection_required");
  }

  private invalidate(value: string): void {
    this.cancelled.add(value);
    if (this.active?.key === value) this.active.abort.abort();
    this.notify();
  }

  /**
   * A cancellation or removal which storage refused exists in this worker's memory
   * only: the next worker would deliver the report. It is not shown as done; the
   * report keeps its stored state and the command can be repeated.
   */
  private reinstate(value: string, held: boolean, error: unknown): void {
    if (held || !(error instanceof DiagnosticDeliveryError) || error.code !== "storage_unavailable")
      return;
    this.cancelled.delete(value);
    this.notify();
    this.kick();
  }

  private change(
    update: (state: StoredDelivery) => void | Promise<void>,
    assertContext?: () => void,
  ): Promise<void> {
    const operation = this.changes.then(async () => {
      this.requireAnsweredWrite();
      const next = structuredClone(this.state);
      const now = this.options.now();
      const recent = (at: number) => at > now - HOUR && at <= now;
      for (const entry of next.reports) {
        // A decision which is still to be stored recognizes its report by this date.
        if (entry.queuedAt <= now || this.decisionFor(entry)) continue;
        // The clock was set back since: the day of retention starts now, and the next
        // attempt keeps its distance.
        if (entry.nextAttemptAt !== null)
          entry.nextAttemptAt = Math.max(now, entry.nextAttemptAt - (entry.queuedAt - now));
        entry.queuedAt = now;
        entry.expiresAt = now + TTL;
      }
      next.reports = next.reports.filter((entry) => entry.expiresAt > now);
      for (const account of next.accounts) {
        account.attempts = account.attempts.filter(recent);
        account.automaticReports = account.automaticReports.filter(recent);
      }
      await update(next);
      // Old versions recorded even owners who never enabled or sent anything.
      // Keep only an explicit preference, a report or a live quota. A refusal alone would
      // keep its owner for good: a later report makes one attempt, which stores it again.
      next.accounts = next.accounts.filter(
        (account) =>
          hasDeliveryState(next, account) ||
          account.attempts.length ||
          account.automaticReports.length,
      );
      // Reserve receipt space so a confirmed upload can always replace pending metadata.
      const receiptReserve = next.reports.filter((entry) => !entry.receipt).length * 512;
      if (byteLength(JSON.stringify(next)) + receiptReserve > MAX_STORAGE_BYTES)
        throw new DiagnosticDeliveryError("queue_full");
      // The guard and durable-write invocation share one turn: a consent action
      // cannot commit after its originating worker/account context was replaced.
      assertContext?.();
      if (JSON.stringify(next) === JSON.stringify(this.state)) return;
      await this.persist(next);
    });
    this.changes = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Bound the wait, never the write. A later one could be replaced by this one, so none is
   * made before it answers; what it stores in the end is then the state of the queue.
   */
  private async persist(next: StoredDelivery): Promise<void> {
    let late = false;
    const write = this.options.write(next).then(() => {
      this.state = next;
      this.notify();
      if (late) this.kick();
    });
    this.unanswered = write;
    const answered = (): void => {
      this.unanswered = null;
    };
    void write.then(answered, answered);
    try {
      await withReadDeadline(NATIVE_TIMEOUT_MS, (wait) => wait(write));
    } catch {
      late = true;
      throw new DiagnosticDeliveryError("storage_unavailable");
    }
  }

  private requireAnsweredWrite(): void {
    if (this.unanswered) throw new DiagnosticDeliveryError("storage_unavailable");
  }

  private nextAlarm(): { when: number | null; preserveEarlier: boolean } {
    const account = this.currentAccount();
    const now = this.options.now();
    const afterFailure = this.storageRetryAt !== null;
    const retryAt = this.storageRetryAt ?? now + SCHEDULE_RETRY_MS;
    // A failed initial read leaves the contents unknown, not empty.
    const unknown = !this.initialized;
    let when: number | null = unknown ? retryAt : null;
    const reportDeadline = (entry: Entry): number => {
      const delivery = this.decisionFor(entry) ?? entry;
      const eligible =
        delivery.status === "pending" &&
        entry.ownerId === account?.ownerId &&
        this.nativeConsentGranted !== false &&
        !this.waitingAccounts.has(entry.ownerId) &&
        !(isAutomatic(entry) && !this.allowsAutomatic(entry.ownerId)) &&
        !this.cancelled.has(entryKey(entry));
      const attempt = eligible ? (delivery.nextAttemptAt ?? now) : entry.expiresAt;
      // Back off only for work already due. Another report can still have
      // a retry or retention deadline sooner than the next purge attempt.
      return afterFailure
        ? Math.min(
            retryAt,
            entry.expiresAt > now ? entry.expiresAt : retryAt,
            attempt > now ? attempt : retryAt,
          )
        : Math.min(entry.expiresAt, attempt);
    };
    for (const entry of this.state.reports) {
      const deadline = reportDeadline(entry);
      when = when === null ? deadline : Math.min(when, deadline);
    }
    // After the last report was deleted, a quota can be the only reason
    // to retain its owner. Wake once when that final quota expires.
    for (const owner of this.state.accounts) {
      if (hasDeliveryState(this.state, owner)) continue;
      const last = Math.max(...owner.attempts, ...owner.automaticReports);
      if (!Number.isFinite(last)) continue;
      const deadline = afterFailure ? retryAt : last + HOUR;
      when = when === null ? deadline : Math.min(when, deadline);
    }
    return { when, preserveEarlier: unknown };
  }

  private reschedule(storageFailed = false): Promise<void> {
    // Keep an outstanding recovery deadline across unrelated cancellations
    // and late alarm confirmations until a successful pass has reconciled it.
    if (storageFailed) this.storageRetryAt = this.options.now() + SCHEDULE_RETRY_MS;
    // Serialize alarm updates and calculate their deadline when executed, so an older
    // failed update cannot replace a newer successful schedule or its fallback.
    this.scheduling = this.scheduling
      .catch(() => undefined)
      .then(async () => {
        const target = this.nextAlarm();
        const { when, preserveEarlier: unknown } = target;
        // A quota-only purge can wait until the next startup if alarms fail.
        // Without any reports, never keep the delivery retry loop running.
        const hasReports = unknown || this.state.reports.length > 0;
        if (!hasReports) this.clearScheduleRetry();
        this.desiredAlarm = target;
        let timedOut = false;
        const reconcile = (confirmed: boolean): void => {
          if (!timedOut) return;
          // A stale native write may have displaced a different alarm. A slow
          // confirmation of the same target must not start another update.
          if (this.desiredAlarm?.when !== when || this.desiredAlarm.preserveEarlier !== unknown)
            void this.reschedule().catch(() => undefined);
          else if (confirmed && this.desiredAlarm === target) this.clearScheduleRetry();
        };
        try {
          const update = unknown ? this.options.schedule(when, true) : this.options.schedule(when);
          void update.then(
            () => reconcile(true),
            () => reconcile(false),
          );
          await withReadDeadline(NATIVE_TIMEOUT_MS, (wait) => wait(update));
          this.clearScheduleRetry();
        } catch {
          timedOut = true;
          // Best effort while this worker lives; initialize() restores durable work
          // after suspension. One timer retries scheduling without bypassing claim's
          // deadlines, account/consent checks, attempt limits or retention.
          if (hasReports && this.scheduleRetry === undefined)
            this.scheduleRetry = setTimeout(() => {
              this.scheduleRetry = undefined;
              this.kick();
            }, SCHEDULE_RETRY_MS);
        }
      });
    return this.scheduling;
  }

  private clearScheduleRetry(): void {
    clearTimeout(this.scheduleRetry);
    this.scheduleRetry = undefined;
  }

  private kick(): void {
    void this.pump().catch(() => this.notify());
  }

  private needsAnotherPass(): boolean {
    return this.wakeRequested;
  }

  private notify(): void {
    try {
      this.options.onChanged();
    } catch {
      /* UI observers never control delivery. */
    }
  }
}

function hasDeliveryState(state: StoredDelivery, account: AccountSettings): boolean {
  return account.automatic || state.reports.some((entry) => entry.ownerId === account.ownerId);
}

function settings(state: StoredDelivery, ownerId: string): AccountSettings {
  let account = state.accounts.find((value) => value.ownerId === ownerId);
  if (!account) {
    account = {
      ownerId,
      automatic: false,
      sessionRequired: false,
      attempts: [],
      automaticReports: [],
    };
    state.accounts.push(account);
  }
  return account;
}

/** The digest under which a refused token is remembered; it tells nothing of the token. */
async function rejectionDigest(account: DiagnosticAccount): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`fuzevpn-diagnostic-refusal:${account.ownerId}:${account.token}`),
    ),
  );
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function rememberRejection(account: AccountSettings, digest: string | null): void {
  if (digest === null) return;
  account.rejected = [
    ...(account.rejected ?? []).filter((value) => value !== digest),
    digest,
  ].slice(-MAX_REJECTED);
}

/** Stored digests which can be relied on; anything else is as if none had been kept. */
function decodeRejected(value: unknown): string[] {
  return Array.isArray(value) &&
    value.length <= MAX_REJECTED &&
    value.every((item) => typeof item === "string" && /^[0-9a-f]{64}$/.test(item))
    ? [...new Set(value as string[])]
    : [];
}

function key(ownerId: string, id: string): string {
  return JSON.stringify([ownerId, id]);
}
function entryKey(entry: Entry): string {
  return key(entry.ownerId, entry.id);
}
function isQueued(entry: Entry): boolean {
  return ["pending", "sending", "session_required"].includes(entry.status);
}
function isAutomatic(entry: Entry): boolean {
  return parseDiagnosticReport(entry.body).consent.mode === "automatic_opt_in";
}
function sameAccount(left: DiagnosticAccount | null, right: DiagnosticAccount | null): boolean {
  return left === null || right === null
    ? left === right
    : left.ownerId === right.ownerId &&
        left.token === right.token &&
        left.generation === right.generation &&
        left.expiresAt === right.expiresAt;
}
function validOwner(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function decodeStored(value: unknown): StoredDelivery {
  if (value === undefined || value === null) return { version: 1, accounts: [], reports: [] };
  if (
    !object(value) ||
    value.version !== 1 ||
    !Array.isArray(value.accounts) ||
    !Array.isArray(value.reports) ||
    value.reports.length > MAX_REPORTS ||
    byteLength(JSON.stringify(value)) > MAX_STORAGE_BYTES
  )
    throw new Error("invalid_delivery_storage");
  const accounts: AccountSettings[] = [];
  for (const item of value.accounts) appendStoredAccount(item, accounts);
  const reports: Entry[] = [];
  for (const item of value.reports) appendStoredReport(item, reports);
  return { version: 1, accounts, reports };
}

function appendStoredAccount(item: unknown, accounts: AccountSettings[]): void {
  if (
    !object(item) ||
    !validOwner(item.ownerId) ||
    typeof item.automatic !== "boolean" ||
    !(item.sessionRequired === undefined || typeof item.sessionRequired === "boolean") ||
    !Array.isArray(item.attempts) ||
    item.attempts.length > 10 ||
    !item.attempts.every(timestamp) ||
    !Array.isArray(item.automaticReports) ||
    item.automaticReports.length > 5 ||
    !item.automaticReports.every(timestamp) ||
    accounts.some((other) => other.ownerId === item.ownerId)
  )
    throw new Error("invalid_delivery_storage");
  const rejected = decodeRejected(item.rejected);
  accounts.push({
    ownerId: item.ownerId,
    automatic: item.automatic,
    sessionRequired: item.sessionRequired === true,
    ...(rejected.length ? { rejected } : {}),
    attempts: [...item.attempts].sort((a, b) => a - b),
    automaticReports: [...item.automaticReports].sort((a, b) => a - b),
  });
}

// The body, receipt and optional error need their own checks after duplicate detection.
type StoredReportFields = Record<string, unknown> &
  Pick<
    Entry,
    "ownerId" | "id" | "body" | "queuedAt" | "expiresAt" | "status" | "attempts" | "nextAttemptAt"
  >;

function hasStoredReportFields(item: unknown): item is StoredReportFields {
  if (
    !object(item) ||
    !validOwner(item.ownerId) ||
    !isDiagnosticId(item.id) ||
    typeof item.body !== "string" ||
    !timestamp(item.queuedAt) ||
    !timestamp(item.expiresAt) ||
    item.expiresAt !== item.queuedAt + TTL ||
    typeof item.status !== "string" ||
    ![
      "pending",
      "sending",
      "session_required",
      "received",
      "failed",
      "cancelled",
      "expired",
    ].includes(item.status) ||
    !Number.isSafeInteger(item.attempts) ||
    (item.attempts as number) < 0 ||
    (item.attempts as number) > DELAYS.length ||
    !(item.nextAttemptAt === null || timestamp(item.nextAttemptAt))
  )
    return false;
  return true;
}

function appendStoredReport(item: unknown, reports: Entry[]): void {
  if (
    !hasStoredReportFields(item) ||
    reports.some((other) => other.ownerId === item.ownerId && other.id === item.id)
  )
    throw new Error("invalid_delivery_storage");
  const report = parseDiagnosticReport(item.body);
  if (report.report_id !== item.id || serializeDiagnosticReport(report) !== item.body)
    throw new Error("invalid_delivery_storage");
  const receipt = item.status === "received" ? decodeReceipt(item.receipt, item.id) : undefined;
  if (item.status === "received" && !receipt) throw new Error("invalid_delivery_storage");
  const safeErrors: DiagnosticUiError[] = [
    "session_required",
    "delivery_failed",
    "content_unavailable",
    "expired",
  ];
  reports.push({
    ownerId: item.ownerId,
    id: item.id,
    body: item.body,
    queuedAt: item.queuedAt,
    expiresAt: item.expiresAt,
    status: item.status,
    attempts: item.attempts,
    nextAttemptAt: item.nextAttemptAt,
    ...(typeof item.error === "string" && safeErrors.includes(item.error as DiagnosticUiError)
      ? { error: item.error as DiagnosticUiError }
      : {}),
    ...(receipt ? { receipt } : {}),
  });
}

async function sendReport(
  fetcher: DiagnosticFetch,
  entry: Entry,
  token: string,
  signal: AbortSignal,
  now: () => number,
  upload: { dispatched: boolean },
): Promise<Outcome> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) abort.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectCancelled: (() => void) | undefined;
  let observed: Response | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    rejectCancelled = () => reject(new Error("delivery_interrupted"));
    abort.signal.addEventListener("abort", rejectCancelled, { once: true });
    if (abort.signal.aborted) rejectCancelled();
    timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      cancelled,
      (async (): Promise<Outcome> => {
        // Plain fetch dispatches immediately. A credential-aware transport
        // takes over this flag while it waits for the account.
        upload.dispatched = true;
        const response = await fetcher(
          ENDPOINT,
          {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: entry.body,
            signal: abort.signal,
            credentials: "omit",
            cache: "no-store",
            redirect: "error",
            referrerPolicy: "no-referrer",
          },
          entry.expiresAt,
          upload,
        );
        observed = response;
        let payload: unknown = null;
        try {
          payload = await readResponse(response, abort.signal);
        } catch {
          /* HTTP status remains useful. */
        }
        return classifyResponse(response, payload, entry.id, now());
      })(),
    ]);
  } catch {
    return observed ? classifyResponse(observed, null, entry.id, now()) : { kind: "retry" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    if (rejectCancelled) abort.signal.removeEventListener("abort", rejectCancelled);
    abort.abort();
  }
}

function classifyResponse(response: Response, payload: unknown, id: string, now: number): Outcome {
  if (response.status === 200 || response.status === 201) {
    const receipt = decodeReceipt(payload, id);
    return receipt?.duplicate === (response.status === 200)
      ? { kind: "received", receipt }
      : { kind: "retry" };
  }
  if (response.status === 401) return { kind: "session" };
  if (response.status === 404) return { kind: "stop", error: "expired" };
  if ([400, 409, 413, 415].includes(response.status))
    return { kind: "stop", error: "delivery_failed" };
  if (
    response.status === 503 &&
    object(payload) &&
    payload.error === "diagnostic_content_unavailable"
  )
    return { kind: "stop", error: "content_unavailable" };
  if (response.status === 429 || response.status >= 500) {
    const notBefore = retryDeadline(response.headers.get("Retry-After"), now);
    return { kind: "retry", ...(notBefore === undefined ? {} : { notBefore }) };
  }
  return { kind: "stop", error: "delivery_failed" };
}

async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("response_too_large");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text ? (JSON.parse(text) as unknown) : null;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function decodeReceipt(value: unknown, id: string): DiagnosticReceipt | undefined {
  // A field which this version does not know is ignored, and never kept: a server
  // which says more has received the report all the same.
  if (
    !object(value) ||
    !isDiagnosticId(value.report_id) ||
    value.report_id === id ||
    value.client_report_id !== id ||
    value.status !== "received" ||
    typeof value.duplicate !== "boolean" ||
    !date(value.received_at) ||
    !date(value.expires_at) ||
    Date.parse(value.expires_at) <= Date.parse(value.received_at)
  )
    return undefined;
  return {
    report_id: value.report_id,
    client_report_id: id,
    received_at: value.received_at,
    expires_at: value.expires_at,
    status: "received",
    duplicate: value.duplicate,
  };
}

function date(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 35) return false;
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!parts) return false;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (days[month - 1] ?? 0) &&
    Number(parts[4]) <= 23 &&
    Number(parts[5]) <= 59 &&
    Number(parts[6]) <= 59 &&
    Number(parts[7] ?? 0) <= 23 &&
    Number(parts[8] ?? 0) <= 59 &&
    Number.isFinite(Date.parse(value))
  );
}

function retryDeadline(header: string | null, now: number): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  let deadline: number;
  if (/^\d+$/.test(value)) {
    // Values beyond local retention can never be retried. Saturation also
    // avoids ignoring an otherwise valid, very large server delay.
    deadline = now + Math.min(Number(value) * 1000, TTL);
  } else if (
    /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(
      value,
    )
  )
    deadline = Date.parse(value);
  else return undefined;
  return Number.isSafeInteger(deadline) && Number.isFinite(new Date(deadline).getTime())
    ? Math.max(now, deadline)
    : undefined;
}
