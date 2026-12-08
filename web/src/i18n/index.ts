import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "./en";
import { zh } from "./zh";

export type SupportedLocale = "en" | "zh";

const STORAGE_KEY = "bastion_locale";

export function detectInitialLocale(): SupportedLocale {
  try {
    const params = new URLSearchParams(window.location.search);
    const q = params.get("lang");
    if (q === "en" || q === "zh") {
      return q;
    }
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "zh") {
      return saved;
    }
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  return "en";
}

export function persistLocale(locale: SupportedLocale): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Ignore storage write errors.
  }
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
}


const resources = { en, zh };


const initialLocale = detectInitialLocale();
persistLocale(initialLocale);

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale,
  fallbackLng: "en",
  interpolation: {
    escapeValue: false,
  },
});

export default i18n;
