"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-snapshot-test-secret-key";

const { createMemoryStore } = require("../../src/server/store");
const { createSecretBox } = require("../../src/server/store/crypto");
const { runSnapshotContract } = require("./snapshot-contract");
const { runInstanceCryptoContract } = require("./instance-crypto-contract");
const { queueBlocker, runSnapshotDeadlineContract } = require("./deadline-contract");

const createStore = async ({ secretKey } = {}) => ({
  store: createMemoryStore(secretKey === undefined ? {} : { secretKey }),
  dispose: async () => {}
});

runSnapshotContract({ label: "memory", createStore });

runInstanceCryptoContract({
  label: "memory",
  createStore,
  makeCrypto: (secretKey) => createSecretBox({ secretKey })
});

runSnapshotDeadlineContract({
  label: "memory",
  createStore,
  blockStore: (harness, ms) => queueBlocker(harness.store, ms)
});
