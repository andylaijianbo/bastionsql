export type CapabilityKind = "sql-read" | "sql-write" | "http-upstream" | "python-transform";

export type SideEffectLevel = "read" | "dry-run-write" | "write";

export type FieldExposurePolicy = "allow" | "mask" | "deny";

export type EnvironmentName = "dev" | "test" | "prod";

export type ParamSource = "path" | "query" | "body";

export interface CapabilityParamSpec {
  name: string;
  type: string;
  required: boolean;
  source: ParamSource;
  description: string;
  enum?: Array<string | number | boolean>;
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
}

export interface CapabilityFieldSpec {
  name: string;
  type: string;
  exposure: FieldExposurePolicy;
  sensitive?: boolean;
  description?: string;
}

export interface AgentRemediation {
  code?: string;
  action: string;
  message?: string;
  retryable?: boolean;
  docsUrl?: string;
}

export interface CapabilityLimits {
  timeoutMs: number;
  maxRows: number;
}

export interface CapabilityRouteSpec {
  method: string;
  path: string;
}

export interface SqlReadBackendMetadata {
  kind: "sql-read";
  dataSource: string;
  operation: string;
  sql: string;
  schema?: string;
}

export interface GenericBackendMetadata {
  kind: CapabilityKind;
  [key: string]: unknown;
}

export type CapabilityBackendMetadata = SqlReadBackendMetadata | GenericBackendMetadata;

export interface CapabilityIR {
  apiId: string;
  toolName: string;
  name: string;
  description: string;
  kind: CapabilityKind;
  sideEffect: SideEffectLevel;
  environment: EnvironmentName;
  releaseNo: number | null;
  definitionHash: string | null;
  route: CapabilityRouteSpec;
  params: CapabilityParamSpec[];
  fields: CapabilityFieldSpec[];
  freshness: string | null;
  limits: CapabilityLimits;
  backend: CapabilityBackendMetadata;
  remediation?: AgentRemediation[];
}

export interface JsonSchemaProperty {
  type: string | string[];
  description?: string;
  format?: string;
  enum?: Array<string | number | boolean>;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  pattern?: string;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required: string[];
  };
  outputSchema: {
    type: "object";
    properties: {
      data: {
        type: "array";
        items: {
          type: "object";
          properties: Record<string, JsonSchemaProperty>;
        };
      };
      meta: {
        type: "object";
        properties: Record<string, JsonSchemaProperty>;
        required: string[];
      };
    };
    required: string[];
  };
}

export interface EffectiveFieldsProjection {
  permitted: CapabilityFieldSpec[];
  permittedNames: string[];
  omittedNames: string[];
}

export interface ReleaseApiInput {
  name?: string;
  description?: string;
  kind?: string;
  sideEffect?: string;
  dryRun?: boolean;
  operation?: string;
  method?: string;
  path?: string;
  dataSource?: string;
  source?: string;
  schema?: string;
  freshness?: string | null;
  environment?: string;
  limits?: {
    timeoutMs?: number | string;
    maxRows?: number | string;
  };
  remediation?: AgentRemediation[];
}

export interface ReleaseParamInput {
  name: string;
  type?: string;
  required?: boolean;
  source?: string;
  description?: string;
  enum?: Array<string | number | boolean>;
  min?: number | string;
  max?: number | string;
  maxLength?: number | string;
  pattern?: string;
}

export interface ReleaseFieldInput {
  name: string;
  type?: string;
  permission?: string;
  exposure?: string;
  sensitive?: boolean;
  description?: string;
}

export interface ReleaseDefinitionInput {
  api?: ReleaseApiInput;
  sql?: string;
  params?: ReleaseParamInput[];
  fields?: ReleaseFieldInput[];
  remediation?: AgentRemediation[];
}

export interface ReleaseRecordInput {
  apiId?: string;
  releaseNo?: number | null;
  environment?: string;
  definitionHash?: string | null;
  definition?: ReleaseDefinitionInput;
}

export type ReleaseInput = ReleaseRecordInput | ReleaseDefinitionInput;

export interface CompileCapabilityOptions {
  environment?: EnvironmentName;
  limits?: {
    defaultTimeoutMs?: number;
    maxTimeoutMs?: number;
    defaultMaxRows?: number;
    maxMaxRows?: number;
  };
  remediation?: AgentRemediation[];
}
