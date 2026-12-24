// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { localeDirectory, type Language } from "../../src/core/shared/language";
import type { Catalog } from "../../src/core/shared/translator";

type Misreading = readonly [language: Language, key: string, wording: string];

function wrongTexts(misreadings: readonly Misreading[]): string[] {
  return misreadings.flatMap(([language, key, wording]) => {
    const url = new URL(
      `../../assets/_locales/${localeDirectory(language)}/messages.json`,
      import.meta.url,
    );
    const catalog = JSON.parse(readFileSync(url, "utf8")) as Catalog;
    const text = catalog[key]?.message ?? "";
    return text && !text.toLowerCase().includes(wording) ? [] : [`${language} ${key}: ${text}`];
  });
}

describe("meaning of the translated protection texts", () => {
  it("OK IFT1 keeps misleading wordings out of the kill switch, exclusion and sign-out texts", () => {
    expect(
      wrongTexts([
        // "Turn the switch off", as the name of the kill switch.
        ["fil", "killSwitch", "patayin"],
        ["ms", "killSwitch", "matikan"],
        ["uk", "killSwitch", "вимкнути"],
        // "Deleted" sites, for the sites which bypass the VPN.
        ["fa", "siteExclusions", "حذف"],
        ["fa", "siteExclusionsPreferencesReset", "حذف"],
        ["fa", "localNetworkHelp", "حذف"],
        // A "blocked" domain, for an excluded one which still reaches the local network.
        ["el", "localNetworkHelp", "αποκλεισμένος"],
        // The account itself has expired, not its session.
        ["ru", "error_api_token_expired", "срок действия вашей"],
        // Leaving the local network, instead of signing out on this device.
        ["ru", "logoutLocalComplete", "сети"],
      ]),
    ).toEqual([]);
  });

  it("uses the same meaning wherever excluded sites and the public address appear", () => {
    expect(
      wrongTexts([
        ["fa", "siteExclusionsConflict", "حذف"],
        ["fa", "siteExclusionsResources", "حذف"],
        ["fa", "siteExclusionsWebRtc", "حذف"],
        ["fa", "statusBlockedExceptions", "حذف"],
        ["fa", "securityBlockedExceptions", "حذف"],
        // The word reserved for VPN locations.
        ["el", "siteExclusions", "τοποθεσ"],
        ["el", "siteExclusionsConflict", "τοποθεσ"],
        ["el", "siteExclusionsWebRtc", "τοποθεσ"],
        ["el", "securityBlockedExceptions", "τοποθεσ"],
        ["el", "siteExclusionsEmpty", "αποκλεισμέν"],
        // "Intellectual property", which shares the abbreviation.
        ["ar", "publicIp", "الملكية"],
      ]),
    ).toEqual([]);
  });

  it("never tells a reader to renew the plan, nor that devices have no limit", () => {
    expect(
      wrongTexts([
        // Renewing the plan, for a button which only reads its status again.
        ["nl", "refreshSubscription", "abonnement vernieuwen"],
        ["cs", "refreshSubscription", "obnovit předplatné"],
        ["el", "refreshSubscription", "ανανέωση συνδρομής"],
        ["tr", "refreshSubscription", "aboneliği yenile"],
        ["ta", "refreshSubscription", "சந்தாவைப் புதுப்பி"],
        ["ja", "refreshSubscription", "サブスクリプションを更新"],
        ["mg", "refreshSubscription", "hanavao"],
        // "There is no limit", for a limit which could not be read.
        ["yo", "deviceQuotaUnknown", "òpin ẹ̀rọ kò sí"],
        ["ig", "deviceQuotaUnknown", "oke ngwaọrụ adịghị"],
        // Looking the address over, instead of confirming it.
        ["uk", "error_email_verification_required", "перевірте"],
      ]),
    ).toEqual([]);
  });
});
