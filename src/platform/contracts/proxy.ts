// SPDX-License-Identifier: MPL-2.0

import type { ProxySession } from "../../core/api/types";
import type { SiteExclusion } from "../../core/shared/site-exclusions";

export type ProxyControlLevel =
  | "not_controllable"
  | "controlled_by_other_extensions"
  | "controllable_by_this_extension"
  | "controlled_by_this_extension";

export interface ProxyChallenger {
  host: string;
  port: number;
}

export class ProxyControlError extends Error {
  constructor(
    readonly level:
      | ProxyControlLevel
      | "configuration_rejected"
      | "private_browsing_required"
      | "host_permissions_required",
  ) {
    super(level);
    this.name = "ProxyControlError";
  }
}

export interface ProxyService {
  getControlLevel(): Promise<ProxyControlLevel>;
  assertControllable(): Promise<void>;
  /**
   * Whether the setting is ours, or the normal one of the browser. The control level does not
   * tell an extension of lower priority whose proxy serves the pages meanwhile.
   */
  isFree(): Promise<boolean>;
  /** Keep a verified HTTPS route while the traffic guard is waiting for a session. */
  ensureBlockingConfiguration(): Promise<void>;
  /** Effective owned HTTPS route, exact bypass policy, and no direct fallback. */
  isGuardedConfiguration(): Promise<boolean>;
  apply(session: ProxySession): Promise<void>;
  clear(): Promise<void>;
  isActiveConfiguration(session: ProxySession): Promise<boolean>;
  isConfiguredProxyChallenge(challenger: ProxyChallenger): Promise<boolean>;
  configureExclusions?(entries: SiteExclusion[]): void;
  updateExistingExclusions?(previous: SiteExclusion[], next: SiteExclusion[]): Promise<void>;
  isExclusionConfiguration?(): Promise<boolean>;
}

export function sameEndpoint(left: ProxyChallenger, right: ProxyChallenger): boolean {
  return left.host.toLowerCase() === right.host.toLowerCase() && left.port === right.port;
}
