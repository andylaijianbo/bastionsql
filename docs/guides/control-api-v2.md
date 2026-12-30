# Control Plane API v2 (`/api/v2`)

`/api/v2` is a second version of the control-plane HTTP API. It serves the same operations, handlers, permissions and request/response bodies as `/api/v1`, with two differences:

1. **Consistent route names.** Two routes that did not follow the `/{resource}/{id}/{action}` shape moved under their account.
2. **`201 Created` for creates.** `POST` endpoints that create a resource answer `201 Created` instead of `200 OK`.

`/api/v1` is not deprecated. It stays fully supported with its current routes and status codes, so existing clients keep working. Move to v2 when it suits you, one client at a time. Any future removal of a v1 route follows the project deprecation policy.

The machine-readable contract is [`api/openapi/control-v2.yaml`](../../api/openapi/control-v2.yaml). It lists only `/api/v2/...` paths. The unversioned endpoints (`/auth/*`, `/oauth/*`, `/scim/*`, `/.well-known/*`) are shared by both versions and stay documented in [`control-v1.yaml`](../../api/openapi/control-v1.yaml). `control-v2.yaml` is generated from `control-v1.yaml` (`go test ./internal/surface/httpcontrol -run TestControlV2Spec -update`), and a test fails if the two drift.

## What stays the same

- Authentication: session cookie (with `X-Bastion-CSRF` on writes) or an author bearer token (`bsql_a_*`). Unauthenticated calls get `401`.
- Permissions: every v2 route enforces the same RBAC check as its v1 twin.
- Request and response bodies: byte-for-byte the same JSON apart from the status code.
- Error format: unchanged. Errors are RFC 9457 `application/problem+json` with the same `code` values, and an error never turns into a `201`.
- Pagination, query parameters and SSE (`/events`).

## Renamed routes

| v1 | v2 | Behavior change |
| --- | --- | --- |
| `POST /api/v1/iam/accounts/{id}/revoke-sessions` | `POST /api/v2/accounts/{id}/revoke-sessions` | Path only. Same handler, still `200`. |
| `DELETE /api/v1/author-tokens/{id}` | `DELETE /api/v2/accounts/{id}/tokens/{tokenId}` | The token must belong to account `{id}`. |

The old paths are not served under `/api/v2` (`404`). They remain available under `/api/v1`.

`DELETE /api/v2/accounts/{id}/tokens/{tokenId}` is permitted for the account itself or for callers with `iam:manage`. A `tokenId` that does not belong to `{id}` returns `404 BASTION_NOT_FOUND` and nothing is revoked, so a token id from another account can not be revoked through the wrong account path. Callers without permission for account `{id}` get `403`.

## Creates return 201

On `/api/v2` these endpoints answer `201 Created` on success:

`POST /datasources`, `/apis`, `/candidates`, `/consumers`, `/bindings`, `/access-requests`, `/write-tickets`, `/accounts`, `/roles`, `/webhooks`, `/components`, `/release-batches`, `/accounts/{id}/tokens`.

Several of these are upserts (`/datasources`, `/apis`, `/consumers`, `/bindings`, `/accounts`, `/roles`, `/webhooks`, `/components`): posting an existing id updates it and still answers `201`. All other `POST` actions stay `200`, for example `test`, `debug-run`, `lock`, `cache/purge`, `acceptance-cases`, `promotions`, `rollback`, `application-smoke`, `acceptance`, `approve`, `reject`, `activate`, `status`, `credentials`, `renewals`, `revoke-sessions`, `grant-reviews`, `webhooks/{id}/test` and `snapshot/import`. `GET` and `DELETE` are unchanged.

### Location header

A `Location` header is sent only when the created resource has a canonical `GET` URL:

| Endpoint | `Location` |
| --- | --- |
| `POST /api/v2/apis` | `/api/v2/apis/{id}` |
| `POST /api/v2/accounts/{id}/tokens` | `/api/v2/accounts/{id}/tokens` (the token collection; tokens have no per-token `GET`) |

Other creates send no `Location`.

### Example

```http
POST /api/v2/apis HTTP/1.1
Authorization: Bearer bsql_a_...
Content-Type: application/json

{"id": "orders", "definition": {"api": {"id": "orders", "name": "Orders", "kind": "sql_read", "method": "GET", "path": "/commerce/orders"}, "sql": "SELECT id, status FROM orders"}}
```

```http
HTTP/1.1 201 Created
Location: /api/v2/apis/orders
Content-Type: application/json

{"api": {"id": "orders", "name": "Orders", ...}, "capability": {...}}
```

The body is identical to the `200` that `POST /api/v1/apis` returns.

## Migrating a client

1. Replace the `/api/v1` prefix with `/api/v2`.
2. Apply the two renames above.
3. Treat any `2xx` as success on create calls (`201` on v2). Code that tests `== 200` on creates must change.

## Route mapping

Every `/api/v1` route and its `/api/v2` counterpart. "same" means only the version prefix changes.

| Method | v1 | v2 | v2 difference |
| --- | --- | --- | --- |
| `GET` | `/api/v1/system/info` | `/api/v2/system/info` | same |
| `GET` | `/api/v1/datasources` | `/api/v2/datasources` | same |
| `POST` | `/api/v1/datasources` | `/api/v2/datasources` | **201** |
| `POST` | `/api/v1/datasources/{id}/test` | `/api/v2/datasources/{id}/test` | same |
| `GET` | `/api/v1/datasources/{id}/schema` | `/api/v2/datasources/{id}/schema` | same |
| `GET` | `/api/v1/apis` | `/api/v2/apis` | same |
| `POST` | `/api/v1/apis` | `/api/v2/apis` | **201** |
| `GET` | `/api/v1/release-batches` | `/api/v2/release-batches` | same |
| `POST` | `/api/v1/release-batches` | `/api/v2/release-batches` | **201** |
| `POST` | `/api/v1/release-batches/{id}/activate` | `/api/v2/release-batches/{id}/activate` | same |
| `GET` | `/api/v1/datasources/{id}/downstream` | `/api/v2/datasources/{id}/downstream` | same |
| `GET` | `/api/v1/grant-reviews` | `/api/v2/grant-reviews` | same |
| `POST` | `/api/v1/grant-reviews` | `/api/v2/grant-reviews` | same |
| `GET` | `/api/v1/invocations/trends` | `/api/v2/invocations/trends` | same |
| `GET` | `/api/v1/usage/consumers` | `/api/v2/usage/consumers` | same |
| `POST` | `/api/v1/apis/{id}/promotions` | `/api/v2/apis/{id}/promotions` | same |
| `POST` | `/api/v1/apis/{id}/acceptance-cases` | `/api/v2/apis/{id}/acceptance-cases` | same |
| `GET` | `/api/v1/apis/{id}` | `/api/v2/apis/{id}` | same |
| `POST` | `/api/v1/apis/{id}/lock` | `/api/v2/apis/{id}/lock` | same |
| `DELETE` | `/api/v1/apis/{id}/lock` | `/api/v2/apis/{id}/lock` | same |
| `POST` | `/api/v1/apis/{id}/debug-run` | `/api/v2/apis/{id}/debug-run` | same |
| `GET` | `/api/v1/apis/{id}/releases` | `/api/v2/apis/{id}/releases` | same |
| `POST` | `/api/v1/apis/{id}/rollback` | `/api/v2/apis/{id}/rollback` | same |
| `GET` | `/api/v1/candidates` | `/api/v2/candidates` | same |
| `POST` | `/api/v1/candidates` | `/api/v2/candidates` | **201** |
| `GET` | `/api/v1/candidates/{id}/impact` | `/api/v2/candidates/{id}/impact` | same |
| `POST` | `/api/v1/candidates/{id}/application-smoke` | `/api/v2/candidates/{id}/application-smoke` | same |
| `POST` | `/api/v1/candidates/{id}/acceptance` | `/api/v2/candidates/{id}/acceptance` | same |
| `POST` | `/api/v1/candidates/{id}/approve` | `/api/v2/candidates/{id}/approve` | same |
| `POST` | `/api/v1/candidates/{id}/reject` | `/api/v2/candidates/{id}/reject` | same |
| `POST` | `/api/v1/candidates/{id}/activate` | `/api/v2/candidates/{id}/activate` | same |
| `GET` | `/api/v1/consumers` | `/api/v2/consumers` | same |
| `POST` | `/api/v1/consumers` | `/api/v2/consumers` | **201** |
| `POST` | `/api/v1/consumers/{id}/credentials` | `/api/v2/consumers/{id}/credentials` | same |
| `GET` | `/api/v1/bindings` | `/api/v2/bindings` | same |
| `POST` | `/api/v1/bindings` | `/api/v2/bindings` | **201** |
| `GET` | `/api/v1/accounts` | `/api/v2/accounts` | same |
| `POST` | `/api/v1/accounts` | `/api/v2/accounts` | **201** |
| `GET` | `/api/v1/write-tickets` | `/api/v2/write-tickets` | same |
| `POST` | `/api/v1/write-tickets` | `/api/v2/write-tickets` | **201** |
| `POST` | `/api/v1/write-tickets/{id}/approve` | `/api/v2/write-tickets/{id}/approve` | same |
| `POST` | `/api/v1/write-tickets/{id}/revoke` | `/api/v2/write-tickets/{id}/revoke` | same |
| `GET` | `/api/v1/invocations` | `/api/v2/invocations` | same |
| `GET` | `/api/v1/audit` | `/api/v2/audit` | same |
| `GET` | `/api/v1/events` | `/api/v2/events` | same |
| `GET` | `/api/v1/snapshot/export` | `/api/v2/snapshot/export` | same |
| `POST` | `/api/v1/snapshot/import` | `/api/v2/snapshot/import` | same |
| `GET` | `/api/v1/whoami` | `/api/v2/whoami` | same |
| `POST` | `/api/v1/apis/{id}/cache/purge` | `/api/v2/apis/{id}/cache/purge` | same |
| `POST` | `/api/v1/consumers/{id}/status` | `/api/v2/consumers/{id}/status` | same |
| `DELETE` | `/api/v1/credentials/{id}` | `/api/v2/credentials/{id}` | same |
| `DELETE` | `/api/v1/bindings/{id}` | `/api/v2/bindings/{id}` | same |
| `GET` | `/api/v1/my-apps` | `/api/v2/my-apps` | same |
| `POST` | `/api/v1/my-apps/{id}/renewals` | `/api/v2/my-apps/{id}/renewals` | same |
| `GET` | `/api/v1/catalog/releases` | `/api/v2/catalog/releases` | same |
| `GET` | `/api/v1/catalog/mock` | `/api/v2/catalog/mock` | same |
| `GET` | `/api/v1/catalog/field-scope` | `/api/v2/catalog/field-scope` | same |
| `GET` | `/api/v1/catalog/openapi` | `/api/v2/catalog/openapi` | same |
| `GET` | `/api/v1/catalog/export` | `/api/v2/catalog/export` | same |
| `GET` | `/api/v1/access-requests` | `/api/v2/access-requests` | same |
| `POST` | `/api/v1/access-requests` | `/api/v2/access-requests` | **201** |
| `POST` | `/api/v1/access-requests/{id}/approve` | `/api/v2/access-requests/{id}/approve` | same |
| `POST` | `/api/v1/access-requests/{id}/reject` | `/api/v2/access-requests/{id}/reject` | same |
| `POST` | `/api/v1/accounts/{id}/status` | `/api/v2/accounts/{id}/status` | same |
| `POST` | `/api/v1/iam/accounts/{id}/revoke-sessions` | `/api/v2/accounts/{id}/revoke-sessions` | renamed |
| `GET` | `/api/v1/accounts/{id}/tokens` | `/api/v2/accounts/{id}/tokens` | same |
| `POST` | `/api/v1/accounts/{id}/tokens` | `/api/v2/accounts/{id}/tokens` | **201** |
| `DELETE` | `/api/v1/author-tokens/{id}` | `/api/v2/accounts/{id}/tokens/{tokenId}` | renamed |
| `GET` | `/api/v1/roles` | `/api/v2/roles` | same |
| `POST` | `/api/v1/roles` | `/api/v2/roles` | **201** |
| `DELETE` | `/api/v1/roles/{id}` | `/api/v2/roles/{id}` | same |
| `GET` | `/api/v1/policy` | `/api/v2/policy` | same |
| `GET` | `/api/v1/webhooks` | `/api/v2/webhooks` | same |
| `POST` | `/api/v1/webhooks` | `/api/v2/webhooks` | **201** |
| `DELETE` | `/api/v1/webhooks/{id}` | `/api/v2/webhooks/{id}` | same |
| `POST` | `/api/v1/webhooks/{id}/test` | `/api/v2/webhooks/{id}/test` | same |
| `GET` | `/api/v1/components` | `/api/v2/components` | same |
| `POST` | `/api/v1/components` | `/api/v2/components` | **201** |
| `DELETE` | `/api/v1/components/{id}` | `/api/v2/components/{id}` | same |
