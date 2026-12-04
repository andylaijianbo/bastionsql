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
  SqlWriteExecutorOptions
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
  SqlWriteExecutorOptions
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
  createExecutorRegistry,
  DEFAULT_CAPABILITY_KIND
};
