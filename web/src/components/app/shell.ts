import { createContext, useContext } from "react";
import type { AccountInfo, APIDefinitionPayload, ReleaseEnvironment } from "../../api/client";
import type { CatalogPreferences } from "../catalog/types";
import type { ThemeMode } from "../../theme";
import type { TabId, WorkbenchRoute } from "./route";

export interface ShellContextValue {
  account: AccountInfo;
  theme: ThemeMode;
  localDrafts: Map<string, APIDefinitionPayload>;
  catalogPreferences: Map<ReleaseEnvironment, CatalogPreferences>;
  /** Current workbench route derived from the URL. */
  route: WorkbenchRoute;
  /** Navigate to another workbench view, optionally deep-linking into an API. */
  navigate: (tab: TabId, apiId?: string, env?: ReleaseEnvironment, app?: string) => void;
  /** Replace the whole route, e.g. when changing environment or version. */
  go: (next: WorkbenchRoute, replace?: boolean) => void;
  /** Last visited catalog route, restored when returning to the catalog tab. */
  lastCatalog: { current: WorkbenchRoute };
}

export const ShellContext = createContext<ShellContextValue | null>(null);

export function useShell(): ShellContextValue {
  const value = useContext(ShellContext);
  if (!value) {
    throw new Error("useShell must be used inside the authenticated shell");
  }
  return value;
}
