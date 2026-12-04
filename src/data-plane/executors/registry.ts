import type {
  CapabilityExecutor,
  CapabilityKind,
  ExecutionContext,
  ExecutionOutcome,
  ExecutorRegistry
} from "./types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};

const DEFAULT_CAPABILITY_KIND: CapabilityKind = "sql-read";

/**
 * Create an ExecutorRegistry that dispatches execution contexts by capability kind.
 */
function createExecutorRegistry(
  executors?:
    | CapabilityExecutor[]
    | Record<string, CapabilityExecutor>
    | Map<CapabilityKind, CapabilityExecutor>
): ExecutorRegistry {
  const registry = new Map<CapabilityKind, CapabilityExecutor>();

  function register(executor: CapabilityExecutor): void {
    if (!executor || typeof executor.kind !== "string" || typeof executor.execute !== "function") {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        "Capability executor must define 'kind' and an 'execute' method"
      );
    }
    registry.set(executor.kind, executor);
  }

  if (Array.isArray(executors)) {
    for (const executor of executors) {
      register(executor);
    }
  } else if (executors instanceof Map) {
    for (const executor of executors.values()) {
      register(executor);
    }
  } else if (executors && typeof executors === "object") {
    for (const executor of Object.values(executors)) {
      register(executor);
    }
  }

  return {
    register,

    get(kind: CapabilityKind = DEFAULT_CAPABILITY_KIND): CapabilityExecutor | undefined {
      return registry.get(kind);
    },

    has(kind: CapabilityKind): boolean {
      return registry.has(kind);
    },

    listKinds(): CapabilityKind[] {
      return Array.from(registry.keys());
    },

    async execute(context: ExecutionContext): Promise<ExecutionOutcome> {
      const kind: CapabilityKind = context?.kind ?? DEFAULT_CAPABILITY_KIND;
      const executor = registry.get(kind);
      if (!executor) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `No executor registered for capability kind '${kind}'`,
          { kind, retry: false }
        );
      }
      return executor.execute({ ...context, kind });
    }
  };
}

module.exports = { createExecutorRegistry, DEFAULT_CAPABILITY_KIND };
