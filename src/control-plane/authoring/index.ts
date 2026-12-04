import type {
  AuthoringActor,
  AuthoringExecutionPort,
  AuthoringHandleMessageInput,
  AuthoringIdentityPort,
  AuthoringMcpService,
  AuthoringMcpServiceDeps,
  AuthoringMcpToolDefinition,
  AuthoringMcpToolSchema,
  AuthoringPublicationPort,
  AuthoringStorePort,
  DatasourceRegistryPort,
  DatasourceSummary,
  IntrospectDatasourceSchemaInput,
  JsonRpcErrorObject,
  JsonRpcRequest,
  JsonRpcResponse,
  SchemaColumnInfo,
  SchemaIntrospectionResult,
  SchemaTableInfo,
  ValidateDefinitionResult
} from "./types.ts";

export type {
  AuthoringActor,
  AuthoringExecutionPort,
  AuthoringHandleMessageInput,
  AuthoringIdentityPort,
  AuthoringMcpService,
  AuthoringMcpServiceDeps,
  AuthoringMcpToolDefinition,
  AuthoringMcpToolSchema,
  AuthoringPublicationPort,
  AuthoringStorePort,
  DatasourceRegistryPort,
  DatasourceSummary,
  IntrospectDatasourceSchemaInput,
  JsonRpcErrorObject,
  JsonRpcRequest,
  JsonRpcResponse,
  SchemaColumnInfo,
  SchemaIntrospectionResult,
  SchemaTableInfo,
  ValidateDefinitionResult
};

const schemaIntrospection = require("./schema-introspection.ts") as {
  INTROSPECTION_MAX_ROWS: number;
  INTROSPECTION_TIMEOUT_MS: number;
  buildInformationSchemaQuery: (
    dialect: string,
    schema: string | null,
    table: string | null
  ) => { sql: string; params: Record<string, unknown> };
  groupSchemaRows: (rows: Array<Record<string, unknown>>) => SchemaTableInfo[];
  introspectDatasourceSchema: (input: IntrospectDatasourceSchemaInput) => Promise<SchemaIntrospectionResult>;
};

const authoringMcp = require("./authoring-mcp.ts") as {
  AUTHORING_TOOLS: ReadonlyArray<AuthoringMcpToolDefinition>;
  AUTHORING_TOOL_NAMES: ReadonlyArray<string>;
  LATEST_PROTOCOL_VERSION: string;
  MODERN_PROTOCOL_VERSIONS: ReadonlySet<string>;
  SERVER_INFO: { readonly name: string; readonly version: string };
  SESSION_BASED_VERSIONS: ReadonlySet<string>;
  SUPPORTED_PROTOCOL_VERSIONS: ReadonlyArray<string>;
  buildAuthoringDiscoverResult: () => Record<string, unknown>;
  createAuthoringMcpService: (deps: AuthoringMcpServiceDeps) => AuthoringMcpService;
  negotiateProtocolVersion: (requested: string | null | undefined) => {
    protocolVersion: string;
    supported: boolean;
  };
  usesModernTransport: (protocolVersion: string | null | undefined) => boolean;
  usesSessionTransport: (protocolVersion: string | null | undefined) => boolean;
};

module.exports = {
  ...schemaIntrospection,
  ...authoringMcp
};
