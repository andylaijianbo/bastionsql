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
  const maxKeys =
    typeof (options as { maxKeys?: unknown }).maxKeys === "number" &&
    Number.isFinite((options as { maxKeys?: number }).maxKeys) &&
    (options as { maxKeys: number }).maxKeys > 0
      ? Math.floor((options as { maxKeys: number }).maxKeys)
      : 10000;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();

  const history = new Map<string, number[]>();
  let checkOps = 0;

  function pruneExpired(now: number): void {
    for (const [k, timestamps] of history.entries()) {
      const fresh = timestamps.filter((ts) => now - ts < windowMs);
      if (fresh.length === 0) {
        history.delete(k);
      } else {
        history.set(k, fresh);
      }
    }
  }

  function evictOverflow(now: number): void {
    if (history.size < maxKeys) return;
    pruneExpired(now);
    while (history.size >= maxKeys) {
      const oldestKey = history.keys().next().value;
      if (oldestKey === undefined) break;
      history.delete(oldestKey);
    }
  }

  return {
    check({ consumerId, agentSessionId, apiId, paramHash }: LoopCheckInput): void {
      if (typeof agentSessionId !== "string" || agentSessionId.trim() === "") {
        return;
      }

      const now = nowFn();
      checkOps += 1;
      if (history.size > 1000 && checkOps % 256 === 0) {
        pruneExpired(now);
      }

      const key = `${consumerId}\u0000${agentSessionId}\u0000${apiId}\u0000${paramHash}`;
      const existing = history.get(key);
      const recent = existing ? existing.filter((ts) => now - ts < windowMs) : [];

      if (recent.length >= maxIdenticalCalls) {
        history.delete(key);
        history.set(key, recent);
        throw new KernelError(
          CODES.SQLAPI_LOOP_DETECTED,
          `Agent session '${agentSessionId}' exceeded ${maxIdenticalCalls} identical calls to '${apiId}' within ${windowMs}ms`,
          { retry: false, windowMs, maxIdenticalCalls }
        );
      }

      if (!existing) evictOverflow(now);
      recent.push(now);
      history.delete(key);
      history.set(key, recent);
    },

    reset(): void {
      history.clear();
    }
  };
}

module.exports = { createLoopBreaker };
