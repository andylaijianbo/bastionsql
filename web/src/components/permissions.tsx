import { createContext, useContext, useMemo, type ReactNode } from "react";

export const consumerReadPermissions = ["consumer:manage", "api:approve", "access:request", "api:edit"] as const;
export const observabilityReadPermissions = ["api:edit", "api:approve", "iam:manage"] as const;

interface PermissionState {
  permissions: Set<string>;
  roles: Set<string>;
  can: (perm: string) => boolean;
  canAny: (...perms: string[]) => boolean;
}

const defaultState: PermissionState = {
  permissions: new Set(),
  roles: new Set(),
  can: () => false,
  canAny: () => false,
};

const PermissionContext = createContext<PermissionState>(defaultState);

export function PermissionProvider({
  permissions = [],
  roles = [],
  children,
}: {
  permissions?: string[];
  roles?: string[];
  children: ReactNode;
}) {
  const value = useMemo<PermissionState>(() => {
    const permSet = new Set(permissions);
    const roleSet = new Set(roles);
    const isAdmin = roleSet.has("platform-admin") || roleSet.has("admin") || permSet.has("*");
    const can = (perm: string) => isAdmin || permSet.has(perm);
    const canAny = (...perms: string[]) => isAdmin || perms.some((p) => permSet.has(p));
    return { permissions: permSet, roles: roleSet, can, canAny };
  }, [permissions, roles]);

  return <PermissionContext.Provider value={value}>{children}</PermissionContext.Provider>;
}

export function usePermissions(): PermissionState {
  return useContext(PermissionContext);
}

export function useCan(perm: string): boolean {
  return useContext(PermissionContext).can(perm);
}
