"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  createCatalogService,
  CatalogError,
  toolNameForApi,
  apiIdForToolName
} = require("../../src/server/catalog");
const { loadDataset, createFixtureRepository } = require("../fixtures/catalog/fixture-repository");

const INFO = { title: "DataAPI Studio", version: "1.0.0", description: "Consumer-scoped catalog" };
const SERVERS = [{ url: "https://api.internal.example" }];
const ALPHA = { consumer: "app-alpha", credential: "cred-alpha", environment: "prod" };

function codeOf(err) {
  return err instanceof CatalogError ? err.code : null;
}

function setup(options = {}, dataset = loadDataset()) {
  const fixture = createFixtureRepository(dataset);
  const catalog = createCatalogService(fixture.repository, { info: INFO, servers: SERVERS, ...options });
  return { catalog };
}

function alphaDoc(options = {}) {
  return setup(options).catalog.getDocument(ALPHA);
}

function operation(doc, path, method) {
  return doc.paths[path][method.toLowerCase()];
}

test("catalog: the document is OpenAPI 3.1 and mirrors the real paths, methods, and params", async () => {
  const doc = await alphaDoc();
  assert.equal(doc.openapi, "3.1.0");
  assert.deepEqual(doc.info, {
    title: "DataAPI Studio",
    version: "1.0.0",
    description: "Consumer-scoped catalog"
  });
  assert.deepEqual(doc.servers, [{ url: "https://api.internal.example" }]);

  assert.deepEqual(Object.keys(doc.paths).sort(), ["/customers/{cust_id}", "/orders/history"]);

  const get = operation(doc, "/customers/{cust_id}", "get");
  assert.deepEqual(get.parameters, [
    {
      name: "cust_id",
      in: "path",
      required: true,
      description: "Customer id",
      schema: { type: "string", format: "uuid" }
    },
    {
      name: "region",
      in: "query",
      required: false,
      description: "Region code",
      schema: { type: "string" }
    }
  ]);
  assert.equal(get.requestBody, undefined);
  assert.deepEqual(get.security, [{ bearerAuth: [] }]);

  const post = operation(doc, "/orders/history", "post");
  assert.equal(post.parameters, undefined);
  assert.deepEqual(post.requestBody.required, true);
  const bodySchema = post.requestBody.content["application/json"].schema;
  assert.deepEqual(Object.keys(bodySchema.properties).sort(), ["cust_id", "from_date"]);
  assert.deepEqual(bodySchema.required, ["cust_id"]);
  assert.deepEqual(bodySchema.properties.from_date, { type: "string", format: "date" });
});

test("catalog: the response schema is accurate and hides Denied or unauthorized fields", async () => {
  const doc = await alphaDoc();
  const get = operation(doc, "/customers/{cust_id}", "get");
  const response = get.responses["200"].content["application/json"].schema;

  assert.deepEqual(Object.keys(response.properties.data.items.properties).sort(), ["account_id", "balance"]);
  assert.deepEqual(response.properties.data.items.properties.balance, { type: "number", "x-dataapi-sensitive": true });
  assert.deepEqual(
    response.properties.meta.required.slice().sort(),
    ["api", "freshness", "omittedFields", "release", "rowCount", "traceId", "truncated"].sort()
  );
  assert.deepEqual(response.properties.meta.properties.omittedFields, { type: "array", items: { type: "string" } });
  assert.deepEqual(response.properties.meta.properties.truncated, { type: "boolean" });

  const serialized = JSON.stringify(doc);
  assert.ok(!serialized.includes("ssn"), "Denied field must not be in the document");
  assert.ok(!serialized.includes("internal_note"), "unauthorized field must not be in the document");
  assert.ok(!serialized.includes("SELECT"), "SQL must not be in the document");
  assert.ok(!serialized.includes("pg-payments"), "data source must not be in the document");
  assert.ok(!serialized.includes("tokenHash"));
  assert.ok(!serialized.includes("hash-alpha"));
});

test("catalog: stable error responses use the shared error envelope with any-shaped details", async () => {
  const doc = await alphaDoc();
  const get = operation(doc, "/customers/{cust_id}", "get");
  for (const status of ["400", "401", "403", "429", "500"]) {
    const schema = get.responses[status].content["application/json"].schema;
    assert.deepEqual(schema.required.slice().sort(), ["code", "message", "traceId"]);
    assert.deepEqual(Object.keys(schema.properties).sort(), ["code", "details", "message", "traceId"]);
    assert.equal(schema.properties.details.type, undefined);
    assert.equal(typeof schema.properties.details.description, "string");
  }
  assert.deepEqual(doc.components.securitySchemes.bearerAuth, {
    type: "http",
    scheme: "bearer",
    description: "Consumer credential issued by DataAPI Studio"
  });
});

test("review62: HTTP examples use path/query/body placeholders and a HEAD -I option", async () => {
  const doc = await alphaDoc();
  const get = operation(doc, "/customers/{cust_id}", "get");
  const example = get["x-dataapi-http-example"];
  assert.match(example, /\$DAPI_BASE_URL/);
  assert.match(example, /\$DAPI_PATH_CUST_ID/);
  assert.match(example, /\$DAPI_QUERY_REGION/);
  assert.ok(!example.includes("{cust_id}"), "raw template must be replaced by a placeholder");
  assert.ok(!example.includes("hash-alpha"));
  // review-08 §3: the example is no longer a promise of a later integration.
  // The document reports the outcome of a check that actually ran against the
  // operation the example accompanies.
  assert.deepEqual(get["x-dataapi-example-execution"], { status: "validated" });

  const post = operation(doc, "/orders/history", "post");
  assert.match(post["x-dataapi-http-example"], /\$DAPI_BODY_JSON/);

  const headDataset = loadDataset();
  const release = headDataset.releases.find((candidate) => candidate.apiId === "customer-balances");
  release.definition.api.method = "HEAD";
  release.definition.params = release.definition.params.filter((param) => param.source === "path");
  const headDoc = await setup({}, headDataset).catalog.getDocument(ALPHA);
  const head = operation(headDoc, "/customers/{cust_id}", "head");
  assert.match(head["x-dataapi-http-example"], /curl -sS -I /);
});

test("review62: unknown parameter types and invalid constraints are refused, not dropped", async () => {
  const unknownType = loadDataset();
  unknownType.releases.find((release) => release.apiId === "customer-balances").definition.params[0].type = "MYSQL_WEIRDTYPE";
  await assert.rejects(
    () => setup({}, unknownType).catalog.getDocument(ALPHA),
    (err) => codeOf(err) === "CATALOG_DEFINITION_INVALID"
  );

  const badConstraint = loadDataset();
  badConstraint.releases.find((release) => release.apiId === "customer-balances").definition.params[0].maxLength = -5;
  await assert.rejects(
    () => setup({}, badConstraint).catalog.getDocument(ALPHA),
    (err) => codeOf(err) === "CATALOG_DEFINITION_INVALID"
  );

  const badEnum = loadDataset();
  badEnum.releases.find((release) => release.apiId === "customer-balances").definition.params[1].enum = [{ nope: true }];
  await assert.rejects(
    () => setup({}, badEnum).catalog.getDocument(ALPHA),
    (err) => codeOf(err) === "CATALOG_DEFINITION_INVALID"
  );
});

test("review62: effective limits are clamped by the injected server limits", async () => {
  const dataset = loadDataset();
  const release = dataset.releases.find((candidate) => candidate.apiId === "customer-balances");
  release.definition.api.limits = { timeoutMs: 60000, maxRows: 5000 };
  const catalog = setup(
    { enforcedLimits: { defaultMaxRows: 100, maxMaxRows: 1000, defaultTimeoutMs: 3000, maxTimeoutMs: 5000 } },
    dataset
  ).catalog;
  const entry = await catalog.getEntry({ ...ALPHA, apiId: "customer-balances" });
  assert.deepEqual(entry.limits, { timeoutMs: 5000, maxRows: 1000 });

  const doc = await catalog.getDocument(ALPHA);
  const get = operation(doc, "/customers/{cust_id}", "get");
  assert.deepEqual(get["x-dataapi-effective-limits"], { timeoutMs: 5000, maxRows: 1000 });
});

test("catalog: an inconsistent definition is refused instead of documented wrongly", async () => {
  const withMismatchedSource = loadDataset();
  withMismatchedSource.releases
    .find((release) => release.apiId === "customer-balances")
    .definition.params.push({ name: "ghost", type: "TEXT", required: false, source: "body" });
  await assert.rejects(
    () => setup({}, withMismatchedSource).catalog.getDocument(ALPHA),
    (err) => codeOf(err) === "CATALOG_DEFINITION_INVALID"
  );

  const withUndeclaredPathParam = loadDataset();
  withUndeclaredPathParam.releases.find((release) => release.apiId === "customer-balances").definition.api.path =
    "/customers/{cust_id}/{extra}";
  await assert.rejects(
    () => setup({}, withUndeclaredPathParam).catalog.getDocument(ALPHA),
    (err) => codeOf(err) === "CATALOG_DEFINITION_INVALID"
  );
});

test("catalog: an unknown environment is rejected", async () => {
  const { catalog } = setup();
  await assert.rejects(
    () => catalog.listCatalog({ ...ALPHA, environment: "staging" }),
    (err) => codeOf(err) === "CATALOG_INVALID_INPUT"
  );
});

test("review62: a release bound to another apiId or environment is refused", async () => {
  for (const patch of [{ apiId: "order-history" }, { environment: "dev" }]) {
    const fixture = createFixtureRepository(loadDataset());
    const original = fixture.repository.getActiveRelease;
    fixture.repository.getActiveRelease = async (apiId) => {
      const release = await original(apiId);
      return release ? { ...release, ...patch } : null;
    };
    const catalog = createCatalogService(fixture.repository, { info: INFO, servers: SERVERS });
    await assert.rejects(
      () => catalog.getDocument(ALPHA),
      (err) => codeOf(err) === "CATALOG_DEFINITION_INVALID",
      JSON.stringify(patch)
    );
  }
});

test("catalog: configuration rejects accessor, proto, and unsafe server values", () => {
  const fixture = createFixtureRepository(loadDataset());

  const withAccessor = { title: "T", version: "1" };
  Object.defineProperty(withAccessor, "description", {
    enumerable: true,
    get() {
      throw new Error("getter must not run");
    }
  });
  assert.throws(
    () => createCatalogService(fixture.repository, { info: withAccessor, servers: SERVERS }),
    (err) => codeOf(err) === "CATALOG_CONFIG_INVALID"
  );

  const protoInfo = JSON.parse('{"title":"T","version":"1","__proto__":{"polluted":true}}');
  assert.throws(
    () => createCatalogService(fixture.repository, { info: protoInfo, servers: SERVERS }),
    (err) => codeOf(err) === "CATALOG_CONFIG_INVALID"
  );
  assert.equal({}.polluted, undefined);

  assert.throws(
    () => createCatalogService(fixture.repository, { info: { title: "T" }, servers: SERVERS }),
    (err) => codeOf(err) === "CATALOG_CONFIG_INVALID"
  );
  assert.throws(
    () =>
      createCatalogService(fixture.repository, { info: { title: "T", version: "1" }, servers: [{ url: "https://h/a#frag" }] }),
    (err) => codeOf(err) === "CATALOG_CONFIG_INVALID"
  );
});

test("catalog: instances are isolated and caller objects are neither mutated nor frozen", async () => {
  const info = { title: "One", version: "1.0.0" };
  const servers = [{ url: "https://one.example" }];
  const snapshot = JSON.stringify({ info, servers });

  const first = setup({ info, servers });
  const second = setup({ info: { title: "Two", version: "2.0.0" }, servers: [{ url: "https://two.example" }] });
  const firstDoc = await first.catalog.getDocument(ALPHA);
  const secondDoc = await second.catalog.getDocument(ALPHA);

  assert.equal(firstDoc.info.title, "One");
  assert.equal(secondDoc.info.title, "Two");
  assert.equal(firstDoc.servers[0].url, "https://one.example");
  assert.equal(secondDoc.servers[0].url, "https://two.example");

  assert.equal(JSON.stringify({ info, servers }), snapshot);
  assert.equal(Object.isFrozen(info), false);
  assert.equal(Object.isFrozen(servers[0]), false);
  assert.equal(Object.isFrozen(firstDoc), false);
});

test("catalog: rendering is deterministic JSON and the API/tool names map reversibly", async () => {
  const { catalog } = setup({ now: () => 1759536000000 });
  const first = await catalog.renderDocument(ALPHA);
  const second = await catalog.renderDocument(ALPHA);
  assert.equal(first, second);
  assert.equal(JSON.parse(first).openapi, "3.1.0");

  assert.equal(toolNameForApi("customer-balances"), "customer_balances");
  assert.equal(apiIdForToolName("customer_balances"), "customer-balances");
  for (const apiId of ["customer-balances", "order-history", "a-b-c", "x9-y8"]) {
    assert.equal(apiIdForToolName(toolNameForApi(apiId)), apiId);
  }
  assert.throws(() => toolNameForApi("customer_balances"), (err) => codeOf(err) === "CATALOG_INVALID_INPUT");
  assert.throws(() => apiIdForToolName("customer-balances"), (err) => codeOf(err) === "CATALOG_INVALID_INPUT");
  assert.throws(() => toolNameForApi("A-B"), (err) => codeOf(err) === "CATALOG_INVALID_INPUT");
});
