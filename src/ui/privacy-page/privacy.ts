// SPDX-License-Identifier: MPL-2.0

import { extensionApi } from "@platform/bridge";
import { ExtensionLanguageStorage } from "../../core/storage/language-storage";
import {
  isLanguagePreference,
  languageDirection,
  resolveLanguage,
  type Language,
} from "../../core/shared/language";
import { configureLegalLinks } from "../../core/shared/legal-links";
import { boundedRead } from "../../core/shared/read-deadline";
import { Translator } from "../../core/shared/translator";

async function initialize(): Promise<void> {
  const requested = new URL(location.href).searchParams.get("lang");
  const preference = isLanguagePreference(requested)
    ? requested
    : await boundedRead(new ExtensionLanguageStorage().read()).catch(() => "auto" as const);
  let language: Language = resolveLanguage(preference, extensionApi.i18n.getUILanguage());
  const translator = new Translator();
  let translate: (key: string) => string;
  try {
    translate = await translator.forLanguage(language);
  } catch {
    language = "en";
    try {
      translate = await translator.forLanguage(language);
    } catch {
      // The complete English notice remains readable if a local catalog is unavailable.
      configureLegalLinks(language);
      return;
    }
  }
  document.documentElement.lang = language;
  document.documentElement.dir = languageDirection(language);
  document.title = translate("privacyNoticeTitle");
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((node) => {
    const key = node.dataset.i18n;
    if (!key) return;
    const text = translate(key);
    if (text !== key) node.textContent = text;
  });
  configureLegalLinks(language);
}

void initialize().catch(() => undefined);
