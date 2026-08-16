const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createKernel } = require("../../src/kernel");

const repoRoot = path.join(__dirname, "../..");

function copyFixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-demo-"));
  fs.copyFileSync(path.join(repoRoot, "studio.yaml"), path.join(root, "studio.yaml"));
  fs.cpSync(path.join(repoRoot, "apis"), path.join(root, "apis"), { recursive: true });
  return root;
}

test("demo workspace lists the three Chinese-named APIs with spec slugs", () => {
  const kernel = createKernel(copyFixtures());
  const listed = kernel.listApis();
  const byId = Object.fromEntries(listed.map((api) => [api.id, api]));

  assert.deepEqual(listed.map((api) => api.id).sort(), [
    "customer-balances",
    "monthly-revenue",
    "stock-adjustment"
  ]);
  assert.equal(byId["customer-balances"].name, "获取客户余额");
  assert.equal(byId["monthly-revenue"].name, "月度收入");
  assert.equal(byId["stock-adjustment"].name, "库存调整");
  assert.ok(!listed.some((api) => api.id === "api_customer_balances"));
  assert.ok(!listed.some((api) => api.id === "api_monthly_revenue"));
  assert.ok(!listed.some((api) => api.id === "api_stock_adjustment"));
});

test("stock-adjustment is High-risk UPDATE in Review v6 and is not approved", () => {
  const kernel = createKernel(copyFixtures());
  const loaded = kernel.loadApi("stock-adjustment");
  assert.equal(loaded.risk, "High");
  assert.equal(loaded.review.status, "Review");
  assert.equal(loaded.review.version, 6);
  assert.equal(loaded.api.operation, "UPDATE");
  assert.equal(loaded.review.approved, false);
});

test("customer-balances is Draft v3 and denies customer_count", () => {
  const kernel = createKernel(copyFixtures());
  const loaded = kernel.loadApi("customer-balances");
  assert.equal(loaded.review.status, "Draft");
  assert.equal(loaded.review.version, 3);
  const denied = loaded.fields.find((field) => field.name === "customer_count");
  assert.ok(denied);
  assert.equal(denied.permission, "Denied");
});

test("debug(customer-balances) without fields is 200 OK and omits customer_count", () => {
  const kernel = createKernel(copyFixtures());
  const result = kernel.debug("customer-balances");
  assert.equal(result.status, "200 OK");
  assert.ok(result.resultRows.length > 0);
  for (const row of result.resultRows) {
    assert.ok(!Object.hasOwn(row, "customer_count"));
  }
});

test("monthly-revenue is Published v12 and approved", () => {
  const kernel = createKernel(copyFixtures());
  const loaded = kernel.loadApi("monthly-revenue");
  assert.equal(loaded.review.status, "Published");
  assert.equal(loaded.review.version, 12);
  assert.equal(loaded.review.approved, true);
});

test(".gitignore ignores lock.json under apis", () => {
  const gitignore = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf8");
  assert.match(gitignore, /apis\/\*\/\.state\/lock\.json/);
});
