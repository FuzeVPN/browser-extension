// SPDX-License-Identifier: MPL-2.0

import { NativeTimeoutError, nativeRead, unlessSilent } from "../../core/shared/read-deadline";
import type { SecurityStatus } from "../../core/shared/security";
import type { SiteExclusion } from "../../core/shared/site-exclusions";

export { SafetyError } from "../contracts/network-safety";
export type { NetworkSafetyService } from "../contracts/network-safety";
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
  type ReadRule,
} from "../contracts/safety-rules";
export {
  SAFETY_EXCLUSION_GUARD_ALLOW_IDS,
  SAFETY_EXCLUSION_GUARD_ID,
  SAFETY_EXCLUSION_RULE_IDS,
  SAFETY_RULE_IDS,
} from "../contracts/safety-rules";

// Every resource type is explicit: omitting this field would exclude main_frame.
export const GUARDED_RESOURCE_TYPES: NonNullable<
  browser.declarativeNetRequest.Rule["condition"]["resourceTypes"]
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
  "xslt",
  "beacon",
  "xml_dtd",
  "imageset",
  "web_manifest",
  "speculative",
  "json",
  "other",
];

// Firefox's conditional policy follows how the document was originally loaded.
// Existing direct/excluded documents must also be confined once protection starts.
const WEBRTC_POLICY = "proxy_only";

const safetyRules = new SafetyRules(GUARDED_RESOURCE_TYPES, normalizeFirefoxRule);

/**
 * The controller waits for these reads under the lock which an explicit stop needs too:
 * one which never answers is given up, and reported as a silence rather than a refusal.
 */
function readRules(): Promise<
  [browser.declarativeNetRequest.Rule[], browser.declarativeNetRequest.Rule[]]
> {
  return nativeRead(() =>
    Promise.all([
      browser.declarativeNetRequest.getDynamicRules(),
      browser.declarativeNetRequest.getSessionRules(),
    ]),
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
        return browser.declarativeNetRequest.isRegexSupported({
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
      await browser.declarativeNetRequest.updateDynamicRules({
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
          .filters(new URL(browser.runtime.getURL("")).hostname)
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
        ...safetyRules.filters(new URL(browser.runtime.getURL("")).hostname),
        ...safetyRules.exclusions(this.exclusions),
        ...safetyRules.exclusionGuard(this.exclusionGuard),
      ];
      if (killSwitchEnabled) rules.push(safetyRules.baseline());
      await browser.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [...ALL_OWNED_IDS],
        addRules: rules,
      });
      const dynamic = await nativeRead(() => browser.declarativeNetRequest.getDynamicRules());
      if (!safetyRules.sameOwned(dynamic, rules, ALL_OWNED_IDS))
        throw new SafetyError("traffic_guard_failed");
      await this.setPredictionProtection(true);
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
      await this.setPredictionProtection(true);
      assertGuarded(await this.inspect());
      await browser.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [SAFETY_RULE_IDS.sessionAllow],
        addRules: [safetyRules.session()],
      });
      const session = await nativeRead(() => browser.declarativeNetRequest.getSessionRules());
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
      // A guard of this event page, or the rules of one an earlier page left, forbid it.
      if (this.exclusionGuard !== null) return false;
      const [dynamic, session] = await readRules();
      const rules = [
        ...safetyRules.filters(new URL(browser.runtime.getURL("")).hostname),
        ...safetyRules.exclusions(this.exclusions),
      ];
      if (killSwitchEnabled) rules.push(safetyRules.baseline());
      if (
        !safetyRules.sameOwned(dynamic, rules, ALL_OWNED_IDS) ||
        !safetyRules.sameOwned(session, [safetyRules.session()], ALL_OWNED_IDS)
      )
        return false;
      // The same statement allow() requires: it also refuses any foreign allowance, and
      // speculative connections which this extension no longer keeps disabled.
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
      const [[dynamic, session], webRtc, prediction] = await Promise.all([
        readRules(),
        nativeRead(() => browser.privacy.network.webRTCIPHandlingPolicy.get({})),
        nativeRead(() => browser.privacy.network.networkPredictionEnabled.get({})),
      ]);
      return (
        ![...dynamic, ...session].some((rule) => ALL_OWNED_IDS.includes(rule.id)) &&
        webRtc.levelOfControl !== "controlled_by_this_extension" &&
        prediction.levelOfControl !== "controlled_by_this_extension"
      );
    } catch {
      return false;
    }
  }

  async release(): Promise<void> {
    try {
      await unlessSilent(this.removeSessionAllowance());
      await browser.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [...ALL_OWNED_IDS] });
      assertNoneOwned((await unlessSilent(readRules()))?.flat());
      this.exclusionGuard = null;
      await this.setPredictionProtection(false);
    } catch (error) {
      throw guardFailure(error);
    }
  }

  async assertExclusionControl(): Promise<void> {
    await this.assertPrivacyControl("webRTCIPHandlingPolicy");
    await this.assertPrivacyControl("networkPredictionEnabled");
  }

  private async assertPrivacyControl(
    key: "webRTCIPHandlingPolicy" | "networkPredictionEnabled",
    queue = false,
  ): Promise<void> {
    const code =
      key === "webRTCIPHandlingPolicy" ? "webrtc_control_unavailable" : "traffic_guard_failed";
    try {
      const held = await nativeRead(() => browser.privacy.network[key].get({}));
      if (
        heldAt(held, key === "webRTCIPHandlingPolicy" ? WEBRTC_POLICY : false) ||
        (queue && held.levelOfControl === "controlled_by_other_extensions") ||
        held.levelOfControl === "controllable_by_this_extension" ||
        held.levelOfControl === "controlled_by_this_extension"
      )
        return;
    } catch (error) {
      // An unreadable control cannot be relied on for a new transaction.
      throw guardFailure(error, code);
    }
    throw new SafetyError(code);
  }

  async setWebRtc(enabled: boolean): Promise<void> {
    try {
      // Firefox privacy settings are global. An incognito-specific get reports
      // not_controllable even while the global override is correctly applied.
      const setting = browser.privacy.network.webRTCIPHandlingPolicy;
      if (enabled) {
        await this.assertPrivacyControl("webRTCIPHandlingPolicy");
        // Under another extension, Firefox keeps this request for when that one leaves.
        await setting.set({ scope: "regular", value: WEBRTC_POLICY });
      } else {
        await setting.clear({ scope: "regular" });
      }
      const read = nativeRead(() => setting.get({}));
      const after = await (enabled ? read : unlessSilent(read));
      if (
        enabled
          ? !heldAt(after, WEBRTC_POLICY)
          : after?.levelOfControl === "controlled_by_this_extension"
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
          const filters = safetyRules.filters(new URL(browser.runtime.getURL("")).hostname);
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
          if (status.filterActive) {
            status.filterActive = false;
            const prediction = await nativeRead(() =>
              browser.privacy.network.networkPredictionEnabled.get({}),
            );
            status.filterActive = predictionOff(prediction.levelOfControl, prediction.value);
          }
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
          const setting = await nativeRead(() =>
            browser.privacy.network.webRTCIPHandlingPolicy.get({}),
          );
          status.webRtcProtected = heldAt(setting, WEBRTC_POLICY);
          if (status.webRtcProtected && setting.levelOfControl !== "controlled_by_this_extension")
            status.webRtcHeldElsewhere = true;
        } catch (error) {
          // The traffic guard remains independently inspectable without the privacy API.
          if (error instanceof NativeTimeoutError) status.webRtcUnread = true;
        }
      })(),
    ]);
    return status;
  }

  /** Firefox speculative DNS and connections do not all reach webRequest. */
  private async setPredictionProtection(enabled: boolean): Promise<void> {
    const setting = browser.privacy.network.networkPredictionEnabled;
    if (enabled) {
      // Under another extension, Firefox keeps this request and applies it once that one leaves,
      // so that nothing is left to close then. Prediction which it keeps on is refused below.
      await this.assertPrivacyControl("networkPredictionEnabled", true);
      await setting.set({ scope: "regular", value: false });
    } else {
      // Clearing our override restores the user's underlying preference.
      await setting.clear({ scope: "regular" });
    }
    const read = nativeRead(() => setting.get({}));
    const after = await (enabled ? read : unlessSilent(read));
    if (
      enabled
        ? !predictionOff(after?.levelOfControl, after?.value)
        : after?.levelOfControl === "controlled_by_this_extension"
    )
      throw new SafetyError("traffic_guard_failed");
  }

  /** A caller which reads the session rules again does not stop at a silence here. */
  private async removeSessionAllowance(): Promise<void> {
    await browser.declarativeNetRequest.updateSessionRules({
      // Also remove owned rules found in the wrong store: none of the persistent
      // guard or exclusion rules may survive as a browser-session allowance.
      removeRuleIds: [...ALL_OWNED_IDS],
    });
    assertNoneOwned(await nativeRead(() => browser.declarativeNetRequest.getSessionRules()));
  }
}

/**
 * Asked off by this extension, or by another one which holds the setting: ad blockers do so.
 * Firefox answers false as soon as one of the three mechanisms it covers is off (link
 * prefetching, speculative connections, DNS prefetching), and tells them apart nowhere: a
 * preference changed by hand under another extension may leave the other two on.
 */
function predictionOff(level: string | undefined, value: unknown): boolean {
  return (
    value === false &&
    (level === "controlled_by_this_extension" || level === "controlled_by_other_extensions")
  );
}

// Firefox getDynamicRules/getSessionRules materialize absent optional schema fields
// as null. Only these known optional fields represent absence; never discard a
// changed array/boolean or a required/unknown field while verifying policy.
const NULLABLE_ACTION_FIELDS = new Set(["redirect", "requestHeaders", "responseHeaders"]);
const NULLABLE_CONDITION_FIELDS = new Set([
  "domainType",
  "excludedInitiatorDomains",
  "excludedRequestDomains",
  "excludedRequestMethods",
  "excludedResourceTypes",
  "excludedTabIds",
  "initiatorDomains",
  "isUrlFilterCaseSensitive",
  "regexFilter",
  "requestDomains",
  "requestMethods",
  "resourceTypes",
  "tabIds",
  "urlFilter",
]);

function normalizeFirefoxRule(rule: ReadRule): unknown {
  const omitAbsentOptionals = (value: object, fields: ReadonlySet<string>) =>
    Object.fromEntries(
      Object.entries(value).filter(([key, item]) => item !== null || !fields.has(key)),
    );
  return {
    ...rule,
    action: omitAbsentOptionals(rule.action, NULLABLE_ACTION_FIELDS),
    condition: omitAbsentOptionals(rule.condition, NULLABLE_CONDITION_FIELDS),
  };
}
