import { useTranslation } from "react-i18next";
import { Activity, AppWindow, Blocks, BookOpen, Code2, Database, FileCheck2, LayoutDashboard, UserCog, Users } from "lucide-react";
import type { NavGroup } from "./types";

/**
 * Sidebar and command palette navigation. The order and grouping of tabs is
 * defined only here; the shell supplies the pending-review count and whether
 * the account may see My Apps.
 */
export function useNavGroups(pendingCount: number, showMyApps: boolean): NavGroup[] {
  const { t } = useTranslation();
  return [
    {
      group: t("navGroupWorkspace"),
      items: [
        { id: "overview", label: t("nav.overview"), icon: <LayoutDashboard className="h-4 w-4" /> },
        { id: "catalog", label: t("nav.catalog"), icon: <BookOpen className="h-4 w-4" /> },
        { id: "studio", label: t("nav.studio"), icon: <Code2 className="h-4 w-4" /> },
        { id: "components", label: t("nav.components"), icon: <Blocks className="h-4 w-4" /> },
        {
          id: "governance",
          label: t("nav.governance"),
          icon: <FileCheck2 className="h-4 w-4" />,
          badge: pendingCount > 0 ? String(pendingCount) : undefined,
        },
      ],
    },
    {
      group: t("navGroupInfra"),
      items: [
        { id: "datasources", label: t("nav.datasources"), icon: <Database className="h-4 w-4" /> },
        ...(showMyApps ? [{ id: "my-apps" as const, label: t("apps.title"), icon: <AppWindow className="h-4 w-4" /> }] : []),
        { id: "consumers", label: t("nav.consumers"), icon: <Users className="h-4 w-4" /> },
      ],
    },
    {
      group: t("navGroupSecurity"),
      items: [
        { id: "iam", label: t("nav.iam"), icon: <UserCog className="h-4 w-4" /> },
        { id: "observability", label: t("nav.observability"), icon: <Activity className="h-4 w-4" /> },
      ],
    },
  ];
}
