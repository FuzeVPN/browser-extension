// SPDX-License-Identifier: MPL-2.0

import type { AppSnapshot } from "../../shared/state";
import type { SecurityStatus } from "../../shared/security";
import type { Scope } from "./context";

type Context = Scope<
  | "activeSession"
  | "diagnosticAccountChanging"
  | "diagnosticAccountGeneration"
  | "getSnapshot"
  | "hasValidApiSession"
  | "isProxyExpired"
  | "notifyDiagnosticAccountChanged"
  | "persisted"
  | "safetyStatus"
  | "security"
  | "snapshot"
  | "startupStorageLoaded",
  "accountSessions" | "onDiagnosticAccountChanged" | "proxy"
>;

/** Loaded account context only: no restoration, refresh or storage migration. */
export function getDiagnosticAccount(this: Context): {
  ownerId: string;
  token: string;
  expiresAt: number;
  generation: number;
} | null {
  const auth = this.persisted.auth;
  const profile = this.persisted.profile;
  if (
    this.diagnosticAccountChanging ||
    !this.startupStorageLoaded ||
    !auth ||
    !profile ||
    this.snapshot.profile?.userId !== profile.userId ||
    !this.hasValidApiSession()
  )
    return null;
  return {
    ownerId: profile.userId,
    token: auth.accessToken,
    // The validity was checked above. Where sessions are renewable no deadline is
    // reported: it moves with every rotation, and a conversion or a renewal must not
    // be taken for a change of account.
    expiresAt: this.dependencies.accountSessions
      ? Number.MAX_SAFE_INTEGER
      : Date.parse(auth.expiresAt),
    generation: this.diagnosticAccountGeneration,
  };
}

/** Internal read model. The diagnostic collector selects safe fields explicitly. */
export function getDiagnosticReadState(this: Context): {
  snapshot: AppSnapshot;
  safety: SecurityStatus;
  reconnectAttempts: number;
  proxyCreationUncertain: boolean;
  proxyCleanupUncertain: boolean;
} {
  return {
    snapshot: this.getSnapshot(),
    safety: { ...this.safetyStatus },
    reconnectAttempts: this.security.reconnectAttempts,
    proxyCreationUncertain: this.security.proxyCreationUncertain,
    proxyCleanupUncertain: this.security.proxyCleanupUncertain,
  };
}

/** Inspect only the already loaded proxy; never call getActiveSession/initialize. */
export async function verifyDiagnosticProxy(this: Context): Promise<boolean | null> {
  const session = this.activeSession;
  if (!session || this.isProxyExpired(session)) return null;
  const configured = await this.dependencies.proxy.isActiveConfiguration(session);
  if (session !== this.activeSession || this.isProxyExpired(session)) return null;
  return configured;
}

export function beginDiagnosticAccountChange(this: Context): number {
  this.diagnosticAccountChanging = true;
  this.diagnosticAccountGeneration += 1;
  this.notifyDiagnosticAccountChanged();
  return this.diagnosticAccountGeneration;
}

/** Ends the change this generation began, unless a newer one replaced it. */
export function endDiagnosticAccountChange(this: Context, generation: number): void {
  if (this.diagnosticAccountGeneration !== generation) return;
  this.diagnosticAccountChanging = false;
  this.notifyDiagnosticAccountChanged();
}

export function notifyDiagnosticAccountChanged(this: Context): void {
  try {
    this.dependencies.onDiagnosticAccountChanged?.();
  } catch {
    // A diagnostic observer is deliberately outside the account state machine.
  }
}
