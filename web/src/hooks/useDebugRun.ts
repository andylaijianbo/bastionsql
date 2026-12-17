import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type APIDefinitionPayload, type ReleaseEnvironment } from "../api/client";
import type { DebugRunResult, ResultView, RunAction } from "../views/studio/types";

export interface UseDebugRunArgs {
  activeId: string;
  env: ReleaseEnvironment;
  draftDef: APIDefinitionPayload | null;
  runAction: RunAction;
}

/**
 * Owns API Studio's debug state: parameter input, JSON validity, execution
 * results, and the result view toggle.
 */
export function useDebugRun({ activeId, env, draftDef, runAction }: UseDebugRunArgs) {
  const [paramsInput, setParamsInput] = useState("{}");
  const [lastRun, setLastRun] = useState<{result: DebugRunResult; definition: APIDefinitionPayload; params: Record<string, unknown>} | null>(null);
  const [resultView, setResultView] = useState<ResultView>("table");

  const scope = `${activeId}:${env}`;
  const currentScope = useRef(scope);
  useLayoutEffect(() => {
    currentScope.current = scope;
    setLastRun(null);
    setParamsInput("{}");
  }, [scope]);

  const jsonParamsState = useMemo(() => {
    try {
      const parsed = JSON.parse(paramsInput || "{}");
      return { valid: Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)), value: parsed as Record<string, unknown> };
    } catch {
      return { valid: false, value: null };
    }
  }, [paramsInput]);

  const handleDebugRun = () => {
    if (!draftDef || !activeId || draftDef.api.kind === "sql-write" || !jsonParamsState.valid) return;
    void runAction(async () => {
      setLastRun(null);
      const params = jsonParamsState.value || {};
      const res = await api.debugRun(activeId, {
        environment: env,
        params,
        definition: draftDef,
      });
      if (currentScope.current === scope) setLastRun({ result: res, definition: draftDef, params });
    });
  };

  return {
    paramsInput,
    setParamsInput,
    debugResult: lastRun?.result,
    lastRun,
    resultView,
    setResultView,
    jsonParamsState,
    handleDebugRun,
  };
}
