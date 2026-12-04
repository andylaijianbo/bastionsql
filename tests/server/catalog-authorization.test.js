"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createCatalogService, CatalogError } = require("../../src/server/catalog");
const { loadDataset, createFixtureRepository } = require("../fixtures/catalog/fixture-repository");

const INFO = { title: "DataAPI Studio", version: "1.0.0", description: "Consumer-scoped catalog" };
const SERVERS = [{ url: "https://api.internal.example" }];

function codeOf(err) {
  return err instanceof CatalogError ? err.code : null;
}

function setup(options = {}, repoOptions = {}, dataset = loadDataset()) {
  const fixture = createFixtureRepository(dataset, repoOptions);
  const catalog = createCatalogService(fixture.repository, { info: INFO, servers: SERVERS, ...options });
  return { catalog, repository: fixture.repository, calls: fixture.calls, dataset };
}

function asAlpha(extra = {}) {
  return { consumer: "app-alpha", credential: "cred-alpha", environment: "prod", ...extra };
}

test("catalog: lists only authorized APIs with the field intersection and no Denied fields", async () => {
  const { catalog, repository, calls } = setup();
  const result = await catalog.listCatalog(asAlpha());

  assert.deepEqual(result.entries.map((entry) => entry.apiId), ["customer-balances", "order-history"]);
  assert.equal(result.environment, "prod");
  assert.equal(result.truncated, false);
  assert.equal(result.freshness.status, "unknown");

  const balances = result.entries.find((entry) => entry.apiId === "customer-balances");
  assert.deepEqual(balances.fields.map((field) => field.name), ["account_id", "balance"]);
  assert.equal(balances.omittedFieldCount, 1);
  assert.equal(balances.toolName, "customer_balances");
  assert.equal(balances.method, "GET");
  assert.equal(balances.path, "/customers/{cust_id}");
  assert.equal(balances.releaseNo, 3);
  assert.equal(balances.definitionHash, "sha256:balances-3");

  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("ssn"), "Denied field name must not appear");
  assert.ok(!serialized.includes("internal_note"), "unauthorized field name must not appear");
  assert.ok(!serialized.includes("SELECT"), "SQL must not appear");
  assert.ok(!serialized.includes("pg-payments"), "data source must not appear");

  // Only the three bound APIs were read; the repository exposes no full scan.
  assert.equal(calls.getActiveRelease, 3);
  assert.equal(calls.getApi, 3);
  assert.equal(typeof repository.listApis, "undefined");
});

test("review62: an empty allowedFields means no fields, never an implicit wildcard", async () => {
  const { catalog } = setup();
  const result = await catalog.listCatalog({ consumer: "app-empty-allow", credential: "cred-empty", environment: "prod" });
  const balances = result.entries.find((entry) => entry.apiId === "customer-balances");

  assert.deepEqual(balances.fields, []);
  assert.equal(balances.omittedFieldCount, 3);
  assert.ok(!JSON.stringify(result).includes("account_id"));
  assert.ok(!JSON.stringify(result).includes("internal_note"));

  const document = await catalog.getDocument({
    consumer: "app-empty-allow",
    credential: "cred-empty",
    environment: "prod"
  });
  const schema = document.paths["/customers/{cust_id}"].get.responses["200"].content["application/json"].schema;
  assert.deepEqual(schema.properties.data.items.properties, {});
});

test("review62: the catalog uses the binding the runtime would pick, never a union", async () => {
  const { catalog, repository } = setup();
  repository.resolveBinding = async () => ({
    id: "runtime-binding",
    consumerId: "app-alpha",
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id"],
    revokedAt: null,
    expiresAt: null
  });
  const entry = await catalog.getEntry(asAlpha({ apiId: "customer-balances" }));
  assert.deepEqual(entry.fields.map((field) => field.name), ["account_id"]);
});

test("review62: the first runtime binding wins when several exist", async () => {
  const { catalog, repository } = setup();
  const original = repository.listBindings;
  repository.listBindings = async ({ consumerId }) => {
    const bindings = await original({ consumerId });
    return [
      { id: "first", consumerId, apiId: "customer-balances", environment: "prod", allowedFields: ["account_id"], revokedAt: null, expiresAt: null },
      { id: "second", consumerId, apiId: "customer-balances", environment: "prod", allowedFields: ["balance", "internal_note"], revokedAt: null, expiresAt: null }
    ];
  };
  const entry = await catalog.getEntry(asAlpha({ apiId: "customer-balances" }));
  assert.deepEqual(entry.fields.map((field) => field.name), ["account_id"]);
});

test("review62: a mismatched consumer or malformed allowlist is refused", async () => {
  const { catalog, repository } = setup();
  const original = repository.listBindings;
  repository.listBindings = async ({ consumerId }) => {
    const bindings = await original({ consumerId });
    for (const binding of bindings) binding.consumerId = "app-beta";
    return bindings;
  };
  const result = await catalog.listCatalog(asAlpha());
  assert.deepEqual(result.entries, []);

  const malformedFixture = createFixtureRepository(loadDataset());
  const malformed = malformedFixture.repository.listBindings;
  malformedFixture.repository.listBindings = async ({ consumerId }) => {
    const bindings = await malformed({ consumerId });
    bindings[0].allowedFields = "account_id";
    return bindings;
  };
  const malformedCatalog = createCatalogService(malformedFixture.repository, { info: INFO, servers: SERVERS });
  const malformedResult = await malformedCatalog.listCatalog(asAlpha());
  assert.ok(!malformedResult.entries.some((entry) => entry.apiId === "customer-balances"));
});

test("review62: a malformed record never executes accessors", async () => {
  const { repository } = setup();
  let invoked = false;
  const original = repository.listBindings;
  repository.listBindings = async ({ consumerId }) => {
    const bindings = await original({ consumerId });
    const hostile = { id: "hostile", consumerId, apiId: "customer-balances", environment: "prod" };
    Object.defineProperty(hostile, "allowedFields", {
      enumerable: true,
      get() {
        invoked = true;
        return ["account_id"];
      }
    });
    return bindings.filter((binding) => binding.apiId === "order-history").concat([hostile]);
  };
  const catalog = createCatalogService(repository, { info: INFO, servers: SERVERS });
  const result = await catalog.listCatalog(asAlpha());
  assert.equal(invoked, false);
  assert.ok(!result.entries.some((entry) => entry.apiId === "customer-balances"));
});

test("review62: the specific authenticated credential is verified, not just any active one", async () => {
  const { catalog, dataset } = setup();
  dataset.credentials.find((credential) => credential.id === "cred-alpha").revokedAt = "2026-09-01T00:00:00.000Z";
  await assert.rejects(
    () => catalog.listCatalog(asAlpha()),
    (err) => codeOf(err) === "CATALOG_UNAUTHORIZED"
  );
});

test("review62: a credential for another consumer, or a disabled consumer, is unauthorized", async () => {
  const { catalog } = setup();
  for (const attempt of [
    { consumer: "app-alpha", credential: "cred-beta", environment: "prod" },
    { consumer: "app-alpha", credential: "cred-missing", environment: "prod" },
    { consumer: "does-not-exist", credential: "cred-alpha", environment: "prod" },
    { consumer: "app-disabled", credential: "cred-disabled", environment: "prod" },
    { consumer: "app-expired-cred", credential: "cred-expired", environment: "prod" },
    { consumer: "app-revoked-cred", credential: "cred-revoked", environment: "prod" }
  ]) {
    await assert.rejects(
      () => catalog.listCatalog(attempt),
      (err) => codeOf(err) === "CATALOG_UNAUTHORIZED" && !err.message.includes(attempt.consumer)
    );
  }
});

test("review62: authorization is re-checked after the awaits", async () => {
  const { catalog, repository } = setup();
  let calls = 0;
  const original = repository.getCredential;
  repository.getCredential = async (id) => {
    calls += 1;
    const credential = await original(id);
    if (calls > 1 && credential) credential.revokedAt = "2026-09-01T00:00:00.000Z";
    return credential;
  };
  await assert.rejects(
    () => catalog.getDocument(asAlpha()),
    (err) => codeOf(err) === "CATALOG_UNAUTHORIZED"
  );
  assert.ok(calls >= 2, "credential must be re-verified after the awaits");
});

test("catalog: environment, revocation, and expiry are enforced on every read", async () => {
  const { catalog, dataset } = setup();

  const dev = await catalog.listCatalog(asAlpha({ environment: "dev" }));
  assert.deepEqual(dev.entries.map((entry) => entry.apiId), ["customer-balances"]);
  assert.deepEqual(dev.entries[0].fields.map((field) => field.name), ["account_id"]);

  dataset.bindings.find((binding) => binding.id === "bind-alpha-orders-prod").revokedAt = "2026-09-01T00:00:00.000Z";
  const revoked = await catalog.listCatalog(asAlpha());
  assert.deepEqual(revoked.entries.map((entry) => entry.apiId), ["customer-balances"]);

  dataset.bindings.find((binding) => binding.id === "bind-alpha-balances-prod").expiresAt = "2020-01-01T00:00:00.000Z";
  const expired = await catalog.listCatalog(asAlpha());
  assert.deepEqual(expired.entries, []);
});

test("catalog: an API without an active release is not listed", async () => {
  const { catalog } = setup();
  const result = await catalog.listCatalog(asAlpha());
  assert.ok(!result.entries.some((entry) => entry.apiId === "legacy-report"));

  await assert.rejects(
    () => catalog.getEntry(asAlpha({ apiId: "legacy-report" })),
    (err) => codeOf(err) === "CATALOG_NOT_FOUND"
  );
});

test("catalog: cross-consumer access and unknown APIs are indistinguishable", async () => {
  const { catalog } = setup();
  const beta = { consumer: "app-beta", credential: "cred-beta", environment: "prod" };
  const missing = await catalog.getEntry({ ...beta, apiId: "does-not-exist" }).then(() => null, (err) => err);
  const notBound = await catalog.getEntry({ ...beta, apiId: "order-history" }).then(() => null, (err) => err);

  assert.equal(codeOf(missing), "CATALOG_NOT_FOUND");
  assert.equal(codeOf(notBound), "CATALOG_NOT_FOUND");
  assert.equal(missing.message, notBound.message);
});

test("review62: the whole flow is deadline bounded and read/row budgets fail closed", async () => {
  const wholeFlow = setup({ deadlineMs: 60 }, { delays: { getConsumer: 40, getCredential: 40 } });
  await assert.rejects(
    () => wholeFlow.catalog.listCatalog(asAlpha()),
    (err) => codeOf(err) === "CATALOG_TIMEOUT"
  );

  const readBudget = setup({ maxReads: 2 });
  await assert.rejects(
    () => readBudget.catalog.listCatalog(asAlpha()),
    (err) => codeOf(err) === "CATALOG_LIMIT_EXCEEDED"
  );

  const rowBudget = setup({ maxBindings: 1 });
  await assert.rejects(
    () => rowBudget.catalog.listCatalog(asAlpha()),
    (err) => codeOf(err) === "CATALOG_LIMIT_EXCEEDED"
  );

  const capped = setup({ maxApis: 1 });
  const truncated = await capped.catalog.listCatalog(asAlpha());
  assert.equal(truncated.entries.length, 1);
  assert.equal(truncated.truncated, true);

  const tiny = setup({ maxBytes: 200 });
  await assert.rejects(
    () => tiny.catalog.getDocument(asAlpha()),
    (err) => codeOf(err) === "CATALOG_LIMIT_EXCEEDED"
  );
});

test("catalog: configuration is validated and never echoes the input", () => {
  assert.throws(() => setup({ info: { title: "", version: "1" } }), (err) => codeOf(err) === "CATALOG_CONFIG_INVALID");
  assert.throws(
    () => setup({ servers: [{ url: "https://user:pass@example.internal" }] }),
    (err) => codeOf(err) === "CATALOG_CONFIG_INVALID" && !err.message.includes("pass")
  );
  assert.throws(() => setup({ servers: [{ url: "ftp://example.internal" }] }), (err) => codeOf(err) === "CATALOG_CONFIG_INVALID");
  assert.throws(
    () => setup({ servers: [{ url: "https://example.internal/base?token=abc" }] }),
    (err) => codeOf(err) === "CATALOG_CONFIG_INVALID" && !err.message.includes("token=abc")
  );
  assert.throws(() => setup({ deadlineMs: 0 }), (err) => codeOf(err) === "CATALOG_CONFIG_INVALID");
  assert.throws(() => setup({ requireActiveCredential: false }), (err) => codeOf(err) === "CATALOG_CONFIG_INVALID");
});

test("catalog: the repository contract is checked at construction", () => {
  const fixture = createFixtureRepository(loadDataset());
  delete fixture.repository.getCredential;
  assert.throws(
    () => createCatalogService(fixture.repository, { info: INFO, servers: SERVERS }),
    (err) => codeOf(err) === "CATALOG_CONFIG_INVALID"
  );
});

test("catalog: a repository failure is masked and never leaks driver detail", async () => {
  const fixture = createFixtureRepository(loadDataset());
  fixture.repository.getConsumer = async () => {
    throw new Error("driver: connection refused password=secret-value");
  };
  const catalog = createCatalogService(fixture.repository, { info: INFO, servers: SERVERS });
  await assert.rejects(
    () => catalog.listCatalog(asAlpha()),
    (err) =>
      codeOf(err) === "CATALOG_READ_FAILED" &&
      !err.message.includes("driver") &&
      !err.message.includes("secret-value") &&
      !JSON.stringify(err.details || {}).includes("secret-value")
  );
});
