"use strict";

// The memory store's Sessions + OneTimeStore namespaces, driven by the shared
// real-store contract (review-05 §2).

const crypto = require("node:crypto");
const { createMemoryStore } = require("../../src/server/store");
const { runSessionStoreContract } = require("./session-store-contract");

runSessionStoreContract({
  label: "memory",
  async make() {
    const store = createMemoryStore({ secretKey: crypto.randomBytes(32).toString("hex") });
    await store.accounts.create({ id: "u1", name: "Contract User", roles: ["reviewer"], team: "contract", status: "active" });
    return {
      sessions: store.sessions,
      oneTime: store.oneTime,
      accountsGet: (id) => store.accounts.get(id),
      unitOfWork: {
        run: (work) => store.transaction(() => work({ repository: store.sessions, audit: { record: async () => {} } }))
      },
      async close() {
        if (typeof store.close === "function") await store.close();
      }
    };
  }
});
