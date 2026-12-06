import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Database, KeyRound, Plus, Search, XCircle } from "lucide-react";
import { api, type SchemaIntrospection } from "../api/client";

export default function DatasourcesView() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const dsQ = useQuery({ queryKey: ["datasources"], queryFn: api.listDatasources });
  const datasources = dsQ.data?.items || [];

  const [name, setName] = useState("");
  const [dialect, setDialect] = useState("postgres");
  const [dsn, setDsn] = useState("");
  const [env, setEnv] = useState("prod");
  const [schemaData, setSchemaData] = useState<SchemaIntrospection | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; latencyMs: number; error?: string }>>({});
  const [banner, setBanner] = useState<string | null>(null);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    setBanner(null);
    try {
      await api.createDatasource({ name, dialect, dsn, environment: env });
      setName("");
      setDsn("");
      await qc.invalidateQueries({ queryKey: ["datasources"] });
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTest = async (id: string) => {
    const res = await api.testDatasource(id);
    setTestResults((prev) => ({ ...prev, [id]: res }));
  };

  const handleBrowse = async (id: string) => {
    try {
      const schema = await api.introspectDatasource(id);
      setSchemaData(schema);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">{t("datasources.title")}</h2>
        <p className="mt-1 text-sm text-slate-400">{t("datasources.subtitle")}</p>
      </div>

      {banner && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
          {banner}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[1.2fr_1fr]">
        <div className="space-y-4">
          {datasources.map((ds) => {
            const tr = testResults[ds.id];
            return (
              <div key={ds.id} className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500/10 text-sky-400">
                      <Database className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-white">{ds.name}</span>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">{ds.dialect}</span>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">{ds.environment}</span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-400">
                        <span className="font-mono">{ds.id}</span>
                        <span className="inline-flex items-center gap-1 text-emerald-400">
                          <KeyRound className="h-3 w-3" /> AES-256-GCM
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleTest(ds.id)}
                      className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:border-sky-400"
                    >
                      {t("datasources.testBtn")}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleBrowse(ds.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-sky-400"
                    >
                      <Search className="h-3.5 w-3.5" />
                      {t("datasources.schemaBtn")}
                    </button>
                  </div>
                </div>

                {tr && (
                  <div className={`mt-3 flex items-center gap-1.5 text-xs ${tr.ok ? "text-emerald-400" : "text-rose-400"}`}>
                    {tr.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                    <span>{tr.ok ? `OK (${tr.latencyMs} ms)` : tr.error}</span>
                  </div>
                )}
              </div>
            );
          })}

          <form onSubmit={handleAdd} className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
              <Plus className="h-3.5 w-3.5" />
              {t("datasources.addTitle")}
            </h3>
            <div className="grid gap-3 sm:grid-cols-3">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("datasources.nameLabel")}
                required
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
              />
              <select
                value={dialect}
                onChange={(e) => setDialect(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="postgres">postgres</option>
                <option value="mysql">mysql</option>
                <option value="sqlite">sqlite</option>
                <option value="http_upstream">http_upstream</option>
              </select>
              <select
                value={env}
                onChange={(e) => setEnv(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="prod">prod</option>
                <option value="dev">dev</option>
                <option value="test">test</option>
              </select>
            </div>
            <input
              value={dsn}
              onChange={(e) => setDsn(e.target.value)}
              placeholder={t("datasources.dsnLabel")}
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white"
            />
            <button type="submit" className="rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-sky-400">
              {t("common.save")}
            </button>
          </form>
        </div>

        {/* Schema Explorer */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-300">
            {t("datasources.schemaTitle")}
          </h3>
          {schemaData ? (
            <div className="space-y-3">
              <div className="font-mono text-xs text-sky-300">
                {schemaData.datasourceId} ({schemaData.dialect})
              </div>
              {schemaData.tables.map((tbl) => (
                <div key={`${tbl.schema}.${tbl.name}`} className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                  <div className="mb-2 flex items-center justify-between text-xs font-medium text-white">
                    <span className="font-mono">{tbl.schema}.{tbl.name}</span>
                    <span className="text-[11px] text-slate-500">{tbl.columns.length} {t("datasources.columnsCount")}</span>
                  </div>
                  <div className="space-y-1 font-mono text-[11px]">
                    {tbl.columns.map((c) => (
                      <div key={c.name} className="flex items-center justify-between text-slate-300">
                        <span>
                          {c.name}
                          {c.primaryKey && (
                            <span className="ml-1.5 rounded bg-amber-500/20 px-1 text-[10px] text-amber-300">
                              {t("datasources.primaryKey")}
                            </span>
                          )}
                        </span>
                        <span className="text-slate-500">{c.dataType}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500">{t("common.noData")}</p>
          )}
        </div>
      </div>
    </div>
  );
}
