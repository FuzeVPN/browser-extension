// SPDX-License-Identifier: MPL-2.0

import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../shared/config";
import { MAX_LIMITED_RETRIES } from "../../shared/security";
import { withReadDeadline, type WaitForRead } from "../../shared/read-deadline";
import { persistently } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "apiSessionExpiry"
  | "exclusions"
  | "isProxyExpired"
  | "readStandingAllowance"
  | "restorationRetryAt"
  | "retryDelay"
  | "security"
  | "startupProxyFailureOverflow"
  | "startupProxyFailures"
  | "startupStopRequests"
  | "startupStorageLoaded"
  | "startupStorageRecovery"
  | "stopOrder"
  | "writeRetryRecord",
  | "alarms"
  | "now"
  | "preferences"
  | "proxy"
  | "safety"
  | "securityStorage"
  | "startupPreflightTimeoutMs"
  | "storage"
>;

/** Whether it has answered, or does within a second when no stop waits for it. */
export async function answersNow(this: Context, late: Promise<void>): Promise<boolean> {
  const patience = this.startupStopRequests > 0 ? 0 : STARTUP_PREFLIGHT_TIMEOUT_MS;
  return withReadDeadline(patience, (wait) => wait(late)).then(
    () => true,
    () => false,
  );
}

/**
 * A restoration which a browser call or a local store stopped, by a refusal or a silence,
 * is made again by an alarm, as often as a connection which they stop. The browser stays
 * blocked meanwhile. A reader which tried in between leaves that alarm its time.
 */
export async function scheduleRestoration(
  this: Context,
  scheduledAt: number | null,
): Promise<void> {
  const used = this.security.limitedRetries ?? 0;
  const pending = scheduledAt !== null && scheduledAt > this.dependencies.now();
  if (!pending && used >= MAX_LIMITED_RETRIES) return;
  const retryAt = pending ? scheduledAt : this.dependencies.now() + this.retryDelay(used);
  if (!pending) this.security = { ...this.security, limitedRetries: used + 1 };
  try {
    await persistently(async () => {
      await this.writeRetryRecord();
      await this.dependencies.alarms.scheduleReconnect(retryAt);
    });
    this.restorationRetryAt = retryAt;
  } catch {
    // Without its record or its alarm, the next command or event tries again.
  }
}

/**
 * Before anything is touched, on the first restoration of a worker: whether the
 * protected connection which storage describes is still exactly in place. The account,
 * the unexpired session, the saved exclusions, the proxy configuration and the rules
 * are read; nothing is written. Any doubt, or a platform which cannot attest its
 * rules, answers no: the guard is then closed first, as it always was. So does a
 * read which has not answered within its deadline: what it would say is given up, and
 * the allowance does not stand unchecked meanwhile. Never throws.
 */
export async function allowanceStandsAtStartup(this: Context): Promise<boolean> {
  if (!this.dependencies.safety.verifyAllowance) return false;
  // An expired preflight must not start a later read of the policy once restoration
  // has handed it to user edits. Share the deadline across all three read stages.
  const found = await withReadDeadline(
    this.dependencies.startupPreflightTimeoutMs ?? STARTUP_PREFLIGHT_TIMEOUT_MS,
    (wait) => this.readStandingAllowance(wait),
  );
  return found && this.startupStopRequests === 0;
}

function hasStartupConflict(controller: Context): boolean {
  return (
    controller.startupStorageLoaded ||
    controller.startupStorageRecovery !== "none" ||
    controller.startupStopRequests > 0 ||
    controller.startupProxyFailures.length > 0 ||
    controller.startupProxyFailureOverflow
  );
}

function hasStableExclusions(controller: Context): boolean {
  return !controller.exclusions.pending && !controller.exclusions.getState().error;
}

export async function readStandingAllowance(this: Context, wait: WaitForRead): Promise<boolean> {
  const safety = this.dependencies.safety;
  if (!safety.verifyAllowance || hasStartupConflict(this)) return false;
  try {
    const [persisted, transient] = await wait(
      Promise.all([
        this.dependencies.storage.readPersisted(wait, false),
        this.dependencies.storage.readTransient(),
      ]),
    );
    const session = transient.proxySession;
    if (
      !session ||
      this.isProxyExpired(session) ||
      !persisted.auth ||
      !persisted.profile ||
      this.apiSessionExpiry(persisted.auth) <= this.dependencies.now()
    )
      return false;
    // A stored session implies a stored security state: this read migrates nothing.
    const [security, ownsPreferences, stopOrder] = await wait(
      Promise.all([
        this.dependencies.securityStorage.read(
          persisted.autoConnect,
          persisted.selectedLocationId,
          false,
        ),
        this.dependencies.preferences?.matches(persisted.profile.userId) ?? true,
        this.dependencies.securityStorage.readStopOrder?.() ?? null,
        // Restoration joins any policy read already in flight if this stage expires.
        this.exclusions.initialize(),
      ]),
    );
    if (
      !ownsPreferences ||
      (stopOrder && this.stopOrder !== null) ||
      !security?.protectionRequested ||
      !hasStableExclusions(this)
    )
      return false;
    const [configured, attested] = await wait(
      Promise.all([
        this.dependencies.proxy.isActiveConfiguration(session),
        safety.verifyAllowance(security.killSwitchEnabled, security.webRtcProtectionEnabled),
      ]),
    );
    return configured && attested;
  } catch {
    return false;
  }
}
