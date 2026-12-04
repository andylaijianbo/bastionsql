"use strict";

// Versioned approval policy effective in the running service (review-06 §2):
// the configuration key, a startup failure on an invalid document, the
// read-only exposure in settings, and a policy that actually changes how many
// distinct approvals a candidate needs.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { createPublicationService } = require("../../src/server/publication");
const { createMemoryStore } = require("../../src/server/store");
const { normalizeServerConfig } = require("../../src/server/config");
const { ROLES } = require("../../src/kernel/roles");
const gov = require("../../src/server/governance");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-policy-"));
function writePolicy(name, text) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, text, "utf8");
  return file;
}
process.on("exit", () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

// R2 is the built-in "sensitive exposure" approval rule (approver role
// reviewer). Raising its requiredCount to 2 keeps the role and only adds a
// second approver, which is exactly what a policy file is allowed to do.
const TWO_APPROVER_POLICY = 'version: "2"\nrules:\n  - id: R2\n    requiredCount: 2\n';

function sensitiveDefinition() {
  return {
    api: {
      name: "Customer PII",
      description: "Customer PII lookup",
      operation: "SELECT",
      method: "GET",
      path: "/customers/pii",
      dataSource: "pg-payments",
      limits: { timeoutMs: 3000, maxRows: 100 }
    },
    sql: "SELECT customer_id, ssn FROM customers WHERE customer_id = :cust_id",
    params: [{ name: "cust_id", type: "UUID", required: true, description: "Customer ID" }],
    fields: [
      { name: "customer_id", type: "UUID", permission: "Allowed", description: "id" },
      { name: "ssn", type: "STRING", permission: "Allowed", sensitive: true, description: "SSN" }
    ]
  };
}

test("config: governance.approvalPolicyFile is validated and defaults to none", () => {
  const set = normalizeServerConfig({ governance: { approvalPolicyFile: "/tmp/p.yaml" } }, process.env);
  assert.equal(set.governance.approvalPolicyFile, "/tmp/p.yaml");

  const unset = normalizeServerConfig({}, process.env);
  assert.equal(unset.governance.approvalPolicyFile, null);

  assert.throws(
    () => normalizeServerConfig({ governance: { unknown: 1 } }, process.env),
    /Unknown key in configuration 'governance'/
  );
  assert.throws(
    () => normalizeServerConfig({ governance: { approvalPolicyFile: 5 } }, process.env),
    /governance\.approvalPolicyFile/
  );
  assert.throws(() => normalizeServerConfig({ governance: [] }, process.env), /Configuration 'governance' must be an object/);
});

test("loader: a policy file cannot disable or weaken a hard safety rule", () => {
  // R1 (write statement) is a Block rule; downgrading it to Warning is refused.
  const weak = writePolicy("weak.yaml", 'version: "1"\nrules:\n  - id: R1\n    outcome: Warning\n');
  assert.throws(() => gov.loadPolicyFile(weak), /cannot weaken the built-in outcome/);
});

test("publication: a policy rule with requiredCount=2 needs two distinct approvers", async () => {
  const store = createMemoryStore();
  await store.datasources.create({ id: "pg-payments", name: "Payments", dialect: "postgresql" });
  const policy = gov.loadPolicyFile(writePolicy("two.yaml", TWO_APPROVER_POLICY));
  const pub = createPublicationService(store, { policy });

  const proposed = await pub.propose({
    apiId: "customer-pii-api",
    definition: sensitiveDefinition(),
    proposedBy: { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
  });
  assert.equal(proposed.candidate.state, "AwaitingApproval");
  assert.equal(proposed.candidate.risk.policyHash, policy.hash, "the candidate is bound to the live policy hash");
  const r2 = proposed.candidate.risk.requiredApprovals.find((rule) => rule.ruleId === "R2");
  assert.ok(r2, "R2 must be a required approval");
  assert.equal(r2.requiredCount, 2);
  assert.equal(r2.requiredRole, ROLES.REVIEWER);

  const first = await pub.approve({
    candidateId: proposed.candidate.id,
    reviewer: { id: "rev-1", roles: [ROLES.REVIEWER], team: "t" }
  });
  assert.equal(first.candidateState, "AwaitingApproval", "one approver does not satisfy a two-approver rule");

  const second = await pub.approve({
    candidateId: proposed.candidate.id,
    reviewer: { id: "rev-2", roles: [ROLES.REVIEWER], team: "t" }
  });
  assert.equal(second.candidateState, "Ready", "a second distinct approver satisfies the rule");

  const release = await pub.activate({
    candidateId: proposed.candidate.id,
    actor: { id: "admin-1", roles: [ROLES.PLATFORM_ADMIN], team: "t" }
  });
  assert.ok(release && Number.isInteger(release.releaseNo), "the candidate activates once the policy is satisfied");
});

test("publication: an approval recorded under a different policy is stale", async () => {
  const store = createMemoryStore();
  await store.datasources.create({ id: "pg-payments", name: "Payments", dialect: "postgresql" });
  const policyA = gov.loadPolicyFile(writePolicy("a.yaml", 'version: "1"\nrules: []\n'));
  const policyB = gov.loadPolicyFile(writePolicy("b.yaml", 'version: "2"\nrules: []\n'));
  assert.notEqual(policyA.hash, policyB.hash);

  const pubA = createPublicationService(store, { policy: policyA });
  const proposed = await pubA.propose({
    apiId: "customer-pii-api-2",
    definition: sensitiveDefinition(),
    proposedBy: { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
  });
  assert.equal(proposed.candidate.state, "AwaitingApproval");
  const approval = await pubA.approve({
    candidateId: proposed.candidate.id,
    reviewer: { id: "rev-1", roles: [ROLES.REVIEWER], team: "t" }
  });
  await store.candidates.update(proposed.candidate.id, { state: "Ready" });

  // The policy changed: the same service now runs policy B, and the recorded
  // approval (bound to policy A's hash) must no longer satisfy activation.
  const pubB = createPublicationService(store, { policy: policyB });
  await assert.rejects(
    () => pubB.activate({ candidateId: proposed.candidate.id, actor: { id: "admin-1", roles: [ROLES.PLATFORM_ADMIN], team: "t" } }),
    /approval|satisfied|stale/i
  );
  assert.ok(approval && approval.approval);
});

test("server: an invalid approval policy file fails startup", () => {
  assert.throws(
    () =>
      createStudioServer({
        ephemeral: true,
        config: { governance: { approvalPolicyFile: path.join(tmpDir, "does-not-exist.yaml") } }
      }),
    /Approval policy file not found/
  );
});

test("settings: the effective approval policy version/hash/source is exposed read-only", async () => {
  const file = writePolicy("ok.yaml", TWO_APPROVER_POLICY);
  const policy = gov.loadPolicyFile(file);
  const server = createStudioServer({ ephemeral: true, config: { governance: { approvalPolicyFile: file } } });
  const { url, close } = await server.listen(0);
  try {
    assert.equal(server.approvalPolicy.hash, policy.hash);
    await server.store.accounts.create({
      id: "admin-1",
      name: "Admin",
      team: "platform",
      roles: [ROLES.PLATFORM_ADMIN]
    });
    const token = (await server.identity.issueAuthorToken({ accountId: "admin-1" })).token;
    const res = await fetch(`${url}/manage/settings`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.approvalPolicy.version, policy.version);
    assert.equal(body.approvalPolicy.hash, policy.hash);
    assert.equal(body.approvalPolicy.source, "file");
    assert.equal(body.approvalPolicy.rules, undefined, "the settings view never returns the rule list");
  } finally {
    await close();
  }
});
