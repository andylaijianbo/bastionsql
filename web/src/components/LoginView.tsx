import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Eye, EyeOff, Lock, Moon, Shield, ShieldCheck, Sun } from "lucide-react";
import { api, errorMessage, type SessionPayload } from "../api/client";
import { persistLocale, type SupportedLocale } from "../i18n";
import type { ThemeMode } from "../theme";
import { Badge, NoticeBanner, btnPrimaryCls, inputCls } from "./ui";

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

  const pillars = [
    { title: t("login.pillar1Title"), desc: t("login.pillar1Desc") },
    { title: t("login.pillar2Title"), desc: t("login.pillar2Desc") },
    { title: t("login.pillar3Title"), desc: t("login.pillar3Desc") },
  ];

  return (
    <div className="relative flex min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Top-right utility controls */}
      <div className="absolute right-6 top-5 z-10 flex items-center gap-2">
        <button
          type="button"
          onClick={onToggleTheme}
          title={theme === "dark" ? t("themeLight") : t("themeDark")}
          aria-label={theme === "dark" ? t("themeLight") : t("themeDark")}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
        <button
          id="langToggleBtn"
          type="button"
          onClick={toggleLanguage}
          className="h-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)]"
        >
          {t("langToggleLabel")}
        </button>
      </div>

      {/* Left Enterprise Architecture Showcase */}
      <div className="bg-subtle-grid hidden w-[48%] flex-col justify-between border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] p-12 lg:flex">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]">
            <Shield className="h-5 w-5 text-[var(--accent-fg)]" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-base font-semibold tracking-tight text-[var(--text-primary)]">BastionSQL</span>
              <Badge tone="accent">{t("controlPlaneBadge")}</Badge>
            </div>
            <p className="text-xs text-[var(--text-muted)]">{t("brandTagline")}</p>
          </div>
        </div>

        <div className="max-w-lg space-y-8">
          <div>
            <div className="mb-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1 text-xs font-medium text-[var(--accent-fg)]">
              <ShieldCheck className="h-3.5 w-3.5" />
              {t("login.heroEyebrow")}
            </div>
            <h1 className="text-balance text-3xl font-semibold leading-snug tracking-tight text-[var(--text-primary)]">
              {t("login.heroTitle")}
            </h1>
            <p className="mt-3 text-pretty text-sm leading-relaxed text-[var(--text-secondary)]">{t("login.heroDesc")}</p>
          </div>

          <div className="space-y-4">
            {pillars.map((item) => (
              <div
                key={item.title}
                className="flex gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
              >
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-fg)]" />
                <div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">{item.title}</div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">{item.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-4 text-xs font-mono text-[var(--text-muted)]">
          <span>AES-256-GCM</span>
          <span>/</span>
          <span>HMAC-SHA256 Audit</span>
          <span>/</span>
          <span>ADR-0030 &amp; ADR-0031</span>
        </div>
      </div>

      {/* Right Sign-in Form Column */}
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
        <div className="w-full max-w-md">
          {/* Compact mobile brand */}
          <div className="mb-8 flex items-center gap-3 lg:hidden">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]">
              <Shield className="h-5 w-5 text-[var(--accent-fg)]" />
            </div>
            <div>
              <div className="text-base font-semibold text-[var(--text-primary)]">BastionSQL</div>
              <p className="text-xs text-[var(--text-muted)]">{t("brandTagline")}</p>
            </div>
          </div>

          <div
            style={{ boxShadow: "var(--shadow-card)" }}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8"
          >
            <div className="mb-6">
              <h2 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">{t("login.title")}</h2>
              <p className="mt-1.5 text-pretty text-xs leading-relaxed text-[var(--text-secondary)]">{t("login.subtitle")}</p>
            </div>

            {errorMsg && (
              <div className="mb-5">
                <NoticeBanner kind="err" text={errorMsg} />
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="bastion-username" className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
                  {t("login.username")}
                </label>
                <input
                  id="bastion-username"
                  name="username"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={t("login.usernamePlaceholder")}
                  className={`${inputCls} py-2.5 text-sm`}
                  required
                />
              </div>

              <div>
                <label htmlFor="bastion-password" className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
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
                    className={`${inputCls} py-2.5 pr-10 text-sm`}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={t("login.togglePasswordVisibility")}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className={`${btnPrimaryCls} mt-2 w-full py-2.5 text-sm font-semibold`}
              >
                <Lock className="h-4 w-4" />
                {submitting ? t("login.signingIn") : t("login.submit")}
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
