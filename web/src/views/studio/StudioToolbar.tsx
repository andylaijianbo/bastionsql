import { useTranslation } from "react-i18next";
import { Lock, Play, Save, Send, Unlock } from "lucide-react";
import type { APIDefinitionPayload, EditLock, ReleaseEnvironment } from "../../api/client";
import { EnvironmentOptions } from "../../components/EnvironmentSelect";
import { ActionButton, Badge, MethodBadge, selectCls } from "../../components/ui";

export interface StudioToolbarProps {
  draftDef: APIDefinitionPayload;
  lock: EditLock | null | undefined;
  env: ReleaseEnvironment;
  busy: boolean;
  dirty: boolean;
  saving: boolean;
  releaseNo?: number;
  jsonParamsValid: boolean;
  onEnvChange: (env: ReleaseEnvironment) => void;
  onAcquireLock: () => unknown;
  onReleaseLock: () => unknown;
  onSave: () => unknown;
  onDebug: () => unknown;
  onPropose: () => unknown;
}

export function StudioToolbar({
  draftDef,
  lock,
  env,
  busy,
  dirty,
  saving,
  releaseNo,
  jsonParamsValid,
  onEnvChange,
  onAcquireLock,
  onReleaseLock,
  onSave,
  onDebug,
  onPropose,
}: StudioToolbarProps) {
  const { t } = useTranslation();
  const savePrimary = dirty;

  return (
    <div
      className="shadow-[var(--shadow-card)] flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5"
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-[var(--text-primary)]">
            {draftDef.api.name || draftDef.api.id}
          </h2>
          <MethodBadge method={draftDef.api.method} />
          <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-0.5 font-mono text-xs text-[var(--accent-fg)]">
            /svc{draftDef.api.path}
          </span>
          <Badge tone="neutral">{releaseNo ? `${env} · v${releaseNo}` : t("workbench.unpublished", { env })}</Badge>
          <Badge tone={dirty ? "warning" : "neutral"}>{t(saving ? "interaction.saving" : dirty ? "workbench.dirty" : "workbench.clean")}</Badge>
          {lock && (
            <Badge tone="warning" className="[&>svg]:shrink-0">
              <span className="contents" title={lock.holderId}>
                <Lock className="h-3 w-3" aria-hidden="true" />
                {t("studio.lockedBy", { name: lock.holderName })}
              </span>
            </Badge>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={env}
          onChange={(e) => onEnvChange(e.target.value as ReleaseEnvironment)}
          aria-label={t("common.environment")}
          className={selectCls}
        >
          <EnvironmentOptions />
        </select>

        {!lock ? (
          <ActionButton disabled={busy} onClick={onAcquireLock}>
            <Lock className="h-3.5 w-3.5" />
            {t("studio.lockAcquire")}
          </ActionButton>
        ) : (
          <ActionButton disabled={busy} onClick={onReleaseLock}>
            <Unlock className="h-3.5 w-3.5" />
            {t("studio.lockRelease")}
          </ActionButton>
        )}

        <ActionButton
          variant={savePrimary ? "primary" : "secondary"}
          aria-keyshortcuts="Control+S Meta+S"
          disabled={busy}
          onClick={onSave}
        >
          <Save className="h-3.5 w-3.5" />
          {t("studio.saveDraft")}
        </ActionButton>

        <ActionButton
          disabled={busy || draftDef.api.kind === "sql-write" || !jsonParamsValid}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          onClick={onDebug}
        >
          <Play className="h-3.5 w-3.5" />
          {t("studio.debugRun")}
        </ActionButton>

        <ActionButton
          variant={savePrimary ? "secondary" : "primary"}
          disabled={busy}
          onClick={onPropose}
        >
          <Send className="h-3.5 w-3.5" />
          {t("studio.proposeCandidate")}
        </ActionButton>
      </div>
    </div>
  );
}
