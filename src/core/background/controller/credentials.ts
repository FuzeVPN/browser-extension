// SPDX-License-Identifier: MPL-2.0

import { NetworkError } from "../../api/client";
import { localExpiry, type AuthSession, type ProxySession } from "../../api/types";
import { PROXY_EXPIRY_MARGIN_MS } from "../../shared/config";
import { LocalError } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "accountRefusalPending"
  | "apiSessionExpiry"
  | "credentialsAllowed"
  | "forgetAccountCache"
  | "isProxyExpired"
  | "locationsRequest"
  | "locationsRevision"
  | "pendingProfile"
  | "persisted"
  | "preferencesReady"
  | "reconcileExpiredRotation"
  | "retryPendingRotation"
  | "startupStopRequests",
  "accountSessions" | "api" | "now" | "preferences"
>;

export function assertSessionLocation(
  this: Context,
  session: ProxySession,
  locationId: string,
): void {
  if (
    session.locationId !== locationId ||
    !session.username ||
    !session.password ||
    !Number.isFinite(Date.parse(session.expiresAt))
  )
    throw new NetworkError("invalid_response");
  if (this.isProxyExpired(session)) throw new LocalError("session_expired");
}

export function hasValidApiSession(this: Context): boolean {
  return Boolean(
    this.persisted.auth && this.apiSessionExpiry(this.persisted.auth) > this.dependencies.now(),
  );
}

export function accountRefusalPending(this: Context): boolean {
  const auth = this.persisted.auth;
  return !!auth && this.dependencies.accountSessions?.status(auth).kind === "refused";
}

/** The old session has expired, so no ordinary account read can confirm a refusal.
 * Only a repeated unsupported conversion warrants this read. Keep the pending
 * request on every inconclusive result, including a stop or a timeout. */
export async function reconcileExpiredRotation(
  this: Context,
  handle: string,
  signal: AbortSignal,
): Promise<void> {
  const { api, accountSessions } = this.dependencies;
  if (!api.prepareSession) {
    accountSessions?.touch(handle);
    return;
  }
  await api.prepareSession(handle, signal);
  if (
    !signal.aborted &&
    this.persisted.auth?.accessToken === handle &&
    accountSessions?.takeConversionCheck(handle)
  )
    await api.getProfile(handle, signal);
}

/** The old expiry may also pass while this worker is awake. Never use it to
 * discard a rotation whose response may have extended the session. */
export function retryPendingRotation(this: Context): Promise<void> | null {
  const auth = this.persisted.auth;
  const sessions = this.dependencies.accountSessions;
  if (!auth || sessions?.status(auth).kind !== "pending") return null;
  return this.reconcileExpiredRotation(auth.accessToken, this.accountAbort.signal).catch(
    () => undefined,
  );
}

/** A session is about to be asked for: an unanswered renewal is sent again with it. */
export function hastenAccount(this: Context): void {
  const handle = this.persisted.auth?.accessToken;
  if (handle) this.dependencies.accountSessions?.hasten(handle);
}

/** A refused conversion never falls back to the original sign-in deadline. */
export function apiSessionExpiry(this: Context, auth: AuthSession): number {
  const status = this.dependencies.accountSessions?.status(auth);
  return status?.kind === "refused" ? 0 : (status?.expiresAt ?? Date.parse(auth.expiresAt));
}

export function requireToken(this: Context): string {
  if (!this.persisted.auth) throw new LocalError("unauthorized");
  if (this.apiSessionExpiry(this.persisted.auth) <= this.dependencies.now()) {
    if (this.retryPendingRotation() !== null) throw new NetworkError("network");
    if (this.accountRefusalPending()) throw new LocalError("unauthorized");
    throw new LocalError("api_token_expired");
  }
  return this.persisted.auth.accessToken;
}

export function requireUserId(this: Context): string {
  if (!this.persisted.profile?.userId) throw new LocalError("unauthorized");
  return this.persisted.profile.userId;
}

export function isProxyExpired(this: Context, session: ProxySession): boolean {
  // A date which cannot be read is no later than any other.
  return !(localExpiry(session) > this.dependencies.now() + PROXY_EXPIRY_MARGIN_MS);
}

export function canUseCredentials(this: Context): boolean {
  if (this.dependencies.preferences && (!this.persisted.profile || !this.preferencesReady()))
    return false;
  return this.credentialsAllowed && this.startupStopRequests === 0 && !this.accountRefusalPending();
}

export function assertNoStartupStop(this: Context): void {
  if (this.startupStopRequests > 0) throw new DOMException("Explicit stop requested", "AbortError");
}

export function cancelAccountRefreshes(this: Context): void {
  this.pendingProfile = null;
  this.locationsRevision += 1;
  this.locationsRequest = null;
  this.accountAbort.abort();
  this.accountAbort = new AbortController();
  this.forgetAccountCache();
}

export function preferencesReady(this: Context): boolean {
  const userId = this.persisted.profile?.userId;
  return !userId || !this.dependencies.preferences || this.dependencies.preferences.ready(userId);
}
