// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../api/types";
import type { LocalCommit, PersistedState } from "../../storage/storage";
import type { SecurityState } from "../../shared/security";
import { withoutLocationRefusal, assertNotAborted, LocalError, securityKey } from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "assertCurrent"
  | "assertNoProxyRefusal"
  | "assertNoStartupStop"
  | "commitLocationSelection"
  | "isProxyExpired"
  | "persisted"
  | "proxyControlRevision"
  | "security"
  | "storedSecurity"
  | "storedSecurityKey"
  | "writeSecurity",
  "preferences" | "proxy" | "securityStorage" | "storage"
>;

/**
 * Caller holds stateMutation. Only a verified session or a definitive server_full
 * refusal decides the new target and mode. A refusal retains the predecessor.
 */
export async function commitActiveSelection(
  this: Context,
  locationId: string,
  automatic: boolean,
  id: number,
  session: ProxySession | null,
): Promise<void> {
  const preferences = this.dependencies.preferences;
  if (!preferences?.selectLocation) throw new LocalError("storage_unavailable");
  const owner = this.persisted.profile?.userId;
  const controlRevision = this.proxyControlRevision;
  const verify = () => {
    this.assertCurrent(id);
    if (!owner || owner !== this.persisted.profile?.userId || !preferences.ready(owner))
      throw new LocalError("storage_unavailable");
    if (session) {
      this.assertNoStartupStop();
      this.assertNoProxyRefusal(session);
      if (this.isProxyExpired(session)) throw new LocalError("session_expired");
    }
  };
  await preferences.selectLocation(automatic, async (save, restore) => {
    verify();
    await this.commitLocationSelection(locationId, save, restore, {
      verify,
      controlRevision,
      full: session === null,
    });
  });
  verify();
}

/** While holding both queues, save the target and its mode in a single local write. */
export async function commitLocationSelection(
  this: Context,
  locationId: string,
  save: LocalCommit,
  restore: LocalCommit,
  active?: { verify(): void; controlRevision: number; full: boolean },
): Promise<void> {
  const previousAccount = this.persisted;
  const previousSecurity = this.security;
  const account = {
    ...previousAccount,
    selectedLocationId: locationId,
    ...(active && !active.full ? { autoConnect: true } : {}),
  };
  const select = (state: SecurityState) =>
    withoutLocationRefusal({
      ...state,
      selectedLocationId: locationId,
      capacityBlockedLocationId: active?.full ? locationId : null,
      ...(active?.full ? { retrySuspended: true, nextRetryAt: null } : {}),
    });
  const security = select(previousSecurity);
  const write = async (target: PersistedState, state: SecurityState, commit: LocalCommit) => {
    const stored = this.storedSecurity(state);
    this.storedSecurityKey = null;
    await this.dependencies.storage.writePersisted(target, (accountEntries) =>
      this.dependencies.securityStorage.write(stored, (securityEntries) =>
        commit({ ...accountEntries, ...securityEntries }),
      ),
    );
    this.storedSecurityKey = securityKey(stored);
  };
  const change = { written: false, verified: false };
  try {
    await write(account, security, async (entries) => {
      active?.verify();
      await save(entries);
      change.written = true;
    });
    change.verified = true;
    // The final control check also covers events that arrived during storage I/O.
    if (active && !active.full) {
      let revision = active.controlRevision;
      while (revision !== this.proxyControlRevision) {
        revision = this.proxyControlRevision;
        await this.dependencies.proxy.assertControllable();
        active.verify();
      }
    }
    active?.verify();
  } catch (error) {
    // Verification can fail after storage.set resolved. Undo the whole change before
    // another selection, favourite edit or account reset can run.
    if (change.written && this.persisted === previousAccount)
      await write(previousAccount, previousSecurity, restore).catch(() => undefined);
    if (change.verified) throw error;
    active?.verify();
    throw new LocalError("storage_unavailable");
  }
  // Logout can clear the account before acquiring this lock. The completion of an
  // older selection must not restore it or overwrite a newer protection decision.
  if (this.persisted === previousAccount) this.persisted = account;
  if (this.security === previousSecurity) this.security = security;
  // What replaced it without this lock, an alarm which corrects its deadline for instance,
  // decides of no location: the choice which this account has just stored stands.
  else if (this.persisted === account) this.security = select(this.security);
}

export async function persistLocationTarget(
  this: Context,
  locationId: string,
  signal: AbortSignal,
): Promise<void> {
  const previousAccount = this.persisted;
  const account = { ...previousAccount, selectedLocationId: locationId };
  this.persisted = account;
  try {
    await this.dependencies.storage.writePersisted(account);
  } catch (error) {
    if (this.persisted === account) this.persisted = previousAccount;
    throw error;
  }
  assertNotAborted(signal);
  const previousSecurity = this.security;
  const security = withoutLocationRefusal({
    ...previousSecurity,
    selectedLocationId: locationId,
    capacityBlockedLocationId: null,
  });
  this.security = security;
  try {
    await this.writeSecurity();
  } catch (error) {
    // The stored target is still the previous one: a selection which could not be
    // saved must not become the target of the next attempt either.
    if (this.security === security) this.security = previousSecurity;
    if (this.persisted === account) {
      this.persisted = previousAccount;
      await this.dependencies.storage.writePersisted(previousAccount).catch(() => undefined);
    }
    throw error;
  }
}
