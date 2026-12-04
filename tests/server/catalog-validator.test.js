"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createCatalogService } = require("../../src/server/catalog");
const { loadDataset, createFixtureRepository } = require("../fixtures/catalog/fixture-repository");

// The real validator is installed in an isolated tool directory. Tests use it
// as-is; there is no in-repo lightweight substitute. If it is missing the test
// fails with the exact install command instead of skipping.
const VALIDATOR_DIR = path.join(__dirname, "..", "..", "tools", "openapi-validator");
const VALIDATOR_VERSION = "2.11.0";

const INFO = { title: "DataAPI Studio", version: "1.0.0", description: "Consumer-scoped catalog" };
const SERVERS = [{ url: "https://api.internal.example" }];

const SCENARIOS = [
  { consumer: "app-alpha", credential: "cred-alpha", environment: "prod" },
  { consumer: "app-alpha", credential: "cred-alpha", environment: "dev" },
  { consumer: "app-beta", credential: "cred-beta", environment: "prod" },
  { consumer: "app-empty-allow", credential: "cred-empty", environment: "prod" }
];

function loadValidator() {
  const manifestPath = path.join(VALIDATOR_DIR, "node_modules", "@seriousme", "openapi-schema-validator", "package.json");
  if (!fs.existsSync(manifestPath)) {
    assert.fail(
      `real OpenAPI validator is not installed; run: cd tools/openapi-validator && npm install (pinned @seriousme/openapi-schema-validator@${VALIDATOR_VERSION})`
    );
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const pinned = JSON.parse(fs.readFileSync(path.join(VALIDATOR_DIR, "package.json"), "utf8"));
  return {
    installedVersion: manifest.version,
    pinnedVersion: pinned.dependencies["@seriousme/openapi-schema-validator"],
    Validator: require(path.join(VALIDATOR_DIR, "node_modules", "@seriousme", "openapi-schema-validator")).Validator
  };
}

function setup() {
  const fixture = createFixtureRepository(loadDataset());
  return createCatalogService(fixture.repository, { info: INFO, servers: SERVERS });
}

test("catalog: the pinned real validator is installed at the recorded version", () => {
  const { installedVersion, pinnedVersion } = loadValidator();
  assert.equal(pinnedVersion, VALIDATOR_VERSION);
  assert.equal(installedVersion, VALIDATOR_VERSION);

  // The clean-install path must be reproducible without the project package.
  const lock = JSON.parse(fs.readFileSync(path.join(VALIDATOR_DIR, "package-lock.json"), "utf8"));
  const locked = lock.packages["node_modules/@seriousme/openapi-schema-validator"].version;
  assert.equal(locked, VALIDATOR_VERSION);
  assert.ok(fs.existsSync(path.join(VALIDATOR_DIR, "install.js")), "an isolated install script must exist");
});

test("catalog: every generated fixture document passes the real OpenAPI 3.1 validator", async () => {
  const { Validator } = loadValidator();
  const catalog = setup();
  const validator = new Validator({ version: 3.1 });

  for (const scenario of SCENARIOS) {
    const document = await catalog.getDocument(scenario);
    const result = await validator.validate(document);
    assert.equal(
      result.valid,
      true,
      `${scenario.consumer}/${scenario.environment} failed validation: ${JSON.stringify(result.errors)}`
    );
  }
});

test("catalog: the validator actually rejects a corrupted document", async () => {
  const { Validator } = loadValidator();
  const catalog = setup();
  const validator = new Validator({ version: 3.1 });

  const valid = await catalog.getDocument({ consumer: "app-alpha", credential: "cred-alpha", environment: "prod" });
  assert.equal((await validator.validate(valid)).valid, true);

  const corrupt = JSON.parse(JSON.stringify(valid));
  delete corrupt.info.version;
  const result = await validator.validate(corrupt);
  assert.equal(result.valid, false);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
  assert.ok(JSON.stringify(result.errors).includes("info"));
});
