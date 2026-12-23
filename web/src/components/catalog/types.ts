import type { CatalogFilters } from "./CatalogDirectoryRail";
import type { DocTab } from "./CatalogDocumentation";

export interface CatalogPreferences {
  filters: CatalogFilters;
  advanced: boolean;
  docTab: DocTab;
  sandboxOrigin?: { apiId: string; version: string; buttonTop: number; listScroll: number; listOpen: boolean };
}
