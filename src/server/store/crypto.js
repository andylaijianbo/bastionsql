const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");

function getSecretKey() {
  const key = process.env.DATAAPI_SECRET_KEY;
  if (key) {
    return crypto.createHash("sha256").update(key).digest(); // 32 bytes
  }
  if (process.env.DATAAPI_DEV_INSECURE === "1" || process.env.NODE_ENV === "test" || !process.env.NODE_ENV) {
    return crypto.createHash("sha256").update("dev_insecure_default_secret_key_32b").digest();
  }
  throw new KernelError(
    CODES.SQLAPI_VALIDATION_FAILED,
    "DATAAPI_SECRET_KEY environment variable is required for credential encryption"
  );
}

function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === "") return null;
  const key = getSecretKey();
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
  const key = getSecretKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(ciphertext, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  getSecretKey
};
