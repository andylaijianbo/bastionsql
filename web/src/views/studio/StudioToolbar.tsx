import { useTranslation } from "react-i18next";
import { Lock, Play, Save, Send, Unlock } from "lucide-react";
import type { APIDefinitionPayload, EditLock } from "../../api/client";
import { Badge, MethodBadge, btnPrimaryCls, btnSecondaryCls, btnSuccessCls, selectCls } from "../../components/ui";
import type { StudioEnv } from "./types";

export interface StudioToolbarProps {
  draftDef: APIDefinitionPayload;
  lock: EditLock | null | undefined;
  env: StudioEnv;
  busy: boolean;
  dirty: boolean;
  saving: boolean;
  releaseNo?: number;
  jsonParamsValid: boolean;
  onEnvChange: (env: StudioEnv) => void;
  onAcquireLock: () => void;
  onReleaseLock: () => void;
  onSave: () => void;
  onDebug: () => void;
  onPropose: () => void;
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

  return (
    <div
      style={{ boxShadow: "var(--shadow-card)" }}
      className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5"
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
          {lock ? (
            <Badge tone="warning">
              <Lock className="h-3 w-3" />
              {t("studio.lockedBy")}: {lock.holderName} ({lock.holderId})
            </Badge>
          ) : (
            <Badge tone="neutral">{t("studio.unlockedHint")}</Badge>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={env}
          onChange={(e) => onEnvChange(e.target.value as StudioEnv)}
          aria-label={t("common.environment")}
          className={selectCls}
        >
          <option value="prod">prod</option>
          <option value="dev">dev</option>
          <option value="test">test</option>
        </select>

        {!lock ? (
          <button type="button" disabled={busy} onClick={onAcquireLock} className={btnSecondaryCls}>
            <Lock className="h-3.5 w-3.5" />
            {t("studio.lockAcquire")}
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={onReleaseLock}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-1.5 text-xs font-medium text-[var(--warning-fg)]"
          >
            <Unlock className="h-3.5 w-3.5" />
            {t("studio.lockRelease")}
          </button>
        )}

        <button type="button" aria-keyshortcuts="Control+S Meta+S" disabled={busy} onClick={onSave} className={btnSecondaryCls}>
          <Save className="h-3.5 w-3.5" />
          {t("studio.saveDraft")}
        </button>

        <button
          type="button"
          disabled={busy || draftDef.api.kind === "sql-write" || !jsonParamsValid}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          onClick={onDebug}
          className={btnPrimaryCls}
        >
          <Play className="h-3.5 w-3.5" />
          {t("studio.debugRun")}
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onPropose}
          className={btnSuccessCls}
        >
          <Send className="h-3.5 w-3.5" />
          {t("studio.proposeCandidate")}
        </button>
      </div>
    </div>
  );
}
