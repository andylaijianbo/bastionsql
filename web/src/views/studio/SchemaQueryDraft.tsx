import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorMessage, type APIDefinitionPayload, type DatasourceItem, type ReleaseEnvironment, type SchemaTable } from "../../api/client";
import { queryKeys } from "../../api/queryKeys";
import { Badge, NoticeBanner, btnPrimaryCls, btnSecondaryCls, inputCls } from "../../components/ui";

function parameterType(sqlType: string) {
  const type = sqlType.toUpperCase();
  if (/INT|SERIAL/.test(type)) return "INTEGER";
  if (/DECIMAL|NUMERIC|REAL|DOUBLE|FLOAT|NUMBER/.test(type)) return "NUMBER";
  if (type.includes("BOOL")) return "BOOLEAN";
  if (/TIMESTAMP|DATETIME/.test(type)) return "TIMESTAMP";
  if (/^(DATE|UUID|JSON)$/.test(type)) return type;
  return "STRING";
}

function tableQueryDraft(id: string, ds: DatasourceItem, table: SchemaTable, columns: string[], filters: string[]): APIDefinitionPayload {
  const lowerDialect = ds.dialect.toLowerCase();
  const backtick = ["mysql", "mariadb", "starrocks", "doris", "clickhouse"].some((name) => lowerDialect.includes(name));
  const delimiter = backtick ? String.fromCharCode(96) : '"';
  const quote = (name: string) => delimiter + name.replaceAll(delimiter, delimiter + delimiter) + delimiter;
  const fields = table.columns.filter((c) => columns.includes(c.name)).map((c) => ({
    name: c.name, type: c.dataType || "TEXT", permission: "Allowed" as const,
  }));
  const conditions = table.columns.filter((c) => filters.includes(c.name)).map((c, i) => ({
    column: c.name, name: `f${i + 1}_${c.name.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 48)}`, type: parameterType(c.dataType),
  }));
  const path = [table.schema, table.name].filter(Boolean).map(quote).join(".");
  const sql = `SELECT ${fields.map((f) => quote(f.name)).join(", ")}\nFROM ${path}` +
    (conditions.length ? "\nWHERE " + conditions.map((c) => `${quote(c.column)} = :${c.name}`).join("\n  AND ") : "");
  return { api: { id, name: id, kind: "sql-read", method: "GET", path: "/" + id, dataSource: ds.id }, sql, fields,
    params: conditions.map((c) => ({ name: c.name, type: c.type, required: true, source: "QUERY" })) };
}

export default function SchemaQueryDraft({ table, ds, onOpen, onCancel }: {
  table: SchemaTable; ds: DatasourceItem; onOpen: (id: string, env: ReleaseEnvironment) => void; onCancel: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [id, setId] = useState(table.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") + "-query");
  const [columns, setColumns] = useState<string[]>([]);
  const [filters, setFilters] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const draft = tableQueryDraft(id.trim(), ds, table, columns, filters);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!columns.length || busy) return;
    setBusy(true);
    setError("");
    try {
      await api.saveDraft(draft.api.id, draft, true);
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      onOpen(draft.api.id, ds.environment as ReleaseEnvironment);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  };
  return <form onSubmit={submit} className="space-y-3 p-3 text-xs">
    <label className="block">{t("studio.apiIdLabel")}<input required pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*" value={id} onChange={(e) => setId(e.target.value)} className={inputCls} /></label>
    <table className="w-full text-left"><thead><tr><th>{t("schema.column")}</th><th>{t("schema.return")}</th><th>{t("schema.filter")}</th></tr></thead>
      <tbody>{table.columns.map((c) => <tr key={c.name} className="border-t border-[var(--border-subtle)]">
        <td className="py-1 font-mono">{c.name} <small>{c.dataType}</small> {c.primaryKey && <Badge tone="warning">PK</Badge>}</td>
        <td><input type="checkbox" aria-label={t("schema.returnColumn", { name: c.name })} checked={columns.includes(c.name)}
          onChange={(e) => setColumns(e.target.checked ? [...columns, c.name] : columns.filter((n) => n !== c.name))} /></td>
        <td><input type="checkbox" aria-label={t("schema.filterColumn", { name: c.name })} checked={filters.includes(c.name)}
          onChange={(e) => setFilters(e.target.checked ? [...filters, c.name] : filters.filter((n) => n !== c.name))} /></td>
      </tr>)}</tbody>
    </table>
    {columns.length > 0 && <pre className="overflow-auto rounded bg-[var(--bg-surface)] p-2">{draft.sql}</pre>}
    {error && <NoticeBanner kind="err" text={error} />}
    <div className="flex gap-2">
      <button type="submit" disabled={busy || !columns.length} className={btnPrimaryCls}>{t("schema.openDraft")}</button>
      <button type="button" disabled={busy} className={btnSecondaryCls} onClick={onCancel}>{t("common.cancel")}</button>
    </div>
  </form>;
}
