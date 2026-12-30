// SPDX-License-Identifier: MPL-2.0

import { ApiError, NetworkError } from "../../api/client";
import type { AuthSession } from "../../api/types";
import { WebAuthError, type WebAuthorization, type WebAuthService } from "../../auth/web-auth";
import { EMPTY_SNAPSHOT } from "../../shared/state";
import { EMPTY_PERSISTED_STATE } from "../../storage/storage";
import { withSuspensionCause } from "../../shared/security";
import type { CommandResult } from "../../shared/messages";
import type { ReplacedAccount } from "./contracts";
import {
  assertNotAborted,
  LocalError,
  mapError,
  failedCommand,
  supersededCommand,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "abandonApiSession"
  | "abandonReplacedCredential"
  | "accountGeneration"
  | "activeSession"
  | "assertCurrent"
  | "authenticateAccount"
  | "beginDiagnosticAccountChange"
  | "blockSafety"
  | "cancelAccountRefreshes"
  | "commandRevision"
  | "connectInitialized"
  | "connectionIntentRevision"
  | "deviceIdForDisplay"
  | "deviceListRevision"
  | "deviceQuotaError"
  | "deviceSlotAvailable"
  | "disconnectInitialized"
  | "emit"
  | "endDiagnosticAccountChange"
  | "handleOperationError"
  | "hydrateAccount"
  | "initialize"
  | "inspectSafety"
  | "isCurrent"
  | "logoutLocalCleanupPending"
  | "logoutSequence"
  | "logoutUnmigratedAccount"
  | "operationId"
  | "orderStop"
  | "persisted"
  | "publish"
  | "requestProtectionAgain"
  | "requireUserId"
  | "restoreReplacedAccount"
  | "retryLocalLogoutCleanup"
  | "runStop"
  | "safetyStatus"
  | "security"
  | "setStopOrder"
  | "settingHeld"
  | "snapshot"
  | "startOperation"
  | "startupSecondaryStorageLoaded"
  | "stopOrder"
  | "stopOrderStored"
  | "unpublishedAuthentications"
  | "unrecordedFailure"
  | "webLoginAttempt"
  | "webLoginCancel"
  | "withStateMutation"
  | "writeSecurity",
  "api" | "now" | "storage" | "webAuth"
>;

export function login(this: Context, email: string, password: string): Promise<CommandResult> {
  return this.authenticateAccount((signal) =>
    this.dependencies.api.login(email.trim(), password, signal),
  );
}

function refuseLogin(
  context: Context,
  error: "login_requires_disconnect" | "web_login_cancelled",
): CommandResult {
  context.publish({ error });
  return { ok: false, commandError: error };
}

function webLoginRefusal(
  context: Context,
  waitingAccount: number,
  disconnectFirst: boolean,
  givenUp: AbortController,
): CommandResult | null {
  // Startup creates its own operation. The later authentication boundary checks
  // the current operation after initialization, before any account can be replaced.
  if (waitingAccount !== context.accountGeneration) return supersededCommand();
  if (!context.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  // A stale logged-out popup cannot silently replace a now-signed-in account.
  if (context.persisted.profile) {
    return refuseLogin(context, "login_requires_disconnect");
  }
  const mustDisconnect =
    context.activeSession !== null ||
    context.security.protectionRequested ||
    context.safetyStatus.trafficBlocked;
  if (mustDisconnect && !disconnectFirst) {
    return refuseLogin(context, "login_requires_disconnect");
  }
  // Given up before anything was changed: protection is not released for a
  // sign-in which the user no longer wants.
  if (givenUp.signal.aborted) return refuseLogin(context, "web_login_cancelled");
  return null;
}

/** Pass the authorization callback itself so authentication sees the original promise. */
function webAuthenticator(
  context: Context,
  webAuth: WebAuthService,
  givenUp: AbortController,
  locale?: string,
): (signal: AbortSignal) => Promise<AuthSession> {
  return async (signal) => {
    // The window ends with its operation, or when the user gives it up.
    const waiting = new AbortController();
    const stopWaiting = () => waiting.abort();
    signal.addEventListener("abort", stopWaiting, { once: true });
    givenUp.signal.addEventListener("abort", stopWaiting, { once: true });
    if (signal.aborted || givenUp.signal.aborted) stopWaiting();
    let authorization: WebAuthorization;
    try {
      authorization = await webAuth.authorize(waiting.signal, locale);
    } catch (error) {
      // Given up by the user, not superseded by another command: it ends like a
      // sign-in window which the user closed.
      if (givenUp.signal.aborted && !signal.aborted) throw new WebAuthError("web_login_cancelled");
      throw error;
    } finally {
      signal.removeEventListener("abort", stopWaiting);
      givenUp.signal.removeEventListener("abort", stopWaiting);
    }
    assertNotAborted(signal);
    // A window which returned although it was given up is discarded: its code is
    // never exchanged.
    if (givenUp.signal.aborted) throw new WebAuthError("web_login_cancelled");
    // The window has returned. Both the current popup and a reopened one must
    // stop offering cancellation before the exchange starts.
    context.webLoginCancel = null;
    context.emit();
    let auth: AuthSession;
    try {
      // A one-use code must never be retried automatically after a lost response.
      auth = await context.dependencies.api.exchangeExtensionCode(authorization, signal);
    } catch (error) {
      if (error instanceof ApiError && error.code === "extension_auth_invalid_grant")
        throw new WebAuthError("web_login_denied");
      if (error instanceof ApiError && error.code === "extension_auth_unavailable")
        throw new WebAuthError("web_login_unavailable");
      throw error;
    }
    // An issued token is never dropped: the authentication revokes it when
    // superseded, and a locally expired one may be clock skew, not dead.
    if (Date.parse(auth.expiresAt) <= context.dependencies.now()) {
      context.abandonApiSession(auth.accessToken);
      throw new NetworkError("invalid_response");
    }
    return auth;
  };
}

export async function webLogin(
  this: Context,
  disconnectFirst: boolean,
  locale?: string,
): Promise<CommandResult> {
  if (this.webLoginAttempt) return { ok: false, commandError: "web_login_busy" };
  const webAuth = this.dependencies.webAuth;
  if (!webAuth) return { ok: false, commandError: "web_login_unavailable" };
  const attempt = Symbol("web-login");
  this.webLoginAttempt = attempt;
  // The browsers offer no way to close or find the sign-in window again. The user may
  // give the attempt up from the popup: a later return of that window is discarded.
  const givenUp = new AbortController();
  this.webLoginCancel = () => givenUp.abort();
  // Read again wherever it matters: it changes while this command awaits.
  const isGivenUp = () => givenUp.signal.aborted;
  const waitingAccount = this.accountGeneration;
  try {
    await this.initialize();
    const refusal = webLoginRefusal(this, waitingAccount, disconnectFirst, givenUp);
    if (refusal) return refusal;
    if (disconnectFirst) {
      // Only the explicitly labelled UI action may release protection for web login.
      const requested = this.security.protectionRequested;
      const intent = this.connectionIntentRevision;
      this.orderStop("disconnect");
      const stopped = await this.runStop(() => this.disconnectInitialized());
      if (!stopped.ok) return stopped;
      // The settings which this release gives back may have started a restoration again.
      // Only a command of the user, logout or connect for instance, cancels the sign-in.
      await this.initialize();
      if (intent !== this.connectionIntentRevision || waitingAccount !== this.accountGeneration)
        return supersededCommand();
      if (this.security.protectionRequested || this.safetyStatus.trafficBlocked)
        return failedCommand(new LocalError("traffic_guard_failed"));
      // Given up while protection was being released for it. The release could not
      // be interrupted halfway; what it released for nothing is requested again, so
      // that the user is back where the sign-in found them.
      const cancelled = isGivenUp();
      if (cancelled && requested) {
        try {
          await this.requestProtectionAgain();
        } catch (error) {
          // The guard could not be closed again: that is what the user must know.
          this.publish({ error: mapError(error) });
          return failedCommand(error);
        }
      }
      if (cancelled) return refuseLogin(this, "web_login_cancelled");
    }
    return await this.authenticateAccount(
      webAuthenticator(this, webAuth, givenUp, locale),
      this.operationId,
    );
  } catch (error) {
    return failedCommand(error);
  } finally {
    if (this.webLoginAttempt === attempt) {
      this.webLoginAttempt = null;
      this.webLoginCancel = null;
      this.emit();
    }
  }
}

/**
 * After a release which turned out to be for nothing: the protection is requested
 * again and the guard closed as the preferences ask, without an account to connect.
 */
export async function requestProtectionAgain(this: Context): Promise<void> {
  const operation = this.startOperation();
  this.setStopOrder(null);
  await this.stopOrderStored();
  await this.withStateMutation(async () => {
    this.assertCurrent(operation.id);
    const released = this.security;
    this.security = { ...released, protectionRequested: true };
    try {
      await this.blockSafety(this.security.killSwitchEnabled);
      this.assertCurrent(operation.id);
      await this.writeSecurity();
    } catch (error) {
      // Nothing is requested which is neither enforced nor stored.
      this.security = released;
      throw error;
    } finally {
      await this.inspectSafety();
    }
  });
}

/**
 * Gives up a sign-in which is waiting for its window. Once the window has returned
 * its code, or without a pending sign-in, there is nothing to give up.
 */
export function cancelWebLogin(this: Context): CommandResult {
  this.webLoginCancel?.();
  return { ok: true };
}

function authenticationRefusal(context: Context, expectedOperation?: number): CommandResult | null {
  if (expectedOperation !== undefined && !context.isCurrent(expectedOperation))
    return supersededCommand();
  if (!context.startupSecondaryStorageLoaded)
    return failedCommand(new LocalError("storage_unavailable"));
  // A stale extension page must not replace the owner of live or pending
  // proxy credentials. The ordinary UI already requires disconnection first.
  if (
    context.persisted.auth &&
    (context.activeSession || (context.persisted.profile && context.security.protectionRequested))
  ) {
    return refuseLogin(context, "login_requires_disconnect");
  }
  return null;
}

// Visible to rollback even when the security write fails after the credential changed.
interface AccountCommit {
  replaced: ReplacedAccount | null;
}

function commitAccountCredential(
  context: Context,
  operation: ReturnType<Context["startOperation"]>,
  auth: AuthSession,
  commit: AccountCommit,
): Promise<void> {
  return context.withStateMutation(async () => {
    context.assertCurrent(operation.id);
    // The account which was to be closed is replaced: this one must not be closed for it.
    // Whatever of its protection remains in place is still to be released.
    if (context.stopOrder === "logout") context.setStopOrder("disconnect");
    await context.stopOrderStored();
    context.assertCurrent(operation.id);
    const persisted = { ...EMPTY_PERSISTED_STATE, auth };
    try {
      await context.dependencies.storage.writePersisted(persisted);
      context.assertCurrent(operation.id);
    } catch (error) {
      // Still under the mutation lock: an abandoned credential must not be
      // restorable by a later worker or startup retry.
      await context.dependencies.storage.writePersisted(context.persisted).catch(() => undefined);
      throw error;
    }
    // A superseded authentication still owning the credential it committed
    // abandons it, so that credential is no account to restore.
    const abandoning = [...context.unpublishedAuthentications].some(
      ([id, token]) => id !== operation.id && token === context.persisted.auth?.accessToken,
    );
    commit.replaced = {
      auth,
      persisted: abandoning ? { ...EMPTY_PERSISTED_STATE } : context.persisted,
      snapshot: context.snapshot,
      logoutSequence: context.logoutSequence,
    };
    context.persisted = persisted;
    context.deviceQuotaError = null;
    context.deviceSlotAvailable = false;
    context.logoutLocalCleanupPending = false;
    // Once the account credential changes, no old account fields may be
    // published while hydration of the new account is pending or failing.
    context.snapshot = { ...EMPTY_SNAPSHOT, status: "connecting" };
    context.emit();
    // What suspended protection was refused to the account which this one replaces.
    context.settingHeld = null;
    context.unrecordedFailure = null;
    context.security = withSuspensionCause(
      { ...context.security, capacityBlockedLocationId: null },
      null,
    );
    await context.writeSecurity();
    context.assertCurrent(operation.id);
  });
}

function abandonUnpublishedAuthentication(context: Context, operationId: number): void {
  const abandoned = context.unpublishedAuthentications.get(operationId);
  if (abandoned !== undefined) {
    context.unpublishedAuthentications.delete(operationId);
    // A current failure keeps its committed credential, and another operation
    // may have published its account. Otherwise no account owns this token.
    if (context.persisted.auth?.accessToken !== abandoned) context.abandonApiSession(abandoned);
  }
}

export async function authenticateAccount(
  this: Context,
  authenticate: (signal: AbortSignal) => Promise<AuthSession>,
  expectedOperation?: number,
): Promise<CommandResult> {
  this.commandRevision += 1;
  await this.initialize();
  if (this.logoutUnmigratedAccount) {
    const cleanup = await this.retryLocalLogoutCleanup();
    if (!cleanup.ok) return cleanup;
    await this.initialize();
  }
  const refusal = authenticationRefusal(this, expectedOperation);
  if (refusal) return refusal;
  this.accountGeneration += 1;
  const diagnosticGeneration = this.beginDiagnosticAccountChange();
  const operation = this.startOperation();
  this.cancelAccountRefreshes();
  this.publish({
    status: "connecting",
    protected: false,
    error: null,
    retryAfterSeconds: null,
    logoutOutcome: null,
  });
  const commit: AccountCommit = { replaced: null };
  try {
    const auth = await authenticate(operation.signal);
    // This transaction owns the issued token until its account is published,
    // unless a logout claims it first. Neither may drop it without revocation.
    this.unpublishedAuthentications.set(operation.id, auth.accessToken);
    this.assertCurrent(operation.id);
    await commitAccountCredential(this, operation, auth, commit);
    await this.hydrateAccount(
      operation.signal,
      operation.trace,
      commit.replaced?.persisted.profile?.userId,
    );
    // The published account owns the credential from here on, and an
    // unpublished credential it replaced is gone for good.
    if (commit.replaced) this.abandonReplacedCredential(commit.replaced);
    commit.replaced = null;
    this.unpublishedAuthentications.delete(operation.id);
    this.assertCurrent(operation.id);
    const listRevision = this.deviceListRevision;
    const currentDeviceId = await this.deviceIdForDisplay(this.requireUserId());
    this.assertCurrent(operation.id);
    this.publish({
      status: "disconnected",
      protected: false,
      // A newer device refresh or corrected profile now owns the marker.
      ...(listRevision === this.deviceListRevision ? { currentDeviceId } : {}),
      error: null,
    });
    if (this.security.protectionRequested)
      return await this.connectInitialized(this.security.selectedLocationId);
    return { ok: true };
  } catch (error) {
    if (commit.replaced) {
      // A cancelled authentication must not stay restorable once superseded.
      const restored =
        !this.isCurrent(operation.id) && (await this.restoreReplacedAccount(commit.replaced));
      // Otherwise the replaced credential is gone for good: a current failure
      // keeps the committed one, or another operation took over the account.
      if (!restored) this.abandonReplacedCredential(commit.replaced);
    }
    abandonUnpublishedAuthentication(this, operation.id);
    if (!this.isCurrent(operation.id)) return supersededCommand();
    if (error instanceof ApiError && error.code === "invalid_credentials")
      this.publish({ status: "error", protected: false, error: "invalid_credentials" });
    else await this.handleOperationError(error, false);
    return failedCommand(error);
  } finally {
    this.endDiagnosticAccountChange(diagnosticGeneration);
  }
}

/**
 * Rolls back a superseded authentication whose credential no account has
 * published, and tells whether the replaced account is current again. A
 * stale connection still hydrating that credential then fails as
 * unauthorized and keeps its guard: it never adopts a cancelled authentication.
 */
export async function restoreReplacedAccount(
  this: Context,
  replaced: ReplacedAccount,
): Promise<boolean> {
  const { persisted, snapshot } = replaced;
  let restored = false;
  await this.withStateMutation(async () => {
    // Logout, an account reset or a newer login may already own the account,
    // and a newer operation may have published this credential's account.
    // Logout claims what it found even before its first mutation.
    if (
      this.persisted.auth !== replaced.auth ||
      this.persisted.profile ||
      this.logoutSequence !== replaced.logoutSequence
    )
      return;
    // Memory first: logout and account resets replace it outside this lock.
    this.persisted = persisted;
    restored = true;
    this.cancelAccountRefreshes();
    // Only an idle status depends on the account; a newer operation owns the others.
    const idle = this.snapshot.status === "disconnected" || this.snapshot.status === "logged_out";
    this.publish({
      status: !idle ? this.snapshot.status : persisted.auth ? "disconnected" : "logged_out",
      profile: snapshot.profile,
      subscription: snapshot.subscription,
      selectedLocationId: snapshot.selectedLocationId,
      currentDeviceId: snapshot.currentDeviceId,
      devices: snapshot.devices,
      deviceLimit: snapshot.deviceLimit,
      deviceListIncomplete: snapshot.deviceListIncomplete,
      locations: snapshot.locations,
      locationsStatus: snapshot.locationsStatus,
      locationsError: snapshot.locationsError,
    });
    // A failed write leaves only a credential which is being revoked.
    await this.dependencies.storage.writePersisted(persisted).catch(() => undefined);
  }).catch(() => undefined);
  return restored;
}

/** Revokes the unpublished credential which a committed one replaced for good. */
export function abandonReplacedCredential(
  this: Context,
  { auth, persisted }: ReplacedAccount,
): void {
  const replaced = persisted.auth?.accessToken;
  // A published account's token may still own proxy cleanups; it keeps its lifecycle.
  if (replaced && !persisted.profile && replaced !== auth.accessToken)
    this.abandonApiSession(replaced);
}
