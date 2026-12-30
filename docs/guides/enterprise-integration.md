# Enterprise Integration Guide

This guide covers the P0/P1 capabilities added after baseline `ba50327`:
declarative query filters, OIDC browser login, MCP/OAuth 2.1, notification
channels, external key providers, quotas, per-consumer usage, and the thin
client SDKs. All features are off unless configured; existing contracts and
credentials continue to work unchanged.

## 1. Declarative query filters and sorting

Add `api.query` to a read-only SQL contract to let consumers filter and sort
without publishing a new API per combination. Values are always bound as
parameters; callers can only pick declared columns, operators and directions.

```json
{
  "api": {
    "id": "commerce-orders",
    "query": {
      "filters": [
        { "name": "status", "column": "status", "type": "STRING", "operators": ["eq", "in"] },
        { "name": "amount", "column": "total_cents", "type": "INTEGER", "operators": ["gte", "lte", "between"] },
        { "name": "closed", "column": "closed_at", "type": "TIMESTAMP", "operators": ["isnull", "notnull"] }
      ],
      "sort": {
        "param": "sort",
        "columns": { "created": "created_at", "amount": "total_cents" },
        "default": "-created",
        "maxKeys": 2
      }
    }
  }
}
```

Request forms (HTTP query parameters or MCP tool arguments):

- Suffix form: `?status=paid&amount_gte=100&amount_lt=500&amount_between=10,20`
- Prefix form: `?status=in:paid,pending&closed=notnull&status=eq:paid`
- Sort: `?sort=-created,amount` (prefix `-` for descending, `+`/none for ascending)

Supported operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `between`,
`like`, `isnull`, `notnull`. `like` is rejected for non-string types. `in`
accepts at most `maxValues` (default 50, capped at 100). Filters and sort are
excluded for non-SQL kinds, for masked/denied fields, and `query.sort` is
rejected together with keyset pagination because keyset `orderBy` defines the
row order. Unknown keys, disallowed operators, invalid values and bad sort keys
return `BASTION_PARAM_INVALID`; the generated predicate still passes the AST
firewall and field policy. The Workbench Studio **Settings** panel edits both
lists and shows a hint when keyset pagination locks sorting.

Keyset pagination (`pagination.mode: "keyset"`): declare at least one
`orderBy` column (no duplicate or invalid columns; direction `ASC` or `DESC`)
and set `pagination.keyColumns` to unique tie-breaker columns such as the
primary key (`["id"]`) when `orderBy` columns are not themselves unique.
Tie-breakers are appended in ascending order to `ORDER BY` and to the signed
cursor tuple so rows sharing a sort value are neither skipped nor repeated
across pages. Since 2.0, a truncated page that cannot produce a valid cursor
(NULL sort key, masked/denied sort column, or a response byte budget too small
for one row) fails with a structured error rather than returning
`truncated: true` with an empty `nextCursor`.

## 2. OIDC browser login

Set:

```bash
BASTION_OIDC_ISSUER=https://idp.example.com
BASTION_OIDC_AUDIENCE=bastionsql
BASTION_OIDC_JWKS_URL=https://idp.example.com/.well-known/jwks.json
BASTION_OIDC_CLIENT_ID=bastionsql-web
BASTION_OIDC_CLIENT_SECRET=...
BASTION_OIDC_REDIRECT_URL=https://bastion.example.com/auth/oidc/callback   # optional
BASTION_OIDC_GROUP_CLAIM=groups
BASTION_OIDC_GROUP_ROLE_MAP='{"data-platform":"author","platform-ops":"admin","auditors":"reviewer"}'
```

The login page discovers `/auth/oidc/config` and shows **Sign in with SSO**.
The flow uses authorization code + PKCE (`S256`), a single-use state, a nonce,
and ID-token verification through the existing OIDC verifier. First login
creates a deterministic account (`oidc_<sha256(issuer + sub)[:16]>`); IdP groups
map to platform roles (unmapped users default to `viewer`). Each login writes
`auth.oidc_login` to the audit chain. Local password login remains available
as break-glass.

## 3. MCP OAuth 2.1 and consumer OAuth

Public discovery and protocol endpoints (mounted on the control plane, and on
data-plane-only nodes for the two `/.well-known` documents):

- `GET /.well-known/oauth-protected-resource` and `.../mcp` — RFC 9728 metadata
  with `resource` and `authorization_servers`.
- `GET /.well-known/oauth-authorization-server` — authorization, token,
  registration and revocation endpoints, PKCE `S256`, `authorization_code`,
  `client_credentials` and `refresh_token` grants.
- `POST /oauth/register` — dynamic client registration (persisted in the
  metadata store with a TTL and shared across replicas).
- `GET /oauth/authorize` — authorization code + PKCE; requires a signed-in
  Workbench session and `consumer_id`; requested scopes must be a subset of the
  consumer's active bindings.
- `POST /oauth/token` — `authorization_code`, `client_credentials` or
  `refresh_token` (`client_id` is the consumer ID, `client_secret` is a consumer
  credential for `client_credentials`). `authorization_code` and `refresh_token`
  responses include a rotating `bsql_r_` refresh token (30-day TTL, hashed at
  rest in `oauth_refresh_tokens`); `client_credentials` never issues refresh
  tokens. Replaying a consumed refresh token for its owning client revokes the
  entire rotation family. Refresh narrows scopes to currently active consumer
  bindings and checks account `tokens_revoked_before`, and non-burning
  validation errors (`invalid_target`, `invalid_scope`) leave the refresh token
  usable.
- `POST /oauth/revoke` — RFC 7009 token revocation (`token` form field, optional
  `token_type_hint`). Revoking a refresh token revokes its rotation family;
  revoking a `bsql_o_` access token deny-lists its `jti` until `exp` so data-plane
  servers reject it immediately. Returns `200` for unknown or foreign-owned
  tokens and `Cache-Control: no-store`.
  Since 2.0, OAuth requests and token grants must include an RFC 8707 `resource`
  matching this server (or `BASTION_DATA_PLANE_URL`) or its `/mcp` endpoint.
  Every issued `bsql_o_` token carries an audience (`aud`) bound to one data-plane
  surface: `/mcp` accepts only `aud` = `<base>/mcp` (request `resource` =
  `<data-plane>/mcp`), and `/svc/*` accepts only `aud` = `<base>` (request
  `resource` = `<data-plane>` origin). Both surfaces reject audience-less tokens,
  tokens bound to another origin and tokens minted for the other surface.

An unauthenticated `/mcp` request returns `401` with
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.
Access tokens use the `bsql_o_` prefix and are HMAC-signed with a dedicated
`oauth-signing-v2` subkey derived from `BASTION_MASTER_KEY` (plus optional
`BASTION_PREVIOUS_MASTER_KEY` during rotation), so they work across split
control/data planes that share the same master key; revocation deny-list
checks also consult the shared metadata store. Scopes
are derived from active bindings (`api:<id>:<env>[:read|write]`); APIs outside
the scope return `403`, and a consumer with no active bindings gets the `none`
scope (deny all). Static `bsql_c_*` tokens remain supported and unrestricted.

In split deployments set `BASTION_CONTROL_PLANE_URL` on the data plane so its
protected-resource metadata points at the control plane authorization server.

## 4. Notifications

Webhook endpoints already have HMAC signing, retries and delivery status. The
payload format now follows the webhook host automatically:

| Host | Payload |
| --- | --- |
| `*.feishu.cn`, `*.larksuite.com`, `*.larkoffice.com` | Feishu interactive card |
| `*.slack.com` | Slack blocks |
| `*.office.com`, `*.office365.com` | Teams MessageCard |
| `qyapi.weixin.qq.com` | WeCom markdown |
| Anything else | Signed JSON domain event (unchanged) |

Cards contain only whitelisted scalar metadata (API, environment, consumer,
state, IDs, expiry, reason); tokens, secrets, URLs and connection strings are
never rendered. Set `BASTION_PUBLIC_BASE_URL` so cards link back to the
matching Workbench page (`/governance?candidate=...`,
`/governance?request=...`, `/governance?tab=reviews`, `/observability?consumer=...`).

Email fallback uses SMTP when configured:

```bash
BASTION_SMTP_ADDR=smtp.example.com:587
BASTION_SMTP_USERNAME=...
BASTION_SMTP_PASSWORD=...
BASTION_SMTP_FROM=bastionsql@example.com
BASTION_NOTIFY_EMAILS=platform-oncall@example.com,data-owners@example.com
BASTION_NOTIFY_EVENTS=candidate.*,access_request.*,grant.expiring,write_ticket.*,rate_limit.*,usage.anomaly
```

Grant expiry reminders are generated once per 30/7/1-day window
(`expiry_*` notices in My applications plus `grant.expiring` events); a daily
run is idempotent. Usage anomaly rules (`call_surge`, `error_rate_spike`,
`high_error_rate`, `p95_spike`, `high_latency`) publish `usage.anomaly` events
once per consumer, rule and day, so they reach the same notification channels.

## 5. External key providers

The default `env` provider derives the KeyRing from `BASTION_MASTER_KEY`.
For production, set `BASTION_KEY_PROVIDER=vault` or `aws-kms`; the server
decrypts the data key at startup, keeps it only in memory, and fails startup
with a clear error when the provider is unreachable or misconfigured.

Vault Transit:

```bash
BASTION_KEY_PROVIDER=vault
BASTION_VAULT_ADDR=https://vault.example.com:8200
BASTION_VAULT_TOKEN=...
BASTION_VAULT_TRANSIT_KEY=bastionsql
BASTION_VAULT_CIPHERTEXT=vault:v3:<wrapped data key>
BASTION_VAULT_PREVIOUS_CIPHERTEXT=vault:v2:<old wrapped key>   # optional
BASTION_MASTER_KEY_ID=master                                    # envelope key id base
```

The envelope key ID is `<key id>-v<transit version>`, parsed from the
ciphertext, so rewrapping at the same Transit key rotates automatically.

AWS KMS:

```bash
BASTION_KEY_PROVIDER=aws-kms
BASTION_AWS_REGION=us-east-1
BASTION_AWS_KMS_KEY_ID=master
BASTION_AWS_KMS_CIPHERTEXT=<base64 ciphertext blob>
BASTION_AWS_KMS_PREVIOUS_CIPHERTEXT=<base64 old blob>           # optional
BASTION_PREVIOUS_KEY_ID=master-old                               # required with previous blob
# Explicit credentials, or leave unset to use the EC2 instance role:
BASTION_AWS_ACCESS_KEY_ID=...
BASTION_AWS_SECRET_ACCESS_KEY=...
BASTION_AWS_SESSION_TOKEN=...
```

Data keys must decode to at least 32 bytes. Rotation keeps the previous key in
the KeyRing so old envelopes remain readable while new writes use the active
key; a `keyring.loaded` audit event records the provider and key version IDs at
startup. Audit and parameter-hash subkeys are derived from the resolved data
key, so `BASTION_MASTER_KEY` is not required when a provider is active.

## 6. Multi-window quotas and usage accounting

Each binding now supports (0 means unlimited):

- `rateLimitPerMin` (existing), `dailyRequestQuota`, `monthlyRequestQuota`
- `maxRowsPerRequest` — caps the response rows per call (truncated flag stays set)
- `dailyRowBudget`, `monthlyRowBudget` — cumulative returned rows
- `dailyByteBudget` — cumulative response bytes

Limits are enforced in the shared minute/day/month counters; over-quota calls
return `429` with `Retry-After`, `X-RateLimit-Limit/Remaining/Reset`, and
`X-Bastion-Quota-Window`. The Consumers **Grant access** sheet edits the new
fields.

Usage accounting adds `responseBytes` and `agentSessionId` to invocation
records. `GET /api/v1/usage/consumers?env=prod&days=7|30` returns per-consumer
requests, allow/deny/error counts, error rate, P95, rows, bytes, channel mix,
agent calls, denial reasons and anomalies; `format=csv` downloads the same table.
The Workbench **Activity & audit** page has a **Usage by consumer** panel with a
7/30-day selector and CSV export; an empty window shows "No consumer calls in
this window" instead of 100% success.

## 7. SDKs, snippets and collection exports

- TypeScript SDK: [`sdk/typescript/bastionsql.ts`](../../sdk/typescript/bastionsql.ts)
- Python SDK: [`sdk/python/bastionsql.py`](../../sdk/python/bastionsql.py)
- Usage notes: [`sdk/README.md`](../../sdk/README.md)

Both handle bearer auth, `BASTION_*` error payloads, retries for 429/5xx with
`Retry-After`, keyset pagination iterators and `X-RateLimit-*` metadata. The
catalog **Examples** tab generates runnable cURL, TypeScript, Python and MCP
JSON-RPC snippets; the **OpenAPI** tab exports a Postman v2.1 collection or a
Bruno collection zip with collection-level bearer auth and `baseUrl`/`token`
variables, so imported requests need no manual authentication setup.
OpenAPI import is intentionally deferred to the next phase, as noted in the
gap analysis.
