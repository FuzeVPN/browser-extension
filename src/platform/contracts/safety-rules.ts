// SPDX-License-Identifier: MPL-2.0

import { API_BASE_URL } from "../../core/shared/config";
import {
  MAX_SITE_EXCLUSIONS,
  normalizeSavedExclusion,
  type SiteExclusion,
} from "../../core/shared/site-exclusions";
import { SafetyError } from "./network-safety";

// Persistent rules survive an update of the extension: never change a number below.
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
export const EXCLUSION_GUARD_IDS = [SAFETY_EXCLUSION_GUARD_ID, ...SAFETY_EXCLUSION_GUARD_ALLOW_IDS];
export const FILTER_IDS = Object.values(SAFETY_RULE_IDS).filter(
  (id) => id !== SAFETY_RULE_IDS.sessionAllow && id !== SAFETY_RULE_IDS.baseline,
);
export const DYNAMIC_IDS = [
  SAFETY_RULE_IDS.baseline,
  ...FILTER_IDS,
  ...SAFETY_EXCLUSION_RULE_IDS,
  ...EXCLUSION_GUARD_IDS,
];
export const ALL_OWNED_IDS = [...DYNAMIC_IDS, SAFETY_RULE_IDS.sessionAllow];
const BASELINE_PRIORITY = 10;
const EXCLUSION_PRIORITY = 15;
export const EXCLUSION_GUARD_PRIORITY = 17;
const EXCLUSION_GUARD_ALLOW_PRIORITY = 18;
const SESSION_PRIORITY = 20;
const FILTER_PRIORITY = 30;
const API_PRIORITY = 40;

const AUTHORITY_START = "^(?:https?|wss?)://(?:[^/?#@]*@)?";
const HOST_END = "(?::[0-9]+)?(?:/|$)";
// Both browsers normalize numeric IPv4 (including integer/octal/hex input) to dotted decimal,
// and canonicalize IPv4-mapped/compatible IPv6 into hexadecimal hextets.
// Keep ranges in small expressions: Chrome compiles them with RE2 and limits each one to 2KB.
// Exclusions, whose length varies, are preflighted with the regex compiler of each browser.
// These prefixes represent 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10.
const IPV4_LOCAL_HEXTET =
  "(?:[0-9a-f]{1,2}|a[0-9a-f]{2}|7f[0-9a-f]{2}|a9fe|ac1[0-9a-f]|c0a8|64[4-7][0-9a-f])";

export interface SafetyRule<Type extends string> {
  id: number;
  priority: number;
  action: { type: "block" | "allow" };
  condition: {
    resourceTypes: (Type | "xmlhttprequest")[];
    regexFilter?: string;
    initiatorDomains?: string[];
  };
}

/** A rule in place, as a browser returns it: possibly foreign, or changed. */
export interface ReadRule {
  id: number;
  priority?: number;
  action: { type: string };
  condition: object;
}

/** The rules of both browsers, which differ by their resource types and by what they read back. */
export class SafetyRules<Type extends string> {
  constructor(
    private readonly resourceTypes: readonly Type[],
    private readonly browserTypes: () => object | undefined,
    private readonly normalize: (rule: ReadRule) => unknown = (rule) => rule,
  ) {}

  private condition(regexFilter?: string): SafetyRule<Type>["condition"] {
    // A browser refuses every rule of an update which names a type it no longer has.
    const known: unknown[] = Object.values(this.browserTypes() ?? this.resourceTypes);
    return {
      resourceTypes: this.resourceTypes.filter((type) => known.includes(type)),
      ...(regexFilter ? { regexFilter } : {}),
    };
  }

  baseline(): SafetyRule<Type> {
    return {
      id: SAFETY_RULE_IDS.baseline,
      priority: BASELINE_PRIORITY,
      action: { type: "block" },
      condition: this.condition(),
    };
  }

  session(): SafetyRule<Type> {
    return {
      id: SAFETY_RULE_IDS.sessionAllow,
      priority: SESSION_PRIORITY,
      action: { type: "allow" },
      condition: this.condition(),
    };
  }

  /** Destination-only allowances never exempt a page's requests to other hosts. */
  exclusions(entries: SiteExclusion[]): SafetyRule<Type>[] {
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
        condition: this.condition(`${AUTHORITY_START}${subdomains}${host}\\.?${HOST_END}`),
      };
    });
  }

  exclusionGuard(entries: SiteExclusion[] | null): SafetyRule<Type>[] {
    if (entries === null) return [];
    return [
      {
        id: SAFETY_EXCLUSION_GUARD_ID,
        priority: EXCLUSION_GUARD_PRIORITY,
        action: { type: "block" },
        condition: this.condition(),
      },
      ...this.exclusions(entries).map((rule, index) => ({
        ...rule,
        id: 2401 + index,
        priority: EXCLUSION_GUARD_ALLOW_PRIORITY,
      })),
    ];
  }

  filters(extensionHost: string): SafetyRule<Type>[] {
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
      ...filters.map(({ id, regex }): SafetyRule<Type> => ({
        id,
        priority: FILTER_PRIORITY,
        action: { type: "block" },
        condition: this.condition(regex),
      })),
      {
        id: SAFETY_RULE_IDS.apiBlock,
        priority: FILTER_PRIORITY,
        action: { type: "block" },
        condition: this.condition(apiPageOrigin),
      },
      {
        id: SAFETY_RULE_IDS.apiAllow,
        priority: API_PRIORITY,
        action: { type: "allow" },
        condition: {
          ...this.condition(apiOrigin),
          initiatorDomains: [extensionHost],
          // API calls are fetches. In particular, an extension-opened navigation is not exempt.
          // On Chromium, web authentication must follow an explicit controller disconnect: its
          // web view has no documented tab handle to safely scope a temporary navigation allowance.
          resourceTypes: ["xmlhttprequest"],
        },
      },
    ];
  }

  hasUnexpectedAllowance(
    dynamic: ReadRule[],
    session: ReadRule[],
    filters: SafetyRule<Type>[],
    exclusions: SafetyRule<Type>[],
    guard: SafetyRule<Type>[],
  ): boolean {
    const apiAllow = filters.find((rule) => rule.id === SAFETY_RULE_IDS.apiAllow);
    const expectedAllows = new Map(
      [...exclusions, ...guard]
        .filter((rule) => rule.action.type === "allow")
        .map((rule) => [rule.id, rule]),
    );
    if (apiAllow) expectedAllows.set(apiAllow.id, apiAllow);
    return (
      dynamic.some((rule) => {
        if (!isAllowance(rule)) return false;
        const expected = expectedAllows.get(rule.id);
        return !expected || !this.same(rule, expected);
      }) || session.some((rule) => isAllowance(rule) && !this.same(rule, this.session()))
    );
  }

  verifyExclusions(
    dynamic: ReadRule[],
    session: ReadRule[],
    exclusions: SafetyRule<Type>[],
    guard: SafetyRule<Type>[],
  ): boolean {
    return (
      this.sameOwned(dynamic, exclusions, SAFETY_EXCLUSION_RULE_IDS) &&
      this.sameOwned(dynamic, guard, EXCLUSION_GUARD_IDS) &&
      !dynamic.some((rule) => rule.id === SAFETY_RULE_IDS.sessionAllow) &&
      !session.some((rule) => DYNAMIC_IDS.includes(rule.id))
    );
  }

  sameOwned(
    actual: ReadRule[],
    expected: SafetyRule<Type>[],
    ownedIds: readonly number[],
  ): boolean {
    const owned = actual.filter((rule) => ownedIds.includes(rule.id));
    const ownedById = new Map(owned.map((rule) => [rule.id, rule]));
    return (
      owned.length === expected.length &&
      ownedById.size === owned.length &&
      expected.every((rule) => {
        const item = ownedById.get(rule.id);
        return item !== undefined && this.same(item, rule);
      })
    );
  }

  same(a: ReadRule, b: ReadRule): boolean {
    return canonical(this.normalize(a)) === canonical(this.normalize(b));
  }
}

export function copyExclusions(entries: SiteExclusion[]): SiteExclusion[] {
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

export function assertNoneOwned(rules: { id: number }[] = []): void {
  if (rules.some((rule) => ALL_OWNED_IDS.includes(rule.id)))
    throw new SafetyError("traffic_guard_failed");
}

export function isAllowance(rule: ReadRule): boolean {
  return rule.action.type === "allow" || rule.action.type === "allowAllRequests";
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
