import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Download, FileJson2, Shield, Terminal } from "lucide-react";
import type { APIExecutionMeta, PublishedAPIItem } from "../../api/client";
import { Badge, CopyButton, Panel, TabButton, btnSecondaryCls } from "../ui";

export type DocTab = "http" | "mcp" | "examples" | "openapi";

interface CodeSnippets {
  curl: string;
  ts: string;
  python: string;
  mcpRpc: string;
}

interface CatalogDocumentationProps {
  docTab: DocTab;
  meta: APIExecutionMeta;
  definition: PublishedAPIItem["contract"];
  mcpSchema: Record<string, unknown>;
  toolName: string;
  mcpUrl: string;
  codeSnippets: CodeSnippets;
  openApiData?: Record<string, unknown> | null;
  openApiFailed: boolean;
  postmanUrl: string;
  brunoUrl: string;
  onDocTabChange: (tab: DocTab) => void;
}

export default function CatalogDocumentation({
  docTab,
  meta,
  definition,
  mcpSchema,
  toolName,
  mcpUrl,
  codeSnippets,
  openApiData,
  openApiFailed,
  postmanUrl,
  brunoUrl,
  onDocTabChange,
}: CatalogDocumentationProps) {
  const { t } = useTranslation();
  const openApiJson = useMemo(() => (openApiData ? JSON.stringify(openApiData, null, 2) : ""), [openApiData]);

  return (
    <>
      <div
        role="tablist"
        aria-label={t("catalog.docChannelsLabel")}
        className="flex w-fit max-w-full flex-nowrap gap-1 overflow-x-auto rounded-lg border border-border bg-muted/60 p-1"
      >
        {(
          [
            { id: "http", label: t("catalog.tabHttp"), icon: <BookOpen className="h-3.5 w-3.5" /> },
            { id: "mcp", label: t("catalog.tabMcp"), icon: <Shield className="h-3.5 w-3.5" /> },
            { id: "examples", label: t("catalog.tabExamples"), icon: <Terminal className="h-3.5 w-3.5" /> },
            { id: "openapi", label: t("catalog.tabOpenApi"), icon: <FileJson2 className="h-3.5 w-3.5" /> },
          ] as { id: DocTab; label: string; icon: ReactNode }[]
        ).map((item) => {
          const active = docTab === item.id;
          return (
            <TabButton
              key={item.id}
              selected={active}
              onClick={() => onDocTabChange(item.id)}
              className="shrink-0 whitespace-nowrap"
            >
              {item.icon}
              <span>{item.label}</span>
            </TabButton>
          );
        })}
      </div>

      {docTab === "http" && (
        <div className="space-y-5">
          <Panel title={t("catalog.requiredHeaders")} noPad>
            <table className="w-full border-collapse text-left text-xs">
              <tbody>
                <tr className="border-b border-[var(--border-subtle)]">
                  <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">Authorization</td>
                  <td className="px-4 py-2.5">
                    <Badge tone="danger">{t("common.required")}</Badge>
                  </td>
                  <td className="px-4 py-2.5 text-[var(--text-secondary)]">{t("catalog.headerAuthDesc")}</td>
                </tr>
                {meta.agentic?.oboEnabled && (
                  <tr className="border-b border-[var(--border-subtle)]">
                    <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">
                      X-Delegated-User-Token
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge tone={meta.agentic.oboRequired ? "danger" : "warning"}>
                        {meta.agentic.oboRequired ? t("common.required") : t("common.optional")}
                      </Badge>
                    </td>
                    <td className="px-4 py-2.5 text-[var(--text-secondary)]">{t("catalog.headerOboDesc")}</td>
                  </tr>
                )}
                {meta.kind === "sql-write" && (
                  <tr className="border-b border-[var(--border-subtle)]">
                    <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">Idempotency-Key</td>
                    <td className="px-4 py-2.5">
                      <Badge tone="danger">{t("common.required")}</Badge>
                    </td>
                    <td className="px-4 py-2.5 text-[var(--text-secondary)]">{t("catalog.headerIdemDesc")}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </Panel>

          <div className="grid gap-5 xl:grid-cols-2">
            <Panel title={t("catalog.paramsContract")} noPad>
              {(definition.params || []).length > 0 ? (
                <table className="w-full border-collapse text-left font-mono text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-xs text-[var(--text-muted)]">
                      <th className="px-3.5 py-2 font-medium">{t("common.name")}</th>
                      <th className="px-3.5 py-2 font-medium">{t("catalog.paramTypeSource")}</th>
                      <th className="px-3.5 py-2 font-medium">{t("common.rule")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(definition.params || []).map((p) => (
                      <tr key={p.name} className="border-b border-[var(--border-subtle)]/60 last:border-b-0">
                        <td className="px-3.5 py-2 font-semibold text-[var(--text-primary)]">{p.name}</td>
                        <td className="px-3.5 py-2 text-[var(--text-secondary)]">
                          {p.type} / {p.source || "QUERY"}
                        </td>
                        <td className="px-3.5 py-2">
                          <Badge tone={p.required ? "warning" : "neutral"}>
                            {p.required
                              ? t("common.required")
                              : p.default !== undefined && p.default !== ""
                              ? `default=${String(p.default)}`
                              : t("common.optional")}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="p-4 text-xs text-[var(--text-muted)]">{t("catalog.noParamsDesc")}</div>
              )}
            </Panel>

            <Panel title={t("catalog.fieldsContract")} noPad>
              {(definition.fields || []).length > 0 ? (
                <table className="w-full border-collapse text-left font-mono text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-xs text-[var(--text-muted)]">
                      <th className="px-3.5 py-2 font-medium">{t("common.field")}</th>
                      <th className="px-3.5 py-2 font-medium">{t("common.type")}</th>
                      <th className="px-3.5 py-2 font-medium">{t("common.policy")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(definition.fields || []).map((f) => (
                      <tr key={f.name} className="border-b border-[var(--border-subtle)]/60 last:border-b-0">
                        <td className="px-3.5 py-2 font-semibold text-[var(--text-primary)]">{f.name}</td>
                        <td className="px-3.5 py-2 text-[var(--text-secondary)]">{f.type}</td>
                        <td className="px-3.5 py-2">
                          <Badge
                            tone={
                              f.permission === "Allowed" ? "success" : f.permission === "Masked" ? "warning" : "danger"
                            }
                          >
                            {f.permission === "Masked" ? `Masked (${f.mask || "redact"})` : f.permission}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="p-4 text-xs text-[var(--text-muted)]">{t(definition.explicitFields ? "workbench.noVisibleFields" : "workbench.dynamicFields")}</div>
              )}
            </Panel>
          </div>
        </div>
      )}

      {docTab === "mcp" && (
        <div className="grid gap-5 xl:grid-cols-2">
          <Panel
            title={t("catalog.mcpSchemaTitle")}
            action={
              <CopyButton value={JSON.stringify(mcpSchema, null, 2)} />
            }
          >
            <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
              <span className="inline-flex items-center gap-1.5">
                <span className="text-[var(--text-muted)]">{t("catalog.mcpToolName")}</span>
                <Badge tone="accent">{toolName}</Badge>
              </span>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <span className="text-[var(--text-muted)]">{t("catalog.mcpEndpoint")}</span>
                <code className="truncate font-mono text-[var(--text-primary)]">{mcpUrl}</code>
              </span>
            </div>
            <pre className="max-h-80 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-xs text-[var(--accent-fg)]">
              {JSON.stringify(mcpSchema, null, 2)}
            </pre>
          </Panel>

          <Panel
            title={t("catalog.mcpConfigTitle")}
            action={<CopyButton value={codeSnippets.mcpRpc} />}
          >
            <pre className="max-h-80 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-xs text-[var(--success-fg)]">
              {codeSnippets.mcpRpc}
            </pre>
          </Panel>
        </div>
      )}

      {docTab === "examples" && (
        <div className="grid gap-5 xl:grid-cols-2">
          <Panel
            title="cURL"
            action={<CopyButton value={codeSnippets.curl} />}
          >
            <pre className="whitespace-pre-wrap break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-xs leading-relaxed text-[var(--accent-fg)]">
              {codeSnippets.curl}
            </pre>
          </Panel>
          <Panel
            title="TypeScript"
            action={<CopyButton value={codeSnippets.ts} />}
          >
            <pre className="whitespace-pre-wrap break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-xs leading-relaxed text-[var(--success-fg)]">
              {codeSnippets.ts}
            </pre>
          </Panel>
          <Panel
            title="Python"
            action={<CopyButton value={codeSnippets.python} />}
          >
            <pre className="whitespace-pre-wrap break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-xs leading-relaxed text-[var(--warning-fg)]">
              {codeSnippets.python}
            </pre>
          </Panel>
        </div>
      )}

      {docTab === "openapi" && (
        <Panel
          title={t("catalog.tabOpenApi")}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <a href={postmanUrl} download className={`${btnSecondaryCls} inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px]`}>
                <Download className="h-3 w-3" />
                {t("catalog.exportPostmanBtn")}
              </a>
              <a href={brunoUrl} download className={`${btnSecondaryCls} inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px]`}>
                <Download className="h-3 w-3" />
                {t("catalog.exportBrunoBtn")}
              </a>
              {openApiData && (
                <CopyButton value={openApiJson} />
              )}
            </div>
          }
        >
          <pre className="max-h-[420px] overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3.5 font-mono text-xs text-[var(--accent-fg)]">
            {openApiData ? openApiJson : t(openApiFailed ? "common.loadFailed" : "common.loading")}
          </pre>
        </Panel>
      )}
    </>
  );
}
