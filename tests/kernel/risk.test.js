const { test } = require("node:test");
const assert = require("node:assert/strict");
const { evaluateRisk, RULES } = require("../../src/kernel/risk");

test("R1: Write statement triggers Block outcome", () => {
  const candidate = {
    analysis: { isReadOnly: false },
    api: { limits: { timeoutMs: 3000, maxRows: 1000 } }
  };
  const res = evaluateRisk(candidate, null);

  assert.equal(res.outcome, "Block");
  assert.ok(res.matchedRules.some((r) => r.id === "R1"));
});

test("R2: Sensitive exposure triggers Approval with reviewer role", () => {
  const activeRelease = {
    fields: [{ name: "email", permission: "Allowed", sensitive: false }]
  };
  const candidate = {
    analysis: { isReadOnly: true },
    fields: [{ name: "email", permission: "Allowed", sensitive: true }]
  };
  const res = evaluateRisk(candidate, activeRelease);

  assert.equal(res.outcome, "Approval");
  assert.ok(res.approverRoles.includes("reviewer"));
  assert.ok(res.matchedRules.some((r) => r.id === "R2"));
});

test("R3: Breaking contract with active bindings triggers Approval with API Administrator", () => {
  const activeRelease = {
    api: { method: "GET", path: "/users" },
    fields: [{ name: "id", type: "STRING" }],
    params: []
  };
  const candidate = {
    analysis: { isReadOnly: true },
    api: { method: "POST", path: "/users" }, // Breaking: method changed
    fields: [{ name: "id", type: "STRING" }],
    params: []
  };
  const bindings = [{ id: "bind-1", consumerId: "app-1" }];

  const res = evaluateRisk(candidate, activeRelease, { bindings });
  assert.equal(res.outcome, "Approval");
  assert.ok(res.approverRoles.includes("api-admin"));
  assert.ok(res.matchedRules.some((r) => r.id === "R3"));
});

test("R4: Data source change triggers Approval with platform admin", () => {
  const activeRelease = {
    api: { dataSource: "pg-payments" }
  };
  const candidate = {
    analysis: { isReadOnly: true },
    api: { dataSource: "pg-analytics" }
  };

  const res = evaluateRisk(candidate, activeRelease);
  assert.equal(res.outcome, "Approval");
  assert.ok(res.approverRoles.includes("platform-admin"));
  assert.ok(res.matchedRules.some((r) => r.id === "R4"));
});

test("R5: Elevated limits trigger Approval with platform admin", () => {
  const candidate = {
    analysis: { isReadOnly: true },
    api: { limits: { timeoutMs: 15000, maxRows: 1000 } }
  };

  const res = evaluateRisk(candidate, null);
  assert.equal(res.outcome, "Approval");
  assert.ok(res.approverRoles.includes("platform-admin"));
  assert.ok(res.matchedRules.some((r) => r.id === "R5"));
});

test("P1-2: Every risk rule requiredRoles must be in VALID_ROLES", () => {
  const { VALID_ROLES } = require("../../src/kernel/roles");
  for (const rule of Object.values(RULES)) {
    const roles = rule.requiredRoles || (rule.approverRole ? [rule.approverRole] : []);
    for (const role of roles) {
      assert.ok(VALID_ROLES.includes(role), `Rule ${rule.id} role ${role} must be in VALID_ROLES`);
    }
  }
});

test("R6: Query referencing new tables triggers Warning", () => {
  const activeRelease = {
    analysis: { tables: ["public.accounts"] }
  };
  const candidate = {
    analysis: { isReadOnly: true, tables: ["public.accounts", "public.transactions"] },
    api: { limits: { timeoutMs: 3000, maxRows: 1000 } }
  };

  const res = evaluateRisk(candidate, activeRelease);
  assert.equal(res.outcome, "Warning");
  assert.ok(res.matchedRules.some((r) => r.id === "R6"));
});

test("Baseline approval-free candidate passes", () => {
  const activeRelease = {
    analysis: { tables: ["accounts"] },
    api: { dataSource: "pg-main", method: "GET", path: "/accounts" },
    fields: [{ name: "id", type: "STRING", permission: "Allowed", sensitive: false }],
    params: []
  };
  const candidate = {
    analysis: { isReadOnly: true, tables: ["accounts"] },
    api: { dataSource: "pg-main", method: "GET", path: "/accounts", limits: { timeoutMs: 3000, maxRows: 1000 } },
    fields: [{ name: "id", type: "STRING", permission: "Allowed", sensitive: false }],
    params: []
  };

  const res = evaluateRisk(candidate, activeRelease);
  assert.equal(res.outcome, "Passed");
  assert.equal(res.matchedRules.length, 0);
  assert.equal(res.approverRoles.length, 0);
});
