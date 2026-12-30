// SPDX-License-Identifier: MPL-2.0

import type { StopOrder } from "../../storage/security-storage";
import type { CommandResult } from "../../shared/messages";
import { asError } from "./support";
import type { Scope } from "./context";
import type { ProxySession } from "../../api/types";
import type { TransientState } from "../../storage/storage";
import type { StartupAttempt, StartupRefresh } from "./contracts";

type Context = Scope<
  | "beginDiagnosticAccountChange"
  | "currentStop"
  | "finishSignedOutStartup"
  | "forfeitAllowance"
  | "hasValidApiSession"
  | "isProxyExpired"
  | "latestStop"
  | "logoutInitialized"
  | "operationId"
  | "persisted"
  | "recoverStartupRotation"
  | "refuseForGuard"
  | "releaseProtection"
  | "requiresBlockingGuard"
  | "restoreStartupRoute"
  | "retiredSessionIds"
  | "runStop"
  | "safeRevokeMany"
  | "startupStopRequests"
  | "stopCarriedOut"
  | "withStateMutation",
  "accountSessions" | "proxy"
>;

/** The VPN result stays available while only the remote logout is pending. */
export function currentStop(this: Context): Promise<CommandResult> | undefined {
  return this.latestStop?.id === this.operationId ? this.latestStop.local : undefined;
}

function shouldClearRefusedGuard(context: Context, kept: ProxySession | null): boolean {
  // Without the kill switch, a route which refuses every page only waits for a
  // session which the repair restores.
  return (!kept || context.isProxyExpired(kept)) && !context.requiresBlockingGuard();
}

function pendingRotationRecovery(
  context: Context,
  startup: StartupAttempt,
): Promise<boolean> | undefined {
  const restoredAuth = context.persisted.auth;
  const sessions = context.dependencies.accountSessions;
  if (!restoredAuth || sessions?.status(restoredAuth).kind !== "pending") return;
  if (context.hasValidApiSession()) {
    // The previous right is still valid. Reconcile the stored request in parallel.
    sessions.touch(restoredAuth.accessToken);
    return;
  }
  return context.recoverStartupRotation(startup, restoredAuth, sessions);
}

/** A stop from the previous worker takes priority over any stored session. */
export async function resumeStartup(
  this: Context,
  startup: StartupAttempt,
  operationId: number,
  transient: TransientState,
  recoveryPending: boolean,
  unfinishedStop: StopOrder | null,
): Promise<StartupRefresh> {
  // What refuses to guard the browser, such as another extension holding the proxy,
  // does not keep it from being released.
  if (startup.guardFailure && !unfinishedStop) {
    if (shouldClearRefusedGuard(this, transient.proxySession))
      await this.dependencies.proxy.clear().catch(() => undefined);
    await this.refuseForGuard(startup, startup.guardFailure);
    return;
  }
  if (unfinishedStop === "logout" && this.persisted.auth) {
    this.beginDiagnosticAccountChange();
    void this.runStop((localDone) => this.logoutInitialized(localDone));
    // As for the command itself: the server is not waited for.
    await this.currentStop();
    return;
  }
  if (unfinishedStop) {
    const token = this.persisted.auth?.accessToken;
    const left = [
      ...(transient.proxySession ? [transient.proxySession.id] : []),
      ...this.retiredSessionIds(),
    ];
    try {
      const refused = await this.withStateMutation(() => this.releaseProtection(this.operationId));
      if (refused) throw asError(refused);
      this.stopCarriedOut();
    } catch (error) {
      await this.refuseForGuard(startup, asError(error));
      return;
    }
    void this.safeRevokeMany(left, token);
    // From here on it is the start-up of a browser which is not connected.
    startup.recoveringUnreadStorage = "none";
    transient.proxySession = null;
    transient.retiredSessions = [];
  }
  // An explicit stop may need these stores, but must never restore their
  // credentials or start a replacement connection while it awaits startup.
  if (this.startupStopRequests > 0) {
    await this.forfeitAllowance(startup);
    return;
  }
  const rotation = pendingRotationRecovery(this, startup);
  if (rotation && !(await rotation)) return;
  if (!this.hasValidApiSession()) {
    await this.finishSignedOutStartup(startup, transient);
    return;
  }
  return this.restoreStartupRoute(startup, operationId, transient, recoveryPending);
}
