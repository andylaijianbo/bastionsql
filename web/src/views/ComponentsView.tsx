import { useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Blocks, Plus, Trash2 } from "lucide-react";
import { api, errorMessage, type ComponentKind, type ComponentRecord } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import {
  Badge,
  CopyButton,
  EmptyState,
  NoticeBanner,
  PageHeader,
  Panel,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
  selectCls,
} from "../components/ui";

const STARTER_SPECS: Record<ComponentKind, Record<string, unknown>> = {
  param_schema: {
    params: [
      {
        name: "status",
        type: "STRING",
        source: "QUERY",
        required: false,
        default: "",
        enum: ["paid", "pending", "shipped"],
        example: "paid",
      },
    ],
  },
  mask_profile: {
    fields: [
      { name: "email", type: "TEXT", permission: "Masked", mask: "email", sensitive: true },
      { name: "phone", type: "TEXT", permission: "Masked", mask: "phone", sensitive: true },
      { name: "ssn_last4", type: "TEXT", permission: "Denied", sensitive: true },
    ],
  },
  row_scope: {
    agentic: {
      oboEnabled: true,
      oboRequired: true,
      rowScope: { regionColumn: "region", departmentColumn: "department" },
    },
  },
  guardrail_profile: {
    limits: { timeoutMs: 3000, maxRows: 50 },
    pagination: {
      mode: "keyset",
      defaultPageSize: 10,
      maxPageSize: 50,
      orderBy: [{ column: "id", direction: "ASC" }],
    },
  },
};

export default function ComponentsView() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const compsQ = useQuery({ queryKey: queryKeys.components, queryFn: () => api.listComponents() });
  const items = compsQ.data?.items || [];

  const [kindFilter, setKindFilter] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string>("");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [formId, setFormId] = useState("");
  const [formKind, setFormKind] = useState<ComponentKind>("param_schema");
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formSpec, setFormSpec] = useState(() => JSON.stringify(STARTER_SPECS.param_schema, null, 2));
  const [busy, setBusy] = useState(false);

  const filtered = useMemo(() => {
    if (kindFilter === "all") return items;
    return items.filter((it) => it.kind === kindFilter);
  }, [items, kindFilter]);

  const active: ComponentRecord | undefined =
    filtered.find((it) => it.id === selectedId) || filtered[0] || items[0];

  const kindLabel = (k: ComponentKind) => {
    switch (k) {
      case "param_schema":
        return t("components.kindParam");
      case "mask_profile":
        return t("components.kindMask");
      case "row_scope":
        return t("components.kindRowScope");
      case "guardrail_profile":
        return t("components.kindGuardrail");
    }
  };

  const kindTone = (k: ComponentKind) => {
    switch (k) {
      case "param_schema":
        return "accent" as const;
      case "mask_profile":
        return "warning" as const;
      case "row_scope":
        return "violet" as const;
      case "guardrail_profile":
        return "success" as const;
    }
  };

  const handleSelectForEdit = (comp: ComponentRecord) => {
    setSelectedId(comp.id);
    setFormId(comp.id);
    setFormKind(comp.kind);
    setFormName(comp.name);
    setFormDesc(comp.description || "");
    setFormSpec(JSON.stringify(comp.spec || {}, null, 2));
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;
    setNotice(null);
    let parsedSpec: Record<string, unknown>;
    try {
      parsedSpec = JSON.parse(formSpec || "{}") as Record<string, unknown>;
    } catch {
      setNotice({ kind: "err", text: "Component JSON Spec must be valid JSON" });
      return;
    }
    setBusy(true);
    try {
      const saved = await api.upsertComponent({
        id: formId.trim() || undefined,
        kind: formKind,
        name: formName.trim(),
        description: formDesc.trim() || undefined,
        spec: parsedSpec,
      });
      setSelectedId(saved.id);
      setNotice({ kind: "ok", text: `${t("components.savedNotice")} (${saved.id})` });
      await qc.invalidateQueries({ queryKey: queryKeys.components });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setNotice(null);
    setBusy(true);
    try {
      await api.deleteComponent(id);
      setNotice({ kind: "ok", text: `${t("components.deletedNotice")} (${id})` });
      if (selectedId === id) setSelectedId("");
      await qc.invalidateQueries({ queryKey: queryKeys.components });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const tabs: { id: string; label: string }[] = [
    { id: "all", label: t("components.filterAll") },
    { id: "param_schema", label: t("components.kindParam") },
    { id: "mask_profile", label: t("components.kindMask") },
    { id: "row_scope", label: t("components.kindRowScope") },
    { id: "guardrail_profile", label: t("components.kindGuardrail") },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title={t("components.title")}
        subtitle={t("components.subtitle")}
        actions={
          <div role="tablist" className="inline-flex flex-wrap gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={kindFilter === tab.id}
                onClick={() => setKindFilter(tab.id)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  kindFilter === tab.id
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        }
      />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      <div className="grid gap-6 xl:grid-cols-[1.1fr_1fr]">
        <div className="space-y-4">
          <Panel title={`${t("components.title")} (${filtered.length})`}>
            {filtered.length > 0 ? (
              <div className="space-y-2.5">
                {filtered.map((comp) => {
                  const isSel = active?.id === comp.id;
                  return (
                    <div
                      key={comp.id}
                      onClick={() => handleSelectForEdit(comp)}
                      className={`cursor-pointer rounded-xl border px-4 py-3 transition ${
                        isSel
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/50"
                          : "border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[var(--text-primary)]">{comp.name}</span>
                          <Badge tone={kindTone(comp.kind)}>{kindLabel(comp.kind)}</Badge>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-[var(--text-muted)]">{comp.id}</span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void handleDelete(comp.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--danger-fg)] transition hover:opacity-90"
                          >
                            <Trash2 className="h-3 w-3" />
                            {t("components.deleteBtn")}
                          </button>
                        </div>
                      </div>
                      {comp.description && (
                        <p className="mt-1.5 text-xs text-[var(--text-secondary)]">{comp.description}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <EmptyState icon={<Blocks className="h-5 w-5" />} title={t("common.noData")} />
            )}
          </Panel>

          {active && (
            <Panel
              title={`${t("components.specPreview")} - ${active.id}`}
              action={
                <CopyButton
                  value={`bastionsql component ls --kind ${active.kind}`}
                  label={t("components.cliTip")}
                  copiedLabel={t("common.copied")}
                />
              }
            >
              <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono text-[11px] text-[var(--text-primary)]">
                {JSON.stringify(active.spec || {}, null, 2)}
              </pre>
            </Panel>
          )}
        </div>

        <Panel
          title={t("components.createTitle")}
          action={
            <button
              type="button"
              onClick={() => setFormSpec(JSON.stringify(STARTER_SPECS[formKind], null, 2))}
              className={btnSecondaryCls}
            >
              {t("components.loadTemplate")}
            </button>
          }
        >
          <form onSubmit={handleSave} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  {t("components.idPlaceholder")}
                </label>
                <input
                  value={formId}
                  onChange={(e) => setFormId(e.target.value)}
                  placeholder="comp_custom_mask"
                  className={`${inputCls} font-mono`}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  Kind
                </label>
                <select
                  value={formKind}
                  onChange={(e) => {
                    const nextKind = e.target.value as ComponentKind;
                    setFormKind(nextKind);
                    if (!formId) {
                      setFormSpec(JSON.stringify(STARTER_SPECS[nextKind], null, 2));
                    }
                  }}
                  className={`${selectCls} w-full`}
                >
                  <option value="param_schema">{t("components.kindParam")}</option>
                  <option value="mask_profile">{t("components.kindMask")}</option>
                  <option value="row_scope">{t("components.kindRowScope")}</option>
                  <option value="guardrail_profile">{t("components.kindGuardrail")}</option>
                </select>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                {t("components.namePlaceholder")}
              </label>
              <input
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder={t("components.namePlaceholder")}
                required
                className={inputCls}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                {t("components.descPlaceholder")}
              </label>
              <input
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                placeholder={t("components.descPlaceholder")}
                className={inputCls}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                {t("components.specLabel")}
              </label>
              <textarea
                rows={11}
                value={formSpec}
                onChange={(e) => setFormSpec(e.target.value)}
                className={`${inputCls} font-mono text-[11px] leading-relaxed`}
              />
            </div>
            <button type="submit" disabled={busy} className={btnPrimaryCls}>
              <Plus className="h-3.5 w-3.5" />
              {t("components.saveBtn")}
            </button>
          </form>
        </Panel>
      </div>
    </div>
  );
}
