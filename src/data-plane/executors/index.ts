import type {
  CapabilityExecutor,
  CapabilityKind,
  DataSourceExecutorPort,
  DataSourceQueryRequest,
  DataSourceRecord,
  EnvironmentName,
  ExecutionContext,
  ExecutionMode,
  ExecutionOutcome,
  ExecutorRegistry,
  HttpUpstreamExecutorOptions,
  PythonTransformExecutorOptions,
  SqlWriteExecutorOptions,
  VerifyApprovalTicketInput
} from "./types.ts";

export type {
  CapabilityExecutor,
  CapabilityKind,
  DataSourceExecutorPort,
  DataSourceQueryRequest,
  DataSourceRecord,
  EnvironmentName,
  ExecutionContext,
  ExecutionMode,
  ExecutionOutcome,
  ExecutorRegistry,
  HttpUpstreamExecutorOptions,
  PythonTransformExecutorOptions,
  SqlWriteExecutorOptions,
  VerifyApprovalTicketInput
};

const { createSqlReadExecutor } = require("./sql-read.ts") as {
  createSqlReadExecutor: (deps: { datasources: DataSourceExecutorPort }) => CapabilityExecutor;
};
const { createHttpUpstreamExecutor } = require("./http-upstream.ts") as {
  createHttpUpstreamExecutor: (options?: HttpUpstreamExecutorOptions) => CapabilityExecutor;
};
const { createSqlWriteExecutor } = require("./sql-write.ts") as {
  createSqlWriteExecutor: (options: SqlWriteExecutorOptions) => CapabilityExecutor;
};
const { createPythonTransformExecutor, resolvePython3Binary } = require("./python-transform.ts") as {
  createPythonTransformExecutor: (options?: PythonTransformExecutorOptions) => CapabilityExecutor;
  resolvePython3Binary: (override?: string) => { command: string; prefixArgs: string[] };
};
const { createExecutorRegistry, DEFAULT_CAPABILITY_KIND } = require("./registry.ts") as {
  createExecutorRegistry: (
    executors?:
      | CapabilityExecutor[]
      | Record<string, CapabilityExecutor>
      | Map<CapabilityKind, CapabilityExecutor>
  ) => ExecutorRegistry;
  DEFAULT_CAPABILITY_KIND: CapabilityKind;
};

module.exports = {
  createSqlReadExecutor,
  createHttpUpstreamExecutor,
  createSqlWriteExecutor,
  createPythonTransformExecutor,
  resolvePython3Binary,
  createExecutorRegistry,
  DEFAULT_CAPABILITY_KIND
};
