import { useMemo, useRef, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  type ReleaseEnvironment,
} from "../api/client";
import { queryKeys } from "../api/queryKeys";
import { mergeComponentIntoDraft } from "../views/studio/mergeComponent";
import type { StudioBanner } from "../views/studio/types";

type APIDetail = Awaited<ReturnType<typeof api.getAPI>>;
type DraftRemoval = { apiId: string; index: number } & (
  { kind: "field"; item: FieldDef } | { kind: "param"; item: ParamDef }
);
type DraftSubmission = { id: string; env: ReleaseEnvironment; definition: APIDefinitionPayload };

export interface UseDraftEditorArgs {
  activeId: string;
  env: ReleaseEnvironment;
  apis: APIListItem[];
  datasources: DatasourceItem[];
  localDrafts: Map<string, APIDefinitionPayload>;
}

/**
 * Owns the API draft lifecycle in API Studio: detail fetching, draft loading,
 * local field/param edits, component merging, and draft-related API actions.
 */
export function useDraftEditor({ activeId, env, apis, datasources, localDrafts }: UseDraftEditorArgs) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const detailQ = useQuery({
    queryKey: queryKeys.apiDetail(activeId, env),
    queryFn: () => api.getAPI(activeId, env),
    enabled: Boolean(activeId),
  });

  const scope = `${activeId}:${env}`;
  const [feedback, setFeedback] = useState<{ scope: string; value: StudioBanner | null } | null>(null);
  const banner = feedback?.scope === scope ? feedback.value : null;
  const setBanner = (value: StudioBanner | null) => setFeedback({ scope, value });
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [, refreshDraft] = useState(0);
  const [newFieldName, setNewFieldName] = useState("");
  const [newParamName, setNewParamName] = useState("");
  const [removals, setRemovals] = useState<DraftRemoval[]>([]);
  const saveKey = queryKeys.draftSave(activeId);
  const saving = useIsMutating({ mutationKey: saveKey, exact: true }) > 0;
  const lock = detailQ.data?.lock;
  const releases = detailQ.data?.releases || [];
  const activeRelease = releases.find((r) => r.environment === env);
  const matched = apis.find((a) => a.id === activeId);
  // Drafts are shared across environments. Published baselines and debug runs are scoped to one environment.
  const base = detailQ.data?.api?.draftDefinition || matched?.draftDefinition || activeRelease?.definition ||
    (matched?.environment === env || detailQ.isFetched ? matched?.definition : undefined);
  const draftDef = localDrafts.get(activeId) || base || null;
  const dirty = localDrafts.has(activeId);
  const setDraftDef = (next: APIDefinitionPayload) => {
    if (!qc.isMutating({ mutationKey: saveKey, exact: true }) && JSON.stringify(next) === JSON.stringify(base)) localDrafts.delete(activeId);
    else localDrafts.set(activeId, next);
    refreshDraft((n) => n + 1);
  };

  const sqlDialect = useMemo(() => {
    const dsId = draftDef?.api.dataSource;
    const ds = datasources.find((d) => d.id === dsId);
    return ds?.dialect || "postgresql";
  }, [datasources, draftDef?.api.dataSource]);

  const runAction = async (fn: () => Promise<void>, retrySave = false): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setBanner(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setBanner({ kind: "err", text: errorMessage(err), retrySave });
      return false;
    } finally {
      busyRef.current = false;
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
    const item = draftDef.fields?.[idx];
    if (!item) return;
    setRemovals((history) => [...history, { apiId: activeId, kind: "field", index: idx, item }]);
    setDraftDef({ ...draftDef, fields: draftDef.fields!.filter((_, i) => i !== idx) });
  };

  const handleAddField = () => {
    const name = newFieldName.trim();
    if (!name || !draftDef) return;
    if ((draftDef.fields || []).some((f) => f.name.toLowerCase() === name.toLowerCase())) return;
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
    const item = draftDef.params?.[idx];
    if (!item) return;
    setRemovals((history) => [...history, { apiId: activeId, kind: "param", index: idx, item }]);
    setDraftDef({ ...draftDef, params: draftDef.params!.filter((_, i) => i !== idx) });
  };

  const handleAddParam = () => {
    const name = newParamName.trim();
    if (!name || !draftDef) return;
    if ((draftDef.params || []).some((p) => p.name.toLowerCase() === name.toLowerCase())) return;
    setDraftDef({
      ...draftDef,
      params: [...(draftDef.params || []), { name, type: "STRING", source: "QUERY", required: false }],
    });
    setNewParamName("");
  };

  const lastRemoval = removals.slice().reverse().find((entry) => {
    const items = entry.kind === "field" ? draftDef?.fields : draftDef?.params;
    return entry.apiId === activeId && !items?.some((item) => item.name.toLowerCase() === entry.item.name.toLowerCase());
  });
  const undoRemoval = () => {
    if (!draftDef || !lastRemoval) return;
    if (lastRemoval.kind === "field") {
      const fields = [...(draftDef.fields || [])];
      fields.splice(lastRemoval.index, 0, lastRemoval.item);
      setDraftDef({ ...draftDef, fields });
    } else {
      const params = [...(draftDef.params || [])];
      params.splice(lastRemoval.index, 0, lastRemoval.item);
      setDraftDef({ ...draftDef, params });
    }
    setRemovals((history) => history.filter((entry) => entry !== lastRemoval));
  };

  const handleApplyComponent = (comp: ComponentRecord | undefined) => {
    if (!comp || !draftDef) return;
    const result = mergeComponentIntoDraft(draftDef, comp);
    if (!result) return;
    setDraftDef(result.draft);
    setBanner({ kind: "ok", text: result.message });
  };

  const save = useMutation({
    mutationKey: saveKey,
    mutationFn: ({ id, definition }: DraftSubmission) => api.saveDraft(id, definition),
    onMutate: async ({ id, env, definition }) => {
      const key = queryKeys.apiDetail(id, env);
      if (!localDrafts.has(id)) localDrafts.set(id, definition);
      await qc.cancelQueries({ queryKey: key, exact: true });
      const previous = qc.getQueryData<APIDetail>(key)?.api.draftDefinition;
      const optimistic = qc.setQueryData<APIDetail>(key, (detail) => detail && ({
        ...detail, api: { ...detail.api, draftDefinition: definition },
      }));
      return { key, previous, optimistic: optimistic?.api.draftDefinition };
    },
    onError: (_error, _submission, snapshot) => {
      if (!snapshot) return;
      qc.setQueryData<APIDetail>(snapshot.key, (detail) => {
        if (!detail || detail.api.draftDefinition !== snapshot.optimistic) return detail;
        return { ...detail, api: { ...detail.api, draftDefinition: snapshot.previous } };
      });
    },
    onSuccess: async ({ api: saved }, { id, env, definition }) => {
      const confirmed = saved?.draftDefinition || definition;
      qc.setQueryData<APIDetail>(queryKeys.apiDetail(id, env), (detail) => detail && ({
        ...detail, api: { ...detail.api, draftDefinition: confirmed },
      }));
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.apis }),
        qc.invalidateQueries({ queryKey: queryKeys.apiDetailAll }),
      ]);
      if (localDrafts.get(id) === definition) localDrafts.delete(id);
      refreshDraft((n) => n + 1);
    },
  });

  const handleSaveDraft = () => {
    if (!draftDef || !activeId || qc.isMutating({ mutationKey: saveKey, exact: true })) return Promise.resolve(false);
    return runAction(async () => {
      await save.mutateAsync({ id: activeId, env, definition: draftDef });
      setBanner({ kind: "ok", text: t(localDrafts.has(activeId) ? "interaction.savedEarlier" : "interaction.draftSaved") });
    }, true);
  };

  const createDraft = (id: string, def: APIDefinitionPayload) =>
    runAction(async () => {
      await api.saveDraft(id, def, true);
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(id, env) });
      setBanner({ kind: "ok", text: t("notices.draftSaved", { id }) });
    });

  const acquireLock = () => {
    if (!activeId) return Promise.resolve(false);
    return runAction(async () => {
      await api.acquireLock(activeId);
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
    });
  };

  const releaseLock = () => {
    if (!activeId) return Promise.resolve(false);
    return runAction(async () => {
      await api.releaseLock(activeId);
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
    });
  };

  const proposeCandidate = () => {
    if (!draftDef || !activeId) return Promise.resolve(false);
    return runAction(async () => {
      await api.proposeCandidate(activeId, env, draftDef);
      await qc.invalidateQueries({ queryKey: queryKeys.candidates });
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
      setBanner({ kind: "ok", text: t("studio.proposeSuccess") });
    });
  };

  const purgeCache = () => {
    if (!activeId) return Promise.resolve(false);
    return runAction(async () => {
      const res = await api.purgeAPICache(activeId);
      setBanner({ kind: "ok", text: t("notices.cachePurged", { purged: res.purged }) });
    });
  };

  const rollback = (releaseNo: number, environment: string) => {
    if (!activeId) return Promise.resolve(false);
    return runAction(async () => {
      await api.rollbackAPI(activeId, releaseNo, environment);
      await qc.invalidateQueries({ queryKey: queryKeys.apiDetail(activeId, env) });
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      setBanner({ kind: "ok", text: t("notices.rolledBack", { version: releaseNo }) });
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
    dirty,
    saving,
    lastRemoval,
    undoRemoval,
    detailQ,
    activeRelease,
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
