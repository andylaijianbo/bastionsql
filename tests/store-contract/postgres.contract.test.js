"use strict";

// Runs the shared Store contract against a real PostgreSQL server. There is no
// in-memory substitute: when DATAAPI_TEST_PG_URL is missing the file fails
// loudly instead of skipping, so a green run always means a real server ran.
//
// Resource ownership (review-15 C02): a failed migration still closes the store
// before the schema is dropped, and every cleanup stage runs in its own finally
// so a drop failure can never leak the admin pool.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-store-contract-secret-key";

const { Pool } = require("pg");
const { createPostgresStore } = require("../../src/server/store/postgres");
const {
  createSchema,
  dropSchema,
  getTestPostgresConnection,
  hasTestPostgresEnv,
  pgClientConfig,
  randomSchemaName
} = require("../integration/helpers/postgres");
const { runStoreContract } = require("./contract");

if (!hasTestPostgresEnv()) {
  throw new Error(
    "DATAAPI_TEST_PG_URL is required for the PostgreSQL store contract. " +
      'Run `npm run test:postgres -- "tests/store-contract/**/*.test.js"`.'
  );
}

const connection = getTestPostgresConnection();

runStoreContract({
  label: "postgres",
  expectedKind: "postgres",
  async createStore() {
    const admin = new Pool(pgClientConfig(connection, { max: 2 }));
    const schema = randomSchemaName("dataapi_contract");
    let store = null;
    try {
      await createSchema(admin, schema);
      store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 4 });
      await store.ready;
    } catch (error) {
      if (store) await store.close().catch(() => {});
      await dropSchema(admin, schema).catch(() => {});
      await admin.end().catch(() => {});
      throw error;
    }
    return {
      store,
      async dispose() {
        try {
          await store.close();
        } finally {
          try {
            await dropSchema(admin, schema);
          } finally {
            await admin.end();
          }
        }
      }
    };
  }
});
