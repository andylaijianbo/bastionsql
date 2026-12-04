import type {
  DelegatedUser,
  FieldExposure,
  LoopBreaker,
  LoopBreakerOptions,
  LoopCheckInput,
  MaskingFieldDefinition,
  MaskStrategy,
  OboParamDefinition,
  PayloadBudgetOptions,
  PayloadBudgetResult,
  ResolveOboContextInput,
  ResolveOboContextResult
} from "./types.ts";

export type {
  DelegatedUser,
  FieldExposure,
  LoopBreaker,
  LoopBreakerOptions,
  LoopCheckInput,
  MaskingFieldDefinition,
  MaskStrategy,
  OboParamDefinition,
  PayloadBudgetOptions,
  PayloadBudgetResult,
  ResolveOboContextInput,
  ResolveOboContextResult
};

const { applyFieldMasking } = require("./field-masking.ts") as {
  applyFieldMasking: <TRow extends Record<string, unknown>>(
    rows: TRow[],
    fields?: MaskingFieldDefinition[]
  ) => TRow[];
};
const { enforcePayloadBudget, encodeCursor, decodeCursor } = require("./payload-budget.ts") as {
  enforcePayloadBudget: <TRow = Record<string, unknown>>(
    rows: TRow[],
    options?: PayloadBudgetOptions
  ) => PayloadBudgetResult<TRow>;
  encodeCursor: (offset: number) => string;
  decodeCursor: (cursor: string | null | undefined) => number;
};
const { createLoopBreaker } = require("./loop-breaker.ts") as {
  createLoopBreaker: (options?: LoopBreakerOptions) => LoopBreaker;
};
const { resolveOboContext } = require("./obo.ts") as {
  resolveOboContext: (input: ResolveOboContextInput) => ResolveOboContextResult;
};

module.exports = {
  applyFieldMasking,
  enforcePayloadBudget,
  encodeCursor,
  decodeCursor,
  createLoopBreaker,
  resolveOboContext
};
