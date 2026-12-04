const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStoreFromConfig } = require("../../src/server");
const { loadServerConfig } = require("../../src/server/config");
const { createSecretBox } = require("../../src/server/store/crypto");

const bin = path.join(__dirname, "../../src/cli/bin.js");

// Startup requires at least 32 characters per secret in production
// (src/server/index.js), so the fixtures use realistic lengths.
const BOOTSTRAP_SECRET = "cli-custom-secret-key-".padEnd(40, "a");
const BOOTSTRAP_PARAM = "cli-custom-param-key-".padEnd(40, "b");
const CUSTOM_SECRET = "custom-store-key-".padEnd(40, "c");
const CUSTOM_PARAM = "custom-param-key-".padEnd(40, "d");
const DEFAULT_SECRET = "default-key-should-not-be-used".padEnd(40, "z");

function runCli(cwd, args, env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [bin, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.on("close", (status) => resolve({ status, stdout, stderr }));
    proc.on("error", reject);
  });
}

describe("A02 CLI store secret wiring", () => {
  test("server bootstrap runs in production with only custom secret env vars", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-cli-secrets-"));
    const dbPath = path.join(tmp, "cli.sqlite");
    const configPath = path.join(tmp, "server.yaml");
    const tokenFile = path.join(tmp, "admin.token");
    fs.writeFileSync(
      configPath,
      `store:\n  type: sqlite\n  path: "${dbPath.replace(/\\/g, "\\\\")}"\n` +
        `secrets:\n  secretKeyEnv: CUSTOM_SECRET_KEY\n  paramHashKeyEnv: CUSTOM_PARAM_HASH_KEY\n`
    );

    const env = { ...process.env, NODE_ENV: "production", CUSTOM_SECRET_KEY: BOOTSTRAP_SECRET, CUSTOM_PARAM_HASH_KEY: BOOTSTRAP_PARAM };
    delete env.DATAAPI_SECRET_KEY;
    delete env.DATAAPI_PARAM_HASH_KEY;

    try {
      const first = await runCli(tmp, ["server", "bootstrap", "--config", configPath, "--admin", "cli-admin", "--token-file", tokenFile], env);
      assert.equal(first.status, 0, `bootstrap failed: ${first.stderr}${first.stdout}`);
      assert.ok(fs.existsSync(tokenFile), "token file must be written");
      assert.match(fs.readFileSync(tokenFile, "utf8"), /^dpat_/);

      const second = await runCli(tmp, ["server", "bootstrap", "--config", configPath, "--admin", "cli-admin"], env);
      assert.equal(second.status, 1, "second bootstrap must fail because the account already exists");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });

  test("createStoreFromConfig (shared with CLI) encrypts with the configured key only", async () => {
    const env = {
      NODE_ENV: "production",
      DATAAPI_SECRET_KEY: DEFAULT_SECRET,
      CUSTOM_SECRET_KEY: CUSTOM_SECRET,
      CUSTOM_PARAM_HASH_KEY: CUSTOM_PARAM
    };
    const loaded = loadServerConfig(null, env);
    const config = {
      ...loaded.config,
      store: { type: "memory" },
      secrets: { secretKeyEnv: "CUSTOM_SECRET_KEY", paramHashKeyEnv: "CUSTOM_PARAM_HASH_KEY" }
    };
    const store = createStoreFromConfig(config, env);
    try {
      await store.datasources.create({
        id: "cli-ds",
        name: "CLI DS",
        dialect: "postgresql",
        connection: { host: "127.0.0.1", port: 5432, password: "cli-secret" }
      });
      const record = await store.datasources.get("cli-ds");
      assert.equal(record.connection.password, "cli-secret");

      const custom = createSecretBox({ secretKey: CUSTOM_SECRET, nodeEnv: "production" });
      assert.ok(custom.decryptSecret(record.connectionEnc).includes("cli-secret"));

      const fallback = createSecretBox({ secretKey: DEFAULT_SECRET, nodeEnv: "production" });
      await assert.rejects(async () => fallback.decryptSecret(record.connectionEnc));
    } finally {
      if (typeof store.close === "function") await store.close();
    }
  });
});
