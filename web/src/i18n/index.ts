import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "./en";

export type SupportedLocale = "en" | "zh";

const STORAGE_KEY = "bastion_locale";

let zhLoadPromise: Promise<void> | null = null;

export function loadLocale(locale: SupportedLocale): Promise<void> {
  if (locale === "en" || i18n.hasResourceBundle("zh", "translation")) {
    return Promise.resolve();
  }
  if (!zhLoadPromise) {
    zhLoadPromise = import("./zh").then(({ zh }) => {
      i18n.addResourceBundle("zh", "translation", zh.translation, true, true);
    });
  }
  return zhLoadPromise;
}

export async function switchLocale(locale: SupportedLocale): Promise<void> {
  persistLocale(locale);
  await loadLocale(locale);
  await i18n.changeLanguage(locale);
}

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

const initialLocale = detectInitialLocale();
persistLocale(initialLocale);

void i18n.use(initReactI18next).init({
  resources: { en },
  lng: "en",
  fallbackLng: "en",
  interpolation: {
    escapeValue: false,
  },
});

if (initialLocale === "zh") {
  void loadLocale("zh").then(() => i18n.changeLanguage("zh"));
}

export default i18n;
