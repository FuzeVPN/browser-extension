// SPDX-License-Identifier: MPL-2.0

import { API_BASE_URL } from "../../core/shared/config";
import { NativeTimeoutError, nativeRead, unlessSilent } from "../../core/shared/read-deadline";
import type { SecurityStatus } from "../../core/shared/security";
import {
  MAX_SITE_EXCLUSIONS,
  normalizeSavedExclusion,
  type SiteExclusion,
} from "../../core/shared/site-exclusions";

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

export const SAFETY_RULE_IDS = {
  baseline: 2000,
  sessionAllow: 2001,
  apiBlock: 2002,
  apiAllow: 2003,
  localNames: 2010,
  localIpv4: 2011,
  localIpv6: 2012,
  mappedIpv4: 2013,
  privateIpv4: 2014,
  sharedIpv4: 2015,
} as const;

export const SAFETY_EXCLUSION_RULE_IDS = Array.from(
  // Intersecting two 100-entry policies can produce up to 198 narrower entries.
  { length: MAX_SITE_EXCLUSIONS * 2 },
  (_, index) => 2100 + index,
);
export const SAFETY_EXCLUSION_GUARD_ID = 2400;
export const SAFETY_EXCLUSION_GUARD_ALLOW_IDS = Array.from(
  { length: MAX_SITE_EXCLUSIONS * 2 },
  (_, index) => 2401 + index,
);
const EXCLUSION_GUARD_IDS = [SAFETY_EXCLUSION_GUARD_ID, ...SAFETY_EXCLUSION_GUARD_ALLOW_IDS];
const FILTER_IDS = Object.values(SAFETY_RULE_IDS).filter(
  (id) => id !== SAFETY_RULE_IDS.sessionAllow && id !== SAFETY_RULE_IDS.baseline,
);
const DYNAMIC_IDS = [
  SAFETY_RULE_IDS.baseline,
  ...FILTER_IDS,
  ...SAFETY_EXCLUSION_RULE_IDS,
  ...EXCLUSION_GUARD_IDS,
];
const ALL_OWNED_IDS = [...DYNAMIC_IDS, SAFETY_RULE_IDS.sessionAllow];
const BASELINE_PRIORITY = 10;
const EXCLUSION_PRIORITY = 15;
const EXCLUSION_GUARD_PRIORITY = 17;
const EXCLUSION_GUARD_ALLOW_PRIORITY = 18;
const SESSION_PRIORITY = 20;
const FILTER_PRIORITY = 30;
const API_PRIORITY = 40;
// Firefox's conditional policy follows how the document was originally loaded.
// Existing direct/excluded documents must also be confined once protection starts.
const WEBRTC_POLICY = "proxy_only";

const AUTHORITY_START = "^(?:https?|wss?)://(?:[^/?#@]*@)?";
const HOST_END = "(?::[0-9]+)?(?:/|$)";
// Firefox normalizes numeric IPv4 (including integer/octal/hex input) to dotted decimal.
// Keep range expressions small and preflight exclusions with Firefox's regex compiler.
// IPv4-mapped/compatible IPv6 is canonicalized into hexadecimal hextets by Firefox.
// These prefixes represent 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10.
const IPV4_LOCAL_HEXTET =
  "(?:[0-9a-f]{1,2}|a[0-9a-f]{2}|7f[0-9a-f]{2}|a9fe|ac1[0-9a-f]|c0a8|64[4-7][0-9a-f])";

function condition(regexFilter?: string): browser.declarativeNetRequest.Rule["condition"] {
  return {
    resourceTypes: [...GUARDED_RESOURCE_TYPES],
    ...(regexFilter ? { regexFilter } : {}),
  };
}

function baselineRule(): browser.declarativeNetRequest.Rule {
  return {
    id: SAFETY_RULE_IDS.baseline,
    priority: BASELINE_PRIORITY,
    action: { type: "block" },
    condition: condition(),
  };
}

function sessionRule(): browser.declarativeNetRequest.Rule {
  return {
    id: SAFETY_RULE_IDS.sessionAllow,
    priority: SESSION_PRIORITY,
    action: { type: "allow" },
    condition: condition(),
  };
}

/** Destination-only allowances never exempt a page's requests to other hosts. */
export function siteExclusionRules(entries: SiteExclusion[]): browser.declarativeNetRequest.Rule[] {
  if (entries.length > SAFETY_EXCLUSION_RULE_IDS.length) {
    throw new SafetyError("traffic_guard_failed");
  }
  return entries.map((entry, index) => {
    const host = entry.domain.replaceAll(".", "\\.");
    const subdomains = entry.includeSubdomains ? "(?:[^.:/?#@\\[\\]]+\\.)*" : "";
    return {
      id: 2100 + index,
      priority: EXCLUSION_PRIORITY,
      action: { type: "allow" },
      condition: condition(`${AUTHORITY_START}${subdomains}${host}\\.?${HOST_END}`),
    };
  });
}

function exclusionGuardRules(
  entries: SiteExclusion[] | null,
): browser.declarativeNetRequest.Rule[] {
  if (entries === null) return [];
  return [
    {
      id: SAFETY_EXCLUSION_GUARD_ID,
      priority: EXCLUSION_GUARD_PRIORITY,
      action: { type: "block" },
      condition: condition(),
    },
    ...siteExclusionRules(entries).map((rule, index) => ({
      ...rule,
      id: 2401 + index,
      priority: EXCLUSION_GUARD_ALLOW_PRIORITY,
    })),
  ];
}

function copyExclusions(entries: SiteExclusion[]): SiteExclusion[] {
  try {
    if (!Array.isArray(entries) || entries.length > SAFETY_EXCLUSION_RULE_IDS.length) {
      throw new SafetyError("traffic_guard_failed");
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      const normalized = normalizeSavedExclusion(entry.domain, entry.includeSubdomains);
      if (normalized.domain !== entry.domain || seen.has(entry.domain)) {
        throw new SafetyError("traffic_guard_failed");
      }
      seen.add(entry.domain);
    }
    return entries.map((entry) => ({ ...entry }));
  } catch {
    throw new SafetyError("traffic_guard_failed");
  }
}

export function safetyFilterRules(extensionHost: string): browser.declarativeNetRequest.Rule[] {
  const apiHost = new URL(API_BASE_URL).hostname.replaceAll(".", "\\.");
  const apiOrigin = `^https://${apiHost}(?::443)?/`;
  const apiPageOrigin = `^https://(?:[^/?#@]*@)?${apiHost}\\.?(?::443)?/`;
  const filters = [
    {
      id: SAFETY_RULE_IDS.localNames,
      regex:
        `${AUTHORITY_START}(?:[^.:/?#@\\[\\]]+\\.?|` +
        `(?:[^.:/?#@\\[\\]]+\\.)*(?:localhost|local)\\.?)${HOST_END}`,
    },
    {
      id: SAFETY_RULE_IDS.localIpv4,
      regex: `${AUTHORITY_START}(?:0|10|127|169\\.254|192\\.168)\\.[0-9.]+${HOST_END}`,
    },
    {
      id: SAFETY_RULE_IDS.privateIpv4,
      regex: `${AUTHORITY_START}172\\.(?:1[6-9]|2[0-9]|3[01])\\.[0-9.]+${HOST_END}`,
    },
    {
      id: SAFETY_RULE_IDS.sharedIpv4,
      regex: `${AUTHORITY_START}100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.[0-9.]+${HOST_END}`,
    },
    {
      id: SAFETY_RULE_IDS.localIpv6,
      regex:
        `${AUTHORITY_START}\\[(?:::|::1|f[cd][0-9a-f]{2}:[0-9a-f:]*|` +
        `fe[89ab][0-9a-f]:[0-9a-f:]*)\\]${HOST_END}`,
    },
    {
      id: SAFETY_RULE_IDS.mappedIpv4,
      regex: `${AUTHORITY_START}\\[::(?:ffff:)?${IPV4_LOCAL_HEXTET}:[0-9a-f]{1,4}\\]${HOST_END}`,
    },
  ];
  return [
    ...filters.map(({ id, regex }): browser.declarativeNetRequest.Rule => ({
      id,
      priority: FILTER_PRIORITY,
      action: { type: "block" },
      condition: condition(regex),
    })),
    {
      id: SAFETY_RULE_IDS.apiBlock,
      priority: FILTER_PRIORITY,
      action: { type: "block" },
      condition: condition(apiPageOrigin),
    },
    {
      id: SAFETY_RULE_IDS.apiAllow,
      priority: API_PRIORITY,
      action: { type: "allow" },
      condition: {
        ...condition(apiOrigin),
        initiatorDomains: [extensionHost],
        // API calls are fetches. In particular, an extension-opened navigation is not exempt.
        resourceTypes: ["xmlhttprequest"],
      },
    },
  ];
}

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
    const rules = siteExclusionRules(copyExclusions(entries));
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
      const rules = exclusionGuardRules(this.exclusionGuard);
      await browser.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [...EXCLUSION_GUARD_IDS],
        addRules: rules,
      });
      const read = await (entries === null ? unlessSilent(readRules()) : readRules());
      if (read === null) return;
      const [dynamic, session] = read;
      if (
        !sameOwnedRules(dynamic, rules, EXCLUSION_GUARD_IDS) ||
        session.some((rule) => ALL_OWNED_IDS.includes(rule.id))
      ) {
        throw new SafetyError("traffic_guard_failed");
      }
      if (entries !== null) {
        const apiAllow = safetyFilterRules(new URL(browser.runtime.getURL("")).hostname).find(
          (rule) => rule.id === SAFETY_RULE_IDS.apiAllow,
        );
        const expectedAllows = new Map(
          rules.filter((rule) => rule.action.type === "allow").map((rule) => [rule.id, rule]),
        );
        if (apiAllow) expectedAllows.set(apiAllow.id, apiAllow);
        if (
          dynamic.some((rule) => {
            if (!isAllowance(rule) || (rule.priority ?? 1) < EXCLUSION_GUARD_PRIORITY) return false;
            const expected = expectedAllows.get(rule.id);
            return !expected || !sameRule(rule, expected);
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
        ...safetyFilterRules(new URL(browser.runtime.getURL("")).hostname),
        ...siteExclusionRules(this.exclusions),
        ...exclusionGuardRules(this.exclusionGuard),
      ];
      if (killSwitchEnabled) rules.push(baselineRule());
      await browser.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: [...ALL_OWNED_IDS],
        addRules: rules,
      });
      const dynamic = await nativeRead(() => browser.declarativeNetRequest.getDynamicRules());
      if (!sameOwnedRules(dynamic, rules, ALL_OWNED_IDS))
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
        addRules: [sessionRule()],
      });
      const session = await nativeRead(() => browser.declarativeNetRequest.getSessionRules());
      const status = await this.inspect();
      assertGuarded(status);
      if (
        !sameOwnedRules(session, [sessionRule()], [SAFETY_RULE_IDS.sessionAllow]) ||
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
        ...safetyFilterRules(new URL(browser.runtime.getURL("")).hostname),
        ...siteExclusionRules(this.exclusions),
      ];
      if (killSwitchEnabled) rules.push(baselineRule());
      if (
        !sameOwnedRules(dynamic, rules, ALL_OWNED_IDS) ||
        !sameOwnedRules(session, [sessionRule()], ALL_OWNED_IDS)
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
          const filters = safetyFilterRules(new URL(browser.runtime.getURL("")).hostname);
          const exclusions = siteExclusionRules(this.exclusions);
          const guard = exclusionGuardRules(this.exclusionGuard);
          const apiAllow = filters.find((rule) => rule.id === SAFETY_RULE_IDS.apiAllow);
          const expectedAllows = new Map(
            [...exclusions, ...guard]
              .filter((rule) => rule.action.type === "allow")
              .map((rule) => [rule.id, rule]),
          );
          if (apiAllow) expectedAllows.set(apiAllow.id, apiAllow);
          const unexpectedAllow =
            dynamic.some((rule) => {
              if (!isAllowance(rule)) return false;
              const expected = expectedAllows.get(rule.id);
              return !expected || !sameRule(rule, expected);
            }) || session.some((rule) => isAllowance(rule) && !sameRule(rule, sessionRule()));
          const exclusionRulesVerified =
            sameOwnedRules(dynamic, exclusions, SAFETY_EXCLUSION_RULE_IDS) &&
            sameOwnedRules(dynamic, guard, EXCLUSION_GUARD_IDS) &&
            !dynamic.some((rule) => rule.id === SAFETY_RULE_IDS.sessionAllow) &&
            !session.some((rule) => DYNAMIC_IDS.includes(rule.id));
          const baseline = dynamic.find((rule) => rule.id === SAFETY_RULE_IDS.baseline);
          const malformedBaseline = baseline !== undefined && !sameRule(baseline, baselineRule());
          const sessionAllowance = session.find((rule) => rule.id === SAFETY_RULE_IDS.sessionAllow);
          const malformedSession =
            sessionAllowance !== undefined &&
            (this.exclusionGuard !== null || !sameRule(sessionAllowance, sessionRule()));
          const hasOwnedRules = [...dynamic, ...session].some(
            (rule) => DYNAMIC_IDS.includes(rule.id) || rule.id === SAFETY_RULE_IDS.sessionAllow,
          );
          status.filterActive =
            sameOwnedRules(dynamic, filters, FILTER_IDS) &&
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

  private verifiedScope(
    baseline: browser.declarativeNetRequest.Rule | undefined,
    sessionAllowance: browser.declarativeNetRequest.Rule | undefined,
    exclusions: browser.declarativeNetRequest.Rule[],
  ): NonNullable<SecurityStatus["blockingScope"]> {
    if (this.exclusionGuard !== null)
      return this.exclusionGuard.length > 0 ? "except_excluded" : "all";
    if (baseline && !sessionAllowance) return exclusions.length > 0 ? "except_excluded" : "all";
    return "none";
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

function assertNoneOwned(rules: { id: number }[] = []): void {
  if (rules.some((rule) => ALL_OWNED_IDS.includes(rule.id)))
    throw new SafetyError("traffic_guard_failed");
}

function sameOwnedRules(
  actual: browser.declarativeNetRequest.Rule[],
  expected: browser.declarativeNetRequest.Rule[],
  ownedIds: readonly number[],
): boolean {
  const owned = actual.filter((rule) => ownedIds.includes(rule.id));
  const ownedById = new Map(owned.map((rule) => [rule.id, rule]));
  return (
    owned.length === expected.length &&
    ownedById.size === owned.length &&
    expected.every((rule) => {
      const item = ownedById.get(rule.id);
      return item !== undefined && sameRule(item, rule);
    })
  );
}

function isAllowance(rule: browser.declarativeNetRequest.Rule): boolean {
  return rule.action.type === "allow" || rule.action.type === "allowAllRequests";
}

function sameRule(
  a: browser.declarativeNetRequest.Rule,
  b: browser.declarativeNetRequest.Rule,
): boolean {
  return canonical(normalizeFirefoxRule(a)) === canonical(normalizeFirefoxRule(b));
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

function normalizeFirefoxRule(rule: browser.declarativeNetRequest.Rule): unknown {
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

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
