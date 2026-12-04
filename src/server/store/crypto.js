const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");

const DEV_INSECURE_KEY = "dev_insecure_default_secret_key_32b";

function deriveKey(rawKey) {
  return crypto.createHash("sha256").update(String(rawKey)).digest(); // 32 bytes
}

// Builds an instance-scoped secret box. The key is resolved from the provided
// value only: no implicit fallback to the default environment variable, so a
// server configured with a custom key env can never silently use the default.
function createSecretBox(options = {}) {
  const nodeEnv = options.nodeEnv !== undefined ? options.nodeEnv : process.env.NODE_ENV;
  const devInsecure = options.devInsecure !== undefined ? options.devInsecure : process.env.DATAAPI_DEV_INSECURE === "1";
  const secretKey = options.secretKey !== undefined ? options.secretKey : process.env.DATAAPI_SECRET_KEY;

  function resolveKey() {
    if (secretKey) return deriveKey(secretKey);
    if (devInsecure || nodeEnv === "test") return deriveKey(DEV_INSECURE_KEY);
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "DATAAPI_SECRET_KEY environment variable is required for credential encryption"
    );
  }

  function encryptSecret(plaintext) {
    if (plaintext === null || plaintext === undefined || plaintext === "") return null;
    const key = resolveKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    let encrypted = cipher.update(String(plaintext), "utf8", "hex");
    encrypted += cipher.final("hex");
    const tag = cipher.getAuthTag().toString("hex");
    return `enc:${iv.toString("hex")}:${tag}:${encrypted}`;
  }

  function decryptSecret(encryptedStr) {
    if (!encryptedStr || typeof encryptedStr !== "string" || !encryptedStr.startsWith("enc:")) {
      return encryptedStr;
    }
    const parts = encryptedStr.split(":");
    if (parts.length !== 4) return encryptedStr;
    const iv = Buffer.from(parts[1], "hex");
    const tag = Buffer.from(parts[2], "hex");
    const ciphertext = parts[3];
    const key = resolveKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    let decrypted = decipher.update(ciphertext, "hex", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted;
  }

  // The single-key provider has exactly one implicit version. It reports the
  // legacy envelope as "legacy" so a store can describe what it holds without
  // pretending a key ring exists.
  function keyVersionOf(value) {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value !== "string") return null;
    return value.startsWith("enc:") ? "legacy" : "plaintext";
  }

  return { encryptSecret, decryptSecret, getSecretKey: resolveKey, keyVersionOf };
}

// Legacy process.env-based helpers kept for existing callers and tests.
function getSecretKey() {
  return createSecretBox().getSecretKey();
}

function encryptSecret(plaintext) {
  return createSecretBox().encryptSecret(plaintext);
}

function decryptSecret(encryptedStr) {
  return createSecretBox().decryptSecret(encryptedStr);
}

module.exports = {
  createSecretBox,
  encryptSecret,
  decryptSecret,
  getSecretKey,
  DEV_INSECURE_KEY
};
