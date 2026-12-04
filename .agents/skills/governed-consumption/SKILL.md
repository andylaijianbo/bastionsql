---
name: governed-consumption
description: Use when registering consumers, issuing credentials, configuring access bindings, and invoking HTTP or MCP data services under governance.
---

# Governed Consumption

Use when registering consumers, issuing credentials, configuring access bindings, and invoking HTTP or MCP data services under governance.

Work against the Studio Server (default `http://127.0.0.1:4174`).
Authentication requires a Bearer token with the appropriate role (e.g. `api-admin` or `platform-admin`).

## Protocol

### 1. Register Consumer & Issue Credentials
```bash
# Register a business system or agent consumer
curl -X POST http://127.0.0.1:4174/manage/consumers \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{"name": "finance-agent", "kind": "agent", "team": "finance"}'

# Issue a consumer credential
curl -X POST http://127.0.0.1:4174/manage/consumers/<consumerId>/credentials \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{"name": "prod-v1"}'
# Response contains rawSecret. Keep this secret safe.
```

### 2. Configure Access Binding (Least Privilege)
```bash
# Bind consumer to an API environment with specific allowed fields and rate limit
curl -X POST http://127.0.0.1:4174/manage/bindings \
  -H "Authorization: Bearer <adminToken>" \
  -H "Content-Type: application/json" \
  -d '{
    "consumerId": "<consumerId>",
    "apiId": "customer-balances",
    "environment": "prod",
    "allowedFields": ["customerId", "balance"],
    "rateLimitPerMin": 120
  }'
```

### 3. Consume via HTTP
```bash
# Call the published HTTP endpoint using consumer credential (defaults to prod; or /svc/{env}/...)
curl -X GET "http://127.0.0.1:4174/svc/customers/123/balances?fields=balance" \
  -H "Authorization: Bearer <rawSecret>"
```
Default calls project allowed fields and report `omittedFields`. Explicitly requesting unauthorized fields yields `403 SQLAPI_FIELD_DENIED`.

### 4. Consume via Model Context Protocol (MCP)
```bash
# List available tools for the consumer
curl -X POST http://127.0.0.1:4174/mcp \
  -H "Authorization: Bearer <rawSecret>" \
  -H "Content-Type: application/json" \
  -d '{"method": "tools/list", "params": {}}'

# Invoke tool via MCP
curl -X POST http://127.0.0.1:4174/mcp \
  -H "Authorization: Bearer <rawSecret>" \
  -H "Content-Type: application/json" \
  -d '{
    "method": "tools/call",
    "params": {
      "name": "customer_balances",
      "arguments": {"customerId": 123}
    }
  }'
```

## Security & Error Codes

| Code | When |
|---|---|
| `SQLAPI_UNAUTHENTICATED` (401) | Missing or invalid Bearer token / secret |
| `SQLAPI_FORBIDDEN` (403) | Caller lacks RBAC role, or consumer lacks active Access Binding |
| `SQLAPI_FIELD_DENIED` (403) | Consumer requested fields outside its Access Binding |
| `SQLAPI_RATE_LIMITED` (429) | Invocation rate exceeds configured quota |
| `SQLAPI_CONTRACT_MISMATCH` (500) | Query result missing contracted columns |
| `SQLAPI_TIMEOUT` (504) | Query exceeded datasource execution timeout |
