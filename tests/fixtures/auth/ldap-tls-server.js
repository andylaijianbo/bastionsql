"use strict";

// Isolated LDAP/TLS protocol fixture (review-41 item 4).
//
// It is not an LDAP directory: it only speaks enough of the wire protocol to
// prove that the client establishes TLS before it sends a bind, that a
// self-signed certificate is rejected without a trust anchor, that a stalled
// server hits the client deadline, and that the client releases the socket.
// No real AD/OpenLDAP behaviour is claimed from this fixture.

const net = require("node:net");
const tls = require("node:tls");
const crypto = require("node:crypto");

const STARTTLS_OID = "1.3.6.1.4.1.1466.20037";

// Minimal DER helpers for a self-signed certificate with a correct UTCTime and
// a subjectAltName for localhost/127.0.0.1, so certificate verification can be
// exercised for real (the shared helper omits SAN and writes an invalid time,
// which only works when verification is disabled).
function derLen(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derOid(dotted) {
  return tlv(0x06, oidToDer(dotted));
}

function utcTime(date) {
  const pad = (value) => String(value).padStart(2, "0");
  const text =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  return tlv(0x17, Buffer.from(text, "ascii"));
}

function positiveIntDer(value) {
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

function createFixtureCertificate(options = {}) {
  const commonName = options.commonName || "localhost";
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const signatureAlgorithm = tlv(0x30, Buffer.concat([derOid("1.2.840.113549.1.1.11"), tlv(0x05, Buffer.alloc(0))]));
  const name = tlv(0x30, tlv(0x31, tlv(0x30, Buffer.concat([derOid("2.5.4.3"), tlv(0x0c, Buffer.from(commonName, "utf8"))]))));
  const notBefore = utcTime(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const notAfter = utcTime(new Date(Date.now() + 365 * 24 * 60 * 60 * 1000));
  const serial = positiveIntDer(1 + Math.floor(Math.random() * 1_000_000_000));
  const san = tlv(
    0x30,
    Buffer.concat([
      tlv(0x82, Buffer.from("localhost", "ascii")),
      tlv(0x87, Buffer.from([127, 0, 0, 1]))
    ])
  );
  const extensions = tlv(0xa3, tlv(0x30, tlv(0x30, Buffer.concat([derOid("2.5.29.17"), tlv(0x04, san)]))));
  const tbsCertificate = tlv(
    0x30,
    Buffer.concat([tlv(0xa0, positiveIntDer(2)), serial, signatureAlgorithm, name, tlv(0x30, Buffer.concat([notBefore, notAfter])), name, spki, extensions])
  );
  const signature = crypto.sign("sha256", tbsCertificate, privateKey);
  const certificate = tlv(0x30, Buffer.concat([tbsCertificate, signatureAlgorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature]))]));
  const pem = (der, label) => "-----BEGIN " + label + "-----\n" + der.toString("base64").match(/.{1,64}/g).join("\n") + "\n-----END " + label + "-----\n";
  return { cert: pem(certificate, "CERTIFICATE"), key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

function oidToDer(dotted) {
  const arcs = dotted.split(".").map(Number);
  const bytes = [arcs[0] * 40 + arcs[1]];
  for (let i = 2; i < arcs.length; i += 1) {
    let value = arcs[i];
    const stack = [value & 0x7f];
    value = Math.floor(value / 128);
    while (value > 0) {
      stack.unshift((value & 0x7f) | 0x80);
      value = Math.floor(value / 128);
    }
    bytes.push(...stack);
  }
  return Buffer.from(bytes);
}

function derLengthBytes(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function readDerLength(buffer, offset) {
  const first = buffer[offset];
  if ((first & 0x80) === 0) return { length: first, offset: offset + 1 };
  const count = first & 0x7f;
  let value = 0;
  for (let i = 0; i < count; i += 1) value = (value << 8) | buffer[offset + 1 + i];
  return { length: value, offset: offset + 1 + count };
}

function readLdapMessageId(buffer) {
  if (buffer[0] !== 0x30) return 1;
  let offset = readDerLength(buffer, 1).offset;
  if (buffer[offset] !== 0x02) return 1;
  const idLength = buffer[offset + 1];
  let id = 0;
  for (let i = 0; i < idLength; i += 1) id = (id << 8) | buffer[offset + 2 + i];
  return id;
}

// ExtendedResponse with resultCode success (0), empty matchedDN and diagnostic.
function startTlsSuccessResponse(messageId) {
  const resultCode = Buffer.from([0x0a, 0x01, 0x00]);
  const matchedDn = Buffer.from([0x04, 0x00]);
  const diagnostic = Buffer.from([0x04, 0x00]);
  const opContent = Buffer.concat([resultCode, matchedDn, diagnostic]);
  const op = Buffer.concat([Buffer.from([0x78]), derLengthBytes(opContent.length), opContent]);
  const idBytes = Buffer.from([0x02, 0x01, messageId & 0xff]);
  const body = Buffer.concat([idBytes, op]);
  return Buffer.concat([Buffer.from([0x30]), derLengthBytes(body.length), body]);
}

function startLdapTlsFixture(options = {}) {
  const mode = options.mode || "ldaps";
  const events = {
    connections: 0,
    secureConnections: 0,
    startTlsRequests: 0,
    plaintextBindRequests: 0,
    postUpgradeRecords: 0,
    closed: 0
  };
  const secureContext = options.cert ? tls.createSecureContext({ cert: options.cert, key: options.key }) : null;

  const server =
    mode === "ldaps"
      ? tls.createServer({ cert: options.cert, key: options.key }, (socket) => {
          events.connections += 1;
          events.secureConnections += 1;
          socket.on("data", () => {});
          socket.on("error", () => {});
          socket.on("close", () => {
            events.closed += 1;
          });
        })
      : net.createServer((socket) => {
          events.connections += 1;
          let upgraded = false;
          let buffer = Buffer.alloc(0);
          const onData = (chunk) => {
            if (upgraded) return;
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.includes(0x60)) events.plaintextBindRequests += 1;
            // ldapts sends the StartTLS request name as a plain dotted string.
            if (mode === "starttls" && buffer.includes(Buffer.from(STARTTLS_OID, "ascii"))) {
              upgraded = true;
              events.startTlsRequests += 1;
              socket.removeListener("data", onData);
              socket.write(startTlsSuccessResponse(readLdapMessageId(buffer)));
              const secureSocket = new tls.TLSSocket(socket, { isServer: true, secureContext });
              secureSocket.on("secure", () => {
                events.secureConnections += 1;
              });
              secureSocket.on("data", () => {
                events.postUpgradeRecords += 1;
              });
              secureSocket.on("error", () => {});
              secureSocket.on("close", () => {
                events.closed += 1;
              });
            }
          };
          socket.on("data", onData);
          socket.on("error", () => {});
          socket.on("close", () => {
            events.closed += 1;
          });
        });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        events,
        port,
        url: (mode === "ldaps" ? "ldaps://localhost:" : "ldap://localhost:") + port,
        close: () =>
          new Promise((done) => {
            if (typeof server.closeAllConnections === "function") server.closeAllConnections();
            server.close(() => done());
          })
      });
    });
  });
}

module.exports = { STARTTLS_OID, createFixtureCertificate, oidToDer, startLdapTlsFixture };
