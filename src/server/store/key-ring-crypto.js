"use strict";

// Versioned encryption provider for the store (review-07 §3, ADR-0034).
//
// It is a drop-in replacement for the single-key secret box: the same
// `encryptSecret` / `decryptSecret` surface, plus `keyVersionOf` so a rotation
// can report which key version each stored ciphertext uses. New values are
// written as `kv1:<version>:...` envelopes; values written before the key ring
// existed (`enc:<iv>:<tag>:<ct>`) are read through the explicitly configured
// legacy key version and are never guessed.

const { createKeyRing, ENVELOPE_PREFIX, LEGACY_PREFIX } = require("../operations/key-ring");

function createKeyRingCrypto(options = {}) {
  const keyRing = options.keyRing || createKeyRing(options);
  // Where the material came from: facts only (a source name and whether it is
  // remote), never material. Absent when the caller did not say, which is
  // reported as "unspecified" rather than guessed at.
  const keySource = options.keySource ? { ...options.keySource } : null;

  function keyVersionOf(value) {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value !== "string") return null;
    if (value.startsWith(ENVELOPE_PREFIX + ":")) return keyRing.inspect(value).version;
    // The legacy single-key envelope carries no version of its own; it is the
    // configured legacy version, or an explicitly unknown format.
    if (value.startsWith(LEGACY_PREFIX + ":")) return keyRing.legacyVersion || "legacy";
    return "plaintext";
  }

  return {
    keyRing,
    keySource,
    activeVersion: keyRing.activeVersion,
    legacyVersion: keyRing.legacyVersion || null,
    versions: () => keyRing.versions(),

    encryptSecret(plaintext) {
      if (plaintext === null || plaintext === undefined || plaintext === "") return null;
      return keyRing.encrypt(String(plaintext));
    },

    // Values that are not an envelope are returned unchanged, exactly like the
    // single-key provider, so pre-existing plaintext columns keep working.
    decryptSecret(value) {
      if (value === null || value === undefined || value === "") return value;
      if (typeof value !== "string") return value;
      if (!value.startsWith(ENVELOPE_PREFIX) && !value.startsWith(LEGACY_PREFIX)) return value;
      return keyRing.decrypt(value, { allowPlaintext: true });
    },

    reencrypt(value) {
      return keyRing.reencrypt(value, { allowPlaintext: true });
    },

    keyVersionOf
  };
}

module.exports = { createKeyRingCrypto };
