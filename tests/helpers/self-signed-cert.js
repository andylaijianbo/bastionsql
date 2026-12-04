const crypto = require("node:crypto");

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let value = len;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
const utf8 = (text) => tlv(0x0c, Buffer.from(text, "utf8"));
const bitString = (buf) => tlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const explicit = (tagNumber, buf) => tlv(0xa0 + tagNumber, buf);
const nullValue = () => tlv(0x05, Buffer.alloc(0));

function int(value) {
  const bytes = [];
  let current = value;
  if (current === 0) bytes.push(0);
  while (current > 0) {
    bytes.unshift(current & 0xff);
    current = Math.floor(current / 256);
  }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

function oid(dotted) {
  const arcs = dotted.split(".").map(Number);
  const bytes = [arcs[0] * 40 + arcs[1]];
  for (let i = 2; i < arcs.length; i++) {
    let value = arcs[i];
    const stack = [value & 0x7f];
    value >>= 7;
    while (value > 0) {
      stack.unshift((value & 0x7f) | 0x80);
      value >>= 7;
    }
    bytes.push(...stack);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date) {
  const text = date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").slice(2);
  return tlv(0x17, Buffer.from(text, "ascii"));
}

function toPem(der, label) {
  const base64 = der.toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`;
}

// Builds a minimal self-signed X.509 certificate (no extensions) so TLS tests
// run cross-platform without openssl. Clients must disable CA verification.
function createSelfSignedCert({ commonName = "localhost" } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const signatureAlgorithm = seq(oid("1.2.840.113549.1.1.11"), nullValue());
  const name = seq(set(seq(oid("2.5.4.3"), utf8(commonName))));
  const notBefore = utcTime(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const notAfter = utcTime(new Date(Date.now() + 365 * 24 * 60 * 60 * 1000));
  const serial = int(1 + Math.floor(Math.random() * 1_000_000_000));

  const tbsCertificate = seq(
    explicit(0, int(2)), // version v3
    serial,
    signatureAlgorithm,
    name,
    seq(notBefore, notAfter),
    name,
    spki
  );
  const signature = crypto.sign("sha256", tbsCertificate, privateKey);
  const certificate = seq(tbsCertificate, signatureAlgorithm, bitString(signature));

  return {
    cert: toPem(certificate, "CERTIFICATE"),
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  };
}

module.exports = { createSelfSignedCert };
