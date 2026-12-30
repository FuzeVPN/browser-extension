// SPDX-License-Identifier: MPL-2.0

export const LANGUAGE_NAMES = {
  en: "English",
  es: "Español",
  "pt-BR": "Português",
  de: "Deutsch",
  fr: "Français",
  ar: "العربية",
  tr: "Türkçe",
  ja: "日本語",
  id: "Bahasa Indonesia",
  ru: "Русский",
  it: "Italiano",
  ko: "한국어",
  pl: "Polski",
  nl: "Nederlands",
  hi: "हिन्दी",
  vi: "Tiếng Việt",
  uk: "Українська",
  th: "ไทย",
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
  fa: "فارسی",
  ur: "اردو",
  fil: "Filipino",
  ms: "Bahasa Melayu",
  ro: "Română",
  cs: "Čeština",
  sv: "Svenska",
  da: "Dansk",
  no: "Norsk",
  el: "Ελληνικά",
  am: "አማርኛ",
  bn: "বাংলা",
  bg: "Български",
  hr: "Hrvatski",
  et: "Eesti",
  fi: "Suomi",
  gu: "ગુજરાતી",
  he: "עברית",
  hu: "Magyar",
  kn: "ಕನ್ನಡ",
  lv: "Latviešu",
  lt: "Lietuvių",
  ml: "മലയാളം",
  mr: "मराठी",
  sr: "Српски",
  sk: "Slovenčina",
  sl: "Slovenščina",
  sw: "Kiswahili",
  ta: "தமிழ்",
  te: "తెలుగు",
  sq: "Shqip",
  hy: "Հայերեն",
  az: "Azərbaycan",
  my: "မြန်မာ",
  si: "සිංහල",
  ka: "ქართული",
  ha: "Hausa",
  ig: "Igbo",
  kk: "Қазақ тілі",
  km: "ខ្មែរ",
  rw: "Kinyarwanda",
  lo: "ລາວ",
  mg: "Malagasy",
  ne: "नेपाली",
  or: "ଓଡ଼ିଆ",
  uz: "Oʻzbek",
  ps: "پښتو",
  pa: "ਪੰਜਾਬੀ",
  so: "Soomaali",
  yo: "Yorùbá",
} as const;

export type Language = keyof typeof LANGUAGE_NAMES;
export function languageDirection(language: Language): "ltr" | "rtl" {
  return ["ar", "fa", "ur", "he", "ps"].includes(language) ? "rtl" : "ltr";
}

export type LanguagePreference = "auto" | Language;
export interface LanguageState {
  languagePreference: LanguagePreference;
  effectiveLanguage: Language;
}

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === "auto" || (typeof value === "string" && Object.hasOwn(LANGUAGE_NAMES, value));
}

function resolveChineseLanguage(parts: string[]): Language {
  // Prefer the requested script. Only the region subtag can supply a fallback.
  let index = 1;
  // Older tags can include an extended language subtag, e.g. zh-yue-HK.
  while (index <= 3 && /^[a-z]{3}$/.test(parts[index] ?? "")) index++;
  const script = parts[index]?.length === 4 ? parts[index] : undefined;
  if (script === "hans") return "zh-CN";
  if (script === "hant") return "zh-TW";
  const region = parts[script ? index + 1 : index];
  return region === "tw" || region === "hk" || region === "mo" ? "zh-TW" : "zh-CN";
}

export function resolveLanguage(preference: LanguagePreference, browserLanguage: string): Language {
  if (preference !== "auto") return preference;
  const parts = browserLanguage.trim().toLowerCase().replaceAll("_", "-").split("-");
  const base = parts[0];
  if (base === "zh") return resolveChineseLanguage(parts);
  if (base === "pt") return "pt-BR";
  if (base === "nb" || base === "nn") return "no";
  if (base === "tl") return "fil";
  if (base === "in") return "id";
  if (base === "iw") return "he";
  return base && Object.hasOwn(LANGUAGE_NAMES, base) ? (base as Language) : "en";
}

export function localeDirectory(language: Language): string {
  if (language === "pt-BR") return "pt_BR";
  if (language === "zh-CN") return "zh_CN";
  if (language === "zh-TW") return "zh_TW";
  return language;
}
