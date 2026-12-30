// SPDX-License-Identifier: MPL-2.0

import type { Location, ProxySession } from "../../api/types";
import type { TransientState } from "../../storage/storage";
import type { SecurityState } from "../../shared/security";
import { boundedRead } from "../../shared/read-deadline";
import { fromStorage, isSilence, securityKey } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "creationCleanupUntil"
  | "forgetTemporaryGuard"
  | "historicalCleanupUncertain"
  | "historicalCleanupUntil"
  | "localDelay"
  | "locationMetadata"
  | "persistSecurity"
  | "proxyCreations"
  | "retiredSessions"
  | "retryClock"
  | "security"
  | "sessionLocations"
  | "sessionRenewals"
  | "snapshot"
  | "storedSecurity"
  | "storedSecurityKey"
  | "temporaryGuardMarker"
  | "temporaryGuardRecorded"
  | "writeSecurity"
  | "writeTransient",
  "now" | "securityStorage" | "storage"
>;

/**
 * The security state as stored: the cleanup marker goes with the time it ends at, and
 * the cause of a retry with that retry.
 */
export function storedSecurity(this: Context, state: SecurityState = this.security): SecurityState {
  const stored = { ...state };
  if (this.retryClock?.deadline === stored.retryNotBefore)
    stored.retryAfterMs = this.retryClock.duration;
  else delete stored.retryAfterMs;
  const { nextRetryAt, proxyCreationUncertainUntil } = stored;
  if (proxyCreationUncertainUntil) this.localDelay("creation", proxyCreationUncertainUntil);
  if (nextRetryAt && nextRetryAt !== proxyCreationUncertainUntil)
    stored.nextRetryAfterMs = this.localDelay("retry", nextRetryAt).duration;
  else delete stored.nextRetryAfterMs;
  // The cause of a retry goes with that retry.
  if (nextRetryAt === null) delete stored.retryCause;
  delete stored.proxyCleanupUncertainUntil;
  if (!stored.proxyCleanupUncertain) return stored;
  const until = Math.max(
    this.historicalCleanupUncertain ? (this.historicalCleanupUntil ?? 0) : 0,
    this.proxyCreations.size > 0 ? this.creationCleanupUntil : 0,
  );
  if (until > 0) stored.proxyCleanupUncertainUntil = until;
  return stored;
}

export async function clearTransientCredentials(this: Context): Promise<void> {
  this.retiredSessions = this.retiredSessions.filter(
    ({ expiresAt }) => Date.parse(expiresAt) > this.dependencies.now(),
  );
  if (this.retiredSessions.length === 0) {
    await this.dependencies.storage.clearTransient();
    return;
  }
  // Keep only IDs for later cleanup, never usable proxy credentials.
  await this.writeTransient({
    proxySession: null,
    refreshAttempts: 0,
    retiredSessions: this.retiredSessions,
  });
}

export function locationMetadata(this: Context, session: ProxySession | null): Location | null {
  if (!session) return null;
  const location =
    this.snapshot.locations.find((location) => location.id === session.locationId) ??
    this.sessionLocations.get(session) ??
    (this.snapshot.activeLocation?.id === session.locationId ? this.snapshot.activeLocation : null);
  if (location) this.sessionLocations.set(session, location);
  return location;
}

export async function writeTransient(this: Context, state: TransientState): Promise<void> {
  await this.dependencies.storage.writeTransient({
    ...state,
    activeLocation: state.proxySession
      ? (state.activeLocation ?? this.locationMetadata(state.proxySession))
      : null,
  });
  if (state.proxySession)
    this.sessionRenewals.set(state.proxySession, {
      refreshAttempts: state.refreshAttempts,
      ...(state.refreshRetryAt === undefined ? {} : { refreshRetryAt: state.refreshRetryAt }),
    });
}

/** A failed read leaves the origin unknown. Retry before inferring user intent. */
export async function temporaryGuardRecorded(this: Context): Promise<boolean> {
  if (this.temporaryGuardMarker !== null) return this.temporaryGuardMarker;
  const read = this.dependencies.securityStorage.readTemporaryGuard?.();
  const recorded = read ? await boundedRead(read) : false;
  this.temporaryGuardMarker ??= recorded;
  return this.temporaryGuardMarker;
}

export async function recordTemporaryGuard(this: Context): Promise<void> {
  if (this.temporaryGuardMarker === true) return;
  const written = await this.dependencies.securityStorage.writeTemporaryGuard?.(true).then(
    () => true,
    () => false,
  );
  // An unrecorded guard stays unknown: the next worker reads it as before.
  this.temporaryGuardMarker = written ? true : null;
}

/** The guard was released, or protection now owns it: the record no longer applies. */
export async function forgetTemporaryGuard(this: Context): Promise<void> {
  if (!(await this.temporaryGuardRecorded().catch(() => false))) return;
  const cleared = await this.dependencies.securityStorage.writeTemporaryGuard?.(false).then(
    () => true,
    () => false,
  );
  // A clear may have reached disk even if its verification failed. Do not reuse
  // the old marker for a later disconnected transaction.
  this.temporaryGuardMarker = cleared ? false : null;
}

export async function writeSecurity(this: Context): Promise<void> {
  // A guard which protection now owns is no longer temporary.
  if (this.security.protectionRequested) await this.forgetTemporaryGuard();
  await fromStorage(this.persistSecurity());
}

/** A record which is not read back in time was accepted: its retry needs an alarm all the same. */
export async function writeRetryRecord(this: Context): Promise<void> {
  await this.writeSecurity().catch((error: unknown) => {
    if (!isSilence(error)) throw error;
  });
}

/**
 * Writes the security state unless storage already holds exactly it. Most
 * authorizations change nothing of it, the one which confirms a restored session at
 * each start among them: each would otherwise cost a write and its verification.
 */
export async function persistSecurity(this: Context): Promise<void> {
  const stored = this.storedSecurity();
  const key = securityKey(stored);
  if (key === this.storedSecurityKey) return;
  // Unknown while the write is in doubt: the next one is made whatever it holds.
  this.storedSecurityKey = null;
  await this.dependencies.securityStorage.write(stored);
  this.storedSecurityKey = key;
}
