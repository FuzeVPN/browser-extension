// SPDX-License-Identifier: MPL-2.0

import {
  ApiError,
  ProxyCreationUncertainError,
  isDefinitiveProxyCreationRejection,
} from "../../api/client";
import { withClockLag, type DeviceList, type Location, type ProxySession } from "../../api/types";
import type { AppSnapshot } from "../../shared/state";
import type { PendingProxyCreation, ServerClock, ThrottledCreation } from "./contracts";
import {
  assertNotAborted,
  LocalError,
  DeviceRecoveryExhaustedError,
  SelectionSupersededError,
  isCapacityApiError,
  mapError,
  significantLag,
  isRepairedByNextAttempt,
} from "./support";
import type { Scope } from "./context";

type Context = Scope<
  | "accountAbort"
  | "activeSession"
  | "assertCreationDue"
  | "assertCurrent"
  | "assertSelectionOwner"
  | "authorizedSessionId"
  | "blockSafety"
  | "captureConnectionTrace"
  | "clearCreationMarker"
  | "clearTransientCredentials"
  | "correctClock"
  | "createSignedProxySessionAttempt"
  | "creationDelay"
  | "creationSequence"
  | "credentialsAllowed"
  | "deviceListRevision"
  | "deviceSessionRevision"
  | "ensureBrowserDevice"
  | "followServerClock"
  | "forgetCompletedToken"
  | "handleCapacityRejection"
  | "isSelectionSuperseded"
  | "locationMetadata"
  | "monotonicNow"
  | "operationId"
  | "persistCreationIntent"
  | "persisted"
  | "proxyCreations"
  | "publish"
  | "publishDeviceList"
  | "recordUnknownCreation"
  | "requireToken"
  | "requireUserId"
  | "requiresBlockingGuard"
  | "rotateRejectedIdentity"
  | "security"
  | "sessionLocations"
  | "settleAbandonedCreation"
  | "snapshot"
  | "trackCreatedSession"
  | "withStateMutation"
  | "writeSecurity",
  "alarms" | "api" | "identity" | "now" | "proxy"
>;

// The successful POST can itself fill the server and remove it from a concurrent GET.
function creationLocation(
  context: Context,
  locationId: string,
  retainedLocation?: Location,
): Location | null {
  return (
    context.snapshot.locations.find((candidate) => candidate.id === locationId) ??
    (retainedLocation?.id === locationId ? retainedLocation : null) ??
    (context.activeSession?.locationId === locationId
      ? context.locationMetadata(context.activeSession)
      : null)
  );
}

function creationOwnerCheck(
  context: Context,
  id: number,
  token: string,
  userId: string,
  signal?: AbortSignal,
): () => void {
  const assertOwner = () => {
    context.assertCurrent(id);
    if (signal) assertNotAborted(signal);
    if (
      context.persisted.auth?.accessToken !== token ||
      context.persisted.profile?.userId !== userId
    )
      throw new DOMException("Account request superseded", "AbortError");
  };
  return assertOwner;
}

function deviceRecoveryStep(
  error: ApiError,
  proofRetried: boolean,
  clock: ServerClock,
  correctedBeforeAttempt: boolean,
): "limit" | "retry-proof" | "retry-clock" | "rotate" | "verify" {
  if (error.status < 400 || error.status >= 500 || error.status === 401) throw error;
  if (error.code === "device_limit") return "limit";
  if (error.code === "device_proof_replayed" && !proofRetried) return "retry-proof";
  // That refusal gave the time by which the next proof is dated.
  if (clock.corrected !== correctedBeforeAttempt) return "retry-clock";
  if (error.code === "device_identity_revoked" || error.code === "invalid_device") return "rotate";
  return "verify";
}

function assertDeviceRemoved(listing: DeviceList, deviceId: string): void {
  // A display-only omission or an unreadable ID cannot prove removal.
  if (
    listing.devices.some((device) => device.deviceId === deviceId) ||
    listing.omittedDeviceIds?.some((omitted) => omitted === null || omitted === deviceId)
  )
    throw new LocalError("proxy_unavailable");
}

export async function createSignedProxySession(
  this: Context,
  locationId: string,
  signal?: AbortSignal,
  retainedLocation?: Location,
  trace = this.captureConnectionTrace(),
  selectionRevision?: number,
  requestedMode?: boolean,
  knownLag = 0,
): Promise<ProxySession> {
  const token = this.requireToken();
  const userId = this.requireUserId();
  this.assertCreationDue();
  const location = creationLocation(this, locationId, retainedLocation);
  const id = this.operationId;
  const assertOwner = creationOwnerCheck(this, id, token, userId, signal);
  // For this call only: the clock may be put right before the next one.
  const clock: ServerClock = { lag: significantLag(knownLag), corrected: false };
  let proofRetried = false;
  let rotated = false;
  // One turn for each of these three repairs, and one more to succeed.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { corrected } = clock;
    const recovery = await this.dependencies.identity.getRecovery(userId);
    assertOwner();
    if (recovery.exhausted) throw new DeviceRecoveryExhaustedError();
    let deviceId: string | null = null;
    try {
      deviceId = await this.ensureBrowserDevice(userId, token, signal);
      assertOwner();
      this.assertSelectionOwner(selectionRevision, locationId);
      const session = await this.createSignedProxySessionAttempt(
        locationId,
        deviceId,
        clock,
        signal,
        trace,
        selectionRevision,
      );
      if (location) this.sessionLocations.set(session, location);
      return session;
    } catch (error) {
      assertOwner();
      if (isCapacityApiError(error)) {
        if (
          await this.handleCapacityRejection(
            error,
            locationId,
            id,
            trace,
            selectionRevision,
            requestedMode,
          )
        )
          throw new SelectionSupersededError();
        throw error;
      }
      if (!(error instanceof ApiError)) throw error;
      const step = deviceRecoveryStep(error, proofRetried, clock, corrected);
      if (step === "limit") {
        const pending = await this.dependencies.identity.getRecovery(userId);
        assertOwner();
        throw pending.pending ? new LocalError("device_revoked_limit") : error;
      }
      if (step === "retry-proof") {
        proofRetried = true;
        continue;
      }
      if (step === "retry-clock") continue;
      const listRevision = this.deviceListRevision;
      const displayedDevices = this.snapshot.devices;
      let confirmedList: DeviceList | undefined;
      if (error.code === "not_found" && deviceId) {
        const listing = await this.dependencies.api.getDevices(token, signal);
        assertOwner();
        assertDeviceRemoved(listing, deviceId);
        confirmedList = listing;
      } else if (step !== "rotate") throw error;
      const expectedDeviceId = deviceId ?? (await this.dependencies.identity.getDeviceId(userId));
      assertOwner();

      await this.rotateRejectedIdentity({
        userId,
        expectedDeviceId,
        assertOwner,
        rotated,
        listRevision,
        displayedDevices,
        confirmedList,
      });
      rotated = true;
    }
  }
  throw new DeviceRecoveryExhaustedError();
}

type DeviceRecoveryContext = Scope<
  "deviceDatabaseOpened" | "isCurrent" | "operationId" | "persisted" | "withStateMutation",
  "identity"
>;

export async function allowExplicitDeviceRecovery(this: DeviceRecoveryContext): Promise<boolean> {
  const userId = this.persisted.profile?.userId;
  if (!userId) return true;
  const id = this.operationId;
  await this.deviceDatabaseOpened();
  return this.withStateMutation(async () => {
    if (!this.isCurrent(id) || this.persisted.profile?.userId !== userId) return false;
    const deviceId = await this.dependencies.identity.getDeviceId(userId);
    if (!this.isCurrent(id)) return false;
    await this.dependencies.identity.allowRecoveryRetry(userId, deviceId);
    return this.isCurrent(id);
  });
}

export function rotateRejectedIdentity(
  this: Context,
  {
    userId,
    expectedDeviceId,
    assertOwner,
    rotated,
    listRevision,
    displayedDevices,
    confirmedList,
  }: {
    userId: string;
    expectedDeviceId: string | null;
    assertOwner: () => void;
    rotated: boolean;
    listRevision: number;
    displayedDevices: AppSnapshot["devices"];
    confirmedList?: DeviceList;
  },
): Promise<void> {
  return this.withStateMutation(async () => {
    assertOwner();
    if ((await this.dependencies.identity.getDeviceId(userId)) !== expectedDeviceId)
      throw new DOMException("Device identity superseded", "AbortError");
    assertOwner();
    // Never fall back to credentials issued for a rejected device, even if
    // a later enrollment fails for a transient reason.
    this.deviceSessionRevision += 1;
    this.credentialsAllowed = false;
    this.authorizedSessionId = null;
    this.activeSession = null;
    this.publish({ protected: false, activeLocationId: null });
    await this.blockSafety(this.security.killSwitchEnabled);
    assertOwner();
    if (!this.requiresBlockingGuard()) await this.dependencies.proxy.clear();
    await this.clearTransientCredentials();
    await this.dependencies.alarms.clearAll();
    assertOwner();
    this.security = { ...this.security, retrySuspended: false, nextRetryAt: null };
    await this.writeSecurity();
    assertOwner();
    const pending = await this.dependencies.identity.getRecovery(userId);
    assertOwner();
    if (rotated || pending.pending) {
      await this.dependencies.identity.markRecoveryExhausted(userId, expectedDeviceId);
      assertOwner();
      throw new DeviceRecoveryExhaustedError();
    }
    if (!(await this.dependencies.identity.beginRecovery(userId, expectedDeviceId)))
      throw new DOMException("Device identity superseded", "AbortError");
    assertOwner();
    const noNewerList =
      listRevision === this.deviceListRevision || displayedDevices === this.snapshot.devices;
    ++this.deviceListRevision;
    // Use the same evidence of removal for the list before appending the
    // replacement. A newer published list already owns its own rows.
    if (confirmedList && noNewerList) this.publishDeviceList(confirmedList, null, null);
    else this.publish({ currentDeviceId: null, error: null });
  });
}

/**
 * A refusal which carries the time of the server tells whether the date of the proof is
 * what was refused. Returns whether that proof is to be signed again, which is done once.
 */
export function correctClock(
  this: Context,
  clock: ServerClock,
  error: unknown,
  signedAt: number,
  requestedAt: number,
): boolean {
  if (
    !(error instanceof ApiError) ||
    error.code !== "device_proof_invalid" ||
    error.serverTime === undefined
  )
    return false;
  // As for a session: the refusal follows the request, on a clock which may have gone back.
  const lag = error.serverTime - Math.min(requestedAt, this.dependencies.now());
  if (this.activeSession) this.followServerClock(this.activeSession, lag);
  if (clock.corrected || significantLag(error.serverTime - signedAt) === 0) return false;
  clock.corrected = true;
  clock.lag = significantLag(lag);
  return true;
}

function pendingCreation(
  token: string,
  sequence: number,
): { creation: PendingProxyCreation; finish: () => void } {
  let finish!: () => void;
  const creation: PendingProxyCreation = {
    token,
    sequence,
    settled: new Promise<void>((resolve) => {
      finish = resolve;
    }),
    outcome: "pending",
  };
  return { creation, finish };
}

function rememberCreationDelay(
  context: Context,
  sent: boolean,
  error: unknown,
): ApiError | undefined {
  if (
    sent &&
    error instanceof ApiError &&
    (error.status === 429 || (error.status === 503 && error.code === "capacity_unavailable"))
  ) {
    if (error.retryAfterSeconds)
      context.creationDelay.set(error, context.monotonicNow() + error.retryAfterSeconds * 1_000);
    return error;
  }
  return undefined;
}

function abandonedThrottle(
  sent: boolean,
  signal: AbortSignal | undefined,
  error: unknown,
): ApiError | undefined {
  if (
    sent &&
    signal?.aborted &&
    error instanceof ApiError &&
    (error.status === 429 || isCapacityApiError(error))
  )
    return error;
  return undefined;
}

function throttleCode(error: ApiError): ThrottledCreation["code"] {
  return isCapacityApiError(error) ? error.code : "rate_limited";
}

export async function createSignedProxySessionAttempt(
  this: Context,
  locationId: string,
  deviceId: string,
  clock: ServerClock,
  signal?: AbortSignal,
  trace = this.captureConnectionTrace(),
  selectionRevision?: number,
): Promise<ProxySession> {
  const token = this.requireToken();
  const userId = this.requireUserId();
  const account = this.accountAbort.signal;
  // Renewed before anything is sent: a failure here leaves no creation in doubt.
  if (this.dependencies.api.prepareSession)
    await this.dependencies.api.prepareSession(token, signal);
  const signedAt = this.dependencies.now() + clock.lag;
  const proof = await this.dependencies.identity.createProof(
    userId,
    deviceId,
    locationId,
    signedAt,
  );
  if (signal) assertNotAborted(signal);
  const sequence = ++this.creationSequence;
  const { creation, finish } = pendingCreation(token, sequence);
  this.proxyCreations.add(creation);
  let sent = false;
  let requestedAt = signedAt;
  try {
    await this.persistCreationIntent(sequence, signedAt, signal);
    if (signal) assertNotAborted(signal);
    sent = true;
    // Once sent, allow the bounded API request to return its identifier.
    // Cancelling the user's intent must not throw away a committed session ID.
    requestedAt = this.dependencies.now();
    const session = withClockLag(
      await this.dependencies.api.createProxySession(token, locationId, proof, undefined, signal),
      requestedAt,
      this.dependencies.now(),
      clock.lag !== 0,
    );
    creation.outcome = "created";
    await this.trackCreatedSession(creation, userId, session);
    return session;
  } catch (error) {
    // A creation which returned its ID has already been settled above.
    if (creation.outcome !== "pending") throw error;
    if (sent && !isDefinitiveProxyCreationRejection(error)) {
      await this.recordUnknownCreation(creation);
      const unknown = new ProxyCreationUncertainError();
      if (signal?.aborted) await this.settleAbandonedCreation(token, { failure: unknown });
      throw unknown;
    }

    creation.outcome = "rejected";
    const refusal = rememberCreationDelay(this, sent, error);
    const throttle = abandonedThrottle(sent, signal, error);
    if (throttle) {
      await this.settleAbandonedCreation(token, {
        throttled: {
          sequence,
          userId,
          account,
          error: throttle,
          code: throttleCode(throttle),
          locationId,
          trace,
          selectionRevision,
        },
      });
      throw error;
    }

    // Nothing was asked of the server, it refused a target which is no longer
    // the chosen one, or the next attempt repairs what it refused.
    const repairable =
      !sent ||
      this.correctClock(clock, error, signedAt, requestedAt) ||
      this.isSelectionSuperseded(selectionRevision, locationId) ||
      isRepairedByNextAttempt(error);
    // Persist the account deadline together with the refusal, even if an active
    // session survives and its caller never enters the reconnect path.
    const cleared = this.clearCreationMarker(
      sequence,
      token,
      refusal,
      repairable ? null : mapError(error),
      !signal?.aborted,
    );
    if (signal?.aborted) {
      // A refused write leaves the settled marker in memory for the next one.
      await cleared.catch(() => undefined);
      await this.settleAbandonedCreation(token, { failure: repairable ? null : error });
    } else await cleared;
    throw error;
  } finally {
    this.proxyCreations.delete(creation);
    finish();
    this.forgetCompletedToken(token);
  }
}
