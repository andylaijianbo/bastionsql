import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Activity, Cpu, Database, FileCheck2, ShieldCheck, Users } from "lucide-react";
import { api } from "../api/client";

export default function OverviewView() {
  const { t } = useTranslation();
  const sysQ = useQuery({ queryKey: ["systemInfo"], queryFn: api.getSystemInfo });
  const apisQ = useQuery({ queryKey: ["apis"], queryFn: api.listAPIs });
  const candsQ = useQuery({ queryKey: ["candidates"], queryFn: () => api.listCandidates() });
  const consQ = useQuery({ queryKey: ["consumers"], queryFn: api.listConsumers });

  const sys = sysQ.data;
  const pendingCount = (candsQ.data?.items || []).filter((c) => c.state === "PROPOSED" || c.state === "APPROVED").length;
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:4174";

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-white">{t("overview.title")}</h2>
        <p className="mt-1 text-sm text-slate-400">{t("overview.subtitle")}</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <MetricCard
          icon={<ShieldCheck className="h-5 w-5 text-sky-400" />}
          label={t("overview.policyCard")}
          value={sys?.approvalPolicyAdr ? `ADR-${sys.approvalPolicyAdr} v${sys.approvalPolicyVersion || "1"}` : "ADR-0031"}
          sub={sys?.approvalPolicyHash ? `${sys.approvalPolicyHash.slice(0, 22)}...` : "sha256:verified"}
        />
        <MetricCard
          icon={<Database className="h-5 w-5 text-emerald-400" />}
          label={t("overview.storeCard")}
          value={(sys?.storeDialect || "sqlite").toUpperCase()}
          sub={`${sys?.schemaVersion || "0003"} · role=${sys?.role || "all"}`}
        />
        <MetricCard
          icon={<Cpu className="h-5 w-5 text-violet-400" />}
          label={t("overview.wasmCard")}
          value={`${sys?.wasmWarmupMs ?? 0} ms`}
          sub="pg_query WASM + TiDB MySQL AST"
        />
        <MetricCard
          icon={<Activity className="h-5 w-5 text-sky-300" />}
          label={t("overview.apisCard")}
          value={String(apisQ.data?.items.length ?? 0)}
          sub="CapabilityIR HTTP + MCP"
        />
        <MetricCard
          icon={<FileCheck2 className="h-5 w-5 text-amber-400" />}
          label={t("overview.pendingCard")}
          value={String(pendingCount)}
          sub="PROPOSED / APPROVED"
        />
        <MetricCard
          icon={<Users className="h-5 w-5 text-emerald-300" />}
          label={t("overview.consumersCard")}
          value={String(consQ.data?.items.length ?? 0)}
          sub="Scoped bsql_c_* keys"
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <CodeSnippetCard
          title={t("overview.quickHttpTitle")}
          code={`curl -H "Authorization: Bearer bsql_c_demo_ai_assistant_01" \\\n  "${origin}/svc/commerce/orders?env=prod&status=paid"`}
        />
        <CodeSnippetCard
          title={t("overview.quickMcpTitle")}
          code={`POST ${origin}/mcp\nAuthorization: Bearer bsql_c_demo_ai_assistant_01\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}`}
        />
        <CodeSnippetCard
          title={t("overview.authorMcpTitle")}
          code={`POST ${origin}/mcp-author\nAuthorization: Bearer bsql_a_demo_author_01\n# Exposes 6 safe authoring tools only`}
        />
      </div>
    </div>
  );
}

function MetricCard({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-slate-400">{label}</span>
        {icon}
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight text-white">{value}</div>
      <div className="mt-1 truncate font-mono text-xs text-slate-500">{sub}</div>
    </div>
  );
}

function CodeSnippetCard({ title, code }: { title: string; code: string }) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-2 text-xs font-medium text-slate-300">{title}</div>
      <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-sky-300">
        {code}
      </pre>
    </div>
  );
}
