import { apiKinds, type api, type APIDefinitionPayload, type APIKind } from "../../api/client";
import type { Notice } from "../../components/ui";

export type StudioBanner = Notice & { retrySave?: boolean };

export type ContractTab = "fields" | "params" | "orchestration" | "releases";

export type ResultView = "table" | "json";

// Studio's "new API" form does not create transform APIs directly.
export type NewApiKind = Exclude<APIKind, "python-transform" | "starlark-transform">;
export const newApiKinds = apiKinds.filter((kind): kind is NewApiKind => kind !== "python-transform" && kind !== "starlark-transform");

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

export type DebugRunResult = Awaited<ReturnType<typeof api.debugRun>>;

export type RunAction = (fn: () => Promise<void>) => Promise<boolean>;

export type DraftUpdater = (next: APIDefinitionPayload) => void;
