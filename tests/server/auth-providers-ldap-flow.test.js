"use strict";

/**
 * Flow ownership and deadline tests for src/server/auth/providers/ldap.js
 * (review-46).
 *
 * Every public call owns its own client set, termination state and absolute
 * deadline: a timeout may only release the connections of the flow it belongs
 * to, cleanup is bounded, late results of a cancelled flow cannot be used, and
 * refreshIdentity shares one deadline across both of its reads.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createIdentityProvider, AuthProviderError, ERROR_CODES } = require("../../src/server/auth/providers");
const { createScriptedLdapFactory, entryFromAttributes, ldapError, materializeDirectory } = require("../fixtures/auth/harness");
const fixture = require("../fixtures/auth/ldap-directory.json");

const ENTRIES = materializeDirectory(fixture.entries);
const ALICE_GUID = "44332211-6655-8877-99aa-bbccddeeff00";

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthProviderError, `expected AuthProviderError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Wraps the scripted factory so every client exposes a destroyable socket the
// way a real connection does.
function withSockets(createScripted) {
  const clients = [];
  function createClient(clientOptions) {
    const client = createScripted(clientOptions);
    client.socket = {
      destroyed: false,
      destroy() {
        this.destroyed = true;
      }
    };
    clients.push(client);
    return client;
  }
  createClient.clients = clients;
  return createClient;
}

describe("ldap flow ownership (review-46)", () => {
  test("one flow timing out does not disturb another concurrent flow", async () => {
    const alice = ENTRIES.alice;
    const bob = { ...ENTRIES.alice, sAMAccountName: ["bob"], displayName: ["Bob Li"] };
    const scripted = createScriptedLdapFactory({
      search: async ({ options }) => {
        const filter = typeof options.filter === "string" ? options.filter : "";
        if (filter.includes("alice")) return new Promise(() => {}); // hangs forever
        // The fast flow must finish inside its own 300ms whole-flow budget with
        // real headroom: the property under test is isolation from the hanging
        // flow, not how close a 250ms sleep can run to a 300ms deadline.
        await sleep(50);
        return { searchEntries: [entryFromAttributes(bob.dn, bob)], searchReferences: [] };
      }
    });
    const createClient = withSockets(scripted);
    const provider = createIdentityProvider(
      { ...fixture.baseConfig, timeouts: { operationMs: 2000, connectMs: 2000, totalMs: 300, cleanupMs: 40 } },
      { createClient }
    );

    const startedAt = Date.now();
    const slow = provider.authenticate({ username: "alice", password: "pw" });
    await sleep(100);
    const fast = provider.authenticate({ username: "bob", password: "pw" });
    const [slowResult, fastResult] = await Promise.allSettled([slow, fast]);
    const fastElapsed = Date.now() - startedAt;

    assert.equal(slowResult.status, "rejected");
    assertCode(ERROR_CODES.TIMEOUT)(slowResult.reason);
    assert.equal(
      fastResult.status,
      "fulfilled",
      `the fast flow must not be disturbed by the timed-out one: rejected with ` +
        `${fastResult.reason && fastResult.reason.code} after ${fastElapsed}ms (its own budget is 300ms)`
    );
    assert.equal(fastResult.value.externalId, ALICE_GUID);
    assert.equal(fastResult.value.status, "active");

    // The timed-out flow destroyed only its own connection.
    const bobClient = createClient.clients[1];
    assert.equal(bobClient.socket.destroyed, false);
  });

  test("a stalled unbind fails the call in bounds and closes the connection", async () => {
    const scripted = createScriptedLdapFactory({
      search: () => ({ searchEntries: [entryFromAttributes(ENTRIES.alice.dn, ENTRIES.alice)], searchReferences: [] }),
      unbind: () => new Promise(() => {})
    });
    const createClient = withSockets(scripted);
    const provider = createIdentityProvider(
      { ...fixture.baseConfig, timeouts: { operationMs: 2000, connectMs: 2000, totalMs: 1500, cleanupMs: 80 } },
      { createClient }
    );
    const started = Date.now();
    await assert.rejects(provider.authenticate({ username: "alice", password: "pw" }), assertCode(ERROR_CODES.TIMEOUT));
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(createClient.clients[0].socket.destroyed, true);
  });

  test("an unbind that rejects is destroyed as well and reports its own failure", async () => {
    const scripted = createScriptedLdapFactory({
      search: () => ({ searchEntries: [entryFromAttributes(ENTRIES.alice.dn, ENTRIES.alice)], searchReferences: [] }),
      // The fixture rejects immediately and keeps its socket open, so the
      // socket being destroyed can only have come from the provider.
      unbind: () => {
        throw ldapError("OperationsError", "unbind rejected", 1);
      }
    });
    const createClient = withSockets(scripted);
    const provider = createIdentityProvider(
      { ...fixture.baseConfig, timeouts: { operationMs: 2000, connectMs: 2000, totalMs: 1500, cleanupMs: 80 } },
      { createClient }
    );
    const started = Date.now();
    await assert.rejects(provider.authenticate({ username: "alice", password: "pw" }), assertCode(ERROR_CODES.PROTOCOL_ERROR));
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(scripted.calls.some((call) => call.op === "unbind"), true);
    assert.equal(createClient.clients[0].socket.destroyed, true);
  });

  test("a bind that succeeds after the deadline cannot continue or create a new client", async () => {
    const scripted = createScriptedLdapFactory({
      bind: async () => {
        await sleep(250);
      },
      search: () => ({ searchEntries: [entryFromAttributes(ENTRIES.alice.dn, ENTRIES.alice)], searchReferences: [] })
    });
    const createClient = withSockets(scripted);
    const provider = createIdentityProvider(
      { ...fixture.baseConfig, timeouts: { operationMs: 1000, connectMs: 1000, totalMs: 120, cleanupMs: 40 } },
      { createClient }
    );
    await assert.rejects(provider.authenticate({ username: "alice", password: "pw" }), assertCode(ERROR_CODES.TIMEOUT));
    assert.equal(createClient.clients[0].socket.destroyed, true);
    assert.equal(createClient.clients.length, 1);
    await sleep(200);
    // The late bind that resolves at ~250ms must not create the user-bind client
    // or run any search after the deadline.
    assert.equal(createClient.clients.length, 1);
    assert.equal(scripted.calls.filter((call) => call.op === "search").length, 0);
    assert.equal(scripted.calls.filter((call) => call.op === "bind").length, 1);
  });

  test("refreshIdentity applies one total deadline to both reads", async () => {
    const scripted = createScriptedLdapFactory({
      search: async () => {
        await sleep(150);
        return { searchEntries: [entryFromAttributes(ENTRIES.alice.dn, ENTRIES.alice)], searchReferences: [] };
      }
    });
    const createClient = withSockets(scripted);
    const provider = createIdentityProvider(
      { ...fixture.baseConfig, timeouts: { operationMs: 400, connectMs: 400, totalMs: 250, cleanupMs: 40 } },
      { createClient }
    );
    const started = Date.now();
    await assert.rejects(provider.refreshIdentity({ externalId: ALICE_GUID, externalIdType: "objectGUID" }), assertCode(ERROR_CODES.TIMEOUT));
    // Two reads of 150 ms each stay under totalMs individually but together
    // exceed it, so the whole refresh must reject at the original deadline.
    assert.equal(Date.now() - started < 500, true);
    assert.equal(scripted.calls.filter((call) => call.op === "search").length >= 2, true);
  });
});
