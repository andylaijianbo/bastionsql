import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { APIDefinitionPayload, ReleaseItem } from "../api/client";

type DiffLineType = "same" | "del" | "add";

interface DiffLine {
  type: DiffLineType;
  text: string;
}

function diffLineClass(type: DiffLineType): string {
  switch (type) {
    case "add":
      return "bg-[var(--success-soft)] text-[var(--success-fg)]";
    case "del":
      return "bg-[var(--danger-soft)] text-[var(--danger-fg)]";
    default:
      return "text-[var(--text-secondary)]";
  }
}

function diffLinePrefix(type: DiffLineType): string {
  switch (type) {
    case "add":
      return "+ ";
    case "del":
      return "- ";
    default:
      return "  ";
  }
}

function buildSqlDiff(baseSql: string, currentSql: string): DiffLine[] {
  const baseLines = baseSql.split("\n");
  const currentLines = currentSql.split("\n");
  const maxLen = Math.max(baseLines.length, currentLines.length);
  const out: DiffLine[] = [];
  for (let i = 0; i < maxLen; i++) {
    const a = baseLines[i];
    const b = currentLines[i];
    if (a === b && a !== undefined) {
      out.push({ type: "same", text: a });
    } else {
      if (a !== undefined && a !== "") out.push({ type: "del", text: a });
      if (b !== undefined && b !== "") out.push({ type: "add", text: b });
    }
  }
  return out;
}

// Name fields and parameters so inserting one does not label every subsequent item as changed.
function contractValues(def: APIDefinitionPayload) {
  const leaves = new Map<string, string>();
  const visit = (path: string, value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach((entry, i) => {
        const key = (path === "fields" || path === "params") && entry?.name ? JSON.stringify(entry.name) : i;
        visit(`${path}[${key}]`, entry);
      });
    } else if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(path ? `${path}.${key}` : key, child);
    } else if (value !== undefined) {
      leaves.set(path, String(JSON.stringify(value)));
    }
  };
  visit("api", def.api);
  visit("fields", def.fields);
  visit("params", def.params);
  return leaves;
}

export default function DefinitionDiff({ baseline, draft }: { baseline?: ReleaseItem; draft: APIDefinitionPayload }) {
  const { t } = useTranslation();
  const base = baseline?.definition;
  const sqlDiffLines = useMemo(() => buildSqlDiff(base?.sql || "", draft.sql || ""), [base?.sql, draft.sql]);
  const sqlChanged = (base?.sql || "") !== (draft.sql || "");
  const changes = useMemo(() => {
    const before = base ? contractValues(base) : new Map<string, string>();
    const after = contractValues(draft);
    return [...new Set([...before.keys(), ...after.keys()])].sort()
      .filter((path) => before.get(path) !== after.get(path))
      .map((path) => ({ path, before: before.get(path), after: after.get(path) }));
  }, [base, draft]);
  return (
    <div>
        {base && <p className="mb-2 text-xs text-[var(--text-secondary)]">{baseline.environment} · v{baseline.releaseNo}</p>}
        {!base && <p className="mb-2 text-xs text-[var(--text-secondary)]">{t("workbench.noBaseline")}</p>}
        {changes.length > 0 && <ul className="mb-3 space-y-2 text-xs">
          {changes.map((c) => (
            <li key={c.path} className="break-words rounded-md bg-[var(--bg-inset)] p-2">
              <code className="font-semibold">{c.path}</code>
              {c.path.startsWith("api.upstream.headers.") || c.path === "api.upstream.url"
                ? <p>{t("workbench.configChanged")}</p>
                : <div className="mt-1 space-y-1 whitespace-pre-wrap font-mono">
                    {c.before !== undefined && <div className="text-[var(--danger-fg)]">− {c.before}</div>}
                    {c.after !== undefined && <div className="text-[var(--success-fg)]">+ {c.after}</div>}
                  </div>}
            </li>
          ))}
        </ul>}
        {sqlChanged && (
          <div className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2 font-mono text-xs">
            {sqlDiffLines.map((line, i) => (
              <div key={i} className={`whitespace-pre-wrap px-2 py-0.5 ${diffLineClass(line.type)}`}>
                {diffLinePrefix(line.type)}
                {line.text}
              </div>
            ))}
          </div>
        )}
        {base && !changes.length && !sqlChanged && <p className="text-xs text-[var(--text-secondary)]">{t("studioExt.diffMatches")}</p>}
    </div>
  );
}
