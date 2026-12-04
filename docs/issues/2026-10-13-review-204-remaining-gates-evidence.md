# Evidence: remaining roadmap gates (rotation, cross-instance MCP, environment, outbox, CI, drill)

Date 2026-10-13. Implementer DeepSeek V4.1 Flash. Real commands, raw results and
explicit boundaries. This does not replace the main agent's acceptance.

## 1. Key ring and rotation (G5 §3, ADR-0034)

`src/server/store/key-ring-crypto.js` is a drop-in provider for the store: new
values are `kv1:<version>:...` envelopes written with the active version, and the
legacy single-key `enc:` format is read through an explicitly configured
`legacyVersion`, never guessed.

`secrets.keyRing` is validated strictly: every map value is an environment
variable name, `activeVersion`/`legacyVersion` must exist in the map, and a
referenced variable that is not set is a startup error.

`POST /manage/keys/rotate` (platform-admin) and `dataapi keys status|rotate`.
Rotation reads each stored connection through the provider and writes it back
through the data source registry, so the value is re-encrypted with the active
version. A row whose ciphertext changes between the scan and the write is skipped
instead of clobbering a concurrent PATCH; the pass is idempotent, so a re-run
resumes. The audit chain key does NOT rotate with the ring: it is derived from
the instance secret whenever a key ring is configured.

Real drill `tests/cli/keys-rotation.test.js`: two data sources written under
version 1, restart with version 2 active, the old ciphertext still decrypts, the
CLI rotates, one row's ciphertext is corrupted to prove the failure is reported
(`failed=1`, exit 1) and the row is neither dropped nor silently rewritten; a
second run reports `alreadyActive=1`.

## 2. Cross-instance MCP notification (G6 §2)

`store.createChangeChannel()` adds a PostgreSQL LISTEN/NOTIFY channel with a
validated channel name and a bounded payload. Binding create/revoke publishes
`{type:"mcp-tools-changed", consumerId}`; every instance subscribes and
re-broadcasts to its own SSE streams. A single node has no channel and stays
local. `tests/integration/pg-mcp-cross-instance.test.js`: instance B revokes a
binding and instance A's open stream receives `notifications/tools/list_changed`.

## 3. Second real MCP client in Python (review-31 / review-67)

`tests/clients/mcp_client.py` is dependency-free (standard library only) and
independent; it performs initialize / tools-list / tools-call.
`tests/server/mcp-python-client.test.js` drives it against a real server. The
interpreter is resolved by trying `python3`, then `py -3`, then `python`; a
missing Python 3 is a failure with that exact reason, never a silent skip.

## 4. Cross-environment approval gate (G4 §1)

A candidate carries one environment (`dev|test|prod`, default `prod` for legacy
definitions) and an approval records the environment it was granted for.
`publication.activate` refuses a requested environment that differs from the
candidate's and only counts approvals whose environment matches; the HTTP
activation endpoint cannot be used to cross environments either.
Evidence: `tests/server/environment-approval-gate.test.js`.

Still open: the single `activeReleaseNo` pointer per API is not split per
environment yet, so a release activated for `dev` is also what `prod` resolves.

## 5. Notification outbox (G4 §3)

Storage: a `notifications` namespace in all three stores (SQLite DDL, PostgreSQL
migration 0008, memory implementation) with a unique idempotency key, bounded
attempts, `next_attempt_at_ms` back-off and an explicit `dead` state.

Dispatcher: `notification-dispatch` runs under the job coordinator (one
dispatcher per cluster) or locally in a single-instance deployment. It produces
reminders first (approval SLA, credential expiry, both keyed so a re-run is a
no-op) and then delivers due rows with exponential back-off (30s, 60s, ... capped
at 1h).

Channels: `webhook` only, allow-listed exactly like a data source (plain http
only for loopback). Any other channel type is refused at startup instead of
silently swallowing notifications. The outbox is disabled by default.

Read surface: `GET /manage/notifications` (platform-admin/auditor) returns
counts, dead letters and recent rows.

Evidence `tests/server/notification-outbox.test.js`: disabled by default,
idempotent enqueue, delivery to a real local receiver, a dead letter after
exhausted attempts, and the allow-list refusals.

## 6. CI gaps closed

`scripts/lib/test-selection.js`: the PostgreSQL default patterns now include the
store tooling suites that no runner matched before (`tests/pg-backup-tools`,
`tests/store-tools`, `tests/store-tools-tls`, `tests/store-snapshot`,
`tests/store-transfer-fixture`, `tests/store-transfer-integration`). The real
PostgreSQL suite grew from 264 to 383 tests.

`.github/workflows/ci.yml` gained three jobs: Playwright (all roles), the deploy
drill, and the supply chain (audit pointed at the official registry because the
configured mirror does not implement the audit API).

## 7. Supply chain with a real audit

`node scripts/supply-chain/run.js --audit-registry https://registry.npmjs.org/`:
lock consistency ok for the main project and the OpenAPI validator tool, SBOMs
37 + 9 components, npm audit clean (total 0), exit 0
(`.cache/supply-chain/2026-10-13T06-06-17-678Z-98dc64/report.md`). The earlier
mirror-only run is retained as raw evidence of the mirror limitation (exit 3,
NOT_IMPLEMENTED), which is why the audit registry is now explicit and recorded
per run.

## 8. Local deploy drill (no containers)

`scripts/deploy-drill.js` (npm `drill:deploy`) runs in a clean temporary
directory with the real CLI: config -> start -> /readyz -> authenticated
management call -> stop -> WAL-aware backup -> restart on the same database
(migrations re-run, data preserved) -> restore into a fresh directory -> verify
the same accounts and that the audit chain still verifies. Latest run: complete
in about 2.7s, `summary.json` next to the artefacts.

The drill found a real defect: a file-level backup that copies only
`dataapi.sqlite` loses WAL-resident transactions, so the restore had no token.
The drill now copies the WAL sidecars and verifies the restored data.

Boundary: no container engine here, so `deploy/Dockerfile` and
`deploy/docker-compose.yml` are not built or run; Windows also cannot deliver
SIGTERM, so the graceful-shutdown path is recorded as not exercised here (it is
covered by the PostgreSQL runner's SIGTERM test on Linux CI).

## 9. Verification runs for this batch

| Suite | Result |
| --- | --- |
| Unit (kernel + cli + server) | 805 / 805, 0 fail |
| Real PostgreSQL (now including the store tooling suites) | 383 / 383, 0 fail |
| Playwright workbench | 27 passed |
| Deploy drill | complete, data + audit chain verified |

Raw logs: `.cache/review/deepseek-final-unit2.log`,
`.cache/review/deepseek-final-pg3.log`,
`.cache/review/deepseek-final-playwright.log`, and the drill `summary.json`.
Interrupted-run evidence is preserved verbatim: `deepseek-final-pg.log` (a
stalled run) and `deepseek-final-pg2.log` (2 failures: an interrupted shutdown
being accepted, and a stale primary-key count). Both were real regressions from
this batch - the PostgreSQL LISTEN socket kept the process alive, and releasing
the change channel happened before the listener stopped - and both are fixed and
re-verified in `deepseek-final-pg3.log`.

## 10. Still open

| Item | Reason |
| --- | --- |
| Per-environment active release pointer | Needs an environment dimension on releases/activations across the store contract |
| Container build/run of `deploy/*` | No container engine in this environment (CI has one) |
| MySQL against a real server | Needs the MySQL service (the CI job already provisions one) |
| Real LDAP/AD, Feishu/WeCom exchange | Needs enterprise credentials, network and callback policy |
| Approval-SLA escalation policy and real recipients | Needs the operators' on-call decision |
