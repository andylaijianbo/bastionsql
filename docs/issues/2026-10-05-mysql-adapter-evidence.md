# MySQL adapter preparation: evidence (review 72 + 79)

2026-10-05. Companion record for
[review-72](2026-10-05-productization-review-72-mysql-adapter-preparation.md),
[review-79](2026-10-05-productization-review-79-database-test-selection-and-ci.md),
and ADR-0032. Nothing here claims the server supports MySQL yet.

## Delivered

- `src/server/datasource/adapters/mysql-sql.js` — MySQL lexical scanner and
  read-only statement preparation (kernel MySQL dialect analysis reused
  read-only).
- `src/server/datasource/adapters/mysql.js` — adapter factory with strict
  connection whitelist, DNS pinning, read-only transaction + session limit,
  `maxRows + 1` SQL bound, single total deadline, bounded pool, retryable
  close, and stable error mapping.
- `tests/server/mysql-adapter-sql.test.js`, `tests/server/mysql-adapter-connection.test.js`,
  `tests/fixtures/mysql/adapter-cases.json`.
- `tests/integration/mysql-datasource-security.test.js` — real MySQL safety
  suite.
- `scripts/lib/test-selection.js` + `tests/test-runner-selection/selection.test.js`
  and selection wiring in both database runners.
- `.github/workflows/ci.yml` — new `mysql-integration` job on `mysql:8.4.11`.

## Results actually run here

| Command | Result |
| --- | --- |
| `node --test tests/server/mysql-adapter-sql.test.js` | 7/7 pass |
| `node --test tests/server/mysql-adapter-connection.test.js` | 9/9 pass |
| `node --test tests/test-runner-selection/selection.test.js` | 7/7 pass |
| `node scripts/run-mysql-tests.js --embedded tests/integration/mysql-datasource-security.test.js` | 11/11 pass, natural exit, embedded MySQL 8.4.11, temporary data removed |
| `node scripts/run-mysql-tests.js` (default) | 31 tests / 30 pass / 1 expected Windows signal-specific skip / 0 fail, exit 0, clean shutdown |
| `node scripts/run-pg-tests.js --strict-env tests/integration/mysql-datasource-security.test.js` | refused before startup with the run-mysql-tests.js hint, exit 1 |

PG default selection (checked through the exported helper): 16 concrete files,
including `tests/integration/pg-store-snapshot.test.js` and the runner-selection
tests, and no MySQL file. The full PG default run is deliberately left for the
reviewer after the review-75 snapshot work; remote CI was not executed here.

## Harness gap found (not fixed here)

The embedded harness grants the test account `ALL PRIVILEGES ON
\`dataapi_test\`.*` only, so `CREATE DATABASE` is denied
(`ER_DBACCESS_DENIED_ERROR`). The review-72 wording asks for a random test
database. Instead of changing `scripts/lib/mysql-harness.js` (out of scope), the
integration suite isolates itself with randomly named tables inside
`dataapi_test` and drops only those tables. A decision is needed: either the
harness grants a scoped `CREATE`/`DROP` on the test server, or later MySQL
suites keep the table-scoped convention.

## Not claimed

- Formal server/registry/HTTP integration for MySQL (G4 work package).
- Any remote CI execution.

## Review 83 / 86 / 89 / 95 / 97 / 100 follow-up (2026-10-05)

Companion records:
[review-83](2026-10-05-productization-review-83-mysql-tls-pool-and-deadline.md),
[review-86](2026-10-05-productization-review-86-partial-test-pattern-missing.md),
[review-89](2026-10-05-productization-review-89-interrupted-mysql-tls-protocol.md),
[review-95](2026-10-05-productization-review-95-mysql-ci-command-boundary.md),
[review-97](2026-10-05-productization-review-97-mysql-tls-real-driver-entry.md),
[review-100](2026-10-05-productization-review-100-mysql-close-creation-race.md).
Still no server/registry/HTTP integration: this remains a pure module.

### Fixed in this pass

- `ssl: true` and every `?ssl=`/`?sslmode=` connection-string mode are
  normalized to `{ verifyIdentity: true, rejectUnauthorized: true }`. Previously
  the boolean reached `mysql2.createPool` and threw a constructor `TypeError`,
  which could be mistaken for a certificate rejection. A literal-IP host with
  TLS is refused before any credential is sent.
- The wrong `tls.connect` preflight probe is gone: TLS identity is checked on
  the pooled connection's own socket (`encrypted`, `authorized`, certificate
  present, `tls.checkServerIdentity` against the original host) before any
  statement runs. `testConnection` and `executeQuery` destroy a late checkout
  and never start a stage after the budget expired.
- The pool bound now counts live, closing, and close-failed pools, and both
  `poolFor` and the short-lived `testConnection` probe pool take the same lock,
  so concurrent callers cannot cross `maxPools`.
- Close and creation now share one lock. A creator or probe that queued behind
  `close()` re-checks the closed flag when it resumes and refuses, every stage
  refuses to create new I/O after close began, each pool is ended at most once
  (a shared, de-duplicated close attempt), and `close()` only reports success
  after every owned pool's `end()` was observed. Previously a queued second
  identity created a pool after the close snapshot, that pool was never ended,
  and `stats()` still reported all zeros with `closed: true`; the queued request
  even ran its statements. The injected external pool is still never closed.
- `scripts/lib/test-selection.js` matches every explicit argument on its own: a
  valid argument can no longer hide a missing one. A mixed selection is refused
  before startup; the all-unmatched passthrough that the harness startup-signal
  tests rely on is unchanged.
- `tests/fixtures/mysql/protocol-tls.test.js` dropped the wrong `../../src`
  imports, probes `SELECT 1 AS id` instead of a `tls_probe` table the CI never
  created, and now exercises the real driver handshake. It is explicitly
  selected, not part of the default MySQL selection, matching its documentation.
- `.github/workflows/ci.yml`: the `mysql-integration` job runs the real SQL
  safety suite, then starts the TLS fixture with mysqld flags as the container
  *command* (never `options`, which is passed to `docker create`), waits on a
  TLS-negotiating health probe, runs the protocol fixture explicitly, and always
  removes only its own container. Certificates come from the checkout that runs
  before the start step.

### Commands actually run here

| Command | Result |
| --- | --- |
| `node --test tests/server/mysql-adapter-*.test.js tests/test-runner-selection/selection.test.js` | 35 tests, 35 pass, 0 fail |
| `node scripts/run-mysql-tests.js --embedded tests/integration/mysql-datasource-security.test.js` | 11/11 pass, natural exit in 1.54 s, local MySQL stopped, temporary data removed |
| `DATAAPI_TEST_MYSQL_TLS_URL=... DATAAPI_TEST_MYSQL_TLS_CA_FILE=tests/fixtures/mysql/tls/ca.pem node --test tests/fixtures/mysql/protocol-tls.test.js` | 6/6 pass against a real MySQL 8.4.11 with `--require-secure-transport=ON`: trusted `localhost` succeeds, untrusted CA fails the handshake, wrong name is rejected, IP literal is refused, plaintext is refused |
| raw `mysql2` on the same fixture server | `ssl` object gives `HANDSHAKE_SSL_ERROR` "self-signed certificate in certificate chain"; the boolean profile gives the `createPool` `TypeError` (the old bug); the fixture CA returns a row |
| `node scripts/run-mysql-tests.js --embedded tests/mysql-harness/does-not-exist.test.js` with the signal hook | exit 143, so the all-unmatched passthrough still starts and can be terminated |
| two real runner entry points with one valid + one missing argument | both exit 1 before preparing or starting a server, and no `dataapi-mysql-test-*` / `dataapi-pg-test-*` temp dir is created |
| `.github/workflows/ci.yml` parsed with `yaml`, each `run` block checked with `bash -n` | valid; the GitHub Actions run itself was NOT executed here |

### Review 100 negative evidence

The two new close-race tests were run against the previous adapter logic (the
closed re-check, the stage guard, and the serialized close temporarily removed)
and both failed exactly as reported: `the queued request must not create a pool
after close began` and `a queued probe must refuse after close began`. The
verified fix then makes the suite green again:

| Command | Result |
| --- | --- |
| `node --test tests/server/mysql-adapter-*.test.js tests/test-runner-selection/selection.test.js` | 39 tests, 39 pass, 0 fail (includes `review100` execute and probe races, the closing/close-failed bound, and the concurrent bound) |
| `node scripts/run-mysql-tests.js --embedded tests/integration/mysql-datasource-security.test.js` (re-run after the close rewrite) | 11/11 pass, natural exit, local MySQL stopped, temporary data removed |
| TLS fixture re-run after the close rewrite | 6/6 pass |

### Review 101 / 102 follow-up (2026-10-05)

Companion records:
[review-101](2026-10-05-productization-review-101-mysql-borrowed-pool-owned-probe-close.md),
[review-102](2026-10-05-productization-review-102-mysql-tls-fixture-address-family.md).

- **101 (borrowed pool + owned probe).** `close()` no longer returns early when
  an external pool is injected: owned containers are always drained, while the
  borrowed pool is never registered in them and is never ended. Two new adapter
  entry tests cover it: (a) close resolves only after the probe pool's real
  `end()` was observed (`endCalls === 1`, borrowed `endCalls === 0`,
  `stats` all zero with `closed: true`), and (b) a probe `end()` failure makes
  `close()` reject with the pool kept in `closeFailures`, and a retry ends the
  same pool exactly once more. Both tests were run against the previous logic
  (with `if (config.pool) return` restored) and failed: "close must not report
  success before the owned probe pool ended" and "Missing expected rejection".
- **102 (fixture address family).** The fixture takes the optional
  `DATAAPI_TEST_MYSQL_TLS_ADDRESS` (default `127.0.0.1`, must be a literal IP)
  and resolves the original host `localhost` to that address for every case, so
  the machine's resolver order (`::1` first here) can no longer send the socket
  to a name that is not listening. The certificate name stays `localhost` and
  the URL host is still asserted to be `localhost`. The two negative cases first
  read the server's MySQL initial handshake from that address, so an
  `ECONNREFUSED` cannot be reported as a certificate rejection. The CI step sets
  `DATAAPI_TEST_MYSQL_TLS_ADDRESS=127.0.0.1` explicitly for its published port.

| Command (2026-10-05) | Result |
| --- | --- |
| `node --test tests/server/mysql-adapter-*.test.js tests/test-runner-selection/selection.test.js` | 41 tests, 41 pass, 0 fail |
| real MySQL 8.4.11 SQL safety suite (re-run after the 101 close edit) | 11/11 pass, natural exit, temporary data removed |
| TLS fixture against a server bound to `127.0.0.1` only while `localhost` resolves `::1` first | 6/6 pass (trusted `localhost` query succeeds, untrusted CA handshake failure, wrong name, plaintext, IP-literal refusal, driver error separation) |
| same fixture with `DATAAPI_TEST_MYSQL_TLS_ADDRESS=::1` (nothing listening) | 4 fail / 2 pass, exit 1; the positive control and both reachability guards fail, so no negative result is reported as certificate evidence |

**Local re-run recipe (Windows, bounded).** With the cached official binaries:

```powershell
$root = Join-Path $env:TEMP ("dataapi-mysql-tls-" + [guid]::NewGuid().ToString("N").Substring(0,8))
New-Item -ItemType Directory -Force (Join-Path $root "data"),(Join-Path $root "files") | Out-Null
$bin = "$PWD\.cache\mysql\mysql-8.4.11-winx64"; $tls = "$PWD\tests\fixtures\mysql\tls"
& "$bin\bin\mysqld.exe" --no-defaults "--basedir=$bin" "--datadir=$root\data" --initialize-insecure --console
$args = @("--no-defaults","--basedir=$bin","--datadir=$root\data","--port=3409","--bind-address=127.0.0.1",
  "--mysqlx=0","--console","--secure-file-priv=$root\files","--local-infile=0",
  "--ssl-ca=$tls\ca.pem","--ssl-cert=$tls\server-cert.pem","--ssl-key=$tls\server-key.pem",
  "--require-secure-transport=ON")
Start-Process -FilePath "$bin\bin\mysqld.exe" -ArgumentList $args -PassThru -WindowStyle Hidden
# wait (bounded) for readiness, then create the schema and the test account over TLS
$env:DATAAPI_TEST_MYSQL_TLS_URL   = "mysql://dataapi:testpassword@localhost:3409/dataapi_test"
$env:DATAAPI_TEST_MYSQL_TLS_CA_FILE = "tests/fixtures/mysql/tls/ca.pem"
node --test tests/fixtures/mysql/protocol-tls.test.js
# cleanup only this run: shut the server down, then delete $root
```

The CI equivalent is the `docker run` step (certificate mounted from the
checkout, port published as `127.0.0.1:3307`); the GitHub Actions run itself was
still not executed here.

The local TLS server used the checked-in certificate at
`tests/fixtures/mysql/tls` (certificate `CN=localhost`), the cached official
MySQL 8.4.11 binaries, `--require-secure-transport=ON`, and loopback binding; the
equivalent CI command is the `docker run` step above.

### Still not claimed

- The GitHub Actions workflow was not executed from this machine: the container
  start, health-probe timing, and cleanup are config-reviewed and locally
  mirrored, not remotely observed.
- Formal server/registry/HTTP integration for MySQL remains a later work
  package.
