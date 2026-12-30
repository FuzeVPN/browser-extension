// SPDX-License-Identifier: MPL-2.0

import { ApiError } from "../../api/client";
import type { BillingSubscription, Location, Profile } from "../../api/types";
import { RESTORATION_RETRY_MS } from "../../shared/config";
import { boundedCall } from "../../shared/read-deadline";
import type { AppErrorCode } from "../../shared/state";
import type { AccountCache } from "../../storage/account-cache-storage";
import type { ConnectionRecorder } from "./contracts";
import {
  assertNotAborted,
  LocalError,
  selectLocation,
  isUnauthorized,
  mapError,
  isProxyControlError,
  withCatalogue,
  isPermissionError,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "accountGeneration"
  | "accountRefreshedAt"
  | "accountRevision"
  | "accountUnread"
  | "activeSession"
  | "blockSafety"
  | "captureConnectionObserver"
  | "captureConnectionTrace"
  | "clearInvalidAccount"
  | "committedAccountRevision"
  | "deviceListRevision"
  | "deviceSlotAvailable"
  | "exclusions"
  | "forgetServerDelay"
  | "hydrateAccount"
  | "hydrateAccountBestEffort"
  | "loadLocations"
  | "locationsRequest"
  | "locationsRevision"
  | "monotonicNow"
  | "noteProfileFailure"
  | "operationId"
  | "pendingProfile"
  | "persisted"
  | "preparePreferences"
  | "publish"
  | "receivedCatalog"
  | "requireToken"
  | "restoreCleanupForAccount"
  | "security"
  | "snapshot"
  | "storeAccountCache"
  | "traceConnection"
  | "withStateMutation"
  | "writeSecurity",
  "accountCache" | "api" | "now" | "preferences" | "storage"
>;

export async function hydrateAccount(
  this: Context,
  signal: AbortSignal,
  trace = this.captureConnectionTrace(),
  replacedOwner?: string,
): Promise<boolean> {
  const revision = ++this.accountRevision;
  try {
    assertNotAborted(signal);
    const token = this.requireToken();
    const [profile, subscription] = await withCatalogue(
      Promise.all([
        this.dependencies.api.getProfile(token, signal),
        this.dependencies.api.getSubscription(token, signal),
      ]),
      this.loadLocations(false, undefined, trace),
    );
    return await this.withStateMutation(() =>
      commitHydration(this, { revision, signal, token, profile, subscription, replacedOwner }),
    );
  } catch (error) {
    // Late failures from an old account must not invalidate the current account.
    assertNotAborted(signal);
    if (revision < this.committedAccountRevision) return false;
    // A rolled-back credential fails like a missing one, whichever request it aborted.
    if (!this.persisted.auth) throw new LocalError("unauthorized");
    if (!this.persisted.profile) this.noteProfileFailure(error);
    throw error;
  }
}

interface AccountRead {
  revision: number;
  signal: AbortSignal;
  token: string;
  profile: Profile;
  subscription: BillingSubscription;
  replacedOwner: string | undefined;
}

function isCurrentAccountRead(context: Context, read: AccountRead): boolean {
  assertNotAborted(read.signal);
  if (read.revision < context.committedAccountRevision) return false;
  // A superseded authentication may have rolled back the credential this
  // profile was fetched for. It must never be attached to another one.
  if (!context.persisted.auth) throw new LocalError("unauthorized");
  return context.persisted.auth.accessToken === read.token;
}

function changesAccountOwner(context: Context, profile: Profile): boolean {
  // A stored profile can be stale on first hydration. A live proxy session,
  // however, must never be reassigned to a different account.
  const changed =
    context.persisted.profile !== null && context.persisted.profile.userId !== profile.userId;
  if (context.activeSession && changed) throw new LocalError("unauthorized");
  return changed;
}

function accountLocation(context: Context, selectable: string | null): string | null {
  // Until the first profile of a sign-in, the catalogue shows a default.
  // The location which this account chose before comes first.
  if (!context.persisted.profile && !context.activeSession) selectable = null;
  return (
    selectable ??
    selectLocation(
      context.security.selectedLocationId ?? context.persisted.selectedLocationId,
      context.snapshot.locations,
    )
  );
}

async function commitHydration(context: Context, read: AccountRead): Promise<boolean> {
  if (!isCurrentAccountRead(context, read)) return false;
  const { signal, profile, subscription } = read;
  const ownerChanged = changesAccountOwner(context, profile);
  let selectable = context.snapshot.selectedLocationId;
  if (context.dependencies.preferences && !context.dependencies.preferences.ready(profile.userId)) {
    // Keep the last location across sign-out, until a different account adopts preferences.
    const known = context.persisted.profile?.userId === profile.userId;
    await context.preparePreferences(profile.userId, async () => {
      if (known) return;
      context.persisted = { ...context.persisted, selectedLocationId: null };
      context.security = { ...context.security, selectedLocationId: null };
      await context.writeSecurity();
      selectable = null;
    });
    // An earlier attempt which was refused emptied the list of the proxy and the guard.
    context.exclusions.configure();
    if (context.security.protectionRequested && !context.activeSession)
      await context.blockSafety(context.security.killSwitchEnabled);
    assertNotAborted(signal);
  }
  // A direct sign-in temporarily hides its predecessor. Use that owner for
  // this first hydration, just as a refresh uses the currently stored one.
  const delayOwner = context.persisted.profile?.userId ?? read.replacedOwner;
  if (context.security.retryNotBefore && delayOwner !== profile.userId) {
    context.forgetServerDelay();
    await context.writeSecurity();
    assertNotAborted(signal);
  }
  const selected = accountLocation(context, selectable);
  const persisted = { ...context.persisted, profile, subscription, selectedLocationId: selected };
  if (ownerChanged) delete persisted.pendingDeviceCleanup;
  try {
    await context.dependencies.storage.writePersisted(persisted);
  } catch {
    throw new LocalError("storage_unavailable");
  }
  assertNotAborted(signal);
  context.committedAccountRevision = read.revision;
  context.persisted = persisted;
  context.restoreCleanupForAccount();
  context.accountRefreshedAt = context.dependencies.now();
  context.storeAccountCache();
  publishHydration(context, read, selected, ownerChanged);
  return true;
}

function recoveredProfile(context: Context): boolean {
  return (
    context.pendingProfile !== null &&
    (context.snapshot.error === context.pendingProfile.reason || context.snapshot.error === null) &&
    (context.snapshot.status === "error" || context.snapshot.status === "disconnected") &&
    !context.security.protectionRequested &&
    !context.activeSession
  );
}

function publishHydration(
  context: Context,
  read: AccountRead,
  selectedLocationId: string | null,
  ownerChanged: boolean,
): void {
  // A corrected profile can change the owner without changing the credential.
  // Invalidate reads already in flight before publishing the replacement.
  if (ownerChanged) {
    ++context.accountGeneration;
    ++context.deviceListRevision;
    context.deviceSlotAvailable = false;
  }
  const recovered = recoveredProfile(context);
  context.pendingProfile = null;
  context.publish({
    profile: read.profile,
    subscription: read.subscription,
    selectedLocationId,
    ...(recovered ? { status: "disconnected" as const, error: null, retryAfterSeconds: null } : {}),
    ...(ownerChanged
      ? { devices: [], deviceLimit: null, deviceListIncomplete: false, currentDeviceId: null }
      : {}),
  });
}

const transientProfileErrors: readonly AppErrorCode[] = [
  "storage_unavailable",
  "network_error",
  "request_timeout",
  "invalid_response",
  "rate_limited",
  "proxy_unavailable",
];

function canRetryProfile(reason: AppErrorCode): boolean {
  return (
    transientProfileErrors.includes(reason) ||
    // An interrupted exclusion change waits for the proxy, or for its permission.
    isProxyControlError(reason) ||
    reason === "webrtc_control_unavailable" ||
    // Also what Firefox answers while another extension keeps network prediction on.
    reason === "traffic_guard_failed" ||
    isPermissionError(reason)
  );
}

export function noteProfileFailure(this: Context, error: unknown): void {
  const reason = mapError(error);
  if (!canRetryProfile(reason)) {
    this.pendingProfile = null;
    return;
  }
  const serverDelay = error instanceof ApiError ? (error.retryAfterSeconds ?? 0) : 0;
  const retryAt = this.monotonicNow() + Math.max(RESTORATION_RETRY_MS, serverDelay * 1_000);
  const pending = (this.pendingProfile ??= {
    reason,
    retryAt,
    automatic: true,
    running: null,
  });
  pending.reason = reason;
  pending.retryAt = Math.max(pending.retryAt, retryAt);
}

/** Keeps the last refresh for the workers which follow; a failure only costs them a read. */
export function storeAccountCache(this: Context): void {
  const userId = this.persisted.profile?.userId;
  const cache = this.dependencies.accountCache;
  if (!cache || !userId || this.accountRefreshedAt === null || !this.receivedCatalog) return;
  try {
    void cache
      .write(userId, { locations: this.receivedCatalog, refreshedAt: this.accountRefreshedAt })
      .catch(() => undefined);
  } catch {
    /* Local caching cannot affect account operations. */
  }
}

/**
 * Workers follow one another for as long as protection waits. Where the browser refuses
 * to keep what one of them read, each would ask the API again: only the popup does then.
 */
export async function hydrateWaitingAccount(
  this: Context,
  kept: AccountCache | null,
  observer: ConnectionRecorder | undefined,
): Promise<void> {
  const userId = this.persisted.profile?.userId;
  const cache = this.dependencies.accountCache;
  if (cache && userId) {
    const refreshedAt = this.dependencies.now();
    const write = cache.write(userId, kept ?? { locations: [], refreshedAt });
    this.accountUnread = boundedCall(write).then(
      () => false,
      () => true,
    );
    if (await this.accountUnread) return;
  }
  await this.hydrateAccountBestEffort(observer);
}

export async function hydrateAccountBestEffort(
  this: Context,
  observer = this.captureConnectionObserver(),
): Promise<void> {
  const signal = this.accountAbort.signal;
  try {
    await this.hydrateAccount(signal, this.captureConnectionTrace(this.operationId, observer));
  } catch (error) {
    if (
      !signal.aborted &&
      !this.persisted.profile &&
      this.persisted.auth &&
      !isUnauthorized(error)
    ) {
      if (!this.security.protectionRequested && !this.activeSession)
        this.publish({
          status: "error",
          error: mapError(error),
          retryAfterSeconds: error instanceof ApiError ? (error.retryAfterSeconds ?? null) : null,
        });
    }
    if (!signal.aborted && isUnauthorized(error)) {
      // A foreground login or explicit stop can take over during this background purge.
      await this.clearInvalidAccount("unauthorized").catch((failure: unknown) => {
        if (!(failure instanceof DOMException && failure.name === "AbortError")) throw failure;
      });
    }
  }
}

export async function refreshEntitlement(
  this: Context,
  signal: AbortSignal,
  trace = this.captureConnectionTrace(),
): Promise<void> {
  const revision = ++this.accountRevision;
  try {
    assertNotAborted(signal);
    const token = this.requireToken();
    const subscription = await withCatalogue(
      this.dependencies.api.getSubscription(token, signal),
      this.loadLocations(false, undefined, trace),
    );
    await this.withStateMutation(async () => {
      assertNotAborted(signal);
      if (revision < this.committedAccountRevision) return;
      const persisted = { ...this.persisted, subscription };
      await this.dependencies.storage.writePersisted(persisted);
      assertNotAborted(signal);
      this.committedAccountRevision = revision;
      this.persisted = persisted;
      this.publish({ subscription });
    });
  } catch (error) {
    assertNotAborted(signal);
    if (revision < this.committedAccountRevision) return;
    throw error;
  }
}

export function loadLocations(
  this: Context,
  force = false,
  rejectedLocationId?: string,
  trace = this.captureConnectionTrace(),
): Promise<Location[]> {
  if (!force && this.locationsRequest?.revision === this.locationsRevision)
    return this.locationsRequest.promise;
  const token = this.requireToken();
  const revision = ++this.locationsRevision;
  const signal = this.accountAbort.signal;
  const previousSelection = this.snapshot.selectedLocationId;
  const initialCatalog = this.snapshot.locationsStatus === "idle";
  const promise = fetchCatalog(this, {
    token,
    revision,
    signal,
    previousSelection,
    initialCatalog,
    rejectedLocationId,
    trace,
  });
  this.locationsRequest = { revision, promise };
  void promise
    .finally(() => {
      if (this.locationsRequest?.revision === revision) this.locationsRequest = null;
    })
    .catch(() => undefined);
  return promise;
}

interface CatalogRead {
  token: string;
  revision: number;
  signal: AbortSignal;
  previousSelection: string | null;
  initialCatalog: boolean;
  rejectedLocationId: string | undefined;
  trace: ConnectionRecorder;
}

async function fetchCatalog(context: Context, read: CatalogRead): Promise<Location[]> {
  const { signal, token, revision, rejectedLocationId } = read;
  const assertOwner = () => {
    assertNotAborted(signal);
    if (context.persisted.auth?.accessToken !== token)
      throw new DOMException("Catalog owner changed", "AbortError");
  };
  const latestCatalog = async () => {
    // A refusal invalidates older GETs. Their callers must observe the replacement
    // catalog before choosing Auto, without publishing stale rows or stale errors.
    if (context.locationsRequest?.revision !== revision) await context.locationsRequest?.promise;
    assertOwner();
    return context.snapshot.locations;
  };
  try {
    await context.withStateMutation(() => {
      assertOwner();
      if (revision === context.locationsRevision)
        context.publish({ locationsStatus: "loading", locationsError: null });
    });
    assertOwner();
    const received = await context.dependencies.api.getLocations(signal);
    const locations = rejectedLocationId
      ? received.filter((location) => location.id !== rejectedLocationId)
      : received;
    await context.withStateMutation(() => {
      assertOwner();
      if (revision !== context.locationsRevision) return;
      publishCatalog(context, read, received, locations);
    });
    assertOwner();
    return revision === context.locationsRevision ? locations : await latestCatalog();
  } catch (caught) {
    assertOwner();
    if (revision !== context.locationsRevision) return latestCatalog();
    // This request carries no credential: its refusal says nothing about the account.
    const error =
      caught instanceof ApiError && isUnauthorized(caught)
        ? new ApiError("server_error", 503)
        : caught;
    await context.withStateMutation(() => {
      assertOwner();
      if (revision === context.locationsRevision)
        // Previous rows stay visible; connection still requires fresh entitlement.
        context.publish({ locationsStatus: "error", locationsError: mapError(error) });
    });
    throw error;
  }
}

function mayChooseFallback(context: Context, read: CatalogRead): boolean {
  // Preserve a live/retry target or any selection changed during this request.
  return (
    !context.activeSession &&
    !context.security.protectionRequested &&
    (read.initialCatalog || read.previousSelection === null) &&
    context.snapshot.selectedLocationId === read.previousSelection
  );
}

function publishCatalog(
  context: Context,
  read: CatalogRead,
  received: Location[],
  locations: Location[],
): void {
  // The cache keeps the whole response, including any refused location.
  context.receivedCatalog = received;
  context.storeAccountCache();
  const chooseFallback = mayChooseFallback(context, read);
  context.publish({
    locations,
    locationsStatus: "ready",
    locationsError: null,
    ...(chooseFallback
      ? {
          selectedLocationId: selectLocation(
            context.snapshot.selectedLocationId ??
              // During a sign-in, whose choice is stored is not known yet.
              (context.persisted.profile ? context.security.selectedLocationId : null),
            locations,
          ),
        }
      : {}),
  });
  context.traceConnection(
    {
      event: "catalog",
      count: locations.length,
      selectedPresent: locations.some(
        (location) => location.id === context.snapshot.selectedLocationId,
      ),
    },
    read.trace,
  );
}
