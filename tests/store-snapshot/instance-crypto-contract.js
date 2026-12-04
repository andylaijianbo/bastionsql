"use strict";

// Shared instance-key contract for memory / SQLite / PostgreSQL (review-82).
//
// The store instance's own key is authoritative for an import: the same key
// round-trips, a different key is refused, a per-import crypto provider cannot
// substitute for the target key, malformed ciphertext envelopes never reach the
// database, and an explicit reencrypt keeps the target usable.

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { parseSnapshotCiphertext } = require("../../src/server/store/snapshot");
const { EMPTY_COLLECTIONS, PASSWORD, seed } = require("./snapshot-contract");

const clone = (value) => JSON.parse(JSON.stringify(value));

async function disposeAll(harnesses) {
  for (const harness of harnesses) {
    if (harness && typeof harness.dispose === "function") {
      await harness.dispose().catch(() => {});
    }
  }
}

function runInstanceCryptoContract(options) {
  const keyA = `${options.label}-instance-key-a`;
  const keyB = `${options.label}-instance-key-b`;

  describe(`snapshot instance key [${options.label}]`, () => {
    test("the same instance key round-trips; a different instance key is refused with no partial import", async () => {
      const harnesses = [];
      try {
        const source = await options.createStore({ secretKey: keyA });
        harnesses.push(source);
        await seed(source.store);
        const snapshot = await source.store.exportSnapshot();

        const sameKey = await options.createStore({ secretKey: keyA });
        harnesses.push(sameKey);
        await sameKey.store.importSnapshot(clone(snapshot));
        const restored = await sameKey.store.datasources.get("snap-ds");
        assert.equal(restored.connection.password, PASSWORD, "the same instance key must decrypt its own snapshot");

        const otherKey = await options.createStore({ secretKey: keyB });
        harnesses.push(otherKey);
        await assert.rejects(
          () => otherKey.store.importSnapshot(clone(snapshot)),
          /cannot be decrypted with the target key|does not decrypt to a JSON connection object/
        );
        assert.deepEqual(
          (await otherKey.store.exportSnapshot()).collections,
          EMPTY_COLLECTIONS(),
          "a refused import must leave the target empty"
        );
      } finally {
        await disposeAll(harnesses);
      }
    });

    test("a per-import crypto override is refused instead of bypassing the target key", async () => {
      const harnesses = [];
      try {
        const source = await options.createStore({ secretKey: keyA });
        harnesses.push(source);
        await seed(source.store);
        const snapshot = await source.store.exportSnapshot();
        const target = await options.createStore({ secretKey: keyB });
        harnesses.push(target);

        // A fake provider that "decrypts" anything must not let a wrong-key
        // snapshot into the target.
        await assert.rejects(
          () =>
            target.store.importSnapshot(clone(snapshot), {
              crypto: { encryptSecret: (value) => value, decryptSecret: (value) => value }
            }),
          /does not accept a crypto override/
        );
        assert.deepEqual((await target.store.exportSnapshot()).collections, EMPTY_COLLECTIONS());
      } finally {
        await disposeAll(harnesses);
      }
    });

    test("malformed ciphertext envelopes are refused and never imported", async () => {
      const harnesses = [];
      try {
        const source = await options.createStore({ secretKey: keyA });
        harnesses.push(source);
        await seed(source.store);
        const snapshot = await source.store.exportSnapshot();

        const malformed = [
          "enc:not-real-ciphertext",
          "enc:",
          "enc:::",
          "enc:zz:zz:00",
          "enc:00112233445566778899aabb:00112233445566778899aabbccddeeff:",
          "host=db.internal password=oops"
        ];
        for (const bad of malformed) {
          const target = await options.createStore({ secretKey: keyA });
          harnesses.push(target);
          const broken = clone(snapshot);
          broken.collections.datasources[0].connectionEnc = bad;
          await assert.rejects(
            () => target.store.importSnapshot(broken),
            /does not carry encrypted connection material|carries malformed encrypted connection material/
          );
          assert.deepEqual(
            (await target.store.exportSnapshot()).collections,
            EMPTY_COLLECTIONS(),
            `malformed ciphertext ${JSON.stringify(bad)} must not leave rows behind`
          );
        }
      } finally {
        await disposeAll(harnesses);
      }
    });

    test("an explicit reencrypt imports into a different instance key and stays usable", async () => {
      const harnesses = [];
      try {
        const source = await options.createStore({ secretKey: keyA });
        harnesses.push(source);
        await seed(source.store);
        const snapshot = await source.store.exportSnapshot();
        const target = await options.createStore({ secretKey: keyB });
        harnesses.push(target);

        await target.store.importSnapshot(clone(snapshot), {
          reencrypt: true,
          sourceCrypto: options.makeCrypto(keyA)
        });
        const restored = await target.store.datasources.get("snap-ds");
        assert.equal(restored.connection.password, PASSWORD, "the target instance key must decrypt the re-encrypted row");
        assert.match(restored.connection.host, /db\.internal/);
      } finally {
        await disposeAll(harnesses);
      }
    });

    test("reencrypt without a source provider is refused", async () => {
      const harnesses = [];
      try {
        const source = await options.createStore({ secretKey: keyA });
        harnesses.push(source);
        await seed(source.store);
        const snapshot = await source.store.exportSnapshot();
        const target = await options.createStore({ secretKey: keyB });
        harnesses.push(target);
        await assert.rejects(
          () => target.store.importSnapshot(clone(snapshot), { reencrypt: true }),
          /requires an explicit source crypto provider/
        );
        assert.deepEqual((await target.store.exportSnapshot()).collections, EMPTY_COLLECTIONS());
      } finally {
        await disposeAll(harnesses);
      }
    });

    test("export budgets are strictly normalised at the real entry", async () => {
      const harness = await options.createStore({ secretKey: keyA });
      try {
        await seed(harness.store);
        for (const budget of [
          { maxBytes: Infinity },
          { maxBytes: null },
          { maxTotalRecords: null },
          { maxTotalRecords: Number.MAX_SAFE_INTEGER + 1 },
          { batchSize: 1e100 },
          { batchSize: 0 },
          { totalTimeoutMs: 0 },
          { totalTimeoutMs: 99999999999 }
        ]) {
          await assert.rejects(
            async () => harness.store.exportSnapshot(budget),
            /positive safe integer|hard limit/,
            `exportSnapshot(${JSON.stringify(budget)}) must be refused`
          );
        }
      } finally {
        await disposeAll([harness]);
      }
    });

    test("the shared reader refuses a connection encrypted with a different key", () => {
      const { createSecretBox } = require("../../src/server/store/crypto");
      const encrypted = createSecretBox({ secretKey: keyA }).encryptSecret(JSON.stringify({ host: "x" }));
      assert.throws(
        () =>
          require("../../src/server/store/snapshot").readStoredConnection(
            createSecretBox({ secretKey: keyB }),
            encrypted,
            "ds-x"
          ),
        /cannot be decrypted with this store's key/
      );
    });

    // Memory state is process-local and can never hold a mismatched ciphertext
    // (the import path validates before committing), so this end-to-end test is
    // only meaningful for the persisted backends.
    if (typeof options.reopenWithKey === "function") {
      test("a store reopened with a different key refuses to read an existing datasource", async () => {
      const harnesses = [];
      try {
        const writer = await options.createStore({ secretKey: keyA });
        harnesses.push(writer);
        await writer.store.datasources.create({
          id: "key-ds",
          name: "Key DS",
          dialect: "postgresql",
          status: "connected",
          connection: { host: "db.internal", password: PASSWORD }
        });
        const reader = await options.reopenWithKey(writer, keyB);
        harnesses.push(reader);
        await assert.rejects(
          () => reader.store.datasources.get("key-ds"),
          /cannot be decrypted with this store's key/
        );
      } finally {
        await disposeAll(harnesses);
      }
      });
    }

    test("a well-formed envelope with the wrong key length is refused", () => {
      assert.throws(() => parseSnapshotCiphertext("enc:0011:00ff:abc", "datasource 'x'"), /malformed/);
    });
  });
}

module.exports = { runInstanceCryptoContract };
