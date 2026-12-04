"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createExecutionService } = require("../../src/server/execution");
const {
  createAuthoringMcpService,
  introspectDatasourceSchema,
  AUTHORING_TOOL_NAMES
} = require("../../src/control-plane/authoring");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

function sampleDefinition(overrides = {}) {
  return {
    api: {
      name: "Team A Accounts",
      description: "Read account balances for Team A",
      operation: "SELECT",
      method: "GET",
      path: "/team-a/accounts",
      dataSource: "pg-main",
      environment: "prod",
      limits: { timeoutMs: 3000, maxRows: 100 },
      ...(overrides.api || {})
    },
    sql:
      overrides.sql !== undefined
        ? overrides.sql
        : "SELECT account_id, balance, customer_tax_id FROM accounts WHERE customer_id = :customer_id",
    params:
      overrides.params !== undefined
        ? overrides.params
        : [{ name: "customer_id", type: "STRING", required: true, description: "Customer ID" }],
    fields:
      overrides.fields !== undefined
        ? overrides.fields
        : [
            { name: "account_id", type: "STRING", permission: "Allowed" },
            { name: "balance", type: "NUMERIC", permission: "Allowed" },
            { name: "customer_tax_id", type: "STRING", permission: "Denied", sensitive: true }
          ]
  };
}

async function setupAuthoringEnv() {
  const mockPg = createMockPgAdapter();
  const store = createMemoryStore();
  const identity = createIdentityService(store);
  const publication = createPublicationService(store);
  const datasources = createDataSourceRegistry(store, {
    allowedHosts: ["127.0.0.1", "localhost"],
    isDevInsecure: true,
    datasourceAdapters: { postgresql: mockPg }
  });
  const execution = createExecutionService({ store, identity, datasources });
  const authoringMcp = createAuthoringMcpService({
    store,
    identity,
    publication,
    execution,
    datasources,
    config: { environment: "prod" }
  });

  // Register datasources with real-looking connection secrets to ensure zero leakage.
  await datasources.register({
    id: "pg-main",
    name: "Main Postgres",
    dialect: "postgresql",
    environment: "prod",
    connection: { host: "127.0.0.1", port: 5432, database: "prod_db", user: "svc", password: "super-secret-pg-password" }
  });
  await datasources.register({
    id: "pg-dev",
    name: "Dev Postgres",
    dialect: "postgresql",
    environment: "dev",
    connection: { host: "127.0.0.1", port: 5432, database: "dev_db", user: "svc", password: "dev-secret-password" }
  });

  mockPg.seedMockTable("pg-main", "accounts", [
    { account_id: "ACC-1", customer_id: "CUST-1", balance: "1200.50", customer_tax_id: "TAX-SECRET-1" },
    { account_id: "ACC-2", customer_id: "CUST-2", balance: "300.00", customer_tax_id: "TAX-SECRET-2" }
  ]);

  mockPg.seedMockTable("pg-main", "information_schema.columns", [
    {
      table_schema: "public",
      table_name: "accounts",
      column_name: "account_id",
      data_type: "character varying",
      is_nullable: "NO",
      column_default: null,
      ordinal_position: 1
    },
    {
      table_schema: "public",
      table_name: "accounts",
      column_name: "balance",
      data_type: "numeric",
      is_nullable: "NO",
      column_default: "0",
      ordinal_position: 2
    },
    {
      table_schema: "analytics",
      table_name: "daily_totals",
      column_name: "day",
      data_type: "date",
      is_nullable: "NO",
      column_default: null,
      ordinal_position: 1
    }
  ]);

  // Accounts & tokens
  await identity.createAccount({
    id: "dev-team-a",
    name: "Dev Team A",
    kind: "service",
    roles: [ROLES.DEVELOPER_OWNER],
    team: "team-a"
  });
  await identity.createAccount({
    id: "dev-team-b",
    name: "Dev Team B",
    kind: "service",
    roles: [ROLES.DEVELOPER_OWNER],
    team: "team-b"
  });
  await identity.createAccount({
    id: "rev-team-a",
    name: "Reviewer Team A",
    kind: "service",
    roles: [ROLES.REVIEWER],
    team: "team-a"
  });
  await identity.createAccount({
    id: "api-admin-1",
    name: "API Admin",
    kind: "service",
    roles: [ROLES.API_ADMIN],
    team: "platform"
  });
  await identity.createAccount({
    id: "plat-admin-1",
    name: "Platform Admin",
    kind: "service",
    roles: [ROLES.PLATFORM_ADMIN],
    team: "platform"
  });
  await identity.createAccount({
    id: "auditor-1",
    name: "Auditor",
    kind: "service",
    roles: [ROLES.AUDITOR],
    team: "audit"
  });

  const devAToken = (await identity.issueAuthorToken({ accountId: "dev-team-a" })).rawToken;
  const devBToken = (await identity.issueAuthorToken({ accountId: "dev-team-b" })).rawToken;
  const revAToken = (await identity.issueAuthorToken({ accountId: "rev-team-a" })).rawToken;
  const apiAdminToken = (await identity.issueAuthorToken({ accountId: "api-admin-1" })).rawToken;
  const platAdminToken = (await identity.issueAuthorToken({ accountId: "plat-admin-1" })).rawToken;
  const auditorToken = (await identity.issueAuthorToken({ accountId: "auditor-1" })).rawToken;

  // Consumer agent & dapi_ credential
  const consumer = await identity.createConsumer({
    id: "agent-consumer",
    name: "Consumer Agent",
    kind: "agent",
    team: "team-a",
    responsiblePerson: "dev-team-a"
  });
  const consumerCred = await identity.issueConsumerCredential(consumer.id, { name: "Consumer Key" });

  return {
    store,
    identity,
    publication,
    execution,
    datasources,
    mockPg,
    authoringMcp,
    tokens: {
      devA: devAToken,
      devB: devBToken,
      revA: revAToken,
      apiAdmin: apiAdminToken,
      platAdmin: platAdminToken,
      auditor: auditorToken,
      consumer: consumerCred.rawSecret
    }
  };
}

describe("Phase 3 Authoring MCP service & schema introspection", () => {
  test("protocol handshake (server/discover, initialize, notifications/initialized) and strict absence of approve/activate/rollback", async () => {
    const { authoringMcp, tokens } = await setupAuthoringEnv();

    const discover = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      protocolVersion: "2026-07-28",
      message: { jsonrpc: "2.0", id: 1, method: "server/discover" }
    });
    assert.equal(discover.result.resultType, "complete");
    assert.ok(Array.isArray(discover.result.supportedVersions));
    assert.ok(discover.result.supportedVersions.includes("2026-07-28"));

    const init = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" }
      }
    });
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.equal(init.result.serverInfo.name, "dataapi-studio-authoring-mcp");

    const ack = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: { jsonrpc: "2.0", method: "notifications/initialized" }
    });
    assert.equal(ack, null);

    const listRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      protocolVersion: "2026-07-28",
      message: { jsonrpc: "2.0", id: 3, method: "tools/list" }
    });
    assert.equal(listRes.result.resultType, "complete");
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, AUTHORING_TOOL_NAMES);
    assert.equal(toolNames.length, 6);

    for (const forbidden of ["approve", "activate", "rollback", "author_approve", "author_activate", "author_rollback"]) {
      assert.ok(!toolNames.includes(forbidden), `must never expose '${forbidden}'`);
      const callForbidden = await authoringMcp.handleMessage({
        credentialToken: tokens.platAdmin,
        message: {
          jsonrpc: "2.0",
          id: `forbid-${forbidden}`,
          method: "tools/call",
          params: { name: forbidden, arguments: {} }
        }
      });
      assert.equal(callForbidden.result.isError, true);
      assert.equal(callForbidden.result.error.code, CODES.SQLAPI_FORBIDDEN);
    }
  });

  test("rejects dapi_ consumer credentials, consumer actor shapes, and invalid/missing credentials", async () => {
    const { authoringMcp, tokens } = await setupAuthoringEnv();

    await assert.rejects(
      () =>
        authoringMcp.handleMessage({
          credentialToken: tokens.consumer,
          message: { jsonrpc: "2.0", id: 1, method: "tools/list" }
        }),
      (err) => err.code === CODES.SQLAPI_FORBIDDEN
    );

    await assert.rejects(
      () =>
        authoringMcp.handleMessage({
          credentialToken: "dpat_invalid_token_value",
          message: { jsonrpc: "2.0", id: 2, method: "tools/list" }
        }),
      (err) => err.code === CODES.SQLAPI_UNAUTHENTICATED
    );

    await assert.rejects(
      () =>
        authoringMcp.handleMessage({
          message: { jsonrpc: "2.0", id: 3, method: "tools/list" }
        }),
      (err) => err.code === CODES.SQLAPI_UNAUTHENTICATED
    );

    await assert.rejects(
      () =>
        authoringMcp.handleMessage({
          actor: { consumerId: "agent-consumer", id: "agent-consumer", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" },
          message: { jsonrpc: "2.0", id: 4, method: "tools/list" }
        }),
      (err) => err.code === CODES.SQLAPI_FORBIDDEN
    );

    // Verified human actor object without raw token is accepted
    const humanRes = await authoringMcp.handleMessage({
      actor: { id: "human-dev", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" },
      message: { jsonrpc: "2.0", id: 5, method: "tools/list" }
    });
    assert.equal(humanRes.result.tools.length, 6);
  });

  test("1 & 2: author_list_datasources and author_inspect_schema return metadata without secrets and support adapters", async () => {
    const { authoringMcp, datasources, tokens } = await setupAuthoringEnv();

    const listRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "author_list_datasources", arguments: {} }
      }
    });
    assert.equal(listRes.result.isError, false);
    const allDs = listRes.result.structuredContent.datasources;
    assert.equal(allDs.length, 2);
    for (const ds of allDs) {
      assert.deepEqual(Object.keys(ds).sort(), ["dialect", "environment", "id", "name", "status"]);
      assert.equal(ds.connection, undefined);
      assert.equal(ds.password, undefined);
    }
    assert.ok(!JSON.stringify(listRes).includes("super-secret-pg-password"));

    const devOnlyRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "author_list_datasources", arguments: { environment: "dev" } }
      }
    });
    assert.equal(devOnlyRes.result.structuredContent.datasources.length, 1);
    assert.equal(devOnlyRes.result.structuredContent.datasources[0].id, "pg-dev");

    // Introspect via mock-datasource information_schema query
    const schemaAllRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "author_inspect_schema", arguments: { dataSourceId: "pg-main" } }
      }
    });
    assert.equal(schemaAllRes.result.isError, false);
    const intro = schemaAllRes.result.structuredContent;
    assert.equal(intro.source, "information_schema");
    assert.equal(intro.tables.length, 2);
    assert.equal(intro.tables[0].schema, "analytics");
    assert.equal(intro.tables[1].schema, "public");
    assert.equal(intro.tables[1].name, "accounts");
    assert.equal(intro.tables[1].columns.length, 2);
    assert.equal(intro.tables[1].columns[0].nullable, false);

    // Filtered by schema & table
    const filteredRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "author_inspect_schema",
          arguments: { dataSourceId: "pg-main", schema: "public", table: "accounts" }
        }
      }
    });
    assert.equal(filteredRes.result.isError, false);
    assert.equal(filteredRes.result.structuredContent.tables.length, 1);
    assert.equal(filteredRes.result.structuredContent.tables[0].name, "accounts");

    // Adapter-provided introspectSchema hook + MySQL uppercase column normalization fallback
    const customDatasources = {
      async get(id) {
        if (id === "mysql-custom") {
          return { id: "mysql-custom", name: "MySQL Custom", dialect: "mysql", environment: "prod", status: "connected" };
        }
        if (id === "mysql-info") {
          return { id: "mysql-info", name: "MySQL Info", dialect: "mysql", environment: "prod", status: "connected" };
        }
        return datasources.get(id);
      },
      async list() {
        return [];
      },
      async introspectSchema(dsId, { schema, table }) {
        return {
          tables: [
            {
              schema: schema || "billing",
              name: table || "invoices",
              type: "BASE TABLE",
              columns: [{ name: "invoice_id", dataType: "bigint", nullable: false }]
            }
          ],
          truncated: false
        };
      },
      async executeQuery() {
        return { rows: [] };
      }
    };
    const adapterOut = await introspectDatasourceSchema({
      datasources: customDatasources,
      dataSourceId: "mysql-custom",
      schema: "billing"
    });
    assert.equal(adapterOut.source, "adapter");
    assert.equal(adapterOut.dialect, "mysql");
    assert.equal(adapterOut.tables[0].name, "invoices");

    // Direct MySQL information_schema path (without introspectSchema hook)
    const mysqlInfoResult = await introspectDatasourceSchema({
      datasources: {
        async get() {
          return { id: "mysql-info", name: "MySQL Info", dialect: "mysql", environment: "prod", status: "connected" };
        },
        async list() {
          return [];
        },
        async executeQuery(dsId, req) {
          assert.equal(dsId, "mysql-info");
          assert.equal(req.timeoutMs, 3000);
          assert.equal(req.maxRows, 200);
          assert.ok(req.sql.includes("'performance_schema'"));
          assert.equal(req.params.schema, "billing");
          return {
            rows: [
              {
                TABLE_SCHEMA: "billing",
                TABLE_NAME: "ledgers",
                COLUMN_NAME: "ledger_id",
                DATA_TYPE: "varchar",
                IS_NULLABLE: "YES",
                COLUMN_DEFAULT: null,
                ORDINAL_POSITION: 1
              }
            ],
            truncated: false
          };
        }
      },
      dataSourceId: "mysql-info",
      schema: "billing"
    });
    assert.equal(mysqlInfoResult.source, "information_schema");
    assert.equal(mysqlInfoResult.tables[0].schema, "billing");
    assert.equal(mysqlInfoResult.tables[0].columns[0].name, "ledger_id");
    assert.equal(mysqlInfoResult.tables[0].columns[0].nullable, true);
  });

  test("3: author_validate_definition validates SQL, params, and risk without mutating store state", async () => {
    const { authoringMcp, store, tokens } = await setupAuthoringEnv();

    const beforeApis = (await store.apis.list()).length;
    const beforeCandidates = (await store.candidates.list()).length;

    // Valid definition
    const validRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "author_validate_definition",
          arguments: sampleDefinition()
        }
      }
    });
    assert.equal(validRes.result.isError, false);
    assert.equal(validRes.result.structuredContent.valid, true);
    assert.equal(validRes.result.structuredContent.risk.outcome, "Passed");

    // Write SQL rejected + blocked
    const writeRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "author_validate_definition",
          arguments: sampleDefinition({
            sql: "DELETE FROM accounts WHERE customer_id = :customer_id"
          })
        }
      }
    });
    assert.equal(writeRes.result.isError, false);
    assert.equal(writeRes.result.structuredContent.valid, false);
    assert.equal(writeRes.result.structuredContent.risk.outcome, "Block");

    // Invalid param definition caught
    const badParamRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "author_validate_definition",
          arguments: sampleDefinition({
            params: [{ name: "customer_id", type: "INTEGER", min: 50, max: 10 }]
          })
        }
      }
    });
    assert.equal(badParamRes.result.isError, false);
    assert.equal(badParamRes.result.structuredContent.valid, false);
    assert.ok(badParamRes.result.structuredContent.paramErrors.length > 0);

    // Sensitive field exposed triggers R2 Approval risk
    const sensitiveRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: {
          name: "author_validate_definition",
          arguments: sampleDefinition({
            fields: [
              { name: "account_id", type: "STRING", permission: "Allowed" },
              { name: "balance", type: "NUMERIC", permission: "Allowed" },
              { name: "customer_tax_id", type: "STRING", permission: "Allowed", sensitive: true }
            ]
          })
        }
      }
    });
    assert.equal(sensitiveRes.result.isError, false);
    assert.equal(sensitiveRes.result.structuredContent.risk.outcome, "Approval");
    assert.ok(sensitiveRes.result.structuredContent.risk.approverRoles.includes(ROLES.REVIEWER));

    // Verify zero state mutations
    assert.equal((await store.apis.list()).length, beforeApis);
    assert.equal((await store.candidates.list()).length, beforeCandidates);
  });

  test("4, 5, 6 & cross-team isolation: propose, debug, and impact enforce team boundaries and global admin scope", async () => {
    const { authoringMcp, store, tokens } = await setupAuthoringEnv();

    // Team A developer proposes candidate via authoring_mcp
    const proposeRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "author_propose_candidate",
          arguments: {
            apiId: "team-a-accounts",
            definition: sampleDefinition()
          }
        }
      }
    });
    assert.equal(proposeRes.result.isError, false);
    const candidate = proposeRes.result.structuredContent.candidate;
    assert.equal(candidate.apiId, "team-a-accounts");
    assert.equal(candidate.proposedVia, "authoring_mcp");
    assert.equal(candidate.state, "Ready");

    // Cross-team developer (Team B) CANNOT propose to Team A's API
    const crossPropose = await authoringMcp.handleMessage({
      credentialToken: tokens.devB,
      message: {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "author_propose_candidate",
          arguments: {
            apiId: "team-a-accounts",
            definition: sampleDefinition()
          }
        }
      }
    });
    assert.equal(crossPropose.result.isError, true);
    assert.equal(crossPropose.result.error.code, CODES.SQLAPI_FORBIDDEN);

    // Team A developer debugs Team A's API (Denied field omitted)
    const debugRes = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "author_debug_api",
          arguments: {
            apiId: "team-a-accounts",
            params: { customer_id: "CUST-1" }
          }
        }
      }
    });
    assert.equal(debugRes.result.isError, false);
    assert.equal(debugRes.result.structuredContent.status, "200 OK");
    assert.deepEqual(debugRes.result.structuredContent.resultRows, [
      { account_id: "ACC-1", customer_id: "CUST-1", balance: "1200.50" }
    ]);
    assert.deepEqual(debugRes.result.structuredContent.omittedFields, ["customer_tax_id"]);

    // Cross-team developer (Team B) CANNOT debug Team A's API
    const crossDebug = await authoringMcp.handleMessage({
      credentialToken: tokens.devB,
      message: {
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: {
          name: "author_debug_api",
          arguments: { apiId: "team-a-accounts", params: { customer_id: "CUST-1" } }
        }
      }
    });
    assert.equal(crossDebug.result.isError, true);
    assert.equal(crossDebug.result.error.code, CODES.SQLAPI_FORBIDDEN);

    // api-admin CAN debug globally across teams
    const adminDebug = await authoringMcp.handleMessage({
      credentialToken: tokens.apiAdmin,
      message: {
        jsonrpc: "2.0",
        id: 34,
        method: "tools/call",
        params: {
          name: "author_debug_api",
          arguments: { apiId: "team-a-accounts", params: { customer_id: "CUST-2" } }
        }
      }
    });
    assert.equal(adminDebug.result.isError, false);
    assert.deepEqual(adminDebug.result.structuredContent.resultRows, [
      { account_id: "ACC-2", customer_id: "CUST-2", balance: "300.00" }
    ]);

    // Cross-team developer (Team B) CANNOT validate against Team A's existing apiId
    const crossValidate = await authoringMcp.handleMessage({
      credentialToken: tokens.devB,
      message: {
        jsonrpc: "2.0",
        id: "cross-val",
        method: "tools/call",
        params: {
          name: "author_validate_definition",
          arguments: { apiId: "team-a-accounts", ...sampleDefinition() }
        }
      }
    });
    assert.equal(crossValidate.result.isError, true);
    assert.equal(crossValidate.result.error.code, CODES.SQLAPI_FORBIDDEN);

    // Non-existent API returns SQLAPI_NOT_FOUND
    const missingDebug = await authoringMcp.handleMessage({
      credentialToken: tokens.platAdmin,
      message: {
        jsonrpc: "2.0",
        id: 35,
        method: "tools/call",
        params: {
          name: "author_debug_api",
          arguments: { apiId: "does-not-exist" }
        }
      }
    });
    assert.equal(missingDebug.result.isError, true);
    assert.equal(missingDebug.result.error.code, CODES.SQLAPI_NOT_FOUND);

    // Team A developer and Team A reviewer CAN view candidate impact
    const devImpact = await authoringMcp.handleMessage({
      credentialToken: tokens.devA,
      message: {
        jsonrpc: "2.0",
        id: 36,
        method: "tools/call",
        params: {
          name: "author_get_candidate_impact",
          arguments: { candidateId: candidate.id }
        }
      }
    });
    assert.equal(devImpact.result.isError, false);
    assert.equal(devImpact.result.structuredContent.api.id, "team-a-accounts");
    assert.equal(devImpact.result.structuredContent.api.ownerTeam, "team-a");

    const revImpact = await authoringMcp.handleMessage({
      credentialToken: tokens.revA,
      message: {
        jsonrpc: "2.0",
        id: 37,
        method: "tools/call",
        params: {
          name: "author_get_candidate_impact",
          arguments: { candidateId: candidate.id }
        }
      }
    });
    assert.equal(revImpact.result.isError, false);
    assert.equal(revImpact.result.structuredContent.api.id, "team-a-accounts");

    // Cross-team developer (Team B) CANNOT view Team A candidate impact
    const crossImpact = await authoringMcp.handleMessage({
      credentialToken: tokens.devB,
      message: {
        jsonrpc: "2.0",
        id: 38,
        method: "tools/call",
        params: {
          name: "author_get_candidate_impact",
          arguments: { candidateId: candidate.id }
        }
      }
    });
    assert.equal(crossImpact.result.isError, true);
    assert.equal(crossImpact.result.error.code, CODES.SQLAPI_FORBIDDEN);

    // Auditor CANNOT call authoring tools and sees 0 tools
    const auditorList = await authoringMcp.handleMessage({
      credentialToken: tokens.auditor,
      message: { jsonrpc: "2.0", id: 39, method: "tools/list" }
    });
    assert.equal(auditorList.result.tools.length, 0);

    const auditorImpact = await authoringMcp.handleMessage({
      credentialToken: tokens.auditor,
      message: {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: { name: "author_get_candidate_impact", arguments: { candidateId: candidate.id } }
      }
    });
    assert.equal(auditorImpact.result.isError, true);
    assert.equal(auditorImpact.result.error.code, CODES.SQLAPI_FORBIDDEN);

    // Candidate was never activated or released
    assert.equal(await store.releases.getActive("team-a-accounts", "prod"), null);
  });
});
