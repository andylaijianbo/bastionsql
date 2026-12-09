import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  api,
  errorMessage,
  type APIDefinitionPayload,
  type APIListItem,
  type ComponentRecord,
  type DatasourceItem,
  type FieldDef,
  type ParamDef,
} from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { mergeComponentIntoDraft } from "../views/studio/mergeComponent";
import type { StudioBanner, StudioEnv } from "../views/studio/types";

export interface UseDraftEditorArgs {
  activeId: string;
  env: StudioEnv;
  apis: APIListItem[];
  datasources: DatasourceItem[];
}

/**
 * Owns the API draft lifecycle in API Studio: detail fetching, draft loading,
 * local field/param edits, component merging, and draft-related API actions.
 */
export function useDraftEditor({ activeId, env, apis, datasources }: UseDraftEditorArgs) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const detailQ = useQuery({
    queryKey: queryKeys.apiDetail(activeId, env),
    queryFn: () => api.getAPI(activeId, env),
    enabled: Boolean(activeId),
  });

  const [draftDef, setDraftDef] = useState<APIDefinitionPayload | null>(null);
  const [banner, setBanner] = useState<StudioBanner | null>(null);
  const [busy, setBusy] = useState(false);
  const [draftLoadSeq, setDraftLoadSeq] = useState(0);
  const [newFieldName, setNewFieldName] = useState("");
  const [newParamName, setNewParamName] = useState("");
  const loadedForRef = useRef<string>("");

  useEffect(() => {
    if (!activeId) {
      return;
    }
    const loadKey = `${activeId}:${env}`;
    if (loadedForRef.current === loadKey) {
      return;
    }
    const envRel = detailQ.data?.releases?.find((r) => r.environment === env)?.definition;
    const matched = apis.find((a) => a.id === activeId);
    const matchedRel = matched?.environment === env ? matched.definition : undefined;
    // A saved draft is authoring state and must win over the active release:
    // otherwise saving succeeds but reopening shows the old SQL.
    const draft = detailQ.data?.api?.draftDefinition || matched?.draftDefinition;
    const def =
      draft ||
      envRel ||
      matchedRel ||
      (detailQ.isFetched ? matched?.definition || detailQ.data?.releases?.[0]?.definition : undefined);
    if (def) {
      loadedForRef.current = loadKey;
      setDraftDef(structuredClone(def));
      setDraftLoadSeq((n) => n + 1);
      setBanner(null);
    }
  }, [activeId, env, apis, detailQ.data?.api?.draftDefinition, detailQ.data?.releases, detailQ.isFetched]);

  const lock = detailQ.data?.lock;
  const releases = detailQ.data?.releases || [];

  const sqlDialect = useMemo(() => {
    const dsId = draftDef?.api.dataSource;
    const ds = datasources.find((d) => d.id === dsId);
    return ds?.dialect || "postgresql";
  }, [datasources, draftDef?.api.dataSource]);

  const runAction = async (fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setBanner(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setBanner({ kind: "err", text: errorMessage(err) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleFieldChange = (idx: number, patch: Partial<FieldDef>) => {
    if (!draftDef) return;
    const nextFields = [...(draftDef.fields || [])];
    nextFields[idx] = { ...nextFields[idx], ...patch };
    setDraftDef({ ...draftDef, fields: nextFields });
  };

  const handleRemoveField = (idx: number) => {
    if (!draftDef) return;
    setDraftDef({ ...draftDef, fields: (draftDef.fields || []).filter((_, i) => i !== idx) });
  };

  const handleAddField = () => {
    const name = newFieldName.trim();
    if (!name || !draftDef) return;
    if ((draftDef.fields || []).some((f) => f.name === name)) return;
    setDraftDef({
      ...draftDef,
      fields: [...(draftDef.fields || []), { name, type: "STRING", permission: "Allowed" }],
    });
    setNewFieldName("");
  };

  const handleParamChange = (idx: number, patch: Partial<ParamDef>) => {
    if (!draftDef) return;
    const next = [...(draftDef.params || [])];
    next[idx] = { ...next[idx], ...patch };
    setDraftDef({ ...draftDef, params: next });
  };

  const handleRemoveParam = (idx: number) => {
    if (!draftDef) return;
    setDraftDef({ ...draftDef, params: (draftDef.params || []).filter((_, i) => i !== idx) });
  };

  const handleAddParam = () => {
    const name = newParamName.trim();
    if (!name || !draftDef) return;
    if ((draftDef.params || []).some((p) => p.name === name)) return;
    setDraftDef({
      ...draftDef,
      params: [...(draftDef.params || []), { name, type: "STRING", source: "QUERY", required: false }],
    });
    setNewParamName("");
  };

  const handleApplyComponent = (comp: ComponentRecord | undefined) => {
    if (!comp || !draftDef) return;
    const result = mergeComponentIntoDraft(draftDef, comp);
    if (!result) return;
    setDraftDef(result.draft);
    setBanner({ kind: "ok", text: result.message });
  };

  const handleSaveDraft = () => {
    if (!draftDef || !activeId) return;
    void runAction(async () => {
      await api.saveDraft(activeId, draftDef);
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
      setBanner({ kind: "ok", text: `${t("studio.saveDraft")}: OK` });
    });
  };

  const createDraft = (id: string, def: APIDefinitionPayload) =>
    runAction(async () => {
      await api.saveDraft(id, def);
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      loadedForRef.current = `${id}:${env}`;
      setDraftDef(def);
      setBanner({ kind: "ok", text: `${t("studio.saveDraft")}: ${id}` });
    });

  const acquireLock = () => {
    if (!activeId) return;
    void runAction(async () => {
      await api.acquireLock(activeId);
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
    });
  };

  const releaseLock = () => {
    if (!activeId) return;
    void runAction(async () => {
      await api.releaseLock(activeId);
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
    });
  };

  const proposeCandidate = () => {
    if (!draftDef || !activeId) return;
    void runAction(async () => {
      await api.proposeCandidate(activeId, env, draftDef);
      await qc.invalidateQueries({ queryKey: queryKeys.candidates });
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
      setBanner({ kind: "ok", text: t("studio.proposeSuccess") });
    });
  };

  const purgeCache = () => {
    if (!activeId) return;
    void runAction(async () => {
      const res = await api.purgeAPICache(activeId);
      setBanner({ kind: "ok", text: `${t("studioExt.cachePurgedMsg")}: ${res.purged}` });
    });
  };

  const rollback = (releaseNo: number, environment: string) => {
    if (!activeId) return;
    void runAction(async () => {
      await api.rollbackAPI(activeId, releaseNo, environment);
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      setBanner({ kind: "ok", text: `Rolled back to v${releaseNo}` });
    });
  };

  return {
    draftDef,
    setDraftDef,
    banner,
    setBanner,
    busy,
    runAction,
    lock,
    releases,
    sqlDialect,
    draftLoadSeq,
    newFieldName,
    setNewFieldName,
    newParamName,
    setNewParamName,
    handleFieldChange,
    handleRemoveField,
    handleAddField,
    handleParamChange,
    handleRemoveParam,
    handleAddParam,
    handleApplyComponent,
    handleSaveDraft,
    createDraft,
    acquireLock,
    releaseLock,
    proposeCandidate,
    purgeCache,
    rollback,
  };
}
