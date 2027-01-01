// SPDX-License-Identifier: MPL-2.0

import { NativeTimeoutError, nativeRead, unlessSilent } from "../../core/shared/read-deadline";
import type { SecurityStatus } from "../../core/shared/security";
import { protectedBrowserContexts } from "./proxy-controller";
import type { SiteExclusion } from "../../core/shared/site-exclusions";

import { heldAt } from "../contracts/extension-api";
import {
  assertGuarded,
  guardFailure,
  RouteExclusionPolicy,
  SafetyError,
  type NetworkSafetyService,
} from "../contracts/network-safety";
import {
  ALL_OWNED_IDS,
  assertNoneOwned,
  copyExclusions,
  DYNAMIC_IDS,
  EXCLUSION_GUARD_IDS,
  EXCLUSION_GUARD_PRIORITY,
  FILTER_IDS,
  isAllowance,
  SAFETY_RULE_IDS,
  SafetyRules,
} from "../contracts/safety-rules";
export { SafetyError, type NetworkSafetyService } from "../contracts/network-safety";
export {
  SAFETY_EXCLUSION_GUARD_ALLOW_IDS,
  SAFETY_EXCLUSION_GUARD_ID,
  SAFETY_EXCLUSION_RULE_IDS,
  SAFETY_RULE_IDS,
} from "../contracts/safety-rules";

// Every resource type is explicit: omitting this field would exclude main_frame.
export const GUARDED_RESOURCE_TYPES: NonNullable<
  chrome.declarativeNetRequest.RuleCondition["resourceTypes"]
> = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webtransport",
  "webbundle",
  "other",
];

const WEBRTC_POLICY = "disable_non_proxied_udp";

const safetyRules = new SafetyRules(
  GUARDED_RESOURCE_TYPES,
  () => chrome.declarativeNetRequest.ResourceType,
);

// Exported for the native checks, which compile these expressions in the browser itself.
export const siteExclusionRules = (entries: SiteExclusion[]) => safetyRules.exclusions(entries);

/**
 * The controller waits for these reads under the lock which an explicit stop needs too:
 * one which never answers is given up, and reported as a silence rather than a refusal.
 */
function readRules(): Promise<
  [chrome.declarativeNetRequest.Rule[], chrome.declarativeNetRequest.Rule[]]
> {
  return nativeRead(() =>
    Promise.all([
      chrome.declarativeNetRequest.getDynamicRules(),
      chrome.declarativeNetRequest.getSessionRules(),
    ]),
  );
}

/** The policy of every context which this extension can reach. */
async function readWebRtcPolicies(): Promise<chrome.types.ChromeSettingGetResult<string>[]> {
  const contexts = await nativeRead(protectedBrowserContexts);
  return nativeRead(() =>
    Promise.all(
      contexts.map((incognito) => chrome.privacy.network.webRTCIPHandlingPolicy.get({ incognito })),
    ),
  );
}

/** Calls are serialized by the controller with proxy and storage mutations. */
export class PlatformNetworkSafetyService
  extends RouteExclusionPolicy
  implements NetworkSafetyService
{
  async validateExclusions(entries: SiteExclusion[]): Promise<void> {
    const rules = safetyRules.exclusions(copyExclusions(entries));
    const supported = await Promise.all(
      rules.map((rule) => {
        const regex = rule.condition.regexFilter;
        if (!regex) throw new Error("invalid_site_exclusions");
        return chrome.declarativeNetRequest.isRegexSupported({
          regex,
          isCaseSensitive: false,
        });
      }),
    );
    if (supported.some((result) => !result.isSupported)) {
      throw new Error("invalid_site_exclusions");
    }
  }

  configureExclusions(entries: SiteExclusion[]): void {
    // The policy store supplies normalized entries. Clone so subsequent caller mutation
    // cannot change what this service considers an authorized persistent rule.
    this.exclusions = copyExclusions(entries);
  }

  async setExclusionGuard(entries: SiteExclusion[] | null): Promise<void> {
    this.exclusionGuard = entries === null ? null : copyExclusions(entries);
    try {
      await unlessSilent(this.removeSessionAllowance());
      const rules = safetyRules.exclusionGuard(this.exclusionGuard);
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [...EXCLUSION_GUARD_IDS],
        addRules: rules,
      });
      const read = await (entries === null ? unlessSilent(readRules()) : readRules());
      if (read === null) return;
      const [dynamic, session] = read;
      if (
        !safetyRules.sameOwned(dynamic, rules, EXCLUSION_GUARD_IDS) ||
        session.some((rule) => ALL_OWNED_IDS.includes(rule.id))
      ) {
        throw new SafetyError("traffic_guard_failed");
      }
      if (entries !== null) {
        const apiAllow = safetyRules
          .filters(chrome.runtime.id)
          .find((rule) => rule.id === SAFETY_RULE_IDS.apiAllow);
        const expectedAllows = new Map(
          rules.filter((rule) => rule.action.type === "allow").map((rule) => [rule.id, rule]),
        );
        if (apiAllow) expectedAllows.set(apiAllow.id, apiAllow);
        if (
          dynamic.some((rule) => {
            if (!isAllowance(rule) || (rule.priority ?? 1) < EXCLUSION_GUARD_PRIORITY) return false;
            const expected = expectedAllows.get(rule.id);
            return !expected || !safetyRules.same(rule, expected);
          }) ||
          session.some(
            (rule) => isAllowance(rule) && (rule.priority ?? 1) >= EXCLUSION_GUARD_PRIORITY,
          )
        ) {
          throw new SafetyError("traffic_guard_failed");
        }
      }
    } catch (error) {
      throw guardFailure(error);
    }
  }

  async suspend(): Promise<void> {
    try {
      await this.removeSessionAllowance();
    } catch (error) {
      throw guardFailure(error);
    }
  }

  async block(killSwitchEnabled: boolean): Promise<void> {
    try {
      await unlessSilent(this.removeSessionAllowance());
      const rules = [
        ...safetyRules.filters(chrome.runtime.id),
        ...safetyRules.exclusions(this.exclusions),
        ...safetyRules.exclusionGuard(this.exclusionGuard),
      ];
      if (killSwitchEnabled) rules.push(safetyRules.baseline());
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [...ALL_OWNED_IDS],
        addRules: rules,
      });
      const dynamic = await nativeRead(() => chrome.declarativeNetRequest.getDynamicRules());
      if (!safetyRules.sameOwned(dynamic, rules, ALL_OWNED_IDS))
        throw new SafetyError("traffic_guard_failed");
      const status = await this.inspect();
      assertGuarded(status);
      if (
        status.blockingScope === "unverified" ||
        status.trafficBlocked !== (killSwitchEnabled || this.exclusionGuard !== null)
      ) {
        throw new SafetyError("traffic_guard_failed");
      }
    } catch (error) {
      throw guardFailure(error);
    }
  }

  async allow(): Promise<void> {
    try {
      if (this.exclusionGuard !== null) throw new SafetyError("traffic_guard_failed");
      assertGuarded(await this.inspect());
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [SAFETY_RULE_IDS.sessionAllow],
        addRules: [safetyRules.session()],
      });
      const session = await nativeRead(() => chrome.declarativeNetRequest.getSessionRules());
      const status = await this.inspect();
      assertGuarded(status);
      if (
        !safetyRules.sameOwned(session, [safetyRules.session()], [SAFETY_RULE_IDS.sessionAllow]) ||
        status.blockingScope !== "none" ||
        status.trafficBlocked
      ) {
        throw new SafetyError("traffic_guard_failed");
      }
    } catch (error) {
      // Never leave a newly installed allow rule behind when verification failed.
      await this.removeSessionAllowance().catch(() => undefined);
      throw guardFailure(error);
    }
  }

  async verifyAllowance(killSwitchEnabled: boolean, webRtcRequired = false): Promise<boolean> {
    try {
      // A guard of this worker, or the rules of one an earlier worker left, forbid it.
      if (this.exclusionGuard !== null) return false;
      const [dynamic, session] = await readRules();
      const rules = [
        ...safetyRules.filters(chrome.runtime.id),
        ...safetyRules.exclusions(this.exclusions),
      ];
      if (killSwitchEnabled) rules.push(safetyRules.baseline());
      if (
        !safetyRules.sameOwned(dynamic, rules, ALL_OWNED_IDS) ||
        !safetyRules.sameOwned(session, [safetyRules.session()], ALL_OWNED_IDS)
      )
        return false;
      // The same statement allow() requires, which also refuses any foreign allowance.
      const status = await this.inspect();
      return (
        status.filterActive &&
        status.blockingScope === "none" &&
        !status.trafficBlocked &&
        (!webRtcRequired || status.webRtcProtected)
      );
    } catch {
      return false;
    }
  }

  async verifyReleased(): Promise<boolean> {
    try {
      if (this.exclusionGuard !== null) return false;
      const [[dynamic, session], privacy] = await Promise.all([readRules(), readWebRtcPolicies()]);
      return (
        ![...dynamic, ...session].some((rule) => ALL_OWNED_IDS.includes(rule.id)) &&
        privacy.length > 0 &&
        privacy.every((setting) => setting.levelOfControl !== "controlled_by_this_extension")
      );
    } catch {
      return false;
    }
  }

  async release(): Promise<void> {
    try {
      await unlessSilent(this.removeSessionAllowance());
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [...ALL_OWNED_IDS] });
      assertNoneOwned((await unlessSilent(readRules()))?.flat());
      this.exclusionGuard = null;
    } catch (error) {
      throw guardFailure(error);
    }
  }

  assertExclusionControl(): Promise<void> {
    return this.assertWebRtcControl();
  }

  private async assertWebRtcControl(): Promise<void> {
    try {
      const before = await readWebRtcPolicies();
      if (
        before.every(
          (setting) =>
            heldAt(setting, WEBRTC_POLICY) ||
            setting.levelOfControl === "controllable_by_this_extension" ||
            setting.levelOfControl === "controlled_by_this_extension",
        )
      )
        return;
    } catch (error) {
      // An unreadable control cannot be relied on for a new transaction.
      throw guardFailure(error, "webrtc_control_unavailable");
    }
    throw new SafetyError("webrtc_control_unavailable");
  }

  async setWebRtc(enabled: boolean): Promise<void> {
    try {
      const setting = chrome.privacy.network.webRTCIPHandlingPolicy;
      if (enabled) {
        await this.assertWebRtcControl();
        // Under another extension, the browser keeps this request for when that one leaves.
        await setting.set({ scope: "regular", value: WEBRTC_POLICY });
      } else {
        await setting.clear({ scope: "regular" });
      }
      const after = await (enabled ? readWebRtcPolicies() : unlessSilent(readWebRtcPolicies()));
      if (
        after?.some((result) =>
          enabled
            ? !heldAt(result, WEBRTC_POLICY)
            : result.levelOfControl === "controlled_by_this_extension",
        )
      ) {
        throw new SafetyError("webrtc_control_unavailable");
      }
    } catch (error) {
      throw guardFailure(error, "webrtc_control_unavailable");
    }
  }

  async inspect(): Promise<SecurityStatus> {
    const status: SecurityStatus = {
      trafficBlocked: false,
      webRtcProtected: false,
      filterActive: false,
      blockingScope: "unverified",
    };
    await Promise.all([
      (async () => {
        try {
          const [dynamic, session] = await readRules();
          const filters = safetyRules.filters(chrome.runtime.id);
          const exclusions = safetyRules.exclusions(this.exclusions);
          const guard = safetyRules.exclusionGuard(this.exclusionGuard);
          const unexpectedAllow = safetyRules.hasUnexpectedAllowance(
            dynamic,
            session,
            filters,
            exclusions,
            guard,
          );
          const exclusionRulesVerified = safetyRules.verifyExclusions(
            dynamic,
            session,
            exclusions,
            guard,
          );
          const baseline = dynamic.find((rule) => rule.id === SAFETY_RULE_IDS.baseline);
          const malformedBaseline =
            baseline !== undefined && !safetyRules.same(baseline, safetyRules.baseline());
          const sessionAllowance = session.find((rule) => rule.id === SAFETY_RULE_IDS.sessionAllow);
          const malformedSession =
            sessionAllowance !== undefined &&
            (this.exclusionGuard !== null ||
              !safetyRules.same(sessionAllowance, safetyRules.session()));
          const hasOwnedRules = [...dynamic, ...session].some(
            (rule) => DYNAMIC_IDS.includes(rule.id) || rule.id === SAFETY_RULE_IDS.sessionAllow,
          );
          status.filterActive =
            safetyRules.sameOwned(dynamic, filters, FILTER_IDS) &&
            exclusionRulesVerified &&
            !unexpectedAllow &&
            !malformedBaseline &&
            !malformedSession;
          if (!hasOwnedRules && !unexpectedAllow) {
            status.blockingScope = "none";
          } else if (status.filterActive) {
            status.blockingScope = this.verifiedScope(baseline, sessionAllowance, exclusions);
          }
          status.trafficBlocked =
            status.blockingScope === "all" || status.blockingScope === "except_excluded";
        } catch (error) {
          // A failed read is unknown, never a verified protection claim.
          if (error instanceof NativeTimeoutError) status.filterUnread = true;
        }
      })(),
      (async () => {
        try {
          const settings = await readWebRtcPolicies();
          status.webRtcProtected = settings.every((setting) => heldAt(setting, WEBRTC_POLICY));
          if (
            status.webRtcProtected &&
            settings.every((setting) => setting.levelOfControl !== "controlled_by_this_extension")
          )
            status.webRtcHeldElsewhere = true;
        } catch (error) {
          // The traffic guard remains independently inspectable without the privacy API.
          if (error instanceof NativeTimeoutError) status.webRtcUnread = true;
        }
      })(),
    ]);
    return status;
  }

  /** A caller which reads the session rules again does not stop at a silence here. */
  private async removeSessionAllowance(): Promise<void> {
    await chrome.declarativeNetRequest.updateSessionRules({
      // Also remove owned rules found in the wrong store: none of the persistent
      // guard or exclusion rules may survive as a browser-session allowance.
      removeRuleIds: [...ALL_OWNED_IDS],
    });
    assertNoneOwned(await nativeRead(() => chrome.declarativeNetRequest.getSessionRules()));
  }
}
