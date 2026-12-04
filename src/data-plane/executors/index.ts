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
  ExecutorRegistry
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
  ExecutorRegistry
};

const { createSqlReadExecutor } = require("./sql-read.ts") as {
  createSqlReadExecutor: (deps: { datasources: DataSourceExecutorPort }) => CapabilityExecutor;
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
  createExecutorRegistry,
  DEFAULT_CAPABILITY_KIND
};
