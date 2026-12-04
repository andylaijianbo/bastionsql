"use strict";

// Portable real-protocol TLS tests for the MySQL adapter.
//
// Selection: this file lives under tests/fixtures and therefore is NOT part of
// any runner's default selection (`node scripts/run-mysql-tests.js`). It is run
// explicitly, both in CI and locally:
//
//   node --test tests/fixtures/mysql/protocol-tls.test.js
//
// Environment (a missing fixture is a hard failure, never a skip):
//   DATAAPI_TEST_MYSQL_TLS_URL      mysql://user:pass@localhost:<port>/<db>
//   DATAAPI_TEST_MYSQL_TLS_CA_FILE  path to the CA PEM that signed the server
//   DATAAPI_TEST_MYSQL_TLS_ADDRESS  literal address of that server (default
//                                   127.0.0.1). The certificate is issued for
//                                   DNS:localhost, while the socket must go to
//                                   the address this test really started; the
//                                   explicit resolver below prevents the host
//                                   resolver order (for example ::1 first) from
//                                   turning a wrong-address refusal into a
//                                   fake certificate negative.
//
// CI starts a MySQL 8.4 container from tests/fixtures/mysql/tls with
// --require-secure-transport=ON; the certificate is issued for DNS:localhost,
// so the cases below exercise the real mysql2 handshake (initial handshake,
// SSLRequest, TLS, then auth) instead of a captured options object. The probe
// query needs no table of its own, so the fixture cannot pass only because a
// bootstrap step created something.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");

const { CODES, KernelError } = require("../../../src/kernel/errors");
const { createMysqlAdapter } = require("../../../src/server/datasource/adapters/mysql");

// `SELECT 1 AS id` satisfies the read-only adapter and returns a real row
// without depending on any table the preparation step may not have created.
const PROBE_SQL = "SELECT 1 AS id";

function codeOf(err) {
  return err instanceof KernelError ? err.code : null;
}

function tlsFixture() {
  const url = process.env.DATAAPI_TEST_MYSQL_TLS_URL;
  const caFile = process.env.DATAAPI_TEST_MYSQL_TLS_CA_FILE;
  const address = process.env.DATAAPI_TEST_MYSQL_TLS_ADDRESS || "127.0.0.1";
  assert.ok(
    url && caFile,
    "the TLS fixture is required: set DATAAPI_TEST_MYSQL_TLS_URL and DATAAPI_TEST_MYSQL_TLS_CA_FILE " +
      "(CI starts it from tests/fixtures/mysql/tls; locally start the same certified server)"
  );
  assert.ok(fs.existsSync(caFile), `the TLS fixture CA file must exist at ${caFile}`);
  assert.ok(
    net.isIP(address) !== 0,
    `DATAAPI_TEST_MYSQL_TLS_ADDRESS must be the literal address of the fixture server, got ${JSON.stringify(address)}`
  );
  const parsed = new URL(url);
  assert.equal(parsed.hostname, "localhost", "the checked-in certificate is issued for DNS:localhost");
  return {
    ca: fs.readFileSync(caFile, "utf8"),
    host: parsed.hostname,
    address,
    port: Number.parseInt(parsed.port || "3306", 10),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: parsed.pathname.replace(/^\//, "")
  };
}

// Every case connects to the address of the server this run actually started,
// while the original host name stays `localhost` for certificate identity.
function fixtureResolver(fixture) {
  return {
    async resolve() {
      return [fixture.address];
    }
  };
}

function baseConnection(fixture) {
  return {
    host: fixture.host,
    port: fixture.port,
    user: fixture.user,
    password: fixture.password,
    database: fixture.database
  };
}

function queryOptions(timeoutMs = 5000) {
  return { sql: PROBE_SQL, params: {}, timeoutMs, maxRows: 10 };
}

// Guard against a fake certificate negative: before claiming "the certificate
// was rejected", prove the address under test really hosts this fixture server
// by reading its MySQL initial handshake. A refused connection cannot pass.
async function assertFixtureReachable(fixture) {
  const socket = net.connect({ host: fixture.address, port: fixture.port });
  try {
    const bytes = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no MySQL handshake from ${fixture.address}:${fixture.port}`)),
        2000
      );
      socket.once("data", (chunk) => {
        clearTimeout(timer);
        resolve(chunk.length);
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.ok(bytes > 0, "the fixture server must send its MySQL initial handshake");
  } finally {
    socket.destroy();
  }
}

test("review89: a certificate for the original host name passes the real handshake", async () => {
  const fixture = tlsFixture();
  const adapter = createMysqlAdapter({ allowedHosts: [fixture.host], resolver: fixtureResolver(fixture) });
  try {
    const result = await adapter.executeQuery(
      { connection: { ...baseConnection(fixture), ssl: { ca: fixture.ca } } },
      queryOptions()
    );
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].id, 1);
  } finally {
    await adapter.close();
  }
});

test("review97: an untrusted CA fails the real TLS handshake, not the driver constructor", async () => {
  const fixture = tlsFixture();
  const adapter = createMysqlAdapter({ allowedHosts: [fixture.host], resolver: fixtureResolver(fixture) });
  try {
    await assertFixtureReachable(fixture);
    // Positive control in the same file: the identical host, port and
    // credentials complete the handshake when the fixture CA is trusted, so a
    // failure here can only come from certificate verification. `ssl: true`
    // must reach mysql2 as an object profile; a boolean would throw a
    // TypeError before any connection instead of a datasource error.
    await assert.rejects(
      () =>
        adapter.executeQuery(
          { connection: { ...baseConnection(fixture), ssl: true } },
          queryOptions()
        ),
      (err) => {
        assert.ok(!(err instanceof TypeError), "ssl: true must not fail in the driver constructor");
        assert.equal(codeOf(err), CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
        assert.ok(!err.message.includes(fixture.password));
        return true;
      }
    );
  } finally {
    await adapter.close();
  }
});

test("review97: the driver separates a TLS verification failure from a boolean profile", async () => {
  const fixture = tlsFixture();
  // Direct mysql2 evidence for the same host and credentials: the untrusted
  // profile fails inside the handshake, while a raw boolean profile fails in
  // the constructor. The two categories must never be confused, otherwise a
  // TypeError could be mistaken for a certificate rejection.
  const driver = require("mysql2/promise");
  // The socket goes to the address this run started; the original host name
  // stays for the certificate identity, exactly like the adapter does.
  const stream = () => require("node:net").connect({ host: fixture.address, port: fixture.port });
  await assert.rejects(
    () =>
      driver.createConnection({
        ...baseConnection(fixture),
        stream,
        ssl: { verifyIdentity: true, rejectUnauthorized: true }
      }),
    (err) => /HANDSHAKE_SSL_ERROR|certificate/i.test(`${err.code} ${err.message}`)
  );
  assert.throws(
    () => driver.createPool({ ...baseConnection(fixture), stream, ssl: true }),
    (err) => err instanceof TypeError
  );
});

test("review89: a certificate for another name is rejected before authentication completes", async () => {
  const fixture = tlsFixture();
  const adapter = createMysqlAdapter({
    allowedHosts: ["wrong.example"],
    resolver: fixtureResolver(fixture)
  });
  try {
    await assertFixtureReachable(fixture);
    await assert.rejects(
      () =>
        adapter.executeQuery(
          { connection: { ...baseConnection(fixture), host: "wrong.example", ssl: { ca: fixture.ca } } },
          queryOptions()
        ),
      (err) => {
        assert.ok(!(err instanceof TypeError));
        assert.equal(codeOf(err), CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
        assert.ok(!err.message.includes(fixture.password));
        return true;
      }
    );
  } finally {
    await adapter.close();
  }
});

test("review89: the TLS fixture refuses a plaintext session", async () => {
  const fixture = tlsFixture();
  const adapter = createMysqlAdapter({ allowedHosts: [fixture.host], resolver: fixtureResolver(fixture) });
  try {
    await assert.rejects(
      () => adapter.executeQuery({ connection: baseConnection(fixture) }, queryOptions()),
      (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
    );
  } finally {
    await adapter.close();
  }
});

test("review89: TLS with an IP-literal host is refused before any credential is sent", async () => {
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"] });
  try {
    await assert.rejects(
      () =>
        adapter.executeQuery(
          { connection: { host: "127.0.0.1", port: 3306, user: "u", password: "p", database: "d", ssl: true } },
          queryOptions(2000)
        ),
      (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED && /verifiable host name/.test(err.message)
    );
  } finally {
    await adapter.close();
  }
});
