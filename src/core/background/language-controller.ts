// SPDX-License-Identifier: MPL-2.0

import { extensionApi, hasExtensionApi } from "@platform/bridge";
import {
  isLanguagePreference,
  resolveLanguage,
  type LanguagePreference,
  type LanguageState,
} from "../shared/language";
import { withReadDeadline } from "../shared/read-deadline";
import { Translator } from "../shared/translator";
import type { LanguageStorage } from "../storage/language-storage";

export class LanguageController {
  private state: LanguageState;
  private initialization: Promise<void> | null = null;
  private changes: Promise<void> = Promise.resolve();
  private translate: (key: string, substitutions?: string[]) => string = nativeMessage;

  constructor(
    private readonly storage: LanguageStorage,
    private readonly browserLanguage: () => string,
    private readonly translator = new Translator(),
  ) {
    this.state = {
      languagePreference: "auto",
      effectiveLanguage: resolveLanguage("auto", browserLanguage()),
    };
  }

  initialize(): Promise<void> {
    if (this.initialization) return this.initialization;
    const loading: Promise<void> = withReadDeadline(1_500, async (wait) => {
      const preference = await wait(this.storage.read());
      const language = resolveLanguage(preference, this.browserLanguage());
      let effectiveLanguage = language;
      let translate: typeof this.translate;
      try {
        translate = await wait(this.translator.forLanguage(language));
      } catch (error) {
        if (language === "en") throw error;
        translate = await wait(this.translator.forLanguage("en"));
        effectiveLanguage = "en";
      }
      // A retry after an English fallback may overlap a manual language change.
      if (this.initialization !== loading) return;
      this.translate = translate;
      this.state = { languagePreference: preference, effectiveLanguage };
      if (language !== effectiveLanguage) this.initialization = null;
    }).catch((error: unknown) => {
      if (this.initialization === loading) this.initialization = null;
      throw error;
    });
    this.initialization = loading;
    return loading;
  }

  getState(): LanguageState {
    return { ...this.state };
  }
  message(key: string, substitutions?: string[]): string {
    return this.translate(key, substitutions);
  }

  async setPreference(preference: LanguagePreference): Promise<void> {
    if (!isLanguagePreference(preference)) throw new Error("invalid_language");
    const update = this.changes.then(async () => {
      // Replacing a preference does not require the old catalog to be readable.
      // Only a successful write supersedes an in-flight initialization.
      const effectiveLanguage = resolveLanguage(preference, this.browserLanguage());
      const translate = await this.translator.forLanguage(effectiveLanguage);
      await this.storage.write(preference);
      this.state = { languagePreference: preference, effectiveLanguage };
      this.translate = translate;
      this.initialization = Promise.resolve();
    });
    this.changes = update.catch(() => undefined);
    await update;
  }
}

function nativeMessage(key: string, substitutions?: string[]): string {
  return !hasExtensionApi() ? key : extensionApi.i18n.getMessage(key, substitutions) || key;
}
