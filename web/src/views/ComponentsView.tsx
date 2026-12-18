import { queries } from "../api/queries";
import type { Notice } from "../components/ui";
import { useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Blocks, Pencil, Plus, Trash2 } from "lucide-react";
import { api, errorMessage, type ComponentKind, type ComponentRecord } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import {
  ActionButton,
  Badge,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  NoticeBanner,
  PageHeader,
  Panel,
  Sheet,
  TabButton,
  btnDangerSmCls,
  btnSecondaryCls,
  fieldLabelCls,
  inputCls,
  selectCls,
} from "../components/ui";
import QueryError from "../components/QueryError";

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
  const compsQ = useQuery(queries.components());
  const items = compsQ.data?.items || [];

  const [kindFilter, setKindFilter] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string>("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ComponentRecord | null>(null);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingId, setEditingId] = useState("");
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

  const openCreate = () => {
    setEditingId("");
    setFormId("");
    setFormKind("param_schema");
    setFormName("");
    setFormDesc("");
    setFormSpec(JSON.stringify(STARTER_SPECS.param_schema, null, 2));
    setNotice(null);
    setSheetOpen(true);
  };

  const openEdit = (comp: ComponentRecord) => {
    setSelectedId(comp.id);
    setEditingId(comp.id);
    setFormId(comp.id);
    setFormKind(comp.kind);
    setFormName(comp.name);
    setFormDesc(comp.description || "");
    setFormSpec(JSON.stringify(comp.spec || {}, null, 2));
    setNotice(null);
    setSheetOpen(true);
  };

  const closeSheet = () => {
    setSheetOpen(false);
    setNotice(null);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;
    setNotice(null);
    let parsedSpec: Record<string, unknown>;
    try {
      parsedSpec = JSON.parse(formSpec || "{}") as Record<string, unknown>;
    } catch {
      setNotice({ kind: "err", text: t("notices.componentJsonInvalid") });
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
      setNotice({ kind: "ok", text: t("notices.componentSaved", { id: saved.id }) });
      await qc.invalidateQueries({ queryKey: queryKeys.components });
      setSheetOpen(false);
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
      setNotice({ kind: "ok", text: t("notices.componentDeleted", { id }) });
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
        actions={
          <>
            <div role="tablist" aria-label={t("components.title")} className="inline-flex flex-wrap gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1">
              {tabs.map((tab) => (
                <TabButton
                  key={tab.id}
                  selected={kindFilter === tab.id}
                  onClick={() => setKindFilter(tab.id)}
                  variant="segmented"
                  size="sm"
                >
                  {tab.label}
                </TabButton>
              ))}
            </div>
            <ActionButton variant="primary" onClick={openCreate}>
              <Plus className="h-3.5 w-3.5" />
              {t("components.newBtn")}
            </ActionButton>
          </>
        }
      />

      <QueryError queries={[compsQ]} />

      {notice && !sheetOpen && <NoticeBanner kind={notice.kind} text={notice.text} />}

      <div className="grid items-start gap-6 xl:grid-cols-[1.1fr_1fr]">
        <Panel title={t("components.listTitle", { count: filtered.length })}>
          {filtered.length > 0 ? (
            <div className="space-y-2.5">
              {filtered.map((comp) => {
                const isSel = active?.id === comp.id;
                return (
                  <div
                    key={comp.id}
                    title={comp.id}
                    className={`rounded-xl border px-4 py-3 transition ${
                      isSel
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/50"
                        : "border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <button
                        type="button"
                        aria-pressed={isSel}
                        onClick={() => setSelectedId(comp.id)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-[var(--text-primary)]">{comp.name}</span>
                          <Badge tone={kindTone(comp.kind)}>{kindLabel(comp.kind)}</Badge>
                        </span>
                        {comp.description && (
                          <span className="mt-1 block text-xs text-[var(--text-secondary)]">{comp.description}</span>
                        )}
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <button type="button" onClick={() => openEdit(comp)} className={`${btnSecondaryCls} px-2 py-0.5`}>
                          <Pencil className="h-3 w-3" />
                          {t("components.editBtn")}
                        </button>
                        <button type="button" onClick={() => setDeleteTarget(comp)} className={btnDangerSmCls}>
                          <Trash2 className="h-3 w-3" />
                          {t("components.deleteBtn")}
                        </button>
                      </div>
                    </div>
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
            title={
              <span className="flex flex-wrap items-center gap-2">
                {active.name}
                <Badge tone={kindTone(active.kind)}>{kindLabel(active.kind)}</Badge>
              </span>
            }
            action={
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-[var(--text-muted)]">{active.id}</span>
                <CopyButton value={active.id} />
              </div>
            }
          >
            <pre className="max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3 font-mono text-xs text-[var(--text-primary)]">
              {JSON.stringify(active.spec || {}, null, 2)}
            </pre>
          </Panel>
        )}
      </div>

      <Sheet
        open={sheetOpen}
        onClose={closeSheet}
        title={t(editingId ? "components.editTitle" : "components.createTitle")}
        footer={
          <>
            <button type="button" onClick={closeSheet} className={btnSecondaryCls}>
              {t("common.cancel")}
            </button>
            <ActionButton type="submit" form="component-form" variant="primary" pending={busy}>
              {t("components.saveBtn")}
            </ActionButton>
          </>
        }
      >
        <form id="component-form" onSubmit={handleSave} className="space-y-4">
          {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="component-id" className={fieldLabelCls}>
                {t("components.idLabel")}
              </label>
              <input
                id="component-id"
                value={formId}
                onChange={(e) => setFormId(e.target.value)}
                placeholder={t("components.idPlaceholder")}
                className={`${inputCls} font-mono`}
              />
            </div>
            <div>
              <label htmlFor="component-kind" className={fieldLabelCls}>
                {t("components.kindLabel")}
              </label>
              <select
                id="component-kind"
                value={formKind}
                onChange={(e) => {
                  const nextKind = e.target.value as ComponentKind;
                  setFormKind(nextKind);
                  if (!editingId) {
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
            <label htmlFor="component-name" className={fieldLabelCls}>
              {t("components.nameLabel")}
            </label>
            <input
              id="component-name"
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder={t("components.namePlaceholder")}
              required
              className={inputCls}
            />
          </div>
          <div>
            <label htmlFor="component-desc" className={fieldLabelCls}>
              {t("components.descLabel")}
            </label>
            <input
              id="component-desc"
              value={formDesc}
              onChange={(e) => setFormDesc(e.target.value)}
              placeholder={t("components.descPlaceholder")}
              className={inputCls}
            />
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="component-spec" className={fieldLabelCls}>
                {t("components.specLabel")}
              </label>
              <button
                type="button"
                onClick={() => setFormSpec(JSON.stringify(STARTER_SPECS[formKind], null, 2))}
                className={`${btnSecondaryCls} mb-1 px-2 py-0.5`}
              >
                {t("components.loadTemplate")}
              </button>
            </div>
            <textarea
              id="component-spec"
              rows={14}
              value={formSpec}
              onChange={(e) => setFormSpec(e.target.value)}
              className={`${inputCls} font-mono text-xs leading-relaxed`}
            />
          </div>
        </form>
      </Sheet>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title={t("components.deleteTitle", { name: deleteTarget?.name || "" })}
        body={t("components.deleteBody")}
        confirmLabel={t("components.deleteBtn")}
        variant="danger"
        onConfirm={async () => {
          if (deleteTarget) await handleDelete(deleteTarget.id);
        }}
      />
    </div>
  );
}
