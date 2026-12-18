import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Moon, Shield, Sun } from "lucide-react";
import { api, errorMessage, type SessionPayload } from "../api/client";
import { persistLocale, type SupportedLocale } from "../i18n";
import type { ThemeMode } from "../theme";
import { ActionButton, NoticeBanner, fieldLabelCls, inputCls } from "./ui";

interface LoginViewProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  onSuccess: (session: SessionPayload) => void;
}

export default function LoginView({ theme, onToggleTheme, onSuccess }: LoginViewProps) {
  const { t, i18n } = useTranslation();
  const locale: SupportedLocale = i18n.language === "zh" ? "zh" : "en";

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const toggleLanguage = () => {
    const next: SupportedLocale = locale === "en" ? "zh" : "en";
    persistLocale(next);
    void i18n.changeLanguage(next);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await api.login(username.trim(), password);
      onSuccess(res);
    } catch (err) {
      setErrorMsg(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const utilityButtonCls =
    "inline-flex h-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]";

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-6 py-12 text-[var(--text-primary)]">
      <div className="absolute right-6 top-5 z-10 flex items-center gap-2">
        <button
          type="button"
          onClick={onToggleTheme}
          title={theme === "dark" ? t("themeLight") : t("themeDark")}
          aria-label={theme === "dark" ? t("themeLight") : t("themeDark")}
          className={`${utilityButtonCls} w-8`}
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
        <button
          id="langToggleBtn"
          type="button"
          onClick={toggleLanguage}
          className={`${utilityButtonCls} px-3`}
        >
          {t("langToggleLabel")}
        </button>
      </div>

      <main className="w-full max-w-sm">
        <div className="mb-7 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]">
            <Shield className="h-5 w-5 text-[var(--accent-fg)]" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">BastionSQL</h1>
        </div>

        <div className="shadow-[var(--shadow-card)] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          {errorMsg && (
            <div className="mb-4">
              <NoticeBanner kind="err" text={errorMsg} />
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="bastion-username" className={fieldLabelCls}>
                {t("login.username")}
              </label>
              <input
                id="bastion-username"
                name="username"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={t("login.usernamePlaceholder")}
                className={`${inputCls} py-2 text-sm`}
                required
              />
            </div>

            <div>
              <label htmlFor="bastion-password" className={fieldLabelCls}>
                {t("login.password")}
              </label>
              <div className="relative">
                <input
                  id="bastion-password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("login.passwordPlaceholder")}
                  className={`${inputCls} py-2 pr-10 text-sm`}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={t("login.togglePasswordVisibility")}
                  aria-pressed={showPassword}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <ActionButton
              type="submit"
              variant="primary"
              pending={submitting}
              className="mt-2 w-full py-2.5 text-sm font-semibold"
            >
              {submitting ? t("login.signingIn") : t("login.submit")}
            </ActionButton>
          </form>
        </div>
      </main>
    </div>
  );
}
