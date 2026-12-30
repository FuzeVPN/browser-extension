// SPDX-License-Identifier: MPL-2.0

import { STARTUP_PREFLIGHT_TIMEOUT_MS } from "../../shared/config";
import { withReadDeadline } from "../../shared/read-deadline";
import type { AccountCache } from "../../storage/account-cache-storage";
import type { Scope } from "./context";

type Context = Scope<"accountRefreshedAt" | "persisted" | "receivedCatalog", "accountCache">;

/** What an earlier worker kept for the account in storage; never throws. */
export async function restoreAccountCache(this: Context): Promise<AccountCache | null> {
  const userId = this.persisted.profile?.userId;
  if (!userId || !this.persisted.auth) return null;
  // What this worker received itself is at least as recent as what it stored.
  if (this.accountRefreshedAt !== null && this.receivedCatalog)
    return { locations: this.receivedCatalog, refreshedAt: this.accountRefreshedAt };
  const cache = this.dependencies.accountCache;
  if (!cache) return null;
  try {
    // Bound the entire lookup, including any wait for earlier cache operations.
    return await withReadDeadline(STARTUP_PREFLIGHT_TIMEOUT_MS, (wait) => wait(cache.read(userId)));
  } catch {
    // An unreadable cache is no cache: the account is read from the API.
    return null;
  }
}

/** Nothing kept for an account outlives it, in this worker or the next. */
export function forgetAccountCache(this: Context): void {
  this.accountRefreshedAt = null;
  this.receivedCatalog = null;
  try {
    void this.dependencies.accountCache?.clear().catch(() => undefined);
  } catch {
    /* Local caching cannot affect account operations. */
  }
}
