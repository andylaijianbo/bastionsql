import { apiKinds, type APIDefinitionPayload, type APIKind } from "../../api/client";
import type { Notice } from "../../components/ui";

export type StudioBanner = Notice & { retrySave?: boolean };

export type ContractTab = "fields" | "params" | "orchestration" | "releases";

export type ResultView = "table" | "json";

// Studio's "new API" form does not create python-transform APIs.
export type NewApiKind = Exclude<APIKind, "python-transform">;
export const newApiKinds = apiKinds.filter((kind): kind is NewApiKind => kind !== "python-transform");

export interface NewApiFormState {
  apiId: string;
  apiName: string;
  kind: NewApiKind;
  method: string;
  path: string;
  datasourceId: string;
  upstreamUrl: string;
  upstreamMethod: string;
  childId?: string;
  returnField?: string;
}

export type DebugRunResult = {
  data: Record<string, unknown>[];
  meta: Record<string, unknown>;
};

export type RunAction = (fn: () => Promise<void>) => Promise<boolean>;

export type DraftUpdater = (next: APIDefinitionPayload) => void;
