"use strict";

// The authorization CODE is a one-time value, and the login entry points must
// spend it before the provider ever validates it (review-05, plan item 9).
//
// The flow primitive has refused a reused code for a while, but the two entry
// points that actually complete a code login — `oauthComplete` and `loginCode`
// — consumed only the one-time STATE and handed the code straight to the
// provider. A provider re-validates a code it is handed again, so the same code
// could be exchanged repeatedly and mint a fresh session each time: the
// primitive was correct and simply was not called.
//
// These tests therefore drive `createAuthRuntime`, not the flow module. A
// passing run means the entry point really spends the code, and each refusal is
// read off the entry point's own error rather than off a direct primitive call.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createAuthRuntime } = require("../../src/server/auth/runtime");
const { createMemoryStore } = require("../../src/server/store");
const { LOGIN_FLOW_CODES } = require("../../src/server/auth/login-flow");
const { ROLES } = require("../../src/kernel/roles");

const SECRET = "auth_code_replay_secret_key_strict_32b";
const REDIRECT = "https://studio.example/auth/callback";
const PROVIDER_ID = "corp-sso";
const BINDING = "browser-1";

/** An enterprise-messaging provider: the type that completes a code login. */
function codeProvider(overrides = {}) {
  return {
    id: PROVIDER_ID,
    type: "wecom",
    tenant: "corp",
    corpId: "ww-corp-id",
    agentId: "1000002",
    corpSecretEnv: "DATAAPI_WECOM_CORP_SECRET",
    redirectUri: REDIRECT,
    groupSource: "none",
    ...overrides
  };
}

/**
 * A runtime with one authorization-code provider whose `redirectUri` is
 * pre-registered (that address is what makes a code flow exist at all) and
 * whose network boundary is a scripted provider: the enterprise network is the
 * external dependency, not the logic under test.
 */
function createRuntime(providers, options = {}) {
  const store = createMemoryStore({ secretKey: SECRET, auditKeyMaterial: SECRET });
  const runtime = createAuthRuntime({
    store,
    config: {
      session: {},
      identity: {
        providers,
        roleMap: { rules: [{ group: "reviewers", roles: [ROLES.REVIEWER], team: "sec" }] }
      }
    },
    env: { DATAAPI_SECRET_KEY: SECRET, DATAAPI_WECOM_CORP_SECRET: "corp-secret-value" },
    accounts: store.accounts,
    ...options
  });

  // How many times a provider was asked to validate a code, and which code. A
  // refused code must never raise this.
  const seen = [];
  runtime.providerById.set(PROVIDER_ID, {
    type: "wecom",
    buildAuthorizeUrl({ state }) {
      return `${REDIRECT}?state=${encodeURIComponent(state)}`;
    },
    async authenticate({ code }) {
      seen.push(code);
      return {
        providerId: PROVIDER_ID,
        tenant: "corp",
        externalId: "u-1",
        displayName: "User One",
        groups: ["reviewers"]
      };
    }
  });
  return { runtime, store, seen };
}

function assertCode(code) {
  return (error) => {
    assert.equal(error && error.code, code, `expected ${code}, got ${error && error.code}`);
    return true;
  };
}

test("a browser callback spends the authorization code: the same code cannot be exchanged twice", async () => {
  const { runtime, seen } = createRuntime([codeProvider()]);

  const begin = await runtime.oauthBegin({ providerId: PROVIDER_ID, clientBinding: BINDING });
  assert.match(begin.authorizeUrl, /state=/, "the login URL carries the server-issued state");

  const first = await runtime.oauthComplete({
    providerId: PROVIDER_ID,
    state: begin.state,
    code: "code-1",
    clientBinding: BINDING
  });
  assert.ok(first.accountId, "the first exchange links an account");
  assert.deepEqual(seen, ["code-1"], "the provider validated the code exactly once");

  // A NEW state with the SAME code: the state is legitimately fresh, so only
  // the code can make this fail — and it must fail before the provider sees it
  // a second time.
  const second = await runtime.oauthBegin({ providerId: PROVIDER_ID, clientBinding: BINDING });
  await assert.rejects(
    () =>
      runtime.oauthComplete({
        providerId: PROVIDER_ID,
        state: second.state,
        code: "code-1",
        clientBinding: BINDING
      }),
    assertCode(LOGIN_FLOW_CODES.CODE_REPLAYED)
  );
  assert.deepEqual(seen, ["code-1"], "a replayed code never reaches the provider");

  // Control: a different code with another fresh state still completes, so the
  // refusal above is about the code and not about the login being shut.
  const third = await runtime.oauthBegin({ providerId: PROVIDER_ID, clientBinding: BINDING });
  const exchanged = await runtime.oauthComplete({
    providerId: PROVIDER_ID,
    state: third.state,
    code: "code-2",
    clientBinding: BINDING
  });
  assert.ok(exchanged.accountId);
  assert.deepEqual(seen, ["code-1", "code-2"]);
});

test("a code login spends the code too, and a state cannot be spent by another binding", async () => {
  const { runtime, seen } = createRuntime([codeProvider()]);

  const begin = await runtime.oauthBegin({ providerId: PROVIDER_ID, clientBinding: BINDING });
  const login = await runtime.loginCode({
    providerId: PROVIDER_ID,
    state: begin.state,
    code: "code-3",
    clientBinding: BINDING
  });
  assert.ok(login.accountId, "the code login completes");

  // The state is spent, so reusing it is refused on the state alone.
  await assert.rejects(
    () =>
      runtime.loginCode({
        providerId: PROVIDER_ID,
        state: begin.state,
        code: "code-3",
        clientBinding: BINDING
      }),
    assertCode(LOGIN_FLOW_CODES.STATE_INVALID)
  );

  // A fresh state does not rescue the code: the code is spent independently.
  const again = await runtime.oauthBegin({ providerId: PROVIDER_ID, clientBinding: BINDING });
  await assert.rejects(
    () =>
      runtime.loginCode({
        providerId: PROVIDER_ID,
        state: again.state,
        code: "code-3",
        clientBinding: BINDING
      }),
    assertCode(LOGIN_FLOW_CODES.CODE_REPLAYED)
  );
  assert.deepEqual(seen, ["code-3"], "only the first exchange reached the provider");

  // The state is bound to the browser that started it: another binding cannot
  // spend it even with a code that has never been used.
  const foreign = await runtime.oauthBegin({ providerId: PROVIDER_ID, clientBinding: BINDING });
  await assert.rejects(
    () =>
      runtime.loginCode({
        providerId: PROVIDER_ID,
        state: foreign.state,
        code: "code-4",
        clientBinding: "another-browser"
      }),
    assertCode(LOGIN_FLOW_CODES.STATE_MISMATCH)
  );
  assert.deepEqual(seen, ["code-3"], "a mismatched binding is refused before the provider");
});

test("a password provider has no code flow, so a code login against it is refused rather than guessed", async () => {
  const { runtime } = createRuntime(
    [
      {
        id: PROVIDER_ID,
        type: "ldap",
        tenant: "corp",
        url: "ldaps://ldap.corp.example:636",
        bindDn: "cn=svc,ou=service,dc=corp,dc=example",
        bindPasswordEnv: "DATAAPI_LDAP_BIND_PASSWORD",
        searchBase: "ou=people,dc=corp,dc=example",
        usernameAttribute: "sAMAccountName",
        identityAttribute: "objectGUID",
        identityEncoding: "guid-hex",
        displayNameAttribute: "displayName",
        status: { mode: "ad-user-account-control" },
        groups: { mode: "dn-attribute", attribute: "memberOf" }
      }
    ],
    { env: { DATAAPI_SECRET_KEY: SECRET, DATAAPI_LDAP_BIND_PASSWORD: "bind-secret" } }
  );

  // No pre-registered redirect address means no code was ever issued against
  // this provider, so there is nothing to exchange — and saying so is the only
  // honest answer.
  await assert.rejects(
    () => runtime.loginCode({ providerId: PROVIDER_ID, state: "any", code: "code-5", clientBinding: BINDING }),
    /cannot complete a code login/
  );
});
