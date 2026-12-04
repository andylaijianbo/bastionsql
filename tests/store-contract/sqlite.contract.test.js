"use strict";

// Runs the shared Store contract against the SQLite store. Every case must pass
// on every backend (review-15 C01): the single-connection read blocking is an
// allowed isolation implementation and is exercised, not skipped.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-store-contract-secret-key";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { runStoreContract } = require("./contract");

runStoreContract({
  label: "sqlite",
  expectedKind: "sqlite",
  async createStore() {
    // The temporary directory is created by this process and is the only path
    // ever removed; the OS temp root and sibling directories are never touched.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-contract-sqlite-"));
    let store = null;
    try {
      store = createSqliteStore(path.join(dir, "contract.sqlite"));
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return {
      store,
      async dispose() {
        try {
          await store.close();
        } finally {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
      }
    };
  }
});
