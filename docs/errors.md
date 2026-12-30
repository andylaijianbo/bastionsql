# Error codes

Every BastionSQL HTTP error is an [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details object served as `application/problem+json`:

```json
{
  "type": "https://github.com/andylaijianbo/bastionsql/blob/main/docs/errors.md#bastion_field_denied",
  "title": "Forbidden",
  "status": 403,
  "detail": "Field \"ssn\" is not granted to this consumer",
  "instance": "/svc/hr/employees",
  "code": "BASTION_FIELD_DENIED",
  "retryable": false,
  "action": "omit_denied_field",
  "remediationHint": "Remove ssn from fields",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "details": { "field": "ssn" }
}
```

- `type` is this page plus the lowercase code as anchor. `title` is the HTTP status text and `detail` the client-safe message.
- `code`, `retryable`, `action`, `remediationHint`, `traceId` and `details` are BastionSQL extension members. Branch on `code`, not on `detail`.
- `retryable: true` means the same request can succeed later. Honour `Retry-After` when present.
- BastionSQL 2.0 removed the deprecated `{"error": {...}}` envelope from HTTP error bodies. Read `code` and `detail` at the top level. OAuth endpoints (`/oauth/*`) still return RFC 6749 `{"error": "<oauth_code>", "error_description": ...}` and SCIM endpoints return RFC 7644 errors.
- The trace ID is also returned in the `X-Bastion-Trace-Id` header. Give it to an operator to find the server-side log entry; 5xx causes are logged there and never sent to the client.
- MCP uses the same codes: a failed tool call returns them in `structuredContent.error`, and protocol errors in JSON-RPC `error.data`. See the [MCP guide](guides/mcp-and-obo-integration.md#5-error-responses).
- OAuth endpoints (`/oauth/*`) use RFC 6749 errors and SCIM endpoints (`/scim/v2/*`) use RFC 7644 errors instead.

| Code | HTTP | Retryable | Meaning and next step |
| --- | --- | --- | --- |
| <a id="bastion_unauthenticated"></a>`BASTION_UNAUTHENTICATED` | 401 | no | The bearer token is missing, malformed, expired, revoked, of the wrong kind, or bound to another resource (RFC 8707 audience). Obtain a valid token; `/mcp` returns a `WWW-Authenticate` challenge pointing at the OAuth metadata. |
| <a id="bastion_obo_required"></a>`BASTION_OBO_REQUIRED` | 401 | no | The API runs on behalf of an end user. Send `X-Delegated-User-Token` (action `provide_obo_token`). |
| <a id="bastion_forbidden"></a>`BASTION_FORBIDDEN` | 403 | no | The caller is authenticated but not allowed: no binding for the API, scope does not cover it, IP not in the allowlist (`check_ip_allowlist`), or a lifecycle action an agent may not take. Request access (`request_access`) or use a different identity. |
| <a id="bastion_field_denied"></a>`BASTION_FIELD_DENIED` | 403 | no | A requested field is not granted. Remove it from `fields` (`omit_denied_field`). |
| <a id="bastion_not_found"></a>`BASTION_NOT_FOUND` | 404 | no | The API, release, resource or record does not exist, or is not visible to the caller. |
| <a id="bastion_method_not_allowed"></a>`BASTION_METHOD_NOT_ALLOWED` | 405 | no | The HTTP method does not match the API definition. |
| <a id="bastion_validation_failed"></a>`BASTION_VALIDATION_FAILED` | 400 | no | A parameter, body, `limit` or `cursor` is invalid. `details.field` names it when known. Fix the input. |
| <a id="bastion_sql_rejected"></a>`BASTION_SQL_REJECTED` | 400 | no | The SQL firewall rejected the statement (write in a read API, system catalog, side-effect function, multiple statements). Change the SQL. |
| <a id="bastion_acceptance_failed"></a>`BASTION_ACCEPTANCE_FAILED` | 400 | no | A candidate failed its HTTP or MCP acceptance checks. Read the acceptance report and fix the definition. |
| <a id="bastion_write_approval_required"></a>`BASTION_WRITE_APPROVAL_REQUIRED` | 202 | no | The write did **not** run: it exceeds the approval threshold. A reviewer issues a write ticket; retry with `X-Approval-Ticket` (MCP `approvalTicketId`) and the same `Idempotency-Key`. |
| <a id="bastion_lock_held"></a>`BASTION_LOCK_HELD` | 409 | no | Another author holds the edit lock. Wait or ask them to release it. |
| <a id="bastion_approval_stale"></a>`BASTION_APPROVAL_STALE` | 409 | no | The candidate changed after approval. Request a new review. |
| <a id="bastion_compatibility_blocked"></a>`BASTION_COMPATIBILITY_BLOCKED` | 409 | no | The change would break existing consumers. Version the API or get an override. |
| <a id="bastion_idempotency_in_progress"></a>`BASTION_IDEMPOTENCY_IN_PROGRESS` | 409 | yes | A write with this `Idempotency-Key` is still running. Retry the same request after a short wait. |
| <a id="bastion_idempotency_uncertain"></a>`BASTION_IDEMPOTENCY_UNCERTAIN` | 409 | no | An earlier attempt with this key may or may not have committed. Do not retry blindly; reconcile the data first (`reconcile_write`). |
| <a id="bastion_rate_limited"></a>`BASTION_RATE_LIMITED` | 429 | yes | Rate limit or quota exceeded. Wait for `Retry-After`; `X-RateLimit-*` headers show the limit (`backoff`). |
| <a id="bastion_loop_detected"></a>`BASTION_LOOP_DETECTED` | 429 | no | The same agent session repeated an identical call too often. Change the parameters or stop (`change_parameters_or_stop`). |
| <a id="bastion_timeout"></a>`BASTION_TIMEOUT` | 504 | yes | The query exceeded its time limit. Narrow the query or retry later. |
| <a id="bastion_datasource_unavailable"></a>`BASTION_DATASOURCE_UNAVAILABLE` | 503 | yes | The datasource or a circuit breaker is unavailable. Retry after `Retry-After` (`wait_recovery`). |
| <a id="bastion_execution_failed"></a>`BASTION_EXECUTION_FAILED` | 500 | depends | Unclassified server failure. The message is generic by design; report the `traceId`. |

The table mirrors `internal/kernel/errors/errors.go`; `TestErrorCodesAreDocumented` keeps the two in sync.
