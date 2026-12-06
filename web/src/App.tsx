import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Cpu, Database, RefreshCw, Shield, ShieldCheck } from "lucide-react";
import { persistLocale, type SupportedLocale } from "./i18n";

interface ReadyzPayload {
  status: string;
  service: string;
  mode: string;
  role: string;
  goVersion: string;
  policy: {
    version: string;
    adr: string;
    hash: string;
    source: string;
  };
  store: {
    dialect: string;
    migrationsApplied: number;
    latestVersion: string;
  };
}

export default function App() {
  const { t, i18n } = useTranslation();
  const locale: SupportedLocale = i18n.language === "zh" ? "zh" : "en";

  const [readyz, setReadyz] = useState<ReadyzPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadReadyz = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/readyz", { headers: { Accept: "application/json" } });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as ReadyzPayload;
      setReadyz(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadReadyz();
  }, [loadReadyz]);

  const handleToggleLanguage = () => {
    const next: SupportedLocale = locale === "en" ? "zh" : "en";
    persistLocale(next);
    void i18n.changeLanguage(next);
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800/80 bg-slate-900/70 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 ring-1 ring-sky-400/30">
              <Shield className="h-5 w-5 text-sky-400" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <span className="text-lg font-semibold tracking-tight text-white">BastionSQL</span>
                <span className="rounded-full bg-sky-500/10 px-2.5 py-0.5 text-xs font-medium text-sky-300 ring-1 ring-sky-400/25">
                  {t("milestoneBadge")}
                </span>
              </div>
              <p className="text-xs text-slate-400">{t("brandTagline")}</p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {loading ? t("statusLoading") : errorMsg ? t("statusError") : t("statusReady")}
            </span>
            <button
              id="langToggleBtn"
              type="button"
              aria-label="Switch language"
              onClick={handleToggleLanguage}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-sky-500/50 hover:bg-slate-700"
            >
              {locale === "en" ? "中文" : "EN"}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-10">
        <section className="mb-8 flex flex-col justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-6 md:flex-row md:items-center">
          <div className="space-y-1.5">
            <h1 className="text-2xl font-semibold tracking-tight text-white">{t("heroTitle")}</h1>
            <p className="max-w-3xl text-sm text-slate-400">{t("heroSubtitle")}</p>
          </div>
          <button
            type="button"
            onClick={() => void loadReadyz()}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-sky-400 disabled:opacity-60"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            {t("refreshBtn")}
          </button>
        </section>

        {errorMsg && (
          <div className="mb-6 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {t("statusError")}: {errorMsg}
          </div>
        )}

        <section className="grid gap-6 md:grid-cols-3">
          <article className="rounded-2xl border border-slate-800 bg-slate-900/50 p-6">
            <div className="mb-4 flex items-center gap-3">
              <div className="rounded-lg bg-emerald-500/10 p-2 ring-1 ring-emerald-500/20">
                <ShieldCheck className="h-5 w-5 text-emerald-400" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-white">{t("cards.policyTitle")}</h2>
                <p className="text-xs text-slate-400">{t("cards.policyDesc")}</p>
              </div>
            </div>
            <dl className="space-y-2.5 text-sm">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.version")}</dt>
                <dd className="font-mono text-slate-200">{readyz?.policy.version ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.adr")}</dt>
                <dd className="font-mono text-emerald-300">{readyz?.policy.adr ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.source")}</dt>
                <dd className="font-mono text-slate-200">{readyz?.policy.source ?? "—"}</dd>
              </div>
              <div className="pt-1">
                <dt className="mb-1 text-xs text-slate-400">{t("labels.hash")}</dt>
                <dd className="truncate rounded bg-slate-950 px-2 py-1 font-mono text-xs text-slate-300">
                  {readyz?.policy.hash ?? "—"}
                </dd>
              </div>
            </dl>
          </article>

          <article className="rounded-2xl border border-slate-800 bg-slate-900/50 p-6">
            <div className="mb-4 flex items-center gap-3">
              <div className="rounded-lg bg-sky-500/10 p-2 ring-1 ring-sky-500/20">
                <Database className="h-5 w-5 text-sky-400" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-white">{t("cards.storeTitle")}</h2>
                <p className="text-xs text-slate-400">{t("cards.storeDesc")}</p>
              </div>
            </div>
            <dl className="space-y-2.5 text-sm">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.dialect")}</dt>
                <dd className="font-mono text-slate-200">{readyz?.store.dialect ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.migrations")}</dt>
                <dd className="font-mono text-sky-300">{readyz?.store.migrationsApplied ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.latestMigration")}</dt>
                <dd className="font-mono text-slate-200">{readyz?.store.latestVersion ?? "—"}</dd>
              </div>
            </dl>
          </article>

          <article className="rounded-2xl border border-slate-800 bg-slate-900/50 p-6">
            <div className="mb-4 flex items-center gap-3">
              <div className="rounded-lg bg-violet-500/10 p-2 ring-1 ring-violet-500/20">
                <Cpu className="h-5 w-5 text-violet-400" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-white">{t("cards.runtimeTitle")}</h2>
                <p className="text-xs text-slate-400">{t("cards.runtimeDesc")}</p>
              </div>
            </div>
            <dl className="space-y-2.5 text-sm">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.role")}</dt>
                <dd className="font-mono text-slate-200">{readyz?.role ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.mode")}</dt>
                <dd className="font-mono text-slate-200">{readyz?.mode ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">{t("labels.goVersion")}</dt>
                <dd className="font-mono text-violet-300">{readyz?.goVersion ?? "—"}</dd>
              </div>
            </dl>
          </article>
        </section>
      </main>
    </div>
  );
}
