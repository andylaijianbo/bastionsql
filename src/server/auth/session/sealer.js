"use strict";

// Reversible secret sealing for values the server must recover later (the PKCE
// verifier). A one-way digest is never used as recoverable storage.
//
// The format, key material and byte bounds are all validated up front, and any
// malformed envelope or authentication failure surfaces as a stable
// AUTH_SESSION_SEAL_INVALID error that never echoes the input or the
// underlying node:crypto error (review-65 item 3).

const crypto = require("node:crypto");
const { SESSION_ERROR_CODES, sessionError } = require("./errors");

const SEAL_VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SECRET_BYTES = 4096;
const MAX_ENVELOPE_BYTES = 8192;
const ENVELOPE_PATTERN = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/;

function sealInvalid() {
  return sessionError(SESSION_ERROR_CODES.SEAL_INVALID, "the sealed value is not valid", { category: "crypto" });
}

function deriveKey(key) {
  let material;
  if (Buffer.isBuffer(key)) {
    material = key;
  } else if (typeof key === "string") {
    material = Buffer.from(key, "utf8");
  } else {
    throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, "the sealing key must be a Buffer or a string");
  }
  if (material.length < KEY_BYTES) {
    throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, "the sealing key must be at least 32 bytes");
  }
  return Buffer.from(crypto.hkdfSync("sha256", material, Buffer.alloc(0), "dataapi/session/seal", KEY_BYTES));
}

function createAesGcmSealer(key) {
  const derived = deriveKey(key);
  return {
    maxSecretBytes: MAX_SECRET_BYTES,
    seal(plaintext) {
      if (typeof plaintext !== "string" || plaintext === "" || Buffer.byteLength(plaintext, "utf8") > MAX_SECRET_BYTES) {
        throw sealInvalid();
      }
      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv("aes-256-gcm", derived, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [SEAL_VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
    },
    open(sealed) {
      if (typeof sealed !== "string" || sealed.length > MAX_ENVELOPE_BYTES || !ENVELOPE_PATTERN.test(sealed)) {
        throw sealInvalid();
      }
      const parts = sealed.split(".");
      const iv = Buffer.from(parts[1], "base64url");
      const tag = Buffer.from(parts[2], "base64url");
      const ciphertext = Buffer.from(parts[3], "base64url");
      // Strict canonical form and bounds: no padding, no re-encoding surprises,
      // and nothing is decrypted before the sizes are known.
      if (
        iv.length !== IV_BYTES ||
        tag.length !== TAG_BYTES ||
        iv.toString("base64url") !== parts[1] ||
        tag.toString("base64url") !== parts[2] ||
        ciphertext.length === 0 ||
        ciphertext.length > MAX_SECRET_BYTES + TAG_BYTES ||
        ciphertext.toString("base64url") !== parts[3]
      ) {
        throw sealInvalid();
      }
      try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", derived, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      } catch {
        // Authentication or padding failure: never surface the node error.
        throw sealInvalid();
      }
    }
  };
}

function assertSealer(sealer) {
  if (!sealer || typeof sealer !== "object" || typeof sealer.seal !== "function" || typeof sealer.open !== "function") {
    throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, "PKCE requires an injected sealer with seal() and open()");
  }
  return sealer;
}

module.exports = { ENVELOPE_PATTERN, MAX_ENVELOPE_BYTES, MAX_SECRET_BYTES, SEAL_VERSION, assertSealer, createAesGcmSealer };
