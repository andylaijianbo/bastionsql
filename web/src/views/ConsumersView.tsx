import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Key, Play, Plus, Terminal } from "lucide-react";
import { api } from "../api/client";

export default function ConsumersView() {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const consQ = useQuery({ queryKey: ["consumers"], queryFn: api.listConsumers });
  const bindQ = useQuery({ queryKey: ["bindings"], queryFn: api.listBindings });
  const apisQ = useQuery({ queryKey: ["apis"], queryFn: api.listAPIs });

  const [newName, setNewName] = useState("");
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);

  const [bindConsumer, setBindConsumer] = useState("demo-ai-assistant");
  const [bindApi, setBindApi] = useState("commerce-orders");
  const [bindFields, setBindFields] = useState("");

  // Live Data Plane Sandbox state
  const [sandboxToken, setSandboxToken] = useState("bsql_c_demo_ai_assistant_01");
  const [sandboxOBO, setSandboxOBO] = useState("");
  const [sandboxPath, setSandboxPath] = useState("/commerce/orders?env=prod&status=paid");
  const [sandboxOutput, setSandboxOutput] = useState<string>("");

  const handleCreateConsumer = async (e: FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    await api.createConsumer({ name: newName.trim(), kind: "agent" });
    setNewName("");
    await qc.invalidateQueries({ queryKey: ["consumers"] });
  };

  const handleIssueKey = async (consumerId: string) => {
    const res = await api.issueCredential(consumerId, "workbench-key");
    setIssuedSecret(res.token);
    await qc.invalidateQueries({ queryKey: ["consumers"] });
  };

  const handleSaveBinding = async (e: FormEvent) => {
    e.preventDefault();
    const allowedFields = bindFields
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await api.upsertBinding({
      consumerId: bindConsumer,
      apiId: bindApi,
      environment: "prod",
      allowedFields,
      rateLimitPerMin: 120,
    });
    await qc.invalidateQueries({ queryKey: ["bindings"] });
  };

  const executeSandboxHTTP = async () => {
    const headers: Record<string, string> = { Authorization: `Bearer ${sandboxToken}` };
    if (sandboxOBO.trim()) {
      headers["X-Delegated-User-Token"] = sandboxOBO.trim();
    }
    const path = sandboxPath.startsWith("/") ? sandboxPath : `/${sandboxPath}`;
    const res = await fetch(`/svc${path}`, { headers });
    const txt = await res.text();
    try {
      setSandboxOutput(JSON.stringify(JSON.parse(txt), null, 2));
    } catch {
      setSandboxOutput(txt);
    }
  };

  const executeSandboxMCP = async () => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${sandboxToken}`,
      "Content-Type": "application/json",
    };
    if (sandboxOBO.trim()) {
      headers["X-Delegated-User-Token"] = sandboxOBO.trim();
    }
    const res = await fetch("/mcp?env=prod", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "bastion_invoke_api",
          arguments: { apiId: "commerce-orders", params: { status: "paid" } },
        },
      }),
    });
    const txt = await res.text();
    try {
      setSandboxOutput(JSON.stringify(JSON.parse(txt), null, 2));
    } catch {
      setSandboxOutput(txt);
    }
  };

  const consumers = consQ.data?.items || [];
  const bindings = bindQ.data?.items || [];
  const apis = apisQ.data?.items || [];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">{t("consumers.title")}</h2>
        <p className="mt-1 text-sm text-slate-400">{t("consumers.subtitle")}</p>
      </div>

      {issuedSecret && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-200">
          <div className="mb-1 font-medium">{t("consumers.issuedSecretBanner")}</div>
          <code className="block break-all rounded bg-slate-950 px-3 py-2 font-mono text-amber-300">{issuedSecret}</code>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Consumers & Key Issuer */}
        <div className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <form onSubmit={handleCreateConsumer} className="flex gap-2">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="agent-name"
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
            />
            <button type="submit" className="inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-sky-400">
              <Plus className="h-3.5 w-3.5" />
              {t("consumers.createBtn")}
            </button>
          </form>

          <div className="space-y-2">
            {consumers.map((c) => (
              <div key={c.id} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs">
                <div>
                  <div className="font-medium text-white">{c.name}</div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {c.id} · keys={c.credentials?.length || 0}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleIssueKey(c.id)}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:border-sky-400"
                >
                  <Key className="h-3 w-3" />
                  {t("consumers.issueKeyBtn")}
                </button>
              </div>
            ))}
          </div>

          <div className="border-t border-slate-800 pt-4">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-300">{t("consumers.grantBindingTitle")}</h3>
            <form onSubmit={handleSaveBinding} className="grid gap-2 sm:grid-cols-3">
              <select value={bindConsumer} onChange={(e) => setBindConsumer(e.target.value)} className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-white">
                {consumers.map((c) => <option key={c.id} value={c.id}>{c.id}</option>)}
              </select>
              <select value={bindApi} onChange={(e) => setBindApi(e.target.value)} className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-white">
                {apis.map((a) => <option key={a.id} value={a.id}>{a.id}</option>)}
              </select>
              <button type="submit" className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs text-slate-200 border border-slate-700 hover:border-sky-400">
                {t("common.save")}
              </button>
              <input
                value={bindFields}
                onChange={(e) => setBindFields(e.target.value)}
                placeholder="allowedFields (csv, blank = API default)"
                className="sm:col-span-3 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-200"
              />
            </form>
            <div className="mt-3 max-h-40 space-y-1 overflow-y-auto text-[11px] font-mono text-slate-400">
              {bindings.map((b) => (
                <div key={b.id} className="flex justify-between rounded bg-slate-950/60 px-2.5 py-1">
                  <span>{b.consumerId} -&gt; {b.apiId} ({b.environment})</span>
                  <span>{b.rateLimitPerMin}/min</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Live Data Plane HTTP + MCP Sandbox */}
        <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-sky-300">
            <Terminal className="h-4 w-4" />
            {t("consumers.sandboxTitle")}
          </div>

          <div className="space-y-2">
            <label className="block text-[11px] text-slate-400">{t("consumers.tokenLabel")}</label>
            <input
              value={sandboxToken}
              onChange={(e) => setSandboxToken(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white"
            />
            <label className="block text-[11px] text-slate-400">{t("consumers.oboLabel")}</label>
            <div className="flex gap-2">
              <input
                value={sandboxOBO}
                onChange={(e) => setSandboxOBO(e.target.value)}
                placeholder="optional X-Delegated-User-Token"
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white"
              />
              <button
                type="button"
                onClick={() => setSandboxOBO("bsql_a_demo_alice_01")}
                className="rounded border border-slate-700 bg-slate-800 px-2 text-[11px] text-slate-200"
              >
                Alice
              </button>
              <button
                type="button"
                onClick={() => setSandboxOBO("bsql_a_demo_bob_01")}
                className="rounded border border-slate-700 bg-slate-800 px-2 text-[11px] text-slate-200"
              >
                Bob
              </button>
            </div>
            <label className="block text-[11px] text-slate-400">{t("consumers.apiPathLabel")}</label>
            <input
              value={sandboxPath}
              onChange={(e) => setSandboxPath(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white"
            />
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void executeSandboxHTTP()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-sky-400"
            >
              <Play className="h-3.5 w-3.5" />
              {t("consumers.runHttp")}
            </button>
            <button
              type="button"
              onClick={() => void executeSandboxMCP()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:border-sky-400"
            >
              <Play className="h-3.5 w-3.5" />
              {t("consumers.runMcp")}
            </button>
          </div>

          <pre className="h-64 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-emerald-300">
            {sandboxOutput || "// Response will appear here"}
          </pre>
        </div>
      </div>
    </div>
  );
}
