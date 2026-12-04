"use strict";

/**
 * Local LDAP/TLS network evidence (review-41 item 4).
 *
 * These tests run the real ldapts client against isolated local fixtures, so
 * the encryption-before-bind order, certificate rejection, deadline behaviour
 * and socket release are observed on real sockets. They are protocol evidence,
 * not acceptance of a real AD/OpenLDAP directory or an enterprise network.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createFixtureCertificate, startLdapTlsFixture } = require("../fixtures/auth/ldap-tls-server");
const { createIdentityProvider, AuthProviderError, ERROR_CODES } = require("../../src/server/auth/providers");
const { createScriptedLdapFactory, entryFromAttributes, materializeDirectory } = require("../fixtures/auth/harness");
const fixture = require("../fixtures/auth/ldap-directory.json");

const { cert, key } = createFixtureCertificate({ commonName: "localhost" });

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthProviderError, `expected AuthProviderError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

function configFor(fixtureServer, overrides = {}) {
  return {
    ...fixture.baseConfig,
    url: fixtureServer.url,
    groups: { mode: "dn-attribute", attribute: "memberOf" },
    timeouts: { operationMs: 400, connectMs: 500, totalMs: 1500 },
    ...overrides
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

describe("ldap tls network evidence", () => {
  test("LDAPS establishes TLS before the bind", async () => {
    const server = await startLdapTlsFixture({ cert, key, mode: "ldaps" });
    try {
      const provider = createIdentityProvider(configFor(server, { tls: { ca: cert, minVersion: "TLSv1.2" } }));
      await assert.rejects(provider.authenticate({ username: "alice", password: "user-password" }), assertCode(ERROR_CODES.TIMEOUT));
      assert.equal(server.events.secureConnections, 1);
      assert.equal(server.events.plaintextBindRequests, 0);
    } finally {
      await server.close();
    }
  });

  test("a self-signed certificate is rejected without a trust anchor", async () => {
    const server = await startLdapTlsFixture({ cert, key, mode: "ldaps" });
    try {
      const provider = createIdentityProvider(configFor(server));
      await assert.rejects(provider.authenticate({ username: "alice", password: "user-password" }), assertCode(ERROR_CODES.TLS_ERROR));
      assert.equal(server.events.secureConnections, 0);
    } finally {
      await server.close();
    }
  });

  test("StartTLS upgrades the connection before any bind is sent", async () => {
    const server = await startLdapTlsFixture({ cert, key, mode: "starttls" });
    try {
      const provider = createIdentityProvider(configFor(server, { tls: { startTLS: true, ca: cert } }));
      await assert.rejects(provider.authenticate({ username: "alice", password: "user-password" }), assertCode(ERROR_CODES.TIMEOUT));
      assert.equal(server.events.startTlsRequests, 1);
      assert.equal(server.events.secureConnections, 1);
      assert.equal(server.events.plaintextBindRequests, 0);
      assert.equal(server.events.postUpgradeRecords > 0, true);
    } finally {
      await server.close();
    }
  });

  test("a stalled server hits the deadline and the client releases the socket", async () => {
    const server = await startLdapTlsFixture({ mode: "blackhole" });
    try {
      const provider = createIdentityProvider(configFor(server, { tls: { startTLS: true } }));
      await assert.rejects(provider.authenticate({ username: "alice", password: "user-password" }), assertCode(ERROR_CODES.TIMEOUT));
      assert.equal(await waitFor(() => server.events.closed >= 1), true);
    } finally {
      await server.close();
    }
  });

  test("the whole flow has its own deadline apart from the per-call timeout", async () => {
    let destroyed = 0;
    const entries = materializeDirectory(fixture.entries);
    const createClient = createScriptedLdapFactory({
      search: async ({ base, options }) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const filter = String(options.filter);
        if (filter.startsWith("(sAMAccountName=")) {
          return { searchEntries: [entryFromAttributes(entries.alice.dn, entries.alice)], searchReferences: [] };
        }
        if (filter.startsWith("(member=")) {
          return {
            searchEntries: [
              { dn: "cn=developers,ou=groups,dc=corp,dc=example", cn: ["developers"], memberOf: ["cn=engineering,ou=groups,dc=corp,dc=example"] }
            ],
            searchReferences: []
          };
        }
        if (base === "cn=engineering,ou=groups,dc=corp,dc=example") {
          return { searchEntries: [{ dn: base, cn: ["engineering"], memberOf: [] }], searchReferences: [] };
        }
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(
      {
        ...fixture.baseConfig,
        groups: {
          mode: "search",
          searchBase: "ou=groups,dc=corp,dc=example",
          memberAttribute: "member",
          groupIdentifierAttribute: "cn",
          recursion: { attribute: "memberOf", maxDepth: 3, maxGroups: 10 }
        },
        timeouts: { operationMs: 150, connectMs: 500, totalMs: 250 }
      },
      {
        createClient: (clientOptions) => {
          const client = createClient(clientOptions);
          client.socket = {
            destroy() {
              destroyed += 1;
            }
          };
          return client;
        }
      }
    );
    await assert.rejects(provider.authenticate({ username: "alice", password: "user-password" }), assertCode(ERROR_CODES.TIMEOUT));
    // The flow's teardown destroys the connection asynchronously; the rejection
    // is what proves the deadline fired, and the destroy is awaited rather than
    // assumed to have happened in the same tick as the rejection.
    // The connection is destroyed by the flow's asynchronous teardown. The
    // requirement is that it IS destroyed; the observation window is generous
    // so a slow scheduler cannot report a released socket as leaked. It is not
    // a product budget and no security condition is relaxed by waiting longer.
    assert.equal(await waitFor(() => destroyed >= 1, 15000), true, "the timed-out connection must be destroyed");
  });
});
