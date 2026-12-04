"use strict";

// Negative evidence for review 68: resolver api binding, post-await expiry,
// descriptor-safe definitions, input budgets, total call deadline, and colon
// path parity.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createCatalogService, CatalogError } = require("../../src/server/catalog");
const { loadDataset, createFixtureRepository } = require("../fixtures/catalog/fixture-repository");

const INFO = { title: "DataAPI Studio", version: "1.0.0" };
const SERVERS = [{ url: "https://api.internal.example" }];
const ALPHA = { consumer: "app-alpha", credential: "cred-alpha", environment: "prod" };

function codeOf(err) {
  return err instanceof CatalogError ? err.code : null;
}

function build(repository, options = {}) {
  return createCatalogService(repository, { info: INFO, servers: SERVERS, ...options });
}

test("review68: a resolver binding for another apiId cannot grant access", async () => {
  const fixture = createFixtureRepository(loadDataset());
  fixture.repository.resolveBinding = async () => ({
    id: "wrong-api-binding",
    consumerId: "app-alpha",
    apiId: "order-history",
    environment: "prod",
    allowedFields: ["internal_note"],
    revokedAt: null,
    expiresAt: null
  });
  const catalog = build(fixture.repository);

  const result = await catalog.listCatalog(ALPHA);
  assert.ok(!result.entries.some((entry) => entry.apiId === "customer-balances"));
  assert.ok(!JSON.stringify(result).includes("internal_note"));

  await assert.rejects(
    () => catalog.getEntry({ ...ALPHA, apiId: "customer-balances" }),
    (err) => codeOf(err) === "CATALOG_NOT_FOUND"
  );
});

test("review68: a credential that expires during the final read is caught", async () => {
  let clock = 1000;
  const fixture = createFixtureRepository(loadDataset());
  fixture.dataset.credentials.find((credential) => credential.id === "cred-alpha").expiresAt = new Date(2000).toISOString();

  let bindingReads = 0;
  const original = fixture.repository.listBindings;
  fixture.repository.listBindings = async (args) => {
    bindingReads += 1;
    const rows = await original(args);
    if (bindingReads >= 2) clock = 3000;
    return rows;
  };

  const catalog = build(fixture.repository, { now: () => clock });
  await assert.rejects(
    () => catalog.listCatalog(ALPHA),
    (err) => codeOf(err) === "CATALOG_UNAUTHORIZED"
  );
});

test("review68: a getter inside the definition is refused without being executed", async () => {
  let nameGets = 0;
  let fieldGets = 0;

  const fixture = createFixtureRepository(loadDataset());
  const original = fixture.repository.getActiveRelease;
  fixture.repository.getActiveRelease = async (apiId) => {
    const release = await original(apiId);
    if (!release) return release;
    const definition = { ...release.definition };
    const api = { ...definition.api };
    Object.defineProperty(api, "name", {
      enumerable: true,
      get() {
        nameGets += 1;
        return "leaked-name";
      }
    });
    definition.api = api;
    const fields = [];
    Object.defineProperty(fields, "0", {
      enumerable: true,
      get() {
        fieldGets += 1;
        return { name: "account_id", type: "UUID", permission: "Allowed" };
      }
    });
    definition.fields = fields;
    return { ...release, definition };
  };

  const catalog = build(fixture.repository);
  await assert.rejects(
    () => catalog.getDocument(ALPHA),
    (err) => codeOf(err) === "CATALOG_DEFINITION_INVALID"
  );
  assert.equal(nameGets, 0, "definition.api.name getter must not run");
  assert.equal(fieldGets, 0, "definition.fields[0] getter must not run");
});

test("review68: the final listBindings read obeys the row budget", async () => {
  const fixture = createFixtureRepository(loadDataset());
  let reads = 0;
  const original = fixture.repository.listBindings;
  fixture.repository.listBindings = async (args) => {
    reads += 1;
    const rows = await original(args);
    if (reads >= 2) return new Array(20).fill(rows[0]);
    return rows;
  };
  const catalog = build(fixture.repository, { maxBindings: 10 });
  await assert.rejects(
    () => catalog.listCatalog(ALPHA),
    (err) => codeOf(err) === "CATALOG_LIMIT_EXCEEDED"
  );
});

test("review68: an oversized allowlist or field list fails the input budget", async () => {
  const allowlistFixture = createFixtureRepository(loadDataset());
  const allowlistOriginal = allowlistFixture.repository.listBindings;
  allowlistFixture.repository.listBindings = async (args) => {
    const rows = await allowlistOriginal(args);
    rows[0].allowedFields = Array.from({ length: 1000 }, (_, index) => `f${index}`);
    return rows;
  };
  await assert.rejects(
    () => build(allowlistFixture.repository, { maxAllowedFields: 10 }).listCatalog(ALPHA),
    (err) => codeOf(err) === "CATALOG_LIMIT_EXCEEDED"
  );

  const fieldsFixture = createFixtureRepository(loadDataset());
  const fieldsOriginal = fieldsFixture.repository.getActiveRelease;
  fieldsFixture.repository.getActiveRelease = async (apiId) => {
    const release = await fieldsOriginal(apiId);
    if (!release) return release;
    const definition = {
      ...release.definition,
      fields: Array.from({ length: 3000 }, (_, index) => ({ name: `f${index}`, type: "TEXT", permission: "Allowed" }))
    };
    return { ...release, definition };
  };
  await assert.rejects(
    () => build(fieldsFixture.repository, { maxArrayLength: 100 }).listCatalog(ALPHA),
    (err) => codeOf(err) === "CATALOG_LIMIT_EXCEEDED"
  );
});

test("review68: the total call deadline covers post-read processing", async () => {
  const fixture = createFixtureRepository(loadDataset());
  let repositoryReads = 0;
  for (const method of ["getConsumer", "getCredential", "listBindings", "getApi", "getActiveRelease"]) {
    const original = fixture.repository[method];
    fixture.repository[method] = async (...args) => {
      repositoryReads += 1;
      return original(...args);
    };
  }
  // The clock jumps after a few reads; every later step, including document
  // construction and serialization, must still fail the deadline.
  const catalog = build(fixture.repository, {
    deadlineMs: 50,
    deadlineClock: () => (repositoryReads >= 4 ? 10000 : 0)
  });
  await assert.rejects(
    () => catalog.renderDocument(ALPHA),
    (err) => codeOf(err) === "CATALOG_TIMEOUT"
  );
});

test("review68: colon path syntax is documented with the brace form and a path placeholder", async () => {
  const dataset = loadDataset();
  dataset.releases.find((release) => release.apiId === "customer-balances").definition.api.path = "/customers/:cust_id";
  const fixture = createFixtureRepository(dataset);
  const catalog = build(fixture.repository);
  const document = await catalog.getDocument(ALPHA);

  assert.ok(document.paths["/customers/{cust_id}"], "the runtime colon form is emitted as the OpenAPI brace form");
  const example = document.paths["/customers/{cust_id}"].get["x-dataapi-http-example"];
  assert.match(example, /\$DAPI_PATH_CUST_ID/);
  assert.ok(!example.includes(":cust_id"));
});
