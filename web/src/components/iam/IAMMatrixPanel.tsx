import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Check, Plus, Trash2 } from "lucide-react";
import type { PermissionSpec, RoleRecord } from "../../api/client";
import {
  ActionButton,
  ConfirmDialog,
  NoticeBanner,
  Panel,
  Sheet,
  btnSecondaryCls,
  fieldLabelCls,
  inputCls,
} from "../ui";

interface IAMMatrixPanelProps {
  roles: RoleRecord[];
  permissions: PermissionSpec[];
  onCreateRole: (payload: { id: string; name: string; description?: string; permissions: string[] }) => Promise<string | null>;
  onDeleteRole: (id: string) => Promise<void>;
}

const starterPermissions = ["api:read"];

export default function IAMMatrixPanel({ roles, permissions, onCreateRole, onDeleteRole }: IAMMatrixPanelProps) {
  const { t } = useTranslation();
  const customRoles = roles.filter((role) => role.createdBy !== "system");

  const [sheetOpen, setSheetOpen] = useState(false);
  const [roleId, setRoleId] = useState("");
  const [roleName, setRoleName] = useState("");
  const [roleDescription, setRoleDescription] = useState("");
  const [rolePermissions, setRolePermissions] = useState<string[]>(starterPermissions);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const openSheet = () => {
    setRoleId("");
    setRoleName("");
    setRoleDescription("");
    setRolePermissions(starterPermissions);
    setError(null);
    setSheetOpen(true);
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!roleId.trim() || !roleName.trim() || rolePermissions.length === 0) return;
    setError(null);
    setSaving(true);
    try {
      const failure = await onCreateRole({
        id: roleId.trim().toLowerCase(),
        name: roleName.trim(),
        description: roleDescription.trim() || undefined,
        permissions: rolePermissions,
      });
      if (failure) setError(failure);
      else setSheetOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <Panel
        title={t("iam.matrixTitle")}
        action={
          <ActionButton variant="primary" onClick={openSheet}>
            <Plus className="h-3.5 w-3.5" />
            {t("iam.newRoleBtn")}
          </ActionButton>
        }
        noPad
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--text-muted)]">
                <th className="px-3.5 py-2.5 font-medium">{t("iam.permission")}</th>
                {roles.map((role) => (
                  <th key={role.id} className="px-3 py-2.5 text-center font-mono font-semibold text-[var(--text-primary)]">
                    <div>{role.id}</div>
                    <div className="mt-0.5 text-xs font-normal text-[var(--text-muted)]">
                      {role.createdBy === "system" ? t("iam.builtinTag") : t("iam.customTag")}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {permissions.map((permission) => (
                <tr key={permission.key} className="border-b border-[var(--border-subtle)]/70 last:border-b-0 hover:bg-[var(--bg-hover)]">
                  <td className="px-3.5 py-2.5">
                    <div className="font-mono font-semibold text-[var(--text-primary)]">{permission.key}</div>
                    <div className="text-xs text-[var(--text-muted)]">{permission.label}</div>
                  </td>
                  {roles.map((role) => {
                    const granted = role.permissions.includes(permission.key);
                    return (
                      <td key={role.id} className="px-3 py-2.5 text-center">
                        {granted ? (
                          <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--success-soft)] text-[var(--success-fg)]">
                            <Check className="h-3 w-3" />
                          </span>
                        ) : (
                          <span className="text-[var(--text-muted)]">-</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      {customRoles.length > 0 && (
        <Panel title={t("iam.customRolesTitle", { count: customRoles.length })}>
          <div className="space-y-2">
            {customRoles.map((role) => (
              <div
                key={role.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-mono font-semibold text-[var(--text-primary)]">{role.id}</div>
                  <div className="truncate text-xs text-[var(--text-muted)]">{role.permissions.join(", ")}</div>
                </div>
                <ActionButton variant="danger" className="shrink-0" onClick={() => { setDeleteTarget(role.id); setDeleteOpen(true); }}>
                  <Trash2 className="h-3 w-3" />
                  {t("iam.deleteRoleBtn")}
                </ActionButton>
              </div>
            ))}
          </div>
        </Panel>
      )}

      <Sheet open={sheetOpen} onClose={() => setSheetOpen(false)} title={t("iam.createRoleTitle")}>
        <form onSubmit={handleCreate} className="space-y-4">
          {error && <NoticeBanner kind="err" text={error} />}
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="role-id" className={fieldLabelCls}>{t("iam.roleId")}</label>
              <input
                id="role-id"
                value={roleId}
                onChange={(event) => setRoleId(event.target.value)}
                placeholder="data-steward"
                required
                className={`${inputCls} font-mono`}
              />
            </div>
            <div>
              <label htmlFor="role-name" className={fieldLabelCls}>{t("iam.roleName")}</label>
              <input
                id="role-name"
                value={roleName}
                onChange={(event) => setRoleName(event.target.value)}
                required
                className={inputCls}
              />
            </div>
          </div>
          <div>
            <label htmlFor="role-description" className={fieldLabelCls}>{t("iam.roleDesc")}</label>
            <input
              id="role-description"
              value={roleDescription}
              onChange={(event) => setRoleDescription(event.target.value)}
              className={inputCls}
            />
          </div>
          <fieldset>
            <legend className={fieldLabelCls}>{t("iam.rolePerms")}</legend>
            <div className="grid max-h-56 gap-1.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
              {permissions.map((permission) => {
                const checked = rolePermissions.includes(permission.key);
                return (
                  <label key={permission.key} className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setRolePermissions((previous) =>
                          previous.includes(permission.key)
                            ? previous.filter((key) => key !== permission.key)
                            : [...previous, permission.key]
                        )
                      }
                    />
                    <span className="font-mono">{permission.key}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
          <div className="flex justify-end gap-2 border-t border-[var(--border-subtle)] pt-4">
            <button type="button" onClick={() => setSheetOpen(false)} className={btnSecondaryCls}>
              {t("common.cancel")}
            </button>
            <ActionButton type="submit" variant="primary" pending={saving} disabled={rolePermissions.length === 0}>
              {t("common.create")}
            </ActionButton>
          </div>
        </form>
      </Sheet>

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t("iam.deleteRoleTitle", { id: deleteTarget ?? "" })}
        body={t("iam.deleteRoleBody")}
        confirmLabel={t("iam.deleteRoleBtn")}
        variant="danger"
        onConfirm={async () => {
          if (deleteTarget) await onDeleteRole(deleteTarget);
        }}
      />
    </div>
  );
}
