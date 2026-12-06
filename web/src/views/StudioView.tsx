import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Lock, Play, RotateCcw, Save, Send, Unlock } from "lucide-react";
import { api, type APIDefinitionPayload, type FieldDef } from "../api/client";
import SqlEditor from "../components/SqlEditor";

export default function StudioView() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const apisQ = useQuery({ queryKey: ["apis"], queryFn: api.listAPIs });
  const apis = apisQ.data?.items || [];

  const [selectedId, setSelectedId] = useState<string>("");
  const activeId = selectedId || apis[0]?.id || "";

  const detailQ = useQuery({
    queryKey: ["apiDetail", activeId],
    queryFn: () => api.getAPI(activeId, "prod"),
    enabled: Boolean(activeId),
  });

  const [draftDef, setDraftDef] = useState<APIDefinitionPayload | null>(null);
  const [paramsInput, setParamsInput] = useState("{}");
  const [debugResult, setDebugResult] = useState<{ data: Record<string, unknown>[]; meta: Record<string, unknown> } | null>(null);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const matched = apis.find((a) => a.id === activeId);
    if (matched?.definition) {
      setDraftDef(structuredClone(matched.definition));
      setDebugResult(null);
    }
  }, [activeId, apis]);

  const lock = detailQ.data?.lock;
  const releases = detailQ.data?.releases || [];

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setBanner(null);
    try {
      await fn();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleFieldPermChange = (idx: number, perm: FieldDef["permission"]) => {
    if (!draftDef) return;
    const nextFields = [...(draftDef.fields || [])];
    nextFields[idx] = { ...nextFields[idx], permission: perm };
    setDraftDef({ ...draftDef, fields: nextFields });
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[260px_1fr]">
      {/* Left API Catalog */}
      <aside className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
        <div className="mb-3 px-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
          {t("studio.catalogTitle")}
        </div>
        <div className="space-y-1">
          {apis.map((item) => {
            const active = item.id === activeId;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedId(item.id)}
                className={`flex w-full flex-col rounded-lg px-3 py-2 text-left transition ${
                  active ? "bg-sky-500/15 text-sky-200 ring-1 ring-sky-400/40" : "text-slate-300 hover:bg-slate-800/70"
                }`}
              >
                <span className="truncate text-sm font-medium">{item.name || item.id}</span>
                <span className="mt-0.5 flex items-center justify-between font-mono text-[11px] text-slate-400">
                  <span>{item.definition?.api.kind || "sql-read"}</span>
                  <span>v{item.activeReleaseNo}</span>
                </span>
              </button>
            );
          })}
        </div>
      </aside>

      {/* Main Editor & Results */}
      <div className="space-y-5">
        {banner && (
          <div
            className={`rounded-lg border px-4 py-2.5 text-xs ${
              banner.kind === "ok"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-rose-500/40 bg-rose-500/10 text-rose-300"
            }`}
          >
            {banner.text}
          </div>
        )}

        {draftDef && (
          <>
            {/* Top Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-semibold text-white">{draftDef.api.name || draftDef.api.id}</h2>
                  <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-xs text-sky-300">
                    {draftDef.api.method} /svc{draftDef.api.path}
                  </span>
                </div>
                {lock && (
                  <p className="mt-1 text-xs text-amber-300">
                    {t("studio.lockedBy")}: {lock.holderName} ({lock.holderId})
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!lock ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () => {
                        await api.acquireLock(activeId);
                        await qc.invalidateQueries({ queryKey: ["apiDetail", activeId] });
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-sky-400"
                  >
                    <Lock className="h-3.5 w-3.5" />
                    {t("studio.lockAcquire")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () => {
                        await api.releaseLock(activeId);
                        await qc.invalidateQueries({ queryKey: ["apiDetail", activeId] });
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200"
                  >
                    <Unlock className="h-3.5 w-3.5" />
                    {t("studio.lockRelease")}
                  </button>
                )}

                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await api.saveDraft(activeId, draftDef);
                      await qc.invalidateQueries({ queryKey: ["apis"] });
                      setBanner({ kind: "ok", text: `${t("studio.saveDraft")}: OK` });
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-sky-400"
                >
                  <Save className="h-3.5 w-3.5" />
                  {t("studio.saveDraft")}
                </button>

                <button
                  type="button"
                  disabled={busy || draftDef.api.kind === "sql-write"}
                  onClick={() =>
                    runAction(async () => {
                      const parsedParams = JSON.parse(paramsInput || "{}") as Record<string, unknown>;
                      const res = await api.debugRun(activeId, {
                        environment: "prod",
                        params: parsedParams,
                        definition: draftDef,
                      });
                      setDebugResult(res);
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-sky-400 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {t("studio.debugRun")}
                </button>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await api.proposeCandidate(activeId, "prod", draftDef);
                      await qc.invalidateQueries({ queryKey: ["candidates"] });
                      await qc.invalidateQueries({ queryKey: ["apiDetail", activeId] });
                      setBanner({ kind: "ok", text: t("studio.proposeSuccess") });
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-emerald-400"
                >
                  <Send className="h-3.5 w-3.5" />
                  {t("studio.proposeCandidate")}
                </button>
              </div>
            </div>

            {/* CodeMirror 6 SQL Editor */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-300">{t("studio.sqlLabel")}</span>
                <span className="font-mono text-[11px] text-slate-500">datasource: {draftDef.api.dataSource || "-"}</span>
              </div>
              <SqlEditor
                value={draftDef.sql || ""}
                onChange={(next) => setDraftDef({ ...draftDef, sql: next })}
                dialect="sqlite"
              />
              <div>
                <input
                  value={paramsInput}
                  onChange={(e) => setParamsInput(e.target.value)}
                  placeholder={t("studio.debugPlaceholderParams")}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-200 outline-none focus:border-sky-500"
                />
              </div>
            </div>

            {/* Debug Run Results Table */}
            {debugResult && (
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">{t("studio.debugResults")}</h3>
                  <span className="font-mono text-[11px] text-slate-400">
                    rows={String(debugResult.meta?.rowCount ?? debugResult.data.length)} · trace={String(debugResult.meta?.traceId ?? "-")}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left font-mono text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400">
                        {Object.keys(debugResult.data[0] || {}).map((col) => (
                          <th key={col} className="px-2.5 py-2 font-medium">{col}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {debugResult.data.map((row, idx) => (
                        <tr key={idx} className="border-b border-slate-800/50 text-slate-200">
                          {Object.keys(debugResult.data[0] || {}).map((col) => (
                            <td key={col} className="px-2.5 py-1.5">{String(row[col] ?? "")}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Field Permissions & Immutable Releases */}
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-300">{t("studio.fieldsTitle")}</h3>
                <div className="space-y-2">
                  {(draftDef.fields || []).map((f, idx) => (
                    <div key={f.name} className="flex items-center justify-between rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-1.5 text-xs">
                      <span className="font-mono text-slate-200">{f.name}</span>
                      <select
                        value={f.permission}
                        onChange={(e) => handleFieldPermChange(idx, e.target.value as FieldDef["permission"])}
                        className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                      >
                        <option value="Allowed">Allowed</option>
                        <option value="Masked">Masked</option>
                        <option value="Denied">Denied</option>
                      </select>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-300">{t("studio.releasesTitle")}</h3>
                <div className="space-y-2">
                  {releases.map((rel) => (
                    <div key={`${rel.environment}-${rel.releaseNo}`} className="flex items-center justify-between rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2 text-xs">
                      <div>
                        <span className="font-mono font-semibold text-white">v{rel.releaseNo}</span>
                        <span className="ml-2 text-slate-400">{rel.environment}</span>
                        <div className="font-mono text-[10px] text-slate-500">{rel.definitionHash.slice(0, 20)}...</div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          runAction(async () => {
                            await api.rollbackAPI(activeId, rel.releaseNo, rel.environment);
                            await qc.invalidateQueries({ queryKey: ["apiDetail", activeId] });
                            await qc.invalidateQueries({ queryKey: ["apis"] });
                            setBanner({ kind: "ok", text: `Rolled back to v${rel.releaseNo}` });
                          })
                        }
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:border-sky-400"
                      >
                        <RotateCcw className="h-3 w-3" />
                        {t("studio.rollback")}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
