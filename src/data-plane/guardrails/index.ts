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
  ResolveOboContextResult,
  KeysetOrderByColumn,
  KeysetPaginationConfig,
  KeysetCursorPayload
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
  ResolveOboContextResult,
  KeysetOrderByColumn,
  KeysetPaginationConfig,
  KeysetCursorPayload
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
const {
  normalizeKeysetConfig,
  encodeKeysetCursor,
  decodeKeysetCursor,
  buildKeysetQuery
} = require("./keyset-pagination.ts") as {
  normalizeKeysetConfig: (rawPagination: unknown, effectiveMaxRows: number) => KeysetPaginationConfig | null;
  encodeKeysetCursor: (
    input: {
      apiId: string;
      environment: string;
      releaseNo: number;
      definitionHash?: string | null;
      orderBy: KeysetOrderByColumn[];
      values: unknown[];
    },
    hmacKey: string
  ) => string;
  decodeKeysetCursor: (
    cursor: string,
    expected: {
      apiId: string;
      environment: string;
      releaseNo: number;
      definitionHash?: string | null;
      orderBy: KeysetOrderByColumn[];
    },
    hmacKey: string
  ) => { values: Array<string | number | boolean> };
  buildKeysetQuery: (
    baseSql: string,
    pagination: KeysetPaginationConfig,
    cursorValues: Array<string | number | boolean> | null,
    cleanParams: Record<string, unknown>,
    pageSize: number
  ) => string;
};

module.exports = {
  applyFieldMasking,
  enforcePayloadBudget,
  encodeCursor,
  decodeCursor,
  createLoopBreaker,
  resolveOboContext,
  normalizeKeysetConfig,
  encodeKeysetCursor,
  decodeKeysetCursor,
  buildKeysetQuery
};
