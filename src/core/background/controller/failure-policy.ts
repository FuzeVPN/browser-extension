// SPDX-License-Identifier: MPL-2.0

import { RETRY_SPREAD } from "../../shared/config";
import type { AppErrorCode } from "../../shared/state";
import type { Scope } from "./context";

type Context = Scope<
  "activeSession" | "security" | "settingHeld" | "spread" | "standingFailure" | "unrecordedFailure",
  "random"
>;

/** The latest definitive refusal explains a suspension better than an older unanswered creation. */
export function suspendedFailure(this: Context): AppErrorCode | null {
  if (this.security.capacityBlockedLocationId) return "server_full";
  if (this.security.nextRetryAt === null && this.standingFailure()) return this.standingFailure();
  return this.security.proxyCreationUncertain ? "proxy_creation_uncertain" : null;
}

/**
 * The failure which keeps the requested protection down, as the security state holds
 * it: the cause of the retry which is scheduled, or of its suspension. It lasts as
 * long as that retry or suspension does, whatever was published in between.
 */
export function standingFailure(this: Context): AppErrorCode | null {
  if (!this.security.protectionRequested || this.activeSession) return null;
  if (this.security.nextRetryAt !== null) return this.security.retryCause ?? null;
  return (
    (this.security.retrySuspended
      ? (this.settingHeld ?? this.security.suspensionCause ?? null)
      : null) ?? this.unrecordedFailure
  );
}

/** How long the next retry waits after this many of them. */
export function retryDelay(this: Context, level: number): number {
  return this.spread([30_000, 60_000, 120_000, 300_000][Math.min(level, 3)] ?? 300_000);
}

/** A delay moved by up to RETRY_SPREAD either way. */
export function spread(this: Context, delay: number): number {
  const drawn = this.dependencies.random?.() ?? Math.random();
  const share = Math.min(1, Math.max(0, Number.isFinite(drawn) ? drawn : 0.5));
  return Math.round(delay * (1 - RETRY_SPREAD + 2 * RETRY_SPREAD * share));
}
