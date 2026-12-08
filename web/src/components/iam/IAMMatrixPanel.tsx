import type { Dispatch, FormEvent, SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { Check, Plus, Trash2 } from "lucide-react";
import type { PermissionSpec, RoleRecord } from "../../api/client";
import { Badge, Panel, btnPrimaryCls, inputCls } from "../ui";

interface IAMMatrixPanelProps {
  roles: RoleRecord[];
  permissions: PermissionSpec[];
  roleId: string;
  roleName: string;
  roleDescription: string;
  rolePermissions: string[];
  busy: boolean;
  onRoleIdChange: (value: string) => void;
  onRoleNameChange: (value: string) => void;
  onRoleDescriptionChange: (value: string) => void;
  onRolePermissionsChange: Dispatch<SetStateAction<string[]>>;
  onCreateRole: (event: FormEvent) => void;
  onDeleteRole: (id: string) => void;
}

export default function IAMMatrixPanel({
  roles,
  permissions,
  roleId,
  roleName,
  roleDescription,
  rolePermissions,
  busy,
  onRoleIdChange,
  onRoleNameChange,
  onRoleDescriptionChange,
  onRolePermissionsChange,
  onCreateRole,
  onDeleteRole,
}: IAMMatrixPanelProps) {
  const { t } = useTranslation();
  const customRoles = roles.filter((role) => role.createdBy !== "system");

  return (
    <div className="grid gap-6 xl:grid-cols-[1.5fr_1fr]">
      <Panel
        title={t("iam.matrixTitle")}
        action={<Badge tone="success">{t("iam.matrixRuntimeNote")}</Badge>}
        noPad
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[11px] text-[var(--text-muted)]">
                <th className="px-3.5 py-2.5 font-semibold">{t("iam.permission")}</th>
                {roles.map((role) => (
                  <th key={role.id} className="px-3 py-2.5 text-center font-mono font-semibold text-[var(--text-primary)]">
                    <div>{role.id}</div>
                    <div className="mt-0.5 text-[10px] font-normal text-[var(--text-muted)]">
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
                    <div className="text-[11px] text-[var(--text-muted)]">{permission.label}</div>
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

      <div className="space-y-5">
        <Panel title={t("iam.createRoleTitle")}>
          <form onSubmit={onCreateRole} className="space-y-3">
            <div className="grid gap-2.5 sm:grid-cols-2">
              <input
                value={roleId}
                onChange={(event) => onRoleIdChange(event.target.value)}
                placeholder="data-steward"
                required
                className={`${inputCls} font-mono`}
              />
              <input
                value={roleName}
                onChange={(event) => onRoleNameChange(event.target.value)}
                placeholder={t("iam.roleName")}
                required
                className={inputCls}
              />
            </div>
            <input
              value={roleDescription}
              onChange={(event) => onRoleDescriptionChange(event.target.value)}
              placeholder={t("iam.roleDesc")}
              className={inputCls}
            />
            <div>
              <div className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">{t("iam.rolePerms")}</div>
              <div className="grid max-h-48 gap-1.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
                {permissions.map((permission) => {
                  const checked = rolePermissions.includes(permission.key);
                  return (
                    <label key={permission.key} className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          onRolePermissionsChange((previous) =>
                            previous.includes(permission.key)
                              ? previous.filter((key) => key !== permission.key)
                              : [...previous, permission.key]
                          )
                        }
                      />
                      <span className="font-mono text-[11px]">{permission.key}</span>
                    </label>
                  );
                })}
              </div>
            </div>
            <button type="submit" disabled={busy} className={btnPrimaryCls}>
              <Plus className="h-3.5 w-3.5" />
              {t("iam.saveRoleBtn")}
            </button>
          </form>
        </Panel>

        {customRoles.length > 0 && (
          <Panel title={`${t("iam.customTag")} (${customRoles.length})`}>
            <div className="space-y-2">
              {customRoles.map((role) => (
                <div
                  key={role.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-mono font-semibold text-[var(--text-primary)]">{role.id}</div>
                    <div className="truncate text-[11px] text-[var(--text-muted)]">{role.permissions.join(", ")}</div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onDeleteRole(role.id)}
                    className="inline-flex items-center gap-1 rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-1 text-[11px] text-[var(--danger-fg)]"
                  >
                    <Trash2 className="h-3 w-3" />
                    {t("iam.deleteRoleBtn")}
                  </button>
                </div>
              ))}
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}
