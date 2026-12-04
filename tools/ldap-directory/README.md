# Isolated LDAP directory

An in-process LDAPS directory used by `tests/ldap/openldap-real-bind.test.js`
when no external directory is configured. It is intentionally separate from the
project's own `package.json`: the server's LDAP provider depends on `ldapts` (a
client) and must not gain a server implementation.

- Package: `ldapjs-promise`
- Exact version: `4.0.0`
- Install: `node tools/ldap-directory/install.js`
- Loaded by absolute path from `tests/fixtures/ldap/in-process-directory.js`, so
  nothing in the project's `node_modules` can stand in for it.

If it is missing, the real-bind suite fails with the install command instead of
skipping.

## Why `ldapjs-promise` and not `ldapjs`

`ldapjs` itself is marked "decommissioned" on npm, and so is every `@ldapjs/*`
package it is built from. `ldapjs-promise` is a maintained fork that reuses the
same `@ldapjs/*` protocol packages, so the deprecation warnings appear either
way. The decision is deliberate:

- The directory is a **test-only** dependency, installed in its own directory
  and audited independently by `scripts/supply-chain/run.js`. It is not part of
  the shipped server, which never runs an LDAP server.
- It is the only package on npm that implements the LDAP **server** side
  (`bind`/`search`/`add`/`modify`/`del` with real filter evaluation) in
  JavaScript. `ldap-server-mock` was rejected: every bind succeeds regardless of
  the password, so it cannot test a refused login, and it is AGPL-3.0.
- The alternative was to keep the suite unexecutable outside CI. A maintained
  fork of the only real implementation is a smaller risk than a gate nobody can
  run.

Two defects in that implementation are worked around, both documented in
`tests/fixtures/ldap/in-process-directory.js` and pinned by
`tests/server/ldap-in-process-directory.test.js`:

1. `res.send(entryObject)` lowercases the entry's attribute names and then
   compares them against the request's names unchanged, silently emptying every
   camelCase attribute. The directory sends `SearchEntry` instances instead.
2. `AddRequest` parsing lowercases every attribute name before the handler sees
   it, so the client's original casing is unrecoverable. The directory restores
   the schema's spelling.

## What this is not

It is a protocol implementation, not OpenLDAP. It exercises the provider's wire
behaviour — bind refusal, search scope and filtering, group modification, TLS
verification — but not OpenLDAP's schema, ACLs or TLS stack. The `openldap` CI
job remains the gate, and `verification.liveVerification` in
`src/server/auth/providers/ldap.js` stays `"pending"` until that job is green.

## CI

```
node tools/ldap-directory/install.js
```

Only needed where the suite runs in its in-process mode. The `openldap` CI job
sets `DATAAPI_TEST_LDAP_*` and talks to a real container instead, so it does not
need this tool.
