import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Lock, Shield } from "lucide-react";
import { api, type SessionPayload } from "../api/client";
import { persistLocale, type SupportedLocale } from "../i18n";

interface LoginViewProps {
  onSuccess: (session: SessionPayload) => void;
}

export default function LoginView({ onSuccess }: LoginViewProps) {
  const { t, i18n } = useTranslation();
  const locale: SupportedLocale = i18n.language === "zh" ? "zh" : "en";

  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("demo");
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
      const res = await api.login(username, password);
      onSuccess(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const fillDemo = (user: string) => {
    setUsername(user);
    setPassword("demo");
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-slate-950 px-4 text-slate-100">
      <div className="absolute right-6 top-6">
        <button
          id="langToggleBtn"
          type="button"
          onClick={toggleLanguage}
          className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-sky-500/60"
        >
          {t("langToggleLabel")}
        </button>
      </div>

      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-8 shadow-2xl shadow-sky-950/20">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-sky-500/15 ring-1 ring-sky-400/30">
            <Shield className="h-6 w-6 text-sky-400" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">BastionSQL</h1>
            <p className="text-xs text-slate-400">{t("brandTagline")}</p>
          </div>
        </div>

        <h2 className="mb-1 text-base font-medium text-slate-100">{t("login.title")}</h2>
        <p className="mb-6 text-xs text-slate-400">{t("login.subtitle")}</p>

        {errorMsg && (
          <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">{t("login.username")}</label>
            <input
              name="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-sky-500"
              required
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">{t("login.password")}</label>
            <input
              name="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-sky-500"
              required
            />
          </div>
          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-sky-500 px-4 py-2.5 text-sm font-medium text-slate-950 transition hover:bg-sky-400 disabled:opacity-60"
          >
            <Lock className="h-4 w-4" />
            {submitting ? t("login.signingIn") : t("login.submit")}
          </button>
        </form>

        <div className="mt-6 border-t border-slate-800 pt-4">
          <p className="mb-2 text-[11px] font-medium uppercase tracking-wider text-slate-400">{t("login.quickDemo")}</p>
          <div className="flex flex-wrap gap-2">
            {["admin", "reviewer", "author", "alice"].map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => fillDemo(u)}
                className="rounded-md border border-slate-700 bg-slate-800/70 px-2.5 py-1 text-xs font-mono text-slate-200 hover:border-sky-400"
              >
                {u}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
