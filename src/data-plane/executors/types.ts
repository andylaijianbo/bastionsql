export type CapabilityKind = "sql-read" | "sql-write" | "http-upstream" | "python-transform";

export type EnvironmentName = "dev" | "test" | "prod";

export type ExecutionMode = "consume" | "debug" | "dry-run";

export interface ExecutionContext {
  kind?: CapabilityKind;
  mode: ExecutionMode;
  apiId: string;
  environment: EnvironmentName;
  dataSourceId?: string;
  sql?: string;
  dialect?: string;
  params: Record<string, unknown>;
  timeoutMs: number;
  maxRows: number;
  requestId?: string | null;
  traceId?: string | null;
  definition?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface ExecutionOutcome {
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  driverSql?: string;
  boundedLimit?: number;
  metadata?: Record<string, unknown>;
}

export interface CapabilityExecutor {
  readonly kind: CapabilityKind;
  execute(context: ExecutionContext): Promise<ExecutionOutcome>;
}

export interface ExecutorRegistry {
  register(executor: CapabilityExecutor): void;
  get(kind?: CapabilityKind): CapabilityExecutor | undefined;
  has(kind: CapabilityKind): boolean;
  listKinds(): CapabilityKind[];
  execute(context: ExecutionContext): Promise<ExecutionOutcome>;
}

export interface DataSourceRecord {
  id: string;
  name?: string;
  dialect?: string;
  environment?: string;
  status?: string;
}

export interface DataSourceQueryRequest {
  sql: string;
  params: Record<string, unknown>;
  timeoutMs: number;
  maxRows: number;
  idempotencyKey?: string;
  approvalTicketId?: string;
}

export interface DataSourceExecutorPort {
  get?(dsId: string): Promise<DataSourceRecord | null | undefined>;
  executeQuery(dsId: string, query: DataSourceQueryRequest): Promise<ExecutionOutcome>;
  executeWrite?(dsId: string, query: DataSourceQueryRequest): Promise<ExecutionOutcome>;
  estimateWriteRows?(dsId: string, query: Pick<DataSourceQueryRequest, "sql" | "params">): Promise<number>;
}

export interface HttpUpstreamExecutorOptions {
  allowedHosts?: string[];
  allowPrivateNetworks?: boolean;
  fetchImpl?: typeof fetch;
}

export interface VerifyApprovalTicketInput {
  ticketId: string;
  apiId: string;
  environment: string;
  estimatedRows: number;
  idempotencyKey: string;
}

export interface SqlWriteExecutorOptions {
  datasources: DataSourceExecutorPort;
  defaultBatchThreshold?: number;
  verifyApprovalTicket?: ((input: VerifyApprovalTicketInput) => Promise<void>) | null;
}

export interface PythonTransformExecutorOptions {
  datasources?: DataSourceExecutorPort;
  pythonBin?: string;
  allowedPackages?: string[];
  maxOutputBytes?: number;
}
