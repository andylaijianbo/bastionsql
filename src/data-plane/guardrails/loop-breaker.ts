import type { LoopBreaker, LoopBreakerOptions, LoopCheckInput } from "./types.ts";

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

/**
 * Create a sliding-window loop breaker keyed by
 * `(consumerId, agentSessionId, apiId, paramHash)`.
 * Enforcement is active only when a non-empty `agentSessionId` is provided.
 */
function createLoopBreaker(options: LoopBreakerOptions = {}): LoopBreaker {
  const maxIdenticalCalls =
    typeof options.maxIdenticalCalls === "number" && Number.isFinite(options.maxIdenticalCalls) && options.maxIdenticalCalls > 0
      ? Math.floor(options.maxIdenticalCalls)
      : 8;
  const windowMs =
    typeof options.windowMs === "number" && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? Math.floor(options.windowMs)
      : 10000;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();

  const history = new Map<string, number[]>();

  function pruneExpired(now: number): void {
    if (history.size <= 1000) return;
    for (const [k, timestamps] of history.entries()) {
      const fresh = timestamps.filter((ts) => now - ts < windowMs);
      if (fresh.length === 0) {
        history.delete(k);
      } else {
        history.set(k, fresh);
      }
    }
  }

  return {
    check({ consumerId, agentSessionId, apiId, paramHash }: LoopCheckInput): void {
      if (typeof agentSessionId !== "string" || agentSessionId.trim() === "") {
        return;
      }

      const now = nowFn();
      pruneExpired(now);

      const key = `${consumerId}\u0000${agentSessionId}\u0000${apiId}\u0000${paramHash}`;
      const existing = history.get(key) || [];
      const recent = existing.filter((ts) => now - ts < windowMs);

      if (recent.length >= maxIdenticalCalls) {
        history.set(key, recent);
        throw new KernelError(
          CODES.SQLAPI_LOOP_DETECTED,
          `Agent session '${agentSessionId}' exceeded ${maxIdenticalCalls} identical calls to '${apiId}' within ${windowMs}ms`,
          { retry: false, windowMs, maxIdenticalCalls }
        );
      }

      recent.push(now);
      history.set(key, recent);
    },

    reset(): void {
      history.clear();
    }
  };
}

module.exports = { createLoopBreaker };
