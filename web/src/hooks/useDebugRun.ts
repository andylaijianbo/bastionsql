import { useLayoutEffect, useMemo, useState } from "react";
import { api, type APIDefinitionPayload } from "../api/client";
import type { DebugRunResult, ResultView, RunAction, StudioEnv } from "../views/studio/types";

export interface UseDebugRunArgs {
  activeId: string;
  env: StudioEnv;
  draftDef: APIDefinitionPayload | null;
  draftLoadSeq: number;
  runAction: RunAction;
}

/**
 * Owns API Studio's debug state: parameter input, JSON validity, execution
 * results, and the result view toggle.
 */
export function useDebugRun({ activeId, env, draftDef, draftLoadSeq, runAction }: UseDebugRunArgs) {
  const [paramsInput, setParamsInput] = useState("{}");
  const [debugResult, setDebugResult] = useState<DebugRunResult | null>(null);
  const [resultView, setResultView] = useState<ResultView>("table");

  // Clear previous results as soon as a freshly loaded draft is committed,
  // matching the original synchronous reset alongside the draft assignment.
  useLayoutEffect(() => {
    setDebugResult(null);
  }, [draftLoadSeq]);

  const jsonParamsState = useMemo(() => {
    try {
      const parsed = JSON.parse(paramsInput || "{}");
      return { valid: true, value: parsed as Record<string, unknown> };
    } catch {
      return { valid: false, value: null };
    }
  }, [paramsInput]);

  const handleDebugRun = () => {
    if (!draftDef || !activeId || draftDef.api.kind === "sql-write" || !jsonParamsState.valid) return;
    void runAction(async () => {
      const res = await api.debugRun(activeId, {
        environment: env,
        params: jsonParamsState.value || {},
        definition: draftDef,
      });
      setDebugResult(res);
    });
  };

  return {
    paramsInput,
    setParamsInput,
    debugResult,
    resultView,
    setResultView,
    jsonParamsState,
    handleDebugRun,
  };
}
