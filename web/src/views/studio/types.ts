import type { APIDefinitionPayload } from "../../api/client";

export type StudioEnv = "prod" | "dev" | "test";

export type StudioBanner = { kind: "ok" | "err"; text: string };

export type ContractTab = "fields" | "params" | "orchestration" | "releases";

export type ResultView = "table" | "json";

export type NewApiKind = "sql-read" | "sql-write" | "http-upstream";

export interface NewApiFormState {
  apiId: string;
  apiName: string;
  kind: NewApiKind;
  method: string;
  path: string;
  datasourceId: string;
  upstreamUrl: string;
  upstreamMethod: string;
}

export type DebugRunResult = {
  data: Record<string, unknown>[];
  meta: Record<string, unknown>;
};

export type RunAction = (fn: () => Promise<void>) => Promise<boolean>;

export type DraftUpdater = (next: APIDefinitionPayload) => void;
