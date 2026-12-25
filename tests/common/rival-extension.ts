// SPDX-License-Identifier: MPL-2.0

import { nativeBrowser } from "./native-browser";

export const OWN = "fuzevpn";
export const RIVAL = "rival";

type Platform = "chromium" | "firefox";

/** The strictest WebRTC policy of each browser, the only one which protection accepts. */
export const WEBRTC_POLICY = { chromium: "disable_non_proxied_udp", firefox: "proxy_only" };

/**
 * A setting which several extensions ask for, as browsers keep it: the extension installed
 * last wins, and the request of another one is kept without an error until that one leaves.
 * Firefox reports each write of the extension which holds the setting, even one which
 * changes nothing. Chromium only reports a value which changed.
 */
class SharedSetting<T> {
  private requests: { id: string; value: T }[] = [];
  constructor(
    private readonly platform: Platform,
    private readonly installed: readonly string[],
    private readonly initial: T,
    private readonly onChange: () => void,
  ) {}

  get value(): T {
    return this.requests[0] ? this.requests[0].value : this.initial;
  }

  holds(id: string): boolean {
    return this.requests.some((request) => request.id === id);
  }

  set(id: string, value: T): void {
    const previous = this.value;
    this.requests = [...this.requests.filter((request) => request.id !== id), { id, value }].sort(
      (left, right) => this.installed.indexOf(right.id) - this.installed.indexOf(left.id),
    );
    this.report(this.requests[0]?.id === id, previous);
  }

  clear(id: string): void {
    const previous = this.value;
    const held = this.requests[0]?.id === id;
    this.requests = this.requests.filter((request) => request.id !== id);
    this.report(held, previous);
  }

  private report(held: boolean, previous: T): void {
    if (this.platform === "firefox" ? held : this.value !== previous) setImmediate(this.onChange);
  }

  api(id: string) {
    return {
      get: () => {
        const first = this.requests[0]?.id;
        const levelOfControl =
          first === id
            ? "controlled_by_this_extension"
            : first && this.installed.indexOf(first) > this.installed.indexOf(id)
              ? "controlled_by_other_extensions"
              : "controllable_by_this_extension";
        return Promise.resolve({ levelOfControl, value: this.value });
      },
      set: ({ value }: { value: T }) => Promise.resolve(this.set(id, value)),
      clear: () => Promise.resolve(this.clear(id)),
    };
  }
}

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((done) => setImmediate(done));
}

/** The simulated browser beside another extension, whose privacy events reach the controller. */
export function rivalBrowser(platform: Platform, installed: readonly string[] = [OWN, RIVAL]) {
  const h = nativeBrowser(platform);
  let events = 0;
  const changed = () => {
    events += 1;
    h.controller.handlePrivacyChange().catch(() => undefined);
  };
  const prediction = new SharedSetting<boolean>(platform, installed, true, changed);
  const webRtc = new SharedSetting<string>(platform, installed, "default", changed);
  const api = (platform === "chromium" ? chrome : browser) as typeof browser;
  Object.assign(api.privacy.network, {
    networkPredictionEnabled: prediction.api(OWN),
    webRTCIPHandlingPolicy: webRtc.api(OWN),
  });
  return Object.assign(h, {
    prediction,
    webRtc,
    /** Whether the rule which blocks everything is in place. */
    blocks: async () =>
      (await api.declarativeNetRequest.getDynamicRules()).some((rule) => rule.id === 2000),
    /** Lets the events be handled, then tells how many still come although nothing happens. */
    eventsWithoutEnd: async () => {
      await turns(50);
      const settled = events;
      await turns(300);
      return events - settled;
    },
  });
}
