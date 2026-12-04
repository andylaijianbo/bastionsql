"use strict";

/**
 * Review-150: dedicated private verification for the transfer service fixture.
 *
 * It proves the fixture itself is legitimate and that the normalized comparison
 * detects different content. It does NOT simulate the formal migrate/restore and
 * never claims that migration succeeded.
 *
 * This file lives in `tests/store-transfer-fixture/`, outside the default
 * PostgreSQL test patterns (which are frozen), so it is run explicitly:
 *   node scripts/run-pg-tests.js --embedded tests/store-transfer-fixture/transfer-fixture.test.js
 */

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-transfer-fixture-secret-key";
process.env.DATAAPI_PARAM_HASH_KEY =
  process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-transfer-fixture-param-hash-key-32b";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");

const { createSecretBox } = require("../../src/server/store/crypto");
const { getTestPostgresConnection, withTestSchema } = require("../integration/helpers/postgres");
const {
  COLLECTIONS,
  HISTORY,
  TRANSFER_FIXTURE,
  buildTransferFixture,
  compareSnapshots,
  createAdminPool,
  withTransferFixture
} = require("./fixture");

const connection = getTestPostgresConnection();
const SOURCE_KEY = "transfer-fixture-source-key-32-bytes-aaaa";
const TARGET_KEY = "transfer-fixture-target-key-32-bytes-cccc";
const WRONG_KEY = "transfer-fixture-wrong-key-32-bytes-dddd";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const VERIFY_SQL_BUDGET_MS = 20000;
const VERIFY_END_BUDGET_MS = 15000;

function withDeadline(promise, timeoutMs, label, cause) {
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} did not complete within ${timeoutMs}ms`);
      error.timedOut = true;
      if (cause !== undefined) error.cause = cause;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Recorded fixture close: never an empty catch, never an unbounded wait. */
async function closeRecorded(fixture, label, cleanupErrors) {
  try {
    await fixture.close();
  } catch (error) {
    cleanupErrors.push(
      new Error(`${label}: ${error && error.message ? error.message : String(error)}`, { cause: error })
    );
  }
}

/** Read-only verification pool with bounded SQL and a recorded, bounded end. */
async function withVerificationPool(run) {
  const pool = createAdminPool(connection);
  let mainError;
  let result;
  try {
    result = await run(pool);
  } catch (error) {
    mainError = error;
  }
  const cleanupErrors = [];
  try {
    await withDeadline(pool.end(), VERIFY_END_BUDGET_MS, "verification pool end");
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (mainError !== undefined && mainError !== null) {
    if (cleanupErrors.length > 0) mainError.cleanupErrors = cleanupErrors;
    throw mainError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "verification pool end failed");
  }
  return result;
}

function assertCompleteFixture(fixture) {
  const snapshot = fixture.snapshot;
  for (const name of COLLECTIONS) {
    assert.ok(Array.isArray(snapshot.collections[name]), `${name} must be an array`);
    assert.ok(snapshot.collections[name].length > 0, `${name} must contain data`);
  }
  assert.ok(
    snapshot.collections.invocations.length > 100,
    `invocation history must exceed 100 (has ${snapshot.collections.invocations.length})`
  );
  assert.ok(
    snapshot.collections.auditEvents.length > 100,
    `audit history must exceed 100 (has ${snapshot.collections.auditEvents.length})`
  );

  const api = snapshot.collections.apis.find((row) => row.id === TRANSFER_FIXTURE.apiId);
  assert.ok(api, "the published API must be present");
  assert.equal(api.activeReleaseNo, 1, "the API must point at release 1");
  const release = snapshot.collections.releases.find((row) => row.apiId === TRANSFER_FIXTURE.apiId);
  assert.ok(release && typeof release.definitionHash === "string" && release.definitionHash.length > 0, "the release hash must be present");
  assert.equal(release.releaseNo, 1);
  const approval = snapshot.collections.approvals.find((row) => row.id === fixture.expected.approvalId);
  assert.ok(approval, "the approval must be present");
  assert.equal(approval.decision, "approve");
  assert.equal(approval.definitionHash, release.definitionHash, "approval and release must bind the same definition hash");
  const credential = snapshot.collections.credentials.find((row) => row.id === fixture.expected.credentialId);
  assert.ok(credential && typeof credential.tokenHash === "string" && credential.tokenHash.length > 0, "the credential digest must be present");
  const binding = snapshot.collections.bindings.find((row) => row.id === fixture.expected.bindingId);
  assert.ok(binding, "the binding must be present");
  assert.equal(binding.consumerId, TRANSFER_FIXTURE.consumerId);
  assert.equal(binding.apiId, TRANSFER_FIXTURE.apiId);
  const account = snapshot.collections.accounts.find((row) => row.id === TRANSFER_FIXTURE.adminId);
  assert.ok(account && account.roles.includes("platform-admin"), "the platform admin account must be present");
  assert.ok(snapshot.collections.authorTokens.some((row) => row.accountId === TRANSFER_FIXTURE.adminId), "the author token must be present");

  const live = snapshot.collections.invocations.find((row) => row.id === fixture.expected.liveInvocationId);
  assert.ok(live, "the real HTTP invocation must be recorded in the snapshot");
  assert.equal(live.channel, "http", "the real invocation must be the HTTP one, not controlled history");

  // The real invocation really served the fixture business rows.
  assert.deepEqual(
    fixture.expected.servedRows,
    fixture.expected.businessRows,
    "the real invocation must return the business table rows"
  );

  // No raw secret or connection password may appear in the snapshot.
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(fixture.consumerCredential.rawSecret), false, "the raw consumer secret must never be in the snapshot");
  assert.equal(serialized.includes(connection.password), false, "the connection password must never be in the snapshot");

  const datasource = snapshot.collections.datasources.find((row) => row.id === TRANSFER_FIXTURE.dataSourceId);
  assert.ok(datasource && /^enc:/.test(String(datasource.connectionEnc)), "the datasource connection must be stored as ciphertext");

  assert.equal(fixture.expected.counts.invocations, snapshot.collections.invocations.length);
  assert.equal(fixture.expected.counts.auditEvents, snapshot.collections.auditEvents.length);
  assert.ok(fixture.expected.counts.invocations >= HISTORY + 1, "controlled history plus the real invocation");
}

test("a real PostgreSQL service fixture carries all 13 collections and serves a real invocation", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    await withTransferFixture(
      { kind: "postgres", schema, secretKey: SOURCE_KEY, connection },
      async (fixture) => {
        assert.equal(fixture.kind, "postgres");
        assertCompleteFixture(fixture);
        // The definition is reusable and points at the owned business schema.
        assert.equal(fixture.definition.api.path, TRANSFER_FIXTURE.apiPath);
        assert.match(fixture.definition.sql, new RegExp(fixture.businessSchema));
      }
    );
  });
});

test("a real SQLite service fixture keeps a live WAL source and serves a real invocation", async () => {
  await withTransferFixture({ kind: "sqlite", secretKey: SOURCE_KEY, connection }, async (fixture) => {
    assert.equal(fixture.kind, "sqlite");
    assert.ok(fixture.sqliteFile, "the SQLite source file must be reported");
    assert.equal(fs.existsSync(`${fixture.sqliteFile}-wal`), true, "the source must be a live WAL database");
    assertCompleteFixture(fixture);
  });
});

test("the normalized comparison accepts identical content and detects a changed field", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    await withTransferFixture(
      { kind: "postgres", schema, secretKey: SOURCE_KEY, connection },
      async (fixture) => {
        const snapshot = fixture.snapshot;
        const identical = compareSnapshots(snapshot, snapshot);
        assert.equal(identical.equal, true, "identical snapshots must compare equal");
        assert.deepEqual(identical.differences, []);

        const changed = clone(snapshot);
        changed.collections.apis[0].name = "changed by the comparison test";
        const detected = compareSnapshots(snapshot, changed);
        assert.equal(detected.equal, false, "a changed field must be detected");
        assert.ok(
          detected.differences.some(
            (difference) => difference.collection === "apis" && difference.field === "name"
          ),
          "the changed api name must be reported"
        );
      }
    );
  });
});

test("the comparison accepts only a real re-encryption and rejects a wrong key", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    await withTransferFixture(
      { kind: "postgres", schema, secretKey: SOURCE_KEY, connection },
      async (fixture) => {
        const snapshot = fixture.snapshot;
        const sourceCrypto = createSecretBox({ secretKey: SOURCE_KEY });
        const targetCrypto = createSecretBox({ secretKey: TARGET_KEY });
        const wrongCrypto = createSecretBox({ secretKey: WRONG_KEY });

        // A real re-encryption: decrypt with the source key, re-encrypt with the
        // target key. The ciphertext changes, the content does not.
        const reencrypted = clone(snapshot);
        const datasource = reencrypted.collections.datasources.find(
          (row) => row.id === TRANSFER_FIXTURE.dataSourceId
        );
        const plaintext = sourceCrypto.decryptSecret(datasource.connectionEnc);
        datasource.connectionEnc = targetCrypto.encryptSecret(plaintext);
        assert.notEqual(datasource.connectionEnc, snapshot.collections.datasources[0].connectionEnc);

        const accepted = compareSnapshots(snapshot, reencrypted, { sourceCrypto, targetCrypto });
        assert.equal(accepted.equal, true, "a real re-encryption must be accepted");
        assert.ok(
          accepted.reencryptedDatasources.includes(TRANSFER_FIXTURE.dataSourceId),
          "the accepted re-encryption must be reported"
        );

        // Without keys the ciphertext difference is refused.
        const withoutKeys = compareSnapshots(snapshot, reencrypted);
        assert.equal(withoutKeys.equal, false, "a ciphertext difference without keys must be refused");

        // A wrong target key cannot decrypt and must be refused.
        const wrongKey = compareSnapshots(snapshot, reencrypted, {
          sourceCrypto,
          targetCrypto: wrongCrypto
        });
        assert.equal(wrongKey.equal, false, "a wrong key must not be accepted");
      }
    );
  });
});

test("the public fixture closes its own resources and a repeated close is a no-op", async () => {
  const fixture = await buildTransferFixture({ kind: "sqlite", secretKey: SOURCE_KEY, connection });
  const cleanupErrors = [];
  let mainError;
  try {
    assert.ok(fixture.owned, "the public fixture must expose the ownership record used by close");
    assert.ok(
      fixture.owned.server && fixture.owned.store && fixture.owned.adminPool,
      "all owned resources must be recorded"
    );
    assert.equal(typeof fixture.close, "function");

    await fixture.close();
    assert.equal(fixture.owned.server, null, "a confirmed server close clears its reference");
    assert.equal(fixture.owned.store, null, "a confirmed store close clears its reference");
    assert.equal(fixture.owned.adminPool, null, "a confirmed pool end clears its reference");
    assert.equal(fixture.owned.businessSchema, null, "a confirmed drop clears the schema");
    assert.equal(fixture.owned.dir, null, "a confirmed store close removes the temp dir");

    // Idempotent: a second close has nothing left to do and must not throw.
    await fixture.close();
    await fixture.close();
  } catch (error) {
    mainError = error;
  }
  // A recorded, bounded final close instead of an empty catch.
  await closeRecorded(fixture, "final fixture close", cleanupErrors);
  if (mainError !== undefined && mainError !== null) {
    if (cleanupErrors.length > 0) mainError.cleanupErrors = cleanupErrors;
    throw mainError;
  }
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "fixture cleanup failed");
});

test("a primary body failure is preserved while the fixture still closes its resources", async () => {
  const sentinel = new Error("primary fixture failure sentinel");
  let captured = null;
  await assert.rejects(
    () =>
      withTransferFixture({ kind: "sqlite", secretKey: SOURCE_KEY, connection }, async (fixture) => {
        captured = fixture;
        throw sentinel;
      }),
    (error) => {
      assert.equal(error, sentinel, "the primary body failure must be preserved");
      return true;
    }
  );
  assert.ok(captured, "the fixture must have been built");
  assert.equal(captured.owned.server, null, "the server must still be closed");
  assert.equal(captured.owned.store, null, "the store must still be closed");
  assert.equal(captured.owned.adminPool, null, "the admin pool must still be ended");
  assert.equal(captured.owned.dir, null, "the temp dir must still be removed");
});

test("an unconfirmed close keeps its record and the SQLite dir, and a retry completes", async () => {
  const fixture = await buildTransferFixture({ kind: "sqlite", secretKey: SOURCE_KEY, connection });
  const cleanupErrors = [];
  let mainError;
  try {
    const dir = fixture.owned.dir;
    const sqliteFile = fixture.sqliteFile;
    const schema = fixture.owned.businessSchema;
    const realClose = fixture.store.close.bind(fixture.store);
    let attempts = 0;
    // Really close the store, then inject one controlled failure. No close
    // event is faked.
    fixture.store.close = async (...args) => {
      const result = await realClose(...args);
      attempts += 1;
      if (attempts === 1) throw new Error("controlled store close failure after a real close");
      return result;
    };

    let firstError = null;
    try {
      await fixture.close();
    } catch (error) {
      firstError = error;
    }
    assert.ok(firstError, "the first close must surface the cleanup failure");
    assert.ok(fixture.owned.store, "the unconfirmed store record must be kept so it can be retried");
    assert.equal(fixture.owned.dir, dir, "the SQLite dir must not be removed while the store close is unconfirmed");
    assert.equal(fs.existsSync(dir), true, "the directory must really still exist");
    assert.equal(fixture.owned.adminPool, null, "the fixture's own admin pool must still be ended");
    assert.equal(
      fixture.owned.businessSchema,
      schema,
      "the business schema must be kept so the retry can still drop it"
    );
    assert.equal(attempts, 1);

    // Retry: the real close now completes. The fixture must re-acquire its own
    // bounded admin connection, drop the schema it kept, clear ownership and
    // remove the dir. No test-side bypass is allowed to do this.
    await fixture.close();
    assert.equal(fixture.owned.store, null);
    assert.equal(fixture.owned.dir, null);
    assert.equal(fs.existsSync(sqliteFile), false, "the dir is removed only after a confirmed close");
    assert.equal(fixture.owned.businessSchema, null, "the retry must actually clear the schema ownership");
    assert.equal(fixture.owned.adminPool, null, "the re-acquired pool must be ended again");
    assert.equal(attempts, 2);

    // The dropped schema really does not exist, checked with bounded SQL.
    await withVerificationPool(async (pool) => {
      const result = await withDeadline(
        pool.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [schema]),
        VERIFY_SQL_BUDGET_MS,
        "verify dropped business schema"
      );
      assert.equal(result.rowCount, 0, "the business schema must really be gone after the retry");
    });
  } catch (error) {
    mainError = error;
  }
  // A recorded, bounded final close; if the body failed before the retry, this
  // is the real retry that still drops the schema.
  await closeRecorded(fixture, "final fixture close", cleanupErrors);
  if (mainError !== undefined && mainError !== null) {
    if (cleanupErrors.length > 0) mainError.cleanupErrors = cleanupErrors;
    throw mainError;
  }
  if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "fixture cleanup failed");
});
