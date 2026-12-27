// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { LANGUAGE_NAMES, localeDirectory, type Language } from "../../src/core/shared/language";
import type { Catalog } from "../../src/core/shared/translator";

type Misreading = readonly [language: Language, key: string, wording: string];

const LANGUAGES = Object.keys(LANGUAGE_NAMES) as Language[];

function catalogOf(language: Language): Catalog {
  const url = new URL(
    `../../assets/_locales/${localeDirectory(language)}/messages.json`,
    import.meta.url,
  );
  return JSON.parse(readFileSync(url, "utf8")) as Catalog;
}

const textOf = (language: Language, key: string) => catalogOf(language)[key]?.message ?? "";

function wrongTexts(misreadings: readonly Misreading[]): string[] {
  return misreadings.flatMap(([language, key, wording]) => {
    const text = textOf(language, key);
    return text && !text.toLowerCase().includes(wording) ? [] : [`${language} ${key}: ${text}`];
  });
}

/** The texts of one language in which this wording appears, wherever it is. */
function textsWith(language: Language, wording: RegExp): string[] {
  return Object.entries(catalogOf(language))
    .filter(([, { message }]) => wording.test(message))
    .map(([key, { message }]) => `${language} ${key}: ${message}`);
}

/** Thai separates its sentences with a space, and every other catalog with a full stop. */
const sentences = (language: Language, text: string) =>
  text.split(language === "th" ? / / : /(?<=[.。।۔።։។။])\s*/u).filter(Boolean);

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

  it("OK IFT1 an interrupted change of the exclusions only asks to try again, in every language", () => {
    // Whether the browser is blocked is then not known: the title of the panel tells the state.
    const wrong = LANGUAGES.filter((language) => {
      const interrupted = sentences(language, textOf(language, "siteExclusionsInterrupted"));
      const unknown = sentences(language, textOf(language, "error_unknown_error"));
      return interrupted.length !== 2 || unknown.length < 2 || interrupted[1] !== unknown.at(-1);
    });
    expect(LANGUAGES).toHaveLength(70);
    expect(wrong).toEqual([]);
  });

  it("OK IFT1 names the sites outside the VPN without a word for removed ones", () => {
    const OUTSIDE_VPN = [
      "siteExclusions",
      "siteExclusionsReloadRequired",
      "killSwitchHelp",
      "localNetworkHelp",
      "siteExclusionsEmpty",
      "siteExclusionsResources",
      "siteExclusionsWebRtc",
      "statusBlockedExceptions",
      "securityBlockedExceptions",
      "siteExclusionsPreferencesReset",
      "siteExclusionsConflict",
      "diagnosticsPrivacy",
      "privacyNoticeLocal",
      "privacyNoticeReports",
    ];
    expect(
      wrongTexts(
        OUTSIDE_VPN.flatMap((key): Misreading[] => [
          ["pt-BR", key, "excluíd"],
          ["pt-BR", key, "exclusões"],
          ["ig", key, "ewepụrụ"],
          ["ig", key, "mwepụ"],
          ["km", key, "ដកចេញ"],
          ["km", key, "ការដក"],
        ]),
      ),
    ).toEqual([]);
    // Something surprising, for an exception.
    expect(textsWith("mg", /maningana/i)).toEqual([]);
  });

  it("OK IFT1 never says that a stopped protection continues", () => {
    expect(
      wrongTexts([
        ["tr", "recoveryHelp", "sürdür"],
        ["tr", "sessionRefusedHelp", "sürdür"],
        ["tr", "proxyConflictHelp", "sürdür"],
        ["rw", "recoveryHelp", "bukomeze"],
        ["rw", "sessionRefusedHelp", "bukomeze"],
        ["rw", "proxyConflictHelp", "bukomeze"],
        ["rw", "proxyConflictHelp", "ikomeza"],
        // An emergency stop, or a switch which turns something off, for a block of the browsing.
        ["nl", "killSwitch", "noodstop"],
        ["sv", "killSwitch", "nödstopp"],
        ["tr", "killSwitch", "kapatma"],
        // Browsing "delayed", for a browsing which is stopped.
        ["ps", "statusBlockedRetry", "ځنډول"],
        ["ps", "statusBlockedAction", "ځنډول"],
      ]),
    ).toEqual([]);
  });

  it("OK IFT1 addresses the reader in one way in German and in Dutch", () => {
    // "Sie" also means "they": it cannot be counted, but the familiar forms can be refused.
    expect(textsWith("de", /(?<!\p{L})(?:du|dich|dir|dein(?:e[mnrs]?)?)(?!\p{L})/iu)).toEqual([]);
    // Such an order opens its sentence, or follows "und" or "bitte": elsewhere it is a noun.
    expect(
      textsWith(
        "de",
        /(?:^|[.:!?] |(?<!\p{L})(?:und|bitte) )(?:versuch|prüf|wähl|öffn|klick|meld|bestätig|wart|entfern|erlaub|verbind|schütz|erhöh)e(?!\p{L})/iu,
      ),
    ).toEqual([]);
    expect(textsWith("nl", /(?<!\p{L})(?:u|uw)(?!\p{L})/iu)).toEqual([]);
  });

  it("OK IFT1 the excluded sites and the VPN location have two names in Arabic", () => {
    // Alone, that word is the VPN location: a web site always comes with its second word.
    const EXCLUDED_SITES = Object.keys(catalogOf("ar")).filter(
      (key) => key.startsWith("siteExclusion") || key.endsWith("BlockedExceptions"),
    );
    expect(EXCLUDED_SITES.length).toBeGreaterThan(20);
    expect(
      [...EXCLUDED_SITES, "killSwitchHelp"].filter((key) =>
        /(?:موقع|مواقع)(?! (?:ال)?ويب)/u.test(textOf("ar", key)),
      ),
    ).toEqual([]);
  });

  it("OK IFT1 keeps the English name of the Firefox page next to its translation, where Firefox has none", () => {
    const LEFT_IN_ENGLISH: Language[] = [
      "am",
      "ha",
      "ig",
      "lo",
      "mg",
      "ml",
      "or",
      "ps",
      "rw",
      "so",
      "sw",
      "yo",
    ];
    expect(
      LEFT_IN_ENGLISH.filter(
        (language) =>
          !textOf(language, "error_host_permissions_required").includes("(Permissions)"),
      ),
    ).toEqual([]);
  });

  it("OK IFT1 the slow disconnection has its own text in every language", () => {
    const english = textOf("en", "disconnectSlow");
    expect(english).not.toBe("");
    expect(
      LANGUAGES.filter(
        (language) =>
          language !== "en" && ["", english].includes(textOf(language, "disconnectSlow")),
      ),
    ).toEqual([]);
  });

  it("OK IFT1 the text about another extension names one button, in its last sentence", () => {
    const wrong = LANGUAGES.filter((language) => {
      const text = textOf(language, "proxyConflictHelp");
      const [before, after, ...others] = text.split("$1");
      return (
        others.length > 0 ||
        after === undefined ||
        // The extension resumes by itself: the button only serves to keep the other one.
        !before!.includes("FuzeVPN") ||
        text.includes(textOf(language, "retryConnection"))
      );
    });
    expect(wrong).toEqual([]);
  });
});
