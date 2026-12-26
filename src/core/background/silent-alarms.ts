// SPDX-License-Identifier: MPL-2.0

import { SILENT_ALARM_CHECK_MS } from "../shared/config";

export interface SilentAlarmDependencies {
  /** Kept for the session of the browser, which forgets its own last delivery with it. */
  storage: { read(): Promise<unknown>; write(at: number): Promise<void> };
  /** Whether a session in use counts on its alarms. */
  inUse(): boolean;
  /** Does what the alarms of that session would have done by now. */
  relieve(): Promise<void>;
  now(): number;
}

/**
 * Since Chrome 153, an extension receives no alarm before the time at which it received its
 * last one. Once the clock was set back, those which are set again are silent until it has
 * caught up, for hours sometimes, and a session of ten minutes is no longer renewed.
 *
 * That time is therefore kept. While the clock is behind it, and as long as a session is in
 * use, a worker which runs looks at the session by itself. It does not keep itself alive for
 * that, which Chrome reserves for managed devices: the pages which use the session do, and
 * the first one after a rest begins the watch again. At any other time it does nothing: a
 * clock which goes forward never begins it.
 */
export class SilentAlarmWatch {
  private lastAlarmAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly dependencies: SilentAlarmDependencies) {}

  /** What an earlier worker noted. An alarm received meanwhile is more recent. */
  async restore(): Promise<void> {
    const noted = await this.dependencies.storage.read().catch(() => undefined);
    if (this.lastAlarmAt === 0 && typeof noted === "number" && Number.isFinite(noted))
      this.lastAlarmAt = noted;
    this.check();
  }

  /** Any alarm of the extension counts, whatever it is for. It also ends a silence. */
  delivered(): void {
    this.lastAlarmAt = this.dependencies.now();
    // Not kept, it only leaves the next worker without this watch.
    void this.dependencies.storage.write(this.lastAlarmAt).catch(() => undefined);
  }

  /** Called often: at each request and at each change of state. */
  check(): void {
    if (this.timer === undefined) this.watch();
  }

  private watch(): void {
    this.timer = undefined;
    if (this.dependencies.now() >= this.lastAlarmAt || !this.dependencies.inUse()) return;
    // First: what follows may publish a state, which checks again.
    this.timer = setTimeout(() => this.watch(), SILENT_ALARM_CHECK_MS);
    void this.dependencies.relieve().catch(() => undefined);
  }
}
