import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Play, Terminal } from "lucide-react";
import type { APIListItem } from "../../api/client";
import { Badge, CopyButton, Panel, btnPrimaryCls, btnSecondaryCls, inputCls, selectCls } from "../ui";

interface DataPlaneSandboxProps {
  apis: APIListItem[];
  dataPlaneBase: string;
  initialApiId?: string;
  token: string;
  systemMode?: string;
  onTokenChange: (value: string) => void;
}

function sandboxPathFor(api: APIListItem | undefined): string {
  if (!api) return "";
  const path = api.definition?.api.path || `/${api.id}`;
  return `${path}?env=prod${path === "/commerce/orders" ? "&status=paid" : ""}`;
}

export default function DataPlaneSandbox({
  apis,
  dataPlaneBase,
  initialApiId,
  token,
  systemMode,
  onTokenChange,
}: DataPlaneSandboxProps) {
  const { t } = useTranslation();
  const [apiId, setApiId] = useState("");
  const [tokenTouched, setTokenTouched] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [oboToken, setOboToken] = useState("");
  const [path, setPath] = useState("");
  const [output, setOutput] = useState("");
  const [meta, setMeta] = useState<{ status: number; ms: number } | null>(null);

  useEffect(() => {
    if (apiId || apis.length === 0) return;
    const preferred =
      (initialApiId ? apis.find((api) => api.id === initialApiId) : undefined) ||
      apis.find((api) => api.definition?.api.path === "/commerce/orders") ||
      apis[0];
    setApiId(preferred.id);
    setPath(sandboxPathFor(preferred));
  }, [apis, apiId, initialApiId]);

  useEffect(() => {
    if (!initialApiId || apis.length === 0) return;
    const found = apis.find((api) => api.id === initialApiId);
    if (found?.definition?.api.path) {
      setApiId(found.id);
      setPath(sandboxPathFor(found));
    }
  }, [initialApiId, apis]);

  useEffect(() => {
    if (!tokenTouched && !token && systemMode === "demo") {
      onTokenChange("bsql_c_demo_ai_assistant_01");
    }
  }, [systemMode, tokenTouched, token, onTokenChange]);

  const selectApi = (nextId: string) => {
    setApiId(nextId);
    const found = apis.find((api) => api.id === nextId);
    if (found?.definition?.api.path) {
      setPath(sandboxPathFor(found));
    }
  };

  const applyResponse = async (response: Response, started: number) => {
    setMeta({ status: response.status, ms: Math.round(performance.now() - started) });
    const text = await response.text();
    try {
      setOutput(JSON.stringify(JSON.parse(text), null, 2));
    } catch {
      setOutput(text);
    }
  };

  const executeHTTP = async () => {
    const headers: Record<string, string> = {};
    if (token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    if (oboToken.trim()) {
      headers["X-Delegated-User-Token"] = oboToken.trim();
    }
    const rawPath = path.trim() || "/";
    const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const started = performance.now();
    const response = await fetch(`${dataPlaneBase}/svc${normalizedPath}`, { headers, credentials: "omit" });
    await applyResponse(response, started);
  };

  const executeMCP = async () => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    if (oboToken.trim()) {
      headers["X-Delegated-User-Token"] = oboToken.trim();
    }
    const queryIndex = path.indexOf("?");
    const mcpParams: Record<string, string> = {};
    if (queryIndex >= 0) {
      const params = new URLSearchParams(path.slice(queryIndex + 1));
      params.forEach((value, key) => {
        if (key !== "env") {
          mcpParams[key] = value;
        }
      });
    }
    const started = performance.now();
    const response = await fetch(`${dataPlaneBase}/mcp?env=prod`, {
      method: "POST",
      credentials: "omit",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "bastion_invoke_api",
          arguments: { apiId: apiId || apis[0]?.id || "", params: mcpParams },
        },
      }),
    });
    await applyResponse(response, started);
  };

  return (
    <Panel
      title={
        <span className="inline-flex items-center gap-1.5 text-[var(--accent-fg)]">
          <Terminal className="h-3.5 w-3.5" />
          {t("consumers.sandboxTitle")}
        </span>
      }
      action={
        meta && (
          <div className="flex items-center gap-1.5">
            <Badge tone={meta.status >= 200 && meta.status < 300 ? "success" : "danger"}>
              HTTP {meta.status}
            </Badge>
            <Badge tone="neutral" className="tabular-nums">
              {meta.ms} ms
            </Badge>
          </div>
        )
      }
      className="h-fit xl:sticky xl:top-20"
    >
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t("consumers.targetApiSelect")}
            </label>
            <select value={apiId} onChange={(e) => selectApi(e.target.value)} className={`${selectCls} w-full`}>
              {apis.map((api) => (
                <option key={api.id} value={api.id}>
                  {api.name || api.id} ({api.id})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              {t("consumers.apiPathLabel")}
            </label>
            <input value={path} onChange={(e) => setPath(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
        </div>

        <div>
          <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("consumers.tokenLabel")}
          </label>
          <div className="relative">
            <input
              type={showToken ? "text" : "password"}
              value={token}
              onChange={(e) => {
                onTokenChange(e.target.value);
                setTokenTouched(true);
              }}
              placeholder={t("consumers.tokenPlaceholder")}
              className={`${inputCls} pr-9 font-mono`}
            />
            <button
              type="button"
              onClick={() => setShowToken((value) => !value)}
              aria-label={t("consumers.toggleTokenVisibility")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        <div>
          <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("consumers.oboLabel")}
          </label>
          <input
            value={oboToken}
            onChange={(e) => setOboToken(e.target.value)}
            placeholder={t("consumers.oboPlaceholder")}
            className={`${inputCls} font-mono`}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void executeHTTP()} className={btnPrimaryCls}>
              <Play className="h-3.5 w-3.5" />
              {t("consumers.runHttp")}
            </button>
            <button type="button" onClick={() => void executeMCP()} className={btnSecondaryCls}>
              <Play className="h-3.5 w-3.5" />
              {t("consumers.runMcp")}
            </button>
          </div>
          {output && <CopyButton value={output} label={t("common.copy")} copiedLabel={t("common.copied")} />}
        </div>

        <pre className="h-80 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-[11px] leading-relaxed text-[var(--success-fg)]">
          {output || "// Execute HTTP /svc/* or MCP tools/call to inspect response payload"}
        </pre>
      </div>
    </Panel>
  );
}
