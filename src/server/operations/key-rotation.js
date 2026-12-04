"use strict";

// Data source secret rotation (review-07 §3, ADR-0034).
//
// Rotation never invents a new value: it reads each stored connection through
// the provider (which must still own the old key version) and writes it back
// through the registry, which re-encrypts with the active version. A row whose
// ciphertext changes between the scan and the write is skipped instead of
// clobbering a concurrent PATCH. The whole pass is idempotent, so a re-run
// resumes where a previous pass stopped.

const { CODES, KernelError } = require("../../kernel/errors");
const { auditActor, recordAudit } = require("../support");

async function rotateDatasourceSecrets({ store, datasources, actor = null }) {
  const keyInfo = typeof store.describeKeys === "function" ? store.describeKeys() : { configured: false };
  if (!keyInfo.configured) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "No key ring is configured; rotating data source secrets requires secrets.keyRing"
    );
  }
  const activeVersion = keyInfo.activeVersion;
  const before = await store.datasourceKeyVersions.list();
  const result = {
    activeVersion,
    fromVersions: [...new Set(before.map((entry) => entry.keyVersion))].sort(),
    total: before.length,
    rotated: [],
    alreadyActive: [],
    skippedConcurrent: [],
    failed: [],
    residualOldVersions: []
  };

  for (const entry of before) {
    try {
      if (entry.keyVersion === activeVersion) {
        result.alreadyActive.push(entry.id);
        continue;
      }
      // Re-read, re-compare and rewrite in ONE store operation (R207-14). The
      // previous implementation compared a fingerprint from a list() scan and
      // then called update() in a separate transaction, so a concurrent PATCH
      // landing in that window was overwritten by the stale row.
      const outcome = await store.datasources.reencryptIfFingerprint(entry.id, entry.ciphertextFingerprint);
      if (!outcome.ok) {
        if (outcome.reason === "concurrent") result.skippedConcurrent.push(entry.id);
        else result.failed.push({ id: entry.id, reason: outcome.reason });
        continue;
      }
      // The key change and its audit record share the caller's transaction, so
      // a failed audit write never leaves a silently rotated secret. The record
      // carries only the id and the resulting key version — never key material.
      await recordAudit(store, auditActor(actor, { id: "system" }), "datasource.key.rotate", "datasource", entry.id, `Re-encrypted data source ${entry.id}`, {
        fromVersion: entry.keyVersion,
        toVersion: outcome.keyVersion
      });
      result.rotated.push(entry.id);
    } catch (error) {
      result.failed.push({ id: entry.id, reason: error && error.code ? error.code : "error" });
    }
  }

  result.residualOldVersions = (await store.datasourceKeyVersions.list())
    .filter((entry) => entry.keyVersion !== activeVersion)
    .map((entry) => ({ id: entry.id, keyVersion: entry.keyVersion }));
  return result;
}

module.exports = { rotateDatasourceSecrets };
