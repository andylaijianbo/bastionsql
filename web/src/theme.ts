export type ThemeMode = "dark" | "light";

const THEME_KEY = "bastion_theme";

export function detectInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") {
      return saved;
    }
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  return "dark";
}

export function applyTheme(mode: ThemeMode): void {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.setAttribute("data-theme", mode);
    root.classList.remove("light", "dark");
    root.classList.add(mode);
    root.style.colorScheme = mode;
  }
  try {
    window.localStorage.setItem(THEME_KEY, mode);
  } catch {
    // Ignore storage write errors.
  }
}
