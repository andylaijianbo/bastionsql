import type { EnvironmentName } from "../../data-plane/executors/index.ts";
import type { AuthorizationActor } from "../../server/authorization/index.ts";

export interface AuthoringActor extends AuthorizationActor {
  id: string;
  actorId?: string | null;
  tokenId?: string | null;
  roles: string[];
  team?: string | null;
  scope?: string | null;
  kind?: string | null;
}

export interface DatasourceSummary {
  id: string;
  name: string;
  dialect: string;
  environment: string;
  status: string;
}

export interface SchemaColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  ordinalPosition: number | null;
}

export interface SchemaTableInfo {
  schema: string;
  name: string;
  type: string | null;
  columns: SchemaColumnInfo[];
}

export interface SchemaIntrospectionResult {
  dataSourceId: string;
  dialect: string;
  environment: string;
  schema: string | null;
  table: string | null;
  tables: SchemaTableInfo[];
  truncated: boolean;
  source: "adapter" | "information_schema";
}

export interface DatasourceRegistryPort {
  get(id: string): Promise<Record<string, unknown> | null | undefined>;
  list(): Promise<Array<Record<string, unknown>>>;
  executeQuery(
    dsId: string,
    request: {
      sql: string;
      params?: Record<string, unknown>;
      timeoutMs?: number;
      maxRows?: number;
    }
  ): Promise<{
    rows?: Array<Record<string, unknown>>;
    rowCount?: number;
    truncated?: boolean;
  }>;
  introspectSchema?: (
    dsId: string,
    options?: { schema?: string | null; table?: string | null }
  ) => Promise<Partial<SchemaIntrospectionResult> & { tables?: SchemaTableInfo[] }>;
  getAdapter?: (dialect: string) =>
    | {
        introspectSchema?: (
          ds: Record<string, unknown>,
          options?: { schema?: string | null; table?: string | null }
        ) => Promise<Partial<SchemaIntrospectionResult> & { tables?: SchemaTableInfo[] }>;
      }
    | undefined;
  datasourceAdapters?: Record<
    string,
    {
      introspectSchema?: (
        ds: Record<string, unknown>,
        options?: { schema?: string | null; table?: string | null }
      ) => Promise<Partial<SchemaIntrospectionResult> & { tables?: SchemaTableInfo[] }>;
    }
  >;
  adapters?: Record<
    string,
    {
      introspectSchema?: (
        ds: Record<string, unknown>,
        options?: { schema?: string | null; table?: string | null }
      ) => Promise<Partial<SchemaIntrospectionResult> & { tables?: SchemaTableInfo[] }>;
    }
  >;
}

export interface IntrospectDatasourceSchemaInput {
  store?: unknown;
  datasources: DatasourceRegistryPort;
  dataSourceId: string;
  schema?: string | null;
  table?: string | null;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown> | null;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: JsonRpcErrorObject;
}

export interface AuthoringMcpToolSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface AuthoringMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: AuthoringMcpToolSchema;
}

export interface AuthoringIdentityPort {
  authenticateAuthor?: (
    rawToken: string,
    options?: { ip?: string | null }
  ) => Promise<AuthoringActor | null | undefined>;
  authenticateAuthorToken?: (
    rawToken: string,
    options?: { ip?: string | null }
  ) => Promise<AuthoringActor | null | undefined>;
}

export interface AuthoringStorePort {
  apis: {
    get(id: string): Promise<{ id: string; ownerTeam?: string | null; owner?: string | string[] | null } | null | undefined>;
  };
  candidates: {
    get(id: string): Promise<{ id: string; apiId: string; state?: string; environment?: string } | null | undefined>;
  };
  releases?: {
    getActive(apiId: string, environment?: string): Promise<Record<string, unknown> | null | undefined>;
  };
  bindings?: {
    list(filter?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
  };
  datasources?: {
    get(id: string): Promise<Record<string, unknown> | null | undefined>;
  };
}

export interface AuthoringPublicationPort {
  propose(input: {
    apiId: string;
    definition: Record<string, unknown>;
    proposedBy: { id: string; roles: string[]; team?: string | null };
    proposedVia?: string;
    actor?: AuthoringActor | null;
  }): Promise<Record<string, unknown>>;
  impact(input: { candidateId: string; actor: AuthoringActor }): Promise<Record<string, unknown>>;
}

export interface AuthoringExecutionPort {
  executeDebug(input: {
    actor: AuthoringActor;
    apiId: string;
    definition?: Record<string, unknown> | null;
    params?: Record<string, unknown>;
    requestedFields?: string[] | string | null;
    maxRows?: number | string | null;
    timeoutMs?: number | string | null;
    environment?: EnvironmentName;
    requestId?: string | null;
  }): Promise<Record<string, unknown>>;
}

export interface AuthoringMcpServiceDeps {
  store: AuthoringStorePort;
  identity?: AuthoringIdentityPort | null;
  publication: AuthoringPublicationPort;
  execution: AuthoringExecutionPort;
  datasources: DatasourceRegistryPort;
  config?: {
    environment?: EnvironmentName;
    limits?: Record<string, unknown>;
  };
}

export interface AuthoringHandleMessageInput {
  credentialToken?: string | null;
  actor?: AuthoringActor | null;
  message: JsonRpcRequest;
  protocolVersion?: string | null;
  ip?: string | null;
}

export interface AuthoringMcpService {
  handleMessage(input: AuthoringHandleMessageInput): Promise<JsonRpcResponse | null>;
  listTools(actor?: AuthoringActor | null): AuthoringMcpToolDefinition[];
}

export interface ValidateDefinitionResult {
  valid: boolean;
  errors: string[];
  sqlErrors: string[];
  paramErrors: string[];
  analysis: Record<string, unknown> | null;
  risk: {
    outcome: string;
    approverRoles: string[];
    matchedRules: Array<Record<string, unknown>>;
  };
}
