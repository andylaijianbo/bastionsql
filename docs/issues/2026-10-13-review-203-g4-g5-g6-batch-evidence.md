# Batch evidence: flake root causes, G4 lifetime, G5 audit chain, G6 protocol/roles

Date 2026-10-13. Implementer DeepSeek V4.1 Flash. This file records the real
commands, raw results and explicit boundaries of this batch. It does not replace
the main agent's independent acceptance.

## 1. Unit-test flake: two real root causes, not a rerun

The earlier single unit failure was reproduced deliberately under CPU load (a
background burner process plus repeated whole-suite runs). Two distinct defects
were identified and fixed, each with its own evidence:

1. `tests/server/auth-providers-ldap-tls.test.js` "the whole flow has its own
   deadline": the assertion `destroyed >= 1` ran in the same tick as the
   rejection, but the connection is destroyed by the flow's **asynchronous
   teardown**. Under load the destroy had not run yet. Fix: assert with the
   existing bounded `waitFor` poll (the requirement - the connection IS
   destroyed - is unchanged; only the observation window is asynchronous).
2. `tests/server/auth-providers-ldap-flow.test.js` "one flow timing out does not
   disturb another concurrent flow": the fast flow's own work was a 250ms sleep
   inside a 300ms whole-flow budget - only 50ms of headroom. Under contention the
   fast flow legitimately exceeded *its own* budget and was cut off, which is
   correct product behaviour but an accidental margin dependency in the test.
   Fix: the simulated work is 50ms; the budget (300ms), every assertion and the
   isolation property (the hanging flow still times out, only its own socket is
   destroyed) are unchanged.

Evidence: before the fix, 10 whole-suite runs under load produced 2-3 failures
in these files; after the fix, 12/12 focused runs and the whole-suite runs are
clean (`.cache/review/ldap-load-*.log`, `.cache/review/flake-hunt2.log`).

## 2. Regression introduced and fixed in this batch

The audit chain initially hashed the raw audit row, but the shared canonical
serializer refuses `undefined`. Audit events whose `details` contained
`undefined` members then failed at write time (many server tests reported
`Unsupported value type 'undefined'`). Root cause: the SQL stores persist
`JSON.stringify(details)` (which drops `undefined`), while the chain hashed the
raw object. Fix: `normalizeChainValue` reduces `details`/`actorRoles` to exactly
the persisted form before hashing, in every backend. Evidence: the affected
files (`execution`, `mcp`, `http-integration`, `pilot-acceptance`) pass again,
and the full unit suite is green.

## 3. G3 workbench session login (completed)

`app.js` now adopts a server session from the HttpOnly cookie
(`GET /manage/auth/session`), sends `X-CSRF-Token` from the readable
double-submit cookie on writes, and renders an enterprise login form from
`GET /auth/providers` (a password form for LDAP/AD, an authorization redirect
for Feishu/WeCom). The token form remains as the explicit migration/dev path.
An auditor sees only the compliance settings tabs; management tabs are not
rendered at all.

## 4. G4: consumer credential lifetime and rotation

* Every consumer credential now carries a real, bounded, future expiry:
  missing -> configured default (default 90 days); explicit -> must parse, must
  be in the future, and must not exceed the configured maximum (default 365).
* `POST /manage/consumers/:id/credentials/:credentialId/rotate` issues a new
  secret and revokes the previous one in the same transaction; the old secret
  stops authenticating immediately and the rotation is audited.
* Provider secrets may be referenced by environment variable name
  (`bindPasswordEnv`, `appSecretEnv`, `corpSecretEnv`); a missing variable is a
  startup error and the value never appears in the described surface.

Evidence: `tests/server/credential-ttl.test.js`,
`tests/server/identity-provider-config.test.js`.

## 5. G5: audit hash chain, persistence and CLI

Every stored audit row now carries `sequence`, `prevHash` and `hmac` (HMAC of
the canonical JSON of `{sequence, prevHash, row}` over the persisted row shape),
written in the same transaction as the row. The key is derived from the instance
secret and never stored in the audit table.

CLI: `dataapi audit verify|export|checkpoint`.

* `verify` reports the checked count, head and reason; `--path <checkpoint>`
  supplies the external, signed checkpoint that is the only evidence able to
  prove the whole chain and a tail deletion.
* `export` writes the rows plus a fresh signed checkpoint to a 0600 file.
* `checkpoint` writes a signed head outside the database (0600).

Evidence: `tests/server/audit-store-chain.test.js` (link, tamper, hole,
reorder, prev-hash, checkpoint) and `tests/cli/audit-chain.test.js`, which
tampers a row directly in the SQLite file and deletes the tail: `verify` reports
`reason=hmac` and `reason=tail-deleted` and exits 1 in both cases.

## 6. G6: MCP version negotiation and session transport

* Documented matrix: `2026-07-28` (per-request metadata, stateless) plus
  `2025-06-18`, `2025-03-26`, `2024-11-05` (initialize/session model). A
  requested supported version is echoed; an unsupported one gets the latest
  supported version, which is the documented behaviour.
* `Mcp-Session-Id` is issued for session-based versions and binds exactly one
  consumer and environment; another consumer presenting that id gets `404`.
  `GET /mcp` opens the SSE stream (bounded count and lifetime), `DELETE /mcp`
  terminates it.
* `notifications/initialized` returns `202` with no body; a notification never
  receives a JSON-RPC response.
* `tools/list_changed` is delivered for real on the stream when the consumer's
  bindings change, so `capabilities.tools.listChanged` is now advertised `true`
  (the earlier test asserted the Phase-0 "not implemented" state and was updated
  with that reasoning).

Evidence: `tests/server/mcp-protocol.test.js` drives the server with TWO
independent clients - one `fetch` + streaming SSE reader, one `node:http` with
its own raw response parsing - and asserts negotiation, session isolation,
`tools/list`, the notification, and session termination.

## 7. G6: full-role Playwright

`tests/prd.spec.js` gained three tests: cookie-session login/logout, the
enterprise login form for a configured provider, and a full-role matrix
(developer-owner, reviewer of two different teams, api-admin, platform-admin,
auditor) asserting catalogue isolation and settings visibility per role.

Pending business decision: whether the browser authorization-code redirect for
Feishu/WeCom is required in the first pilot (it needs a public callback domain).

## 8. G5: deployment artifacts and supply chain

* `deploy/Dockerfile` (non-root, read-only app layer, real `/readyz`
  healthcheck), `deploy/docker-compose.yml`, `deploy/studio-server.example.yaml`
  (the real, strict configuration schema) and `docs/ops/deployment.md`
  (config reference, first start, upgrade, rollback, backup/restore, capacity).
* **Not verified here**: there is no container engine in this environment, so the
  image has not been built or run. The roadmap's clean-environment deployment
  gate stays open.
* Supply chain actually executed: `node scripts/supply-chain/run.js`. Result:
  lock consistency `ok` for both the main project and the OpenAPI validator tool,
  SBOMs generated (37 and 9 components), and `npm audit` **failed** because the
  configured registry mirror returns `NOT_IMPLEMENTED` for the audit API. Exit
  code 3. This is reported as "audit unavailable", never as "0 vulnerabilities"
  (`.cache/supply-chain/2026-10-13T05-13-41-381Z-70a32b/report.md`).
* OpenAPI: the real pinned validator
  (`@seriousme/openapi-schema-validator@2.11.0`) is already installed under
  `tools/openapi-validator` and `tests/server/catalog-validator.test.js` asserts
  both directions (every generated document passes, a corrupted document is
  rejected); it runs in the unit suite.

## 9. Real execution log for this batch

```
node --test "tests/kernel/**/*.test.js" "tests/cli/**/*.test.js" "tests/server/**/*.test.js"
# tests 801  # pass 801  # fail 0  # cancelled 0  # skipped 0

node scripts/run-pg-tests.js
# tests 264  # suites 10  # pass 264  # fail 0
# duration_ms 220324.4248  (natural exit 0; embedded PostgreSQL stopped)

npx playwright test
# 27 passed
```

Logs: `.cache/review/deepseek-g6-unit2.log`,
`.cache/review/deepseek-g4-pg-full2.log` / `deepseek-g6-pg-full.log`,
`.cache/review/deepseek-g4-playwright-full.log`.

## 10. Still open (with the reason)

| Item | Status | Why |
| --- | --- | --- |
| Key-version rotation CLI (`dataapi keys rotate`) | Not implemented | Needs a key-ring-backed store crypto provider; the key-ring and re-encrypt primitives exist and are unit tested |
| Notification outbox (approval SLA, expiry reminders, dead letters) | Not implemented | Uses `OneTimeStore`-style bounded retry semantics; no channel is configured in any environment yet |
| Environment as a first-class release pointer (`dev/test/prod`) | Partial | Bindings/releases carry `environment` and `/svc` is fixed to prod; the per-environment active pointer and dev-approval-cannot-activate-prod test are not implemented |
| Cross-instance MCP `tools/list_changed` via PostgreSQL | Not implemented | Notifications are delivered to streams on the instance that handled the change; a cross-instance fan-out needs the PG coordination channel |
| Clean-environment deployment (Docker build + timed run) | Not executed | No container engine in this environment |
| Real enterprise network: LDAP/AD directory, Feishu/WeCom exchange | Not executed | Needs real credentials, callback domain and network policy (pending user decision) |
