// SPDX-License-Identifier: MPL-2.0

import { API_TIMEOUT_MS, PROXY_CREATION_UNCERTAINTY_MS } from "../../shared/config";
import { EMPTY_SNAPSHOT, type LogoutOutcome } from "../../shared/state";
import { EMPTY_PERSISTED_STATE } from "../../storage/storage";
import { hurryNativeReads } from "../../shared/read-deadline";
import type { CommandResult } from "../../shared/messages";
import type { RemoteResult } from "./contracts";
import { beforeDeadline, LocalError, mapError, failedCommand, supersededCommand } from "./support";
import type { Scope, Controller as AppController } from "./context";

type Context = Scope<
  | "abandonedApiRevocations"
  | "accountAbort"
  | "accountGeneration"
  | "activeRemoteCleanups"
  | "activeSession"
  | "assertCurrent"
  | "beginRemoteLogout"
  | "cancelAccountRefreshes"
  | "cleanup"
  | "cleanupRequestedTokens"
  | "cleanupUncertain"
  | "clearLocalLogout"
  | "creationSequence"
  | "credentialsAllowed"
  | "emit"
  | "enterFailure"
  | "finishRemoteLogout"
  | "forgetCompletedToken"
  | "historicalCleanupUncertain"
  | "historicalCleanupUntil"
  | "inspectSafety"
  | "isApiTokenInUse"
  | "isCurrent"
  | "lapseHistoricalCleanup"
  | "logoutCleanupUnknown"
  | "logoutLocalCleanupPending"
  | "logoutSequence"
  | "logoutUnmigratedAccount"
  | "persisted"
  | "prepareCleanupBeforeStop"
  | "proxyCreations"
  | "publish"
  | "publishLogoutOutcome"
  | "raiseHistoricalCleanup"
  | "recoverLogoutSessions"
  | "releaseLogoutAccount"
  | "releaseProtection"
  | "rememberRemoteSession"
  | "remoteSessions"
  | "retiredSessions"
  | "retryLocalLogoutCleanup"
  | "revokeApiSession"
  | "revokeLogoutApiSessions"
  | "revokeRemoteSession"
  | "safetyStatus"
  | "security"
  | "snapshot"
  | "startOperation"
  | "startupSecondaryStorageLoaded"
  | "stopCarriedOut"
  | "uncertainCreationTokens"
  | "unconfirmedApiTokens"
  | "unpublishedAuthentications"
  | "withStateMutation"
  | "writeSecurity",
  "api" | "now" | "remoteCleanupTimeoutMs" | "storage"
>;

export async function logoutInitialized(
  this: Context,
  localDone: (result: CommandResult) => void,
): Promise<CommandResult> {
  if (!this.persisted.auth && this.snapshot.logoutOutcome) {
    if (this.logoutLocalCleanupPending) return this.retryLocalLogoutCleanup();
    if (this.security.protectionRequested || this.safetyStatus.trafficBlocked)
      return { ok: false, commandError: this.snapshot.error ?? "traffic_guard_failed" };
    this.stopCarriedOut();
    return { ok: true };
  }
  const { id } = this.startOperation();
  this.cancelAccountRefreshes();
  this.credentialsAllowed = false;
  const accountSignal = this.accountAbort.signal;
  const logoutSequence = ++this.logoutSequence;
  const token = this.persisted.auth?.accessToken;
  const logoutAccount =
    token && this.persisted.profile ? { token, userId: this.persisted.profile.userId } : null;
  let unreadStartupCleanup = !this.startupSecondaryStorageLoaded;
  if (unreadStartupCleanup) {
    try {
      await this.withStateMutation(() => this.recoverLogoutSessions(id, token));
      unreadStartupCleanup = false;
    } catch {
      // Explicit logout still removes local credentials, while reporting unknown cleanup.
    }
    if (!this.isCurrent(id)) return supersededCommand();
  }
  const remote = this.beginRemoteLogout(token, unreadStartupCleanup);
  const logoutOutcome: LogoutOutcome = { apiSession: "pending", proxySessions: "pending" };
  this.credentialsAllowed = false;
  this.activeSession = null;
  this.persisted = { ...EMPTY_PERSISTED_STATE };
  this.logoutLocalCleanupPending = true;
  this.publish({ status: "disconnecting", protected: false, error: null, logoutOutcome });
  const { releaseError, preserveUnknown } = await this.withStateMutation(() =>
    this.releaseLogoutAccount(id, logoutOutcome, logoutAccount, unreadStartupCleanup),
  ).catch((releaseError: unknown) => ({ releaseError, preserveUnknown: false }));
  if (releaseError && this.isCurrent(id)) {
    if (!preserveUnknown) await this.enterFailure(releaseError, id, false);
    else {
      await this.inspectSafety();
      this.publish({
        status: "error",
        protected: false,
        error: this.snapshot.profile ? mapError(releaseError) : "storage_unavailable",
      });
    }
  }
  localDone(releaseError ? failedCommand(releaseError) : { ok: true });
  return this.finishRemoteLogout(remote, logoutSequence, accountSignal, releaseError);
}

/** Take ownership of revocations before clearing the current account and active session. */
export function beginRemoteLogout(
  this: Context,
  token: string | undefined,
  unreadStartupCleanup: boolean,
) {
  // A superseded authentication may already hold an issued token which no
  // account published. From here on, this logout owns its revocation.
  const abandonedTokens = [...new Set(this.unpublishedAuthentications.values())].filter(
    (abandoned) => abandoned !== token,
  );
  this.unpublishedAuthentications.clear();
  this.lapseHistoricalCleanup();
  const creationCutoff = this.creationSequence;
  if (token) this.activeRemoteCleanups.set(token, (this.activeRemoteCleanups.get(token) ?? 0) + 1);
  const creations = [...this.proxyCreations].filter((creation) => creation.token === token);
  if (token) {
    if (this.activeSession) this.rememberRemoteSession(token, this.activeSession, 0);
    for (const session of this.retiredSessions)
      this.rememberRemoteSession(token, { id: session.sessionId, expiresAt: session.expiresAt }, 0);
    // A creation marker which a refusal keeps standing after its session has expired
    // has nothing left to report: the historical marker ended with that session.
    if (this.historicalCleanupUncertain || unreadStartupCleanup)
      this.uncertainCreationTokens.add(token);
  }
  return { token, unreadStartupCleanup, abandonedTokens, creationCutoff, creations };
}

/** Caller holds stateMutation. Never erase the last copy of unresolved session IDs. */
export async function releaseLogoutAccount(
  this: Context,
  id: number,
  logoutOutcome: LogoutOutcome,
  logoutAccount: AppController["logoutUnmigratedAccount"],
  unreadStartupCleanup: boolean,
): Promise<{ releaseError: unknown; preserveUnknown: boolean }> {
  this.assertCurrent(id);
  let releaseError: unknown = null;
  let cleanupDurable = !unreadStartupCleanup;
  if (unreadStartupCleanup) {
    this.raiseHistoricalCleanup();
    this.security = { ...this.security, proxyCleanupUncertain: true };
    try {
      // Record unresolved remote cleanup before releasing local credentials.
      await this.writeSecurity();
      cleanupDurable = true;
      // The durable marker replaces an unreadable ledger that would block later startups.
      await this.cleanup.resetInvalid().catch(() => undefined);
    } catch (error) {
      releaseError = error;
    }
    this.assertCurrent(id);
  }
  if (!cleanupDurable) this.logoutUnmigratedAccount = logoutAccount;
  try {
    const refused = await this.releaseProtection(id, cleanupDurable);
    releaseError ??= refused;
  } catch (error) {
    releaseError ??= error;
  }
  if (cleanupDurable) await this.clearLocalLogout(id, logoutOutcome);
  if (!releaseError) this.stopCarriedOut();
  // The account is gone, not all of its protection: closing it again goes on from there.
  else this.logoutLocalCleanupPending = true;
  return { releaseError, preserveUnknown: !cleanupDurable };
}

export async function finishRemoteLogout(
  this: Context,
  remote: ReturnType<AppController["beginRemoteLogout"]>,
  logoutSequence: number,
  accountSignal: AbortSignal,
  releaseError: unknown,
): Promise<CommandResult> {
  const { token, abandonedTokens, creationCutoff, creations } = remote;
  const current = () => !accountSignal.aborted && logoutSequence === this.logoutSequence;
  // A pending POST must be allowed to return its ID before this token is
  // invalidated. These bounded waits never hold the state mutation lock.
  const timeoutMs = this.dependencies.remoteCleanupTimeoutMs ?? API_TIMEOUT_MS;
  const settled = await beforeDeadline(
    Promise.all(creations.map((creation) => creation.settled)),
    timeoutMs,
  );
  let proxySessions: RemoteResult =
    settled.completed && !this.historicalCleanupUncertain && !this.logoutCleanupUnknown(remote)
      ? "confirmed"
      : "unconfirmed";
  if (token) {
    const known = [...(this.remoteSessions.get(token) ?? [])]
      .filter(([, session]) => session.sequence <= creationCutoff)
      .map(([id]) => id);
    const revoked = await beforeDeadline(
      Promise.all(known.map((id) => this.revokeRemoteSession(token, id))),
      timeoutMs,
    );
    if (!revoked.completed || revoked.value.some((result) => result !== "confirmed"))
      proxySessions = "unconfirmed";
  }
  // Settled creations of this token have left proxyCreations: any remaining
  // POST, such as one an earlier logout timed out on, may still return an ID.
  if (this.cleanup.hasOutstanding() || this.proxyCreations.size > 0) proxySessions = "unconfirmed";
  this.publishLogoutOutcome(logoutSequence, accountSignal, { proxySessions });
  const apiResults = await this.revokeLogoutApiSessions(token, abandonedTokens);
  // A token abandoned meanwhile cannot be confirmed revoked either.
  const apiSession: RemoteResult =
    apiResults.every((result) => result === "confirmed") && this.unconfirmedApiTokens.size === 0
      ? "confirmed"
      : "unconfirmed";
  this.publishLogoutOutcome(logoutSequence, accountSignal, { apiSession });
  if (current()) {
    // The command still waits for the lock, which a check of what it released may hold.
    const settled = hurryNativeReads();
    await this.withStateMutation(async () => {
      if (!current()) return;
      // Known failed revocations remain in the ledger. Only missing IDs or
      // unresolved creations require the separate durable unknown marker.
      this.historicalCleanupUncertain ||= this.logoutCleanupUnknown(remote);
      // Whatever raised it was dated then: only a marker left without a date gets one.
      if (this.historicalCleanupUncertain)
        this.historicalCleanupUntil ??= this.dependencies.now() + PROXY_CREATION_UNCERTAINTY_MS;
      this.security = { ...this.security, proxyCleanupUncertain: this.cleanupUncertain() };
      await this.writeSecurity();
    })
      .catch(() => undefined)
      .finally(settled);
  }
  if (token) {
    this.activeRemoteCleanups.set(token, (this.activeRemoteCleanups.get(token) ?? 1) - 1);
    this.cleanupRequestedTokens.add(token);
    this.forgetCompletedToken(token);
  }
  if (!current()) return supersededCommand();
  return releaseError ? failedCommand(releaseError) : { ok: true };
}

/** Re-evaluate after API revocation because late creations may have settled meanwhile. */
export function logoutCleanupUnknown(
  this: Context,
  remote: ReturnType<AppController["beginRemoteLogout"]>,
): boolean {
  return (
    remote.unreadStartupCleanup ||
    remote.creations.some((creation) => creation.outcome === "uncertain") ||
    (!!remote.token && this.uncertainCreationTokens.has(remote.token))
  );
}

/** Join revocations in progress and retry earlier failures, including abandoned tokens. */
export function revokeLogoutApiSessions(
  this: Context,
  token: string | undefined,
  abandonedTokens: string[],
): Promise<RemoteResult[]> {
  const apiTokens = new Set([
    ...(token ? [token] : []),
    ...abandonedTokens,
    ...this.unconfirmedApiTokens,
  ]);
  this.unconfirmedApiTokens.clear();
  return Promise.all([
    ...[...apiTokens].map((apiToken) => this.revokeApiSession(apiToken)),
    ...this.abandonedApiRevocations,
  ]);
}

/** Caller holds stateMutation; a missing in-memory token never confirms durable removal. */
export async function clearLocalLogout(
  this: Context,
  id: number,
  logoutOutcome: LogoutOutcome,
): Promise<void> {
  this.assertCurrent(id);
  try {
    await this.dependencies.storage.clearPersisted();
  } catch {
    throw new LocalError("storage_unavailable");
  }
  this.assertCurrent(id);
  this.logoutLocalCleanupPending = false;
  this.logoutUnmigratedAccount = null;
  this.snapshot = { ...EMPTY_SNAPSHOT, logoutOutcome };
  this.emit();
}

export async function retryLocalLogoutCleanup(this: Context): Promise<CommandResult> {
  const outcome = this.snapshot.logoutOutcome;
  if (!outcome) return failedCommand(new LocalError("storage_unavailable"));
  const operation = this.startOperation();
  const generation = this.accountGeneration;
  this.cancelAccountRefreshes();
  let failure: unknown = null;
  const cleanupState = { preserveUnknown: false };
  await this.withStateMutation(async () => {
    this.assertCurrent(operation.id);
    try {
      const cleanupDurable = await this.prepareCleanupBeforeStop(operation.id);
      cleanupState.preserveUnknown = !cleanupDurable;
      failure = await this.releaseProtection(operation.id, cleanupDurable);
      if (!cleanupDurable) throw new LocalError("storage_unavailable");
    } catch (error) {
      failure = error;
    }
    if (!cleanupState.preserveUnknown) await this.clearLocalLogout(operation.id, outcome);
    if (!failure) this.stopCarriedOut();
    else this.logoutLocalCleanupPending = true;
  }).catch((error: unknown) => {
    failure = error;
  });
  if (!this.isCurrent(operation.id)) return supersededCommand();
  if (failure && !cleanupState.preserveUnknown)
    await this.enterFailure(failure, operation.id, false);
  if (generation !== this.accountGeneration) return supersededCommand();
  return failure ? failedCommand(failure) : { ok: true };
}

/** Bounded API logout; an unsent or unanswered revocation is never confirmed. */
export async function revokeApiSession(this: Context, token: string): Promise<RemoteResult> {
  // An authenticator may reuse a token. Never invalidate a newer login
  // which is committing or currently using exactly this credential.
  if (this.isApiTokenInUse(token)) return "unconfirmed";
  const result = await beforeDeadline(
    this.dependencies.api.logout(token).then(
      () => "confirmed" as const,
      () => "unconfirmed" as const,
    ),
    this.dependencies.remoteCleanupTimeoutMs ?? API_TIMEOUT_MS,
  );
  return result.completed ? result.value : "unconfirmed";
}

export function isApiTokenInUse(this: Context, token: string): boolean {
  return (
    this.persisted.auth?.accessToken === token ||
    [...this.unpublishedAuthentications.values()].includes(token)
  );
}

/** Revokes a token no account owns without delaying its command; logout reports it. */
export function abandonApiSession(this: Context, token: string): void {
  const revocation = this.revokeApiSession(token);
  const settle = (result: RemoteResult) => {
    this.abandonedApiRevocations.delete(revocation);
    // A reused token is revoked by its new owner.
    if (result === "confirmed" || this.isApiTokenInUse(token)) return;
    this.unconfirmedApiTokens.add(token);
    // A logout outcome already shown cannot have confirmed this token.
    const outcome = this.snapshot.logoutOutcome;
    if (outcome?.apiSession === "confirmed" && !this.persisted.auth)
      this.publish({ logoutOutcome: { ...outcome, apiSession: "unconfirmed" } });
  };
  this.abandonedApiRevocations.add(revocation);
  void revocation.then(settle, () => settle("unconfirmed"));
}

export function publishLogoutOutcome(
  this: Context,
  sequence: number,
  accountSignal: AbortSignal,
  result: Partial<LogoutOutcome>,
): void {
  if (sequence !== this.logoutSequence || accountSignal.aborted || this.persisted.auth) return;
  this.publish({
    logoutOutcome: {
      apiSession: "pending",
      proxySessions: "pending",
      ...this.snapshot.logoutOutcome,
      ...result,
    },
  });
}
