import type { ReactNode } from "react";
import type { TabId } from "../../App";

export interface NavItem {
  id: TabId;
  label: string;
  icon: ReactNode;
  badge?: string;
}

export interface NavGroup {
  group: string;
  items: NavItem[];
}
