const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createMemoryStore, createSqliteStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createExecutionService } = require("../../src/server/execution");
const {
  applyFieldMasking,
  enforcePayloadBudget,
  createLoopBreaker,
  resolveOboContext
} = require("../../src/data-plane/guardrails");
const {
  createHttpUpstreamExecutor,
  createSqlWriteExecutor
} = require("../../src/data-plane/executors");
const { CODES, KernelError } = require("../../src/kernel/errors");

function startLoopbackServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(res))
      });
    });
  });
}

async function publishActiveRelease(store, apiId, definition, environment = "prod") {
  await store.releases.create({
    apiId,
    releaseNo: 1,
    environment,
    definition
  });
  await store.apis.upsert({
    id: apiId,
    activeReleaseNo: environment === "prod" ? 1 : null,
    activeReleases: { [environment]: 1 }
  });
}

async function createBaseExecutionFixture({
  datasources,
  config = {},
  httpUpstream = null,
  sqlWrite = null,
  useSqlite = false
} = {}) {
  const store = useSqlite ? createSqliteStore(":memory:") : createMemoryStore();
  const identity = createIdentityService(store);
  const execution = createExecutionService({
    store,
    identity,
    datasources,
    config,
    httpUpstream,
    sqlWrite
  });

  const consumer = await identity.createConsumer({ name: "Agent Consumer", kind: "agent", team: "ai" });
  const cred = await identity.issueConsumerCredential(consumer.id, { name: "Agent Key" });
  return { store, identity, execution, consumer, cred };
}

describe("Phase 3 Guardrails unit primitives", () => {
  test("applyFieldMasking supports redact, partial, hash, leaves allow & null untouched, and does not mutate input", () => {
    const input = [
      {
        id: "u-1",
        ssn: "123-45-6789",
        email: "alice@example.com",
        short_pin: "42",
        tax_id: "TAX-999",
        nullable_secret: null
      }
    ];
    const fields = [
      { name: "id", exposure: "allow" },
      { name: "ssn", exposure: "mask", maskStrategy: "redact" },
      { name: "email", exposure: "mask", maskStrategy: "partial" },
      { name: "short_pin", exposure: "mask", maskStrategy: "partial" },
      { name: "tax_id", exposure: "mask", maskStrategy: "hash" },
      { name: "nullable_secret", permission: "Masked", maskStrategy: "redact" }
    ];

    const masked = applyFieldMasking(input, fields);
    assert.equal(masked.length, 1);
    assert.equal(masked[0].id, "u-1");
    assert.equal(masked[0].ssn, "***");
    assert.equal(masked[0].email, "al***om");
    assert.equal(masked[0].short_pin, "***");
    assert.match(masked[0].tax_id, /^sha256:[0-9a-f]{12}$/);
    assert.equal(masked[0].nullable_secret, null);

    // Deterministic hash
    const maskedAgain = applyFieldMasking(input, fields);
    assert.equal(maskedAgain[0].tax_id, masked[0].tax_id);
    // Input must remain unmutated
    assert.equal(input[0].ssn, "123-45-6789");
  });

  test("enforcePayloadBudget slices rows within maxResponseBytes, paginates via base64url cursor, and rejects oversized single row", () => {
    const rows = [
      { id: 1, label: "alpha-row" },
      { id: 2, label: "bravo-row" },
      { id: 3, label: "charlie-row" },
      { id: 4, label: "delta-row" }
    ];
    const twoRowsBytes = Buffer.byteLength(JSON.stringify(rows.slice(0, 2)), "utf8");

    const page1 = enforcePayloadBudget(rows, { maxResponseBytes: twoRowsBytes });
    assert.deepEqual(page1.rows, rows.slice(0, 2));
    assert.equal(page1.truncated, true);
    assert.equal(page1.byteLength, twoRowsBytes);
    assert.ok(typeof page1.nextCursor === "string" && page1.nextCursor.length > 0);
    assert.equal(Buffer.from(page1.nextCursor, "base64url").toString("utf8"), "2");

    const page2 = enforcePayloadBudget(rows, { maxResponseBytes: twoRowsBytes + 10, cursor: page1.nextCursor });
    assert.deepEqual(page2.rows, rows.slice(2, 4));
    assert.equal(page2.truncated, false);
    assert.equal(page2.nextCursor, null);

    // Oversized single row throws SQLAPI_PAYLOAD_TOO_LARGE
    assert.throws(
      () => enforcePayloadBudget([{ id: 1, payload: "x".repeat(200) }], { maxResponseBytes: 50 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PAYLOAD_TOO_LARGE
    );

    // Malformed cursor throws SQLAPI_PARAM_INVALID
    assert.throws(
      () => enforcePayloadBudget(rows, { cursor: "not-a-number!" }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
    );
  });

  test("createLoopBreaker enforces only with agentSessionId, trips after maxIdenticalCalls, and resets after windowMs", () => {
    let clock = 1000;
    const breaker = createLoopBreaker({ maxIdenticalCalls: 3, windowMs: 5000, now: () => clock });

    // No agentSessionId -> never trips
    for (let i = 0; i < 10; i += 1) {
      breaker.check({ consumerId: "c1", agentSessionId: null, apiId: "a1", paramHash: "h1" });
    }

    // 3 identical calls succeed, 4th trips
    breaker.check({ consumerId: "c1", agentSessionId: "sess-1", apiId: "a1", paramHash: "h1" });
    breaker.check({ consumerId: "c1", agentSessionId: "sess-1", apiId: "a1", paramHash: "h1" });
    breaker.check({ consumerId: "c1", agentSessionId: "sess-1", apiId: "a1", paramHash: "h1" });

    assert.throws(
      () => breaker.check({ consumerId: "c1", agentSessionId: "sess-1", apiId: "a1", paramHash: "h1" }),
      (err) =>
        err instanceof KernelError &&
        err.code === CODES.SQLAPI_LOOP_DETECTED &&
        err.details.retry === false &&
        err.details.windowMs === 5000 &&
        err.details.maxIdenticalCalls === 3
    );

    // Different session or paramHash is tracked separately
    breaker.check({ consumerId: "c1", agentSessionId: "sess-2", apiId: "a1", paramHash: "h1" });
    breaker.check({ consumerId: "c1", agentSessionId: "sess-1", apiId: "a1", paramHash: "h2" });

    // Advancing past windowMs clears the window
    clock += 5001;
    breaker.check({ consumerId: "c1", agentSessionId: "sess-1", apiId: "a1", paramHash: "h1" });
  });

  test("resolveOboContext blocks __actor_* spoofing, narrows allowedFields, and injects system params", () => {
    // Anti-spoofing even without delegatedUser
    assert.throws(
      () =>
        resolveOboContext({
          delegatedUser: null,
          callerParams: { __actor_id: "evil-admin", q: "ok" },
          declaredParams: [{ name: "__actor_id", source: "system" }],
          bindingAllowedFields: ["id"]
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
    );

    const resolved = resolveOboContext({
      delegatedUser: { id: "user-42", team: "payments", allowedFields: ["id", "amount", "secret_only_user"] },
      callerParams: { status: "open" },
      declaredParams: [
        { name: "status", source: "query" },
        { name: "__actor_id", source: "system", required: true },
        { name: "__actor_team", source: "system" }
      ],
      bindingAllowedFields: ["id", "amount", "internal_note"]
    });

    assert.deepEqual(resolved.params, {
      status: "open",
      __actor_id: "user-42",
      __actor_team: "payments"
    });
    assert.deepEqual(resolved.effectiveAllowedFields, ["id", "amount"]);
  });
});

describe("Phase 4 Unified Executors", () => {
  test("http-upstream executor hits real loopback server when allowed, substitutes encoded path params, and enforces SSRF & timeouts", async () => {
    const received = [];
    const srv = await startLoopbackServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      received.push({ method: req.method, pathname: url.pathname, search: url.search });
      if (url.pathname === "/slow") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify([{ ok: true }]));
          }
        }, 250);
        return;
      }
      if (url.pathname === "/bad-shape") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ wrong: "object" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "1", item: "first" },
            { id: "2", item: "second" },
            { id: "3", item: "third" }
          ]
        })
      );
    });

    try {
      // 1. Default executor blocks loopback SSRF when not allowed
      const strictExecutor = createHttpUpstreamExecutor();
      await assert.rejects(
        () =>
          strictExecutor.execute({
            kind: "http-upstream",
            mode: "consume",
            apiId: "ext-orders",
            environment: "prod",
            params: { org: "acme/1", filter: "open" },
            timeoutMs: 1000,
            maxRows: 2,
            definition: {
              backend: {
                baseUrl: srv.baseUrl,
                pathTemplate: "/orgs/{org}/orders",
                method: "GET"
              }
            }
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN
      );

      // 2. Metadata IP is always blocked even when allowPrivateNetworks=true
      const permissiveExecutor = createHttpUpstreamExecutor({ allowPrivateNetworks: true });
      await assert.rejects(
        () =>
          permissiveExecutor.execute({
            kind: "http-upstream",
            mode: "consume",
            apiId: "meta-probe",
            environment: "prod",
            params: {},
            timeoutMs: 500,
            maxRows: 10,
            definition: { backend: { baseUrl: "http://169.254.169.254", pathTemplate: "/latest/meta-data" } }
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN
      );

      // 3. Explicit allowedHosts permits loopback and safely encodes path + query params + slices maxRows
      const allowedExecutor = createHttpUpstreamExecutor({ allowedHosts: ["127.0.0.1"] });
      const res = await allowedExecutor.execute({
        kind: "http-upstream",
        mode: "consume",
        apiId: "ext-orders",
        environment: "prod",
        params: { org: "acme/1", id: "ord:9", filter: "open" },
        timeoutMs: 1000,
        maxRows: 2,
        definition: {
          backend: {
            baseUrl: `${srv.baseUrl}/v1`,
            pathTemplate: "/orgs/{org}/orders/:id",
            method: "GET"
          }
        }
      });

      assert.equal(res.rowCount, 2);
      assert.equal(res.truncated, true);
      assert.deepEqual(res.rows, [
        { id: "1", item: "first" },
        { id: "2", item: "second" }
      ]);
      assert.deepEqual(received[0], {
        method: "GET",
        pathname: "/v1/orgs/acme%2F1/orders/ord%3A9",
        search: "?filter=open"
      });

      // 4. Timeout via AbortSignal.timeout -> SQLAPI_TIMEOUT
      await assert.rejects(
        () =>
          allowedExecutor.execute({
            kind: "http-upstream",
            mode: "consume",
            apiId: "ext-slow",
            environment: "prod",
            params: {},
            timeoutMs: 40,
            maxRows: 10,
            definition: { backend: { baseUrl: srv.baseUrl, pathTemplate: "/slow" } }
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT
      );

      // 5. Invalid payload shape -> SQLAPI_CONTRACT_MISMATCH
      await assert.rejects(
        () =>
          allowedExecutor.execute({
            kind: "http-upstream",
            mode: "consume",
            apiId: "ext-bad",
            environment: "prod",
            params: {},
            timeoutMs: 1000,
            maxRows: 10,
            definition: { backend: { baseUrl: srv.baseUrl, pathTemplate: "/bad-shape" } }
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_CONTRACT_MISMATCH
      );
    } finally {
      await srv.close();
    }
  });

  test("sql-write executor supports dry-run impactSummary and consume idempotency + approval gating", async () => {
    const writes = [];
    const datasources = {
      async get(id) {
        return { id, environment: "prod" };
      },
      async executeWrite(dsId, query) {
        writes.push({ dsId, query });
        return { rows: [{ updated: 1 }], rowCount: 1, truncated: false };
      },
      async executeQuery() {
        throw new Error("should prefer executeWrite");
      }
    };

    const executor = createSqlWriteExecutor({ datasources, defaultBatchThreshold: 50 });

    // 1. Dry-run returns empty rows + impactSummary without executing write
    const dryRes = await executor.execute({
      kind: "sql-write",
      mode: "dry-run",
      apiId: "update-status",
      environment: "prod",
      dataSourceId: "pg-main",
      sql: "UPDATE orders SET status = :status WHERE customer_id = :cust_id",
      params: { status: "archived", cust_id: "c-1" },
      timeoutMs: 2000,
      maxRows: 100,
      metadata: { estimatedRows: 120 }
    });
    assert.deepEqual(dryRes.rows, []);
    assert.equal(dryRes.rowCount, 0);
    assert.equal(dryRes.metadata.dryRun, true);
    assert.equal(dryRes.metadata.impactSummary.operation, "UPDATE");
    assert.deepEqual(dryRes.metadata.impactSummary.tables, ["orders"]);
    assert.equal(dryRes.metadata.impactSummary.hasWhere, true);
    assert.equal(dryRes.metadata.impactSummary.estimatedRows, 120);
    assert.equal(dryRes.metadata.impactSummary.batchThreshold, 50);
    assert.equal(dryRes.metadata.impactSummary.requiresApproval, true);
    assert.equal(writes.length, 0);

    // 2. Consume without idempotencyKey -> SQLAPI_PARAM_INVALID
    await assert.rejects(
      () =>
        executor.execute({
          kind: "sql-write",
          mode: "consume",
          apiId: "update-status",
          environment: "prod",
          dataSourceId: "pg-main",
          sql: "UPDATE orders SET status = :status WHERE customer_id = :cust_id",
          params: { status: "archived", cust_id: "c-1" },
          timeoutMs: 2000,
          maxRows: 100
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
    );

    // 3. Consume exceeding batchThreshold without approvalTicketId -> SQLAPI_APPROVAL_REQUIRED
    await assert.rejects(
      () =>
        executor.execute({
          kind: "sql-write",
          mode: "consume",
          apiId: "update-status",
          environment: "prod",
          dataSourceId: "pg-main",
          sql: "UPDATE orders SET status = :status WHERE customer_id = :cust_id",
          params: { status: "archived", cust_id: "c-1" },
          timeoutMs: 2000,
          maxRows: 100,
          metadata: { idempotencyKey: "idem-1", estimatedRows: 120 }
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_APPROVAL_REQUIRED
    );
    assert.equal(writes.length, 0);

    // 4. Consume with approvalTicketId & idempotencyKey succeeds
    const okRes = await executor.execute({
      kind: "sql-write",
      mode: "consume",
      apiId: "update-status",
      environment: "prod",
      dataSourceId: "pg-main",
      sql: "UPDATE orders SET status = :status WHERE customer_id = :cust_id",
      params: { status: "archived", cust_id: "c-1" },
      timeoutMs: 2000,
      maxRows: 100,
      metadata: { idempotencyKey: "idem-2", approvalTicketId: "appr-99", estimatedRows: 120 }
    });
    assert.equal(okRes.rowCount, 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].query.idempotencyKey, "idem-2");
    assert.equal(writes[0].query.approvalTicketId, "appr-99");

    // 5. DDL statement rejected
    await assert.rejects(
      () =>
        executor.execute({
          kind: "sql-write",
          mode: "consume",
          apiId: "bad-ddl",
          environment: "prod",
          dataSourceId: "pg-main",
          sql: "DROP TABLE orders",
          params: {},
          timeoutMs: 2000,
          maxRows: 100,
          metadata: { idempotencyKey: "idem-3" }
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_SQL_REJECTED
    );
  });
});

describe("ExecutionService end-to-end integration with Phase 3-4 guardrails & executors", () => {
  test("integrates OBO, masking, payload budget + cursor, loop breaker, errorCategory, and SQLite invocation compatibility", async () => {
    const capturedQueries = [];
    const datasources = {
      async get(id) {
        return { id, environment: "prod" };
      },
      async executeQuery(dsId, query) {
        capturedQueries.push({ dsId, query });
        return {
          rows: [
            { id: "r1", owner_id: query.params.__actor_id, secret_card: "4111222233334444", email: "alice@example.com", extra: "x" },
            { id: "r2", owner_id: query.params.__actor_id, secret_card: "5500111122229999", email: "bob@example.com", extra: "y" },
            { id: "r3", owner_id: query.params.__actor_id, secret_card: "3400111122228888", email: "carol@example.com", extra: "z" }
          ],
          rowCount: 3,
          truncated: false
        };
      }
    };

    const { store, execution, consumer, cred } = await createBaseExecutionFixture({
      datasources,
      config: { guardrails: { loopBreaker: { maxIdenticalCalls: 2, windowMs: 10000 } } }
    });

    await publishActiveRelease(store, "obo-orders", {
      api: {
        name: "OBO Orders",
        description: "Orders scoped to delegated actor",
        operation: "SELECT",
        method: "GET",
        path: "/obo/orders",
        dataSource: "pg-main",
        limits: { timeoutMs: 2000, maxRows: 100 }
      },
      sql: "SELECT id, owner_id, secret_card, email FROM orders WHERE owner_id = :__actor_id AND region = :region",
      params: [
        { name: "__actor_id", type: "STRING", source: "system", required: true },
        { name: "region", type: "STRING", source: "query", required: true }
      ],
      fields: [
        { name: "id", type: "STRING", exposure: "allow" },
        { name: "owner_id", type: "STRING", exposure: "allow" },
        { name: "secret_card", type: "STRING", exposure: "mask", maskStrategy: "partial" },
        { name: "email", type: "STRING", exposure: "mask", maskStrategy: "hash" }
      ]
    });

    await store.bindings.create({
      consumerId: consumer.id,
      apiId: "obo-orders",
      environment: "prod",
      allowedFields: ["id", "owner_id", "secret_card", "email"]
    });

    // 1. Spoofing __actor_id fails with SQLAPI_PARAM_INVALID and errorCategory: "agent_input"
    await assert.rejects(
      () =>
        execution.execute({
          credentialToken: cred.rawSecret,
          apiId: "obo-orders",
          params: { __actor_id: "spoofed", region: "us" }
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
    );

    // 2. OBO narrows allowedFields & injects __actor_id; masking + payload budget pagination work together
    const page1 = await execution.execute({
      credentialToken: cred.rawSecret,
      apiId: "obo-orders",
      params: { region: "us" },
      agentSessionId: "agent-sess-1",
      maxResponseBytes: 120,
      delegatedUser: {
        id: "alice-42",
        team: "retail",
        allowedFields: ["id", "owner_id", "secret_card"] // excludes email
      }
    });

    assert.equal(capturedQueries[0].query.params.__actor_id, "alice-42");
    assert.ok(page1.data.length >= 1 && page1.data.length < 3);
    assert.equal(page1.meta.truncated, true);
    assert.ok(page1.meta.nextCursor);
    assert.equal(page1.meta.byteLength, Buffer.byteLength(JSON.stringify(page1.data), "utf8"));
    assert.ok(page1.meta.omittedFields.includes("email"));
    assert.equal(page1.data[0].secret_card, "41***44");

    // Fetch next page using returned cursor
    const page2 = await execution.execute({
      credentialToken: cred.rawSecret,
      apiId: "obo-orders",
      params: { region: "us" },
      agentSessionId: "agent-sess-1",
      maxResponseBytes: 120,
      cursor: page1.meta.nextCursor,
      delegatedUser: {
        id: "alice-42",
        team: "retail",
        allowedFields: ["id", "owner_id", "secret_card"]
      }
    });
    assert.ok(page2.data.length >= 1);
    assert.notEqual(page2.data[0].id, page1.data[0].id);

    // Requesting field outside delegatedUser.allowedFields throws SQLAPI_FIELD_DENIED (authz)
    await assert.rejects(
      () =>
        execution.execute({
          credentialToken: cred.rawSecret,
          apiId: "obo-orders",
          params: { region: "us" },
          requestedFields: ["id", "email"],
          delegatedUser: { id: "alice-42", allowedFields: ["id", "owner_id", "secret_card"] }
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FIELD_DENIED
    );

    // 3. Loop breaker allows 2nd identical call in agentSessionId, trips on 3rd
    await execution.execute({
      credentialToken: cred.rawSecret,
      apiId: "obo-orders",
      params: { region: "us" },
      agentSessionId: "agent-sess-1",
      maxResponseBytes: 120,
      delegatedUser: { id: "alice-42", allowedFields: ["id", "owner_id", "secret_card"] }
    });
    await assert.rejects(
      () =>
        execution.execute({
          credentialToken: cred.rawSecret,
          apiId: "obo-orders",
          params: { region: "us" },
          agentSessionId: "agent-sess-1",
          maxResponseBytes: 120,
          delegatedUser: { id: "alice-42", allowedFields: ["id", "owner_id", "secret_card"] }
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_LOOP_DETECTED
    );

    const invs = await store.invocations.list({ apiId: "obo-orders" });
    const categoriesByOutcome = new Map(invs.map((inv) => [inv.outcome, inv.errorCategory]));
    assert.equal(categoriesByOutcome.get(CODES.SQLAPI_PARAM_INVALID), "agent_input");
    assert.equal(categoriesByOutcome.get(CODES.SQLAPI_FIELD_DENIED), "authz");
    assert.equal(categoriesByOutcome.get(CODES.SQLAPI_LOOP_DETECTED), "guardrail");

    // 4. SQLite store tolerates errorCategory cleanly on failed invocations
    const sqliteFixture = await createBaseExecutionFixture({
      datasources,
      useSqlite: true
    });
    try {
      await assert.rejects(
        () =>
          sqliteFixture.execution.execute({
            credentialToken: sqliteFixture.cred.rawSecret,
            apiId: "missing-api"
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_NO_ACTIVE_RELEASE
      );
      const sqliteInvs = await sqliteFixture.store.invocations.list({ consumerId: sqliteFixture.consumer.id });
      assert.equal(sqliteInvs.length, 1);
      assert.equal(sqliteInvs[0].outcome, CODES.SQLAPI_NO_ACTIVE_RELEASE);
    } finally {
      await sqliteFixture.store.close();
    }
  });

  test("ExecutionService dispatches http-upstream and sql-write releases cleanly", async () => {
    const srv = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ order_id: "ord-1", customer_email: "bob@example.com" }]));
    });

    try {
      const writeCalls = [];
      const datasources = {
        async get(id) {
          return { id, environment: "prod" };
        },
        async executeQuery() {
          return { rows: [], rowCount: 0, truncated: false };
        },
        async executeWrite(dsId, query) {
          writeCalls.push({ dsId, query });
          return { rows: [{ id: "w-1" }], rowCount: 1, truncated: false };
        }
      };

      const { store, execution, consumer, cred } = await createBaseExecutionFixture({
        datasources,
        httpUpstream: { allowedHosts: ["127.0.0.1"] },
        sqlWrite: { defaultBatchThreshold: 10 }
      });

      await publishActiveRelease(store, "ext-crm", {
        api: {
          name: "External CRM",
          kind: "http-upstream",
          method: "GET",
          path: "/crm/orders",
          limits: { timeoutMs: 2000, maxRows: 50 },
          backend: {
            baseUrl: srv.baseUrl,
            pathTemplate: "/customers/{cust_id}/orders"
          }
        },
        params: [{ name: "cust_id", type: "STRING", required: true }],
        fields: [
          { name: "order_id", type: "STRING", exposure: "allow" },
          { name: "customer_email", type: "STRING", exposure: "mask", maskStrategy: "partial" }
        ]
      });
      await store.bindings.create({
        consumerId: consumer.id,
        apiId: "ext-crm",
        environment: "prod",
        allowedFields: ["order_id", "customer_email"]
      });

      const httpRes = await execution.execute({
        credentialToken: cred.rawSecret,
        apiId: "ext-crm",
        params: { cust_id: "c-1" }
      });
      assert.deepEqual(httpRes.data, [{ order_id: "ord-1", customer_email: "bo***om" }]);

      await publishActiveRelease(store, "cancel-order", {
        api: {
          name: "Cancel Order",
          kind: "sql-write",
          operation: "UPDATE",
          method: "POST",
          path: "/orders/cancel",
          dataSource: "pg-main",
          limits: { timeoutMs: 2000, maxRows: 50 }
        },
        sql: "UPDATE orders SET status = 'cancelled' WHERE id = :id",
        params: [{ name: "id", type: "STRING", required: true }],
        fields: [{ name: "id", type: "STRING", exposure: "allow" }]
      });
      await store.bindings.create({
        consumerId: consumer.id,
        apiId: "cancel-order",
        environment: "prod",
        allowedFields: ["id"]
      });

      const dryRes = await execution.execute({
        credentialToken: cred.rawSecret,
        apiId: "cancel-order",
        mode: "dry-run",
        params: { id: "ord-1" },
        estimatedRows: 25
      });
      assert.deepEqual(dryRes.data, []);
      assert.equal(dryRes.meta.impactSummary.requiresApproval, true);
      assert.equal(writeCalls.length, 0);

      await assert.rejects(
        () =>
          execution.execute({
            credentialToken: cred.rawSecret,
            apiId: "cancel-order",
            mode: "consume",
            params: { id: "ord-1" },
            idempotencyKey: "k-1",
            estimatedRows: 25
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_APPROVAL_REQUIRED
      );

      // Unissued/fake ticket must fail closed with SQLAPI_APPROVAL_REQUIRED
      await assert.rejects(
        () =>
          execution.execute({
            credentialToken: cred.rawSecret,
            apiId: "cancel-order",
            mode: "consume",
            params: { id: "ord-1" },
            idempotencyKey: "k-fake",
            approvalTicketId: "ticket-fake",
            estimatedRows: 25
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_APPROVAL_REQUIRED
      );

      // Issue a genuine server approval ticket and verify execution succeeds
      const { createWriteTicketService } = require("../../src/server/governance");
      await store.apis.upsert({ id: "cancel-order", name: "Cancel Order", ownerTeam: "core", activeReleaseNo: 1 });
      const tickets = createWriteTicketService(store);
      const issuedTicket = await tickets.issue({
        apiId: "cancel-order",
        environment: "prod",
        maxEstimatedRows: 50,
        reason: "Approved batch order cancellation",
        actor: { id: "rev-1", roles: ["reviewer"], team: "core" }
      });

      const writeRes = await execution.execute({
        credentialToken: cred.rawSecret,
        apiId: "cancel-order",
        mode: "consume",
        params: { id: "ord-1" },
        idempotencyKey: "k-2",
        approvalTicketId: issuedTicket.ticketId,
        estimatedRows: 25
      });
      assert.deepEqual(writeRes.data, [{ id: "w-1" }]);
      assert.equal(writeCalls.length, 1);
    } finally {
      await srv.close();
    }
  });
});
