# Threat model — DataAPI Studio prototype

Scope: the running studio-server (HTTP workbench + `/manage` + `/svc` + MCP),
the CLI, the stores (memory/SQLite/PostgreSQL) and the data-source adapters.

This document lists the **actual** assets, trust boundaries, abuse cases and the
mitigations that exist in this repository today. It is a threat model, not a
penetration-test report: **no penetration test has been performed** and none is
claimed here. A real penetration test against a real deployment remains a
final decision (see the master delivery checklist).

## 1. Assets

| Asset | Where |
| --- | --- |
| API definitions and consumption SQL | store (`candidates`, `releases`) |
| Data-source credentials / connection options | `datasources`, encrypted by the key ring |
| Consumer credentials (hashed tokens) | `consumers`/`credentials`, `lastUsedAt` |
| Session cookies and author tokens | `auth/runtime.js`, `http/index.js` |
| One-time device/OAuth flows | `auth/login-flow/*` |
| Audit hash chain | `operations/audit-*`, `audit_events` |
| Encryption key ring | `store/key-ring-crypto.js`, `operations/key-ring.js` |
| Versioned approval policy | `governance/policy.js` (+ optional file) |
| Notification outbox (no secrets in body) | `operations/notification-dispatch.js` |
| Metrics and structured logs | `operations/metrics.js`, `operations/logging.js` |

## 2. Trust boundaries

1. **Untrusted callers → HTTP `/svc/...`, `/manage/...`, `/api/...`, MCP.** All
   input is untrusted: paths, query, body, headers, MCP params.
2. **Browser workbench ↔ server.** Cookie session + CSRF token + Origin check.
3. **External identity providers (LDAP/AD, Feishu, WeCom).** Responses are
   untrusted; secrets are resolved from env by name at runtime only.
4. **Data sources.** Treated as semi-trusted; the studio never composes SQL by
   string concatenation and never lets a caller override connection options.
5. **Cross-instance PostgreSQL.** Coordination (locks, rate limits, change
   notifications) uses the database; a compromised peer is out of scope.
6. **Operators / CLI.** A local actor with a device-code login and a `0600`
   token file.

## 3. Abuse cases and existing mitigations

| Abuse case | Mitigation in this repo |
| --- | --- |
| SQL injection / statement smuggling | Named parameter binding only; dialect-aware static SQL analysis (`kernel/sql.js`); read-only transactions; `multiStatements` refused |
| Reading data outside a field allow-list | Field-level `Denied` permissions enforced in the execution path and catalog; not disableable by policy |
| Cross-environment promotion (dev → prod) | Environment is first-class; a dev approval cannot activate prod; `/svc/...` fixed to prod; a caller cannot pass an environment to escalate |
| Approval bypass (self-approval, one person, weak role) | Proposer excluded; `requiredCount` counts **distinct** approvers; required role enforced; current-actor snapshot re-check; policy-change makes approvals stale |
| Disabling safety rules via policy | Policy files may only **add/raise**; downgrading a built-in `Block`, changing the built-in approver role, or unknown keys are rejected at load |
| Credential theft / permanent tokens | Bounded future `expiresAt` (default 90 / max 365 days); rotation revokes the old token in one transaction; `getByHash` re-checks consumer state |
| Audit tampering / tail deletion | Per-row `sequence`/`prevHash`/`hmac` written in the business transaction; `dataapi audit verify/export/checkpoint` detects tampering and tail deletion against an external checkpoint |
| Key compromise / rotation | Versioned envelope encryption; `dataapi keys status|rotate` re-encrypts without dropping unreadable rows; audit-chain key is separate from the ring |
| Session hijack / CSRF / replay | HttpOnly session cookie, CSRF token on writes, Origin check, absolute + idle TTLs, one-time device/OAuth codes consumed once |
| SSRF via notification webhook | Channel URL allow-list; only loopback may use `http`; unknown channel types refused at startup; delivery is bounded with retries/dead-letter |
| Log/metric leakage of secrets | Controlled, bounded log field set with secret-shaped keys redacted; metrics labels bounded; secrets never in `/manage/settings` (presence only) |
| MCP session hijack / environment confusion | MCP session bound to one consumer and one environment; catalog and tools cannot switch environment via params |
| Cross-team data exposure | Team-scoped reads/writes; `/manage` and workbench filtered by team; impact analysis scoped to the owning team |
| Denial of service | Bounded rate limits (shared across instances), auth-failure limiter, connection/pool budgets, `maxRows+1` truncation, query deadlines |

## 4. Explicitly out of scope (needs enterprise environment / decision)

- A real penetration test against a real deployment.
- Real IdP network reachability, callback URLs and directory attribute mapping.
- Capacity/scale targets, SLO thresholds and the alerting stack.
- Compliance retention/SIEM requirements.

These are recorded in the master delivery checklist and are **not** claimed as
done here.
