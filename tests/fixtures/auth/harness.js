"use strict";

// Shared harnesses for tests/server/auth-providers-*.test.js.
//
// These fakes only exercise the provider modules' own logic. They are never
// imported by src/, so a scripted transport can never become a production
// identity path (review-12 B: no mock identity in production).

function jsonResponse(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() {
      return text;
    }
  };
}

/**
 * Scripted fetch. `handler(url, options, calls)` returns a response or throws.
 * Every call is recorded so a test can assert request shape, ordering and that
 * one-time codes are never replayed.
 */
function createScriptedFetch(handler) {
  const calls = [];
  async function fetchImpl(url, options = {}) {
    const call = {
      url: String(url),
      method: (options.method || "GET").toUpperCase(),
      headers: options.headers || {},
      body: options.body === undefined ? undefined : options.body
    };
    calls.push(call);
    if (handler === undefined) {
      throw new Error(`unexpected fetch call: ${call.method} ${call.url}`);
    }
    const result = await handler(call, calls);
    return result === undefined ? jsonResponse(200, {}) : result;
  }
  fetchImpl.calls = calls;
  return fetchImpl;
}

function parseBody(call) {
  return call.body === undefined ? null : JSON.parse(call.body);
}

function header(call, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(call.headers || {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function entryFromAttributes(dn, attributes) {
  return { dn, ...attributes };
}

/**
 * Turn the JSON fixture (`objectGUIDHex`) into directory entries whose binary
 * identity attribute is a real Buffer, which is what ldapts returns for an
 * attribute requested with `explicitBufferAttributes`.
 */
function materializeDirectory(entries, binaryAttribute = "objectGUID") {
  const out = {};
  for (const [key, entry] of Object.entries(entries)) {
    const copy = { ...entry };
    if (copy.objectGUIDHex !== undefined) {
      const hexes = Array.isArray(copy.objectGUIDHex) ? copy.objectGUIDHex : [copy.objectGUIDHex];
      copy[binaryAttribute] = hexes.map((hex) => Buffer.from(hex, "hex"));
      delete copy.objectGUIDHex;
    }
    out[key] = copy;
  }
  return out;
}

/**
 * Scripted ldapts client factory. The returned factory is injected through
 * `options.createClient`, so the provider code runs unchanged against a fake
 * that records bind/search/unbind ordering and returns dictated entries.
 *
 * `handler` receives ({ clientIndex, op, dn, password, base, options, calls }).
 */
function createScriptedLdapFactory(handler = {}) {
  const calls = [];
  const clients = [];
  function createClient(clientOptions) {
    const index = clients.length;
    const client = {
      clientOptions,
      async startTLS(tlsOptions) {
        calls.push({ clientIndex: index, op: "startTLS", tlsOptions });
        if (handler.startTLS) return handler.startTLS({ clientIndex: index, tlsOptions, calls });
        return undefined;
      },
      async bind(dn, password) {
        calls.push({ clientIndex: index, op: "bind", dn, password });
        if (handler.bind) return handler.bind({ clientIndex: index, dn, password, calls });
        return undefined;
      },
      async search(base, searchOptions) {
        calls.push({ clientIndex: index, op: "search", base, options: searchOptions });
        if (handler.search) return handler.search({ clientIndex: index, base, options: searchOptions, calls });
        return { searchEntries: [], searchReferences: [] };
      },
      async unbind() {
        calls.push({ clientIndex: index, op: "unbind" });
        if (handler.unbind) return handler.unbind({ clientIndex: index, calls });
        return undefined;
      },
      isConnected() {
        return true;
      },
      isBound() {
        return true;
      }
    };
    clients.push(client);
    return client;
  }
  createClient.calls = calls;
  createClient.clients = clients;
  return createClient;
}

function ldapError(name, message, code) {
  const error = new Error(message);
  error.name = name;
  if (code !== undefined) error.code = code;
  return error;
}

module.exports = {
  createScriptedFetch,
  createScriptedLdapFactory,
  entryFromAttributes,
  header,
  jsonResponse,
  ldapError,
  materializeDirectory,
  parseBody
};
