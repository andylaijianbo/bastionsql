import { describe, expect, it } from "vitest";
import { queryKeys } from "../api/queryKeys";

function isPrefix(prefix: readonly unknown[], target: readonly unknown[]): boolean {
  return prefix.length <= target.length && prefix.every((item, idx) => item === target[idx]);
}

describe("queryKeys prefix isolation", () => {
  it("prevents list/parent keys from accidentally matching unrelated or immutable keys", () => {
    expect(isPrefix(queryKeys.apis, queryKeys.publishedAPIs("prod"))).toBe(false);
    expect(isPrefix(queryKeys.apis, queryKeys.catalogVersions("orders", "prod"))).toBe(false);
    expect(isPrefix(queryKeys.apis, queryKeys.catalogVersion("orders", "prod", "1"))).toBe(false);
    expect(isPrefix(queryKeys.apis, queryKeys.fieldScope("orders", "prod", 1, ["id"]))).toBe(false);

    expect(isPrefix(queryKeys.invocations, queryKeys.traceInvocations("tr_1"))).toBe(false);
    expect(isPrefix(queryKeys.audit, queryKeys.auditReconciliation)).toBe(false);
    expect(isPrefix(queryKeys.candidates, queryKeys.candidateImpact("cand_1"))).toBe(false);
  });

  it("keeps scoped invalidation prefixes matching their intended children", () => {
    expect(isPrefix(queryKeys.publishedAPIsAll, queryKeys.publishedAPIs("prod"))).toBe(true);
    expect(isPrefix(queryKeys.catalogVersionsAll, queryKeys.catalogVersions("orders", "prod"))).toBe(true);
    expect(isPrefix(queryKeys.catalogVersionsAll, queryKeys.catalogVersion("orders", "prod", "1"))).toBe(false);
    expect(isPrefix(queryKeys.apiDetailByAPI("orders"), queryKeys.apiDetail("orders", "prod"))).toBe(true);
    expect(isPrefix(queryKeys.apiDetailByAPI("orders"), queryKeys.apiDetail("other", "prod"))).toBe(false);
  });
});
