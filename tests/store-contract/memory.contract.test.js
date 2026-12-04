"use strict";

// Runs the shared Store contract against the in-memory store. There is no
// per-backend configuration: every case must pass on every backend
// (review-15 C01), so a divergence fails here and is fixed in the store.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-store-contract-secret-key";

const { createMemoryStore } = require("../../src/server/store");
const { runStoreContract } = require("./contract");

runStoreContract({
  label: "memory",
  expectedKind: "memory",
  createStore: async () => ({
    store: createMemoryStore(),
    dispose: async () => {}
  })
});
