"use strict";

// PostgreSQL Sessions + OneTimeStore namespaces against a real server,
// driven by the same contract the memory and SQLite stores run
// (review-05 §2). The real login-flow foundation is exercised over this
// repository too, so the wiring is proven end to end and not only in memory.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

const { Pool } = require("pg");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { getTestPostgresConnection, pgClientConfig, randomSchemaName } = require("./helpers/postgres");
const { runSessionStoreContract } = require("../server/session-store-contract");

const connection = getTestPostgresConnection();

runSessionStoreContract({
  label: "postgres",
  async make() {
    const schema = randomSchemaName("dataapi_sess");
    const admin = new Pool(pgClientConfig(connection));
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    try {
      await store.ready;
      await store.accounts.create({ id: "u1", name: "Contract User", roles: ["reviewer"], team: "contract", status: "active" });
    } catch (error) {
      await store.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
      throw error;
    }
    return {
      sessions: store.sessions,
      oneTime: store.oneTime,
      accountsGet: (id) => store.accounts.get(id),
      unitOfWork: {
        run: (work) => store.transaction(() => work({ repository: store.sessions, audit: { record: async () => {} } }))
      },
      async close() {
        try {
          await store.close();
        } catch {
          await store.close();
        }
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.end();
      }
    };
  }
});
