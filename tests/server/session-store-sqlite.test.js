"use strict";

// The SQLite store's Sessions + OneTimeStore namespaces, driven by the shared
// real-store contract (review-05 §2).

const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { createSqliteStore } = require("../../src/server/store");
const { runSessionStoreContract } = require("./session-store-contract");

runSessionStoreContract({
  label: "sqlite",
  async make() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-session-sqlite-"));
    const store = createSqliteStore(path.join(dir, "session-contract.sqlite"), {
      secretKey: crypto.randomBytes(32).toString("hex")
    });
    await store.accounts.create({ id: "u1", name: "Contract User", roles: ["reviewer"], team: "contract", status: "active" });
    return {
      sessions: store.sessions,
      oneTime: store.oneTime,
      accountsGet: (id) => store.accounts.get(id),
      unitOfWork: {
        run: (work) => store.transaction(() => work({ repository: store.sessions, audit: { record: async () => {} } }))
      },
      async close() {
        await store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
  }
});
