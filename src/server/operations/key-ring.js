"use strict";

const crypto = require("node:crypto");
const { OPERATIONS_CODES, OperationsError } = require("./errors");

const ENVELOPE_PREFIX = "kv1";
const LEGACY_PREFIX = "enc";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_ENVELOPE_LENGTH = 65536;
const VERSION_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const HEX_REGEX = /^[0-9a-f]+$/;
const KEYRING_OPTION_KEYS = new Set(["keys", "activeVersion", "legacyVersion"]);
const DECRYPT_OPTION_KEYS = new Set(["allowPlaintext"]);

function rejectUnknownOptions(options, allowed, code) {
  if (options === undefined || options === null) return {};
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new OperationsError(code, "Options must be an object");
  }
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) {
      throw new OperationsError(code, "Unknown option key");
    }
  }
  return options;
}

function deriveKey(material) {
  if (Buffer.isBuffer(material)) {
    if (material.length === 0) {
      throw new OperationsError(OPERATIONS_CODES.KEY_CONFIG_INVALID, "Key material must not be empty");
    }
    if (material.length === 32) return Buffer.from(material);
    return crypto.createHash("sha256").update(material).digest();
  }
  if (typeof material !== "string" || material === "") {
    throw new OperationsError(OPERATIONS_CODES.KEY_CONFIG_INVALID, "Key material must be a non-empty string or Buffer");
  }
  return crypto.createHash("sha256").update(material, "utf8").digest();
}

function isHex(value, bytes) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.length % 2 !== 0) return false;
  if (!HEX_REGEX.test(value)) return false;
  if (bytes !== undefined && value.length !== bytes * 2) return false;
  return true;
}

function createKeyRing(options = {}) {
  options = rejectUnknownOptions(options, KEYRING_OPTION_KEYS, OPERATIONS_CODES.KEY_CONFIG_INVALID);
  const rawKeys = options.keys;
  if (!rawKeys || typeof rawKeys !== "object" || Array.isArray(rawKeys)) {
    throw new OperationsError(OPERATIONS_CODES.KEY_CONFIG_INVALID, "A key map is required");
  }
  const keys = new Map();
  for (const [version, material] of Object.entries(rawKeys)) {
    if (!VERSION_REGEX.test(version)) {
      throw new OperationsError(OPERATIONS_CODES.KEY_CONFIG_INVALID, "A key version has an invalid format");
    }
    keys.set(version, deriveKey(material));
  }
  if (keys.size === 0) {
    throw new OperationsError(OPERATIONS_CODES.KEY_CONFIG_INVALID, "At least one key version is required");
  }

  const activeVersion =
    options.activeVersion === undefined || options.activeVersion === null ? null : String(options.activeVersion);
  if (!activeVersion || !keys.has(activeVersion)) {
    throw new OperationsError(
      OPERATIONS_CODES.KEY_CONFIG_INVALID,
      "activeVersion is not present in the key map"
    );
  }

  let legacyVersion = null;
  if (options.legacyVersion !== undefined && options.legacyVersion !== null) {
    legacyVersion = String(options.legacyVersion);
    if (!keys.has(legacyVersion)) {
      throw new OperationsError(OPERATIONS_CODES.KEY_CONFIG_INVALID, "legacyVersion is not present in the key map");
    }
  }

  // Every value this instance encrypts must decrypt again with the same
  // instance, so the plaintext is bounded by the envelope limit before it is
  // written. Hex ciphertext is two characters per plaintext byte.
  const envelopeOverhead = ENVELOPE_PREFIX.length + 1 + activeVersion.length + 1 + IV_BYTES * 2 + 1 + TAG_BYTES * 2 + 1;
  const maxPlaintextBytes = Math.floor((MAX_ENVELOPE_LENGTH - envelopeOverhead) / 2);

  function encryptedWith(version, plaintext) {
    const key = keys.get(version);
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${ENVELOPE_PREFIX}:${version}`, "utf8"));
    let ciphertext = cipher.update(plaintext, "utf8", "hex");
    ciphertext += cipher.final("hex");
    const tag = cipher.getAuthTag().toString("hex");
    return `${ENVELOPE_PREFIX}:${version}:${iv.toString("hex")}:${tag}:${ciphertext}`;
  }

  function decryptVersioned(value) {
    const parts = value.split(":");
    if (parts.length !== 5) {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Versioned envelope must have five parts");
    }
    const [, version, ivHex, tagHex, ciphertextHex] = parts;
    if (!VERSION_REGEX.test(version)) {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Versioned envelope has an invalid version");
    }
    if (!isHex(ivHex, IV_BYTES) || !isHex(tagHex, TAG_BYTES) || !isHex(ciphertextHex)) {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Versioned envelope has invalid encoding");
    }
    const key = keys.get(version);
    if (!key) {
      throw new OperationsError(OPERATIONS_CODES.KEY_UNKNOWN_VERSION, "Envelope references an unknown key version");
    }
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
      decipher.setAAD(Buffer.from(`${ENVELOPE_PREFIX}:${version}`, "utf8"));
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      let plaintext = decipher.update(ciphertextHex, "hex", "utf8");
      plaintext += decipher.final("utf8");
      return plaintext;
    } catch (err) {
      throw new OperationsError(OPERATIONS_CODES.KEY_DECRYPT_FAILED, "Envelope failed authentication");
    }
  }

  function decryptLegacy(value) {
    const parts = value.split(":");
    if (parts.length !== 4) {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Legacy envelope must have four parts");
    }
    const [, ivHex, tagHex, ciphertextHex] = parts;
    if (!isHex(ivHex, IV_BYTES) || !isHex(tagHex, TAG_BYTES) || !isHex(ciphertextHex)) {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Legacy envelope has invalid encoding");
    }
    if (!legacyVersion) {
      throw new OperationsError(
        OPERATIONS_CODES.KEY_LEGACY_UNCONFIGURED,
        "Legacy 'enc:' envelopes require an explicit legacyVersion; no key is guessed"
      );
    }
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", keys.get(legacyVersion), Buffer.from(ivHex, "hex"));
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      let plaintext = decipher.update(ciphertextHex, "hex", "utf8");
      plaintext += decipher.final("utf8");
      return plaintext;
    } catch (err) {
      throw new OperationsError(OPERATIONS_CODES.KEY_DECRYPT_FAILED, "Legacy envelope failed authentication");
    }
  }

  function decrypt(value, decryptOptions = {}) {
    const opts = rejectUnknownOptions(decryptOptions, DECRYPT_OPTION_KEYS, OPERATIONS_CODES.KEY_FORMAT_INVALID);
    if (typeof value !== "string") {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Envelope must be a string");
    }
    if (value.length > MAX_ENVELOPE_LENGTH) {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Envelope is too large");
    }
    if (value.startsWith(ENVELOPE_PREFIX)) return decryptVersioned(value);
    if (value.startsWith(LEGACY_PREFIX)) return decryptLegacy(value);
    if (opts.allowPlaintext === true) return value;
    throw new OperationsError(
      OPERATIONS_CODES.KEY_PLAINTEXT_REJECTED,
      "Unencrypted values are rejected unless plaintext migration is explicitly enabled"
    );
  }

  function encrypt(plaintext) {
    if (typeof plaintext !== "string" || plaintext.length === 0) {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Plaintext must be a non-empty string");
    }
    if (Buffer.byteLength(plaintext, "utf8") > maxPlaintextBytes) {
      throw new OperationsError(
        OPERATIONS_CODES.KEY_FORMAT_INVALID,
        "Plaintext is too large for a versioned envelope"
      );
    }
    return encryptedWith(activeVersion, plaintext);
  }

  function inspect(value) {
    if (typeof value !== "string") {
      throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Envelope must be a string");
    }
    if (value.startsWith(ENVELOPE_PREFIX)) {
      const version = value.split(":")[1];
      if (!VERSION_REGEX.test(version || "")) {
        throw new OperationsError(OPERATIONS_CODES.KEY_FORMAT_INVALID, "Versioned envelope has an invalid version");
      }
      return { format: "v1", version };
    }
    if (value.startsWith(LEGACY_PREFIX)) return { format: "legacy", version: null };
    return { format: "plaintext", version: null };
  }

  const api = {
    activeVersion,
    maxPlaintextBytes,
    versions: () => [...keys.keys()].sort(),
    hasVersion: (version) => keys.has(String(version)),
    encrypt,
    decrypt,
    reencrypt: (value, decryptOptions) => encryptedWith(activeVersion, decrypt(value, decryptOptions)),
    inspect,
    versionFingerprint(version) {
      const key = keys.get(String(version));
      if (!key) {
        throw new OperationsError(OPERATIONS_CODES.KEY_UNKNOWN_VERSION, "Unknown key version");
      }
      return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
    }
  };
  return Object.freeze(api);
}

module.exports = { createKeyRing, ENVELOPE_PREFIX, LEGACY_PREFIX, MAX_ENVELOPE_LENGTH };
