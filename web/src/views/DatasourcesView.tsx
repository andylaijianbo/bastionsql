import { useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Database, KeyRound, Plus, Search, Table2, XCircle } from "lucide-react";
import { api, errorMessage, type ReleaseEnvironment, type SchemaIntrospection } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import {
  Badge,
  EmptyState,
  NoticeBanner,
  PageHeader,
  Panel,
  btnPrimaryCls,
  btnSecondaryCls,
  fieldLabelCls,
  inputCls,
  selectCls,
} from "../components/ui";
import QueryError from "../components/QueryError";

import { useCan } from "../components/permissions";
import ColumnImpact from "../components/ColumnImpact";
import SchemaQueryDraft from "./studio/SchemaQueryDraft";

export default function DatasourcesView({ onOpenDraft }: { onOpenDraft: (id: string, env: ReleaseEnvironment) => void }) {
  const canEdit = useCan("api:edit");
  const [editingTable, setEditingTable] = useState("");
  const { t } = useTranslation();
  const qc = useQueryClient();

  const dsQ = useQuery({ queryKey: queryKeys.datasources, queryFn: api.listDatasources });
  const datasources = dsQ.data?.items || [];

  const [name, setName] = useState("");
  const [dialect, setDialect] = useState("postgres");
  const [dsn, setDsn] = useState("");
  const [env, setEnv] = useState("prod");
  const [schemaData, setSchemaData] = useState<SchemaIntrospection | null>(null);
  const selectedDS = datasources.find((ds) => ds.id === schemaData?.datasourceId);
  const [schemaFilter, setSchemaFilter] = useState("");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; latencyMs: number; error?: string }>>({});
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      await api.createDatasource({ name, dialect, dsn, environment: env });
      setName("");
      setDsn("");
      setNotice({ kind: "ok", text: t("datasources.addedNotice") });
      await qc.invalidateQueries({ queryKey: queryKeys.datasources });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const handleTest = async (id: string) => {
    setNotice(null);
    try {
      const res = await api.testDatasource(id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
    } catch (err) {
      const msg = errorMessage(err);
      setTestResults((prev) => ({ ...prev, [id]: { ok: false, latencyMs: 0, error: msg } }));
      setNotice({ kind: "err", text: msg });
    }
  };

  const handleBrowse = async (id: string) => {
    setNotice(null);
    try {
      const schema = await api.introspectDatasource(id);
      setSchemaData(schema);
      setEditingTable("");
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  const filteredTables = useMemo(() => {
    if (!schemaData) return [];
    const q = schemaFilter.trim().toLowerCase();
    if (!q) return schemaData.tables;
    return schemaData.tables.filter(
      (tbl) =>
        `${tbl.schema}.${tbl.name}`.toLowerCase().includes(q) ||
        tbl.columns.some((c) => c.name.toLowerCase().includes(q))
    );
  }, [schemaData, schemaFilter]);

  return (
    <div className="space-y-6">
      <PageHeader title={t("datasources.title")} subtitle={t("datasources.subtitle")} />

      <QueryError queries={[dsQ]} />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      <div className="grid gap-6 xl:grid-cols-[1.15fr_1fr]">
        <div className="space-y-4">
          {datasources.map((ds) => {
            const tr = testResults[ds.id];
            return (
              <div
                key={ds.id}
                style={{ boxShadow: "var(--shadow-card)" }}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]">
                      <Database className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[var(--text-primary)]">{ds.name}</span>
                        <Badge tone="accent">{ds.dialect}</Badge>
                        <Badge tone="neutral">{ds.environment}</Badge>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2.5 text-xs text-[var(--text-muted)]">
                        <span className="font-mono">{ds.id}</span>
                        <Badge tone="success">
                          <KeyRound className="h-3 w-3" />
                          AES-256-GCM
                        </Badge>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => void handleTest(ds.id)} className={btnSecondaryCls}>
                      {t("datasources.testBtn")}
                    </button>
                    <button type="button" onClick={() => void handleBrowse(ds.id)} className={btnPrimaryCls}>
                      <Search className="h-3.5 w-3.5" />
                      {t("datasources.schemaBtn")}
                    </button>
                  </div>
                </div>

                {tr && (
                  <div
                    className={`mt-3 flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-xs ${
                      tr.ok
                        ? "border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success-fg)]"
                        : "border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger-fg)]"
                    }`}
                  >
                    {tr.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                    <span className="tabular-nums">{tr.ok ? `OK (${tr.latencyMs} ms)` : tr.error}</span>
                  </div>
                )}
              </div>
            );
          })}

          <Panel
            title={
              <span className="inline-flex items-center gap-1.5">
                <Plus className="h-3.5 w-3.5" />
                {t("datasources.addTitle")}
              </span>
            }
          >
            <form onSubmit={handleAdd} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label htmlFor="ds-name" className={fieldLabelCls}>{t("datasources.nameLabel")}</label>
                  <input
                    id="ds-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="commerce-prod"
                    required
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="ds-dialect" className={fieldLabelCls}>{t("datasources.dialectLabel")}</label>
                  <select id="ds-dialect" value={dialect} onChange={(e) => setDialect(e.target.value)} className={`${selectCls} w-full`}>
                    <option value="postgres">postgres</option>
                    <option value="mysql">mysql</option>
                    <option value="sqlite">sqlite</option>
                    <option value="http_upstream">http_upstream</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="ds-env" className={fieldLabelCls}>{t("datasources.envLabel")}</label>
                  <select id="ds-env" value={env} onChange={(e) => setEnv(e.target.value)} className={`${selectCls} w-full`}>
                    <option value="prod">prod</option>
                    <option value="dev">dev</option>
                    <option value="test">test</option>
                  </select>
                </div>
              </div>
              <div>
                <label htmlFor="ds-dsn" className={fieldLabelCls}>{t("datasources.dsnLabel")}</label>
                <input
                  id="ds-dsn"
                  value={dsn}
                  onChange={(e) => setDsn(e.target.value)}
                  placeholder="postgres://user:pass@host:5432/db"
                  required
                  className={`${inputCls} font-mono`}
                />
              </div>
              <div className="flex justify-end">
                <button type="submit" className={btnPrimaryCls}>
                  {t("common.save")}
                </button>
              </div>
            </form>
          </Panel>
        </div>

        {/* Sticky Schema Explorer */}
        <Panel
          title={t("datasources.schemaTitle")}
          action={
            schemaData && (
              <div className="flex items-center gap-2">
                <Badge tone="accent">{schemaData.datasourceId}</Badge>
                <Badge tone="neutral">{schemaData.dialect}</Badge>
              </div>
            )
          }
          className="h-fit xl:sticky xl:top-20"
        >
          {schemaData ? (
            <div className="space-y-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  value={schemaFilter}
                  onChange={(e) => setSchemaFilter(e.target.value)}
                  placeholder={t("datasources.schemaFilter")}
                  className={`${inputCls} pl-8`}
                />
              </div>

              <div className="max-h-[62vh] space-y-3 overflow-y-auto pr-1">
                {filteredTables.map((tbl) => (
                  <div
                    key={JSON.stringify([schemaData.datasourceId, tbl.schema, tbl.name])}
                    className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)]"
                  >
                    <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)]">
                      <span className="flex items-center gap-1.5 font-mono">
                        <Table2 className="h-3.5 w-3.5 text-[var(--accent-fg)]" />
                        {tbl.schema}.{tbl.name}
                      </span>
                      <span className="tabular-nums text-xs text-[var(--text-muted)]">
                        {tbl.columns.length} {t("datasources.columnsCount")}
                      </span>
                    </div>
                    {editingTable === JSON.stringify([tbl.schema, tbl.name]) && selectedDS
                      ? <SchemaQueryDraft table={tbl} ds={selectedDS} onOpen={onOpenDraft} onCancel={() => setEditingTable("")} />
                      : <><div className="divide-y divide-[var(--border-subtle)]/50 font-mono text-xs">
                      {tbl.columns.map((c) => (
                        <div key={c.name} className="flex items-center justify-between gap-2 px-3 py-1.5">
                          <span className="flex items-center gap-1.5 text-[var(--text-primary)]">
                            <span>{c.name}</span>
                            {c.primaryKey && <Badge tone="warning">{t("datasources.primaryKey")}</Badge>}
                          </span>
                          <span className="flex items-center gap-2 text-[var(--text-muted)]">
                            <span>{c.nullable ? t("datasources.nullable") : t("datasources.notNull")}</span>
                            <span className="text-[var(--text-secondary)]">{c.dataType}</span>
                          </span>
                        </div>
                      ))}
                    </div>
                    {selectedDS && <ColumnImpact dsId={selectedDS.id} env={selectedDS.environment as ReleaseEnvironment} schema={tbl.schema} table={tbl.name} columns={tbl.columns.map(c => c.name)} />}
                    {canEdit && selectedDS && ["dev","test","prod"].includes(selectedDS.environment) && <button type="button" className={`${btnSecondaryCls} m-2`}
                      onClick={() => setEditingTable(JSON.stringify([tbl.schema, tbl.name]))}>{t("schema.create")}</button>}
                    </>}
                  </div>
                ))}
                {filteredTables.length === 0 && (
                  <EmptyState icon={<Table2 className="h-5 w-5" />} title={t("common.noData")} />
                )}
              </div>
            </div>
          ) : (
            <EmptyState
              icon={<Database className="h-5 w-5" />}
              title={t("datasources.schemaTitle")}
              description={t("datasources.selectPrompt")}
            />
          )}
        </Panel>
      </div>
    </div>
  );
}
