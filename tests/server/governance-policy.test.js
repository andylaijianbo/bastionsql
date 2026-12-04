"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const gov = require("../../src/server/governance");

const FIXTURES = path.join(__dirname, "..", "fixtures", "governance");
const fixture = (name) => path.join(FIXTURES, name);

function isValidationError(err) {
  return err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED;
}

test("policy: built-in default preserves the current R1..R6 safety semantics", () => {
  const policy = gov.loadPolicy(null);
  assert.ok(Object.isFrozen(policy));
  assert.ok(Object.isFrozen(policy.rules));

  const byId = new Map(policy.rules.map((r) => [r.id, r]));
  assert.equal(byId.get("R1").outcome, "Block");
  assert.equal(byId.get("R1").requiredRole, null);
  assert.equal(byId.get("R1").requiredCount, 0);
  assert.equal(byId.get("R2").requiredRole, ROLES.REVIEWER);
  assert.equal(byId.get("R3").requiredRole, ROLES.API_ADMIN);
  assert.equal(byId.get("R4").requiredRole, ROLES.PLATFORM_ADMIN);
  assert.equal(byId.get("R5").requiredRole, ROLES.PLATFORM_ADMIN);
  assert.equal(byId.get("R6").outcome, "Warning");
  for (const id of ["R2", "R3", "R4", "R5"]) {
    assert.equal(byId.get(id).requiredCount, 1, `${id} keeps the current single-approver default`);
  }

  assert.match(policy.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(gov.computePolicyHash(policy), policy.hash);
  assert.equal(gov.loadPolicy(null).hash, policy.hash);
});

test("policy: explicit example file is loaded with roles, counts, and environment scoping", () => {
  const policy = gov.loadPolicyFile(fixture("policy-example.yaml"));
  assert.equal(policy.version, "2");
  assert.equal(policy.source, "file");

  const byId = new Map(policy.rules.map((r) => [r.id, r]));
  assert.equal(byId.get("R4").requiredRole, ROLES.PLATFORM_ADMIN);
  assert.equal(byId.get("R4").requiredCount, 2);
  assert.equal(byId.get("R3").requiredCount, 1);

  const extra = byId.get("ENT-PROD-DATASOURCE-REVIEW");
  assert.ok(extra, "example extra rule present");
  assert.equal(extra.appliesTo, "R4");
  assert.deepEqual(extra.environments, ["prod"]);

  assert.notEqual(policy.hash, gov.loadPolicy(null).hash);
});

test("policy: canonical hash is stable across key order, rule order, and environment order", () => {
  const a = gov.parsePolicy(
    [
      'version: "9"',
      "rules:",
      "  - id: R2",
      "    requiredRole: reviewer",
      "    requiredCount: 1",
      "  - id: ENT-X",
      "    appliesTo: R5",
      "    requiredRole: platform-admin",
      "    requiredCount: 1",
      "    environment: [prod, dev]",
      ""
    ].join("\n")
  );
  const b = gov.parsePolicy(
    [
      "rules:",
      "  - id: ENT-X",
      "    environment:",
      "      - dev",
      "      - prod",
      "    requiredCount: 1",
      "    requiredRole: platform-admin",
      "    appliesTo: R5",
      "  - requiredCount: 1",
      "    requiredRole: reviewer",
      "    id: R2",
      "version: '9'",
      ""
    ].join("\n")
  );
  assert.equal(a.hash, b.hash);
  assert.equal(gov.computePolicyHash(a), a.hash);
});

test("policy: normalizePolicy does not mutate the caller's input", () => {
  const raw = {
    version: "1",
    rules: [
      { id: "R2", requiredRole: ROLES.REVIEWER, requiredCount: 1 },
      { id: "ENT-X", appliesTo: "R5", requiredRole: ROLES.PLATFORM_ADMIN, requiredCount: 1, environment: ["prod"] }
    ]
  };
  const snapshot = JSON.stringify(raw);
  const normalized = gov.normalizePolicy(raw);
  assert.equal(JSON.stringify(raw), snapshot);
  assert.ok(Object.isFrozen(normalized));
  assert.ok(Object.isFrozen(normalized.rules[0]));
});

test("policy: unknown top-level key is rejected", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-unknown-key.yaml")), (err) => {
    assert.ok(isValidationError(err), `unexpected error: ${err && err.message}`);
    assert.match(err.message, /unknown/i);
    return true;
  });
});

test("policy: unknown rule key is rejected", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-unknown-rule-key.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /unknown/i);
    return true;
  });
});

test("policy: invalid role is rejected", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-invalid-role.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /role/i);
    return true;
  });
});

test("policy: duplicate rule id is rejected", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-duplicate-id.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /duplicate/i);
    return true;
  });
});

test("policy: unknown environment is rejected", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-invalid-env.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /environment/i);
    return true;
  });
});

test("policy: the file cannot weaken the built-in write block", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-downgrade-write.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /R1|block|write/i);
    return true;
  });
});

test("policy: the file cannot re-enable Denied field exposure", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-downgrade-denied.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /denied|unknown/i);
    return true;
  });
});

test("policy: YAML aliases are rejected", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-alias.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /alias/i);
    return true;
  });
});

test("policy: recursive YAML aliases are rejected without stack overflow", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-recursive-alias.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /alias/i);
    return true;
  });
});

test("policy: multi-document YAML is rejected", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("policy-multi-doc.yaml")), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /document/i);
    return true;
  });
});

test("policy: oversized files are rejected before parsing", () => {
  const bigPath = path.join(os.tmpdir(), `gov-big-${process.pid}-${Date.now()}.yaml`);
  fs.writeFileSync(bigPath, `version: "1"\n# ${"x".repeat(gov.POLICY_MAX_BYTES)}\n`);
  try {
    assert.throws(() => gov.loadPolicyFile(bigPath), (err) => {
      assert.ok(isValidationError(err));
      assert.match(err.message, /large|size|bytes/i);
      return true;
    });
  } finally {
    fs.rmSync(bigPath, { force: true });
  }
});

test("policy: path errors are explicit", () => {
  assert.throws(() => gov.loadPolicyFile(fixture("does-not-exist.yaml")), (err) => {
    assert.ok(err instanceof KernelError);
    return true;
  });
  assert.throws(() => gov.loadPolicyFile(FIXTURES), (err) => {
    assert.ok(isValidationError(err));
    assert.match(err.message, /file/i);
    return true;
  });
});

test("policy: non-object documents are rejected", () => {
  assert.throws(() => gov.parsePolicy("- 1\n- 2\n"), (err) => {
    assert.ok(isValidationError(err));
    return true;
  });
  assert.throws(() => gov.parsePolicy(""), (err) => {
    assert.ok(isValidationError(err));
    return true;
  });
});

test("policy: rule count and required count stay within bounds", () => {
  assert.throws(
    () =>
      gov.normalizePolicy({
        version: "1",
        rules: [{ id: "R3", requiredRole: ROLES.API_ADMIN, requiredCount: gov.MAX_REQUIRED_COUNT + 1 }]
      }),
    isValidationError
  );
  assert.throws(
    () =>
      gov.normalizePolicy({
        version: "1",
        rules: [{ id: "R2", requiredRole: ROLES.REVIEWER, requiredCount: 0 }]
      }),
    isValidationError
  );
});

test("policy: built-in approver roles cannot be weakened but counts can be raised", () => {
  assert.throws(
    () =>
      gov.normalizePolicy({
        version: "1",
        rules: [{ id: "R4", requiredRole: ROLES.DEVELOPER_OWNER, requiredCount: 1 }]
      }),
    (err) => {
      assert.ok(isValidationError(err));
      assert.match(err.message, /role/i);
      return true;
    }
  );
  assert.throws(
    () =>
      gov.normalizePolicy({
        version: "1",
        rules: [{ id: "R2", requiredRole: ROLES.PLATFORM_ADMIN, requiredCount: 1 }]
      }),
    isValidationError
  );

  const raised = gov.normalizePolicy({
    version: "1",
    rules: [{ id: "R4", requiredRole: ROLES.PLATFORM_ADMIN, requiredCount: 3 }]
  });
  assert.equal(raised.rules.find((rule) => rule.id === "R4").requiredCount, 3);
});
