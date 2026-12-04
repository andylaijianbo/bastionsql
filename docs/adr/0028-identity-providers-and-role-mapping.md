# ADR-0028: Enterprise Identity Providers (LDAP/AD, Feishu, WeCom) and Role Mapping

## Context

The product roadmap (§3) requires enterprise sign-in through LDAP/AD, Feishu
and WeCom, with a person identity separate from the existing consumer
(`dapi_`) machine identity. Review-05 defined the security requirements,
review-12 B and review-27 assigned this implementation, review-34 added the
immutable-identity requirement and review-36 required this ADR to record the
primary sources behind the protocol decisions.

The implemented modules live under `src/server/auth/providers/**` plus
`src/server/auth/role-map.js`. They are prepared, not wired in: the server, HTTP
layer, CLI, store and workbench are unchanged, so this change implements no
login. Real OpenLDAP/AD, a real Feishu tenant and a real WeCom enterprise
application still require acceptance testing.

## Decision

1. **The account key is `providerId` + `tenant` + an immutable `externalId`.**
   Display names, e-mail addresses, DNs, usernames and consumer identifiers are
   never part of the key. `identityKey()` returns
   `providerId + NUL + tenant + NUL + externalId`, so two tenants or two
   providers that reuse the same identifier value never share an account.

2. **The login username is not an identity (LDAP).** `usernameAttribute` only
   finds the entry for sign-in; `identityAttribute` plus `identityEncoding`
   produce `externalId`. Missing, multi-valued or malformed identity values are
   refused (`IDENTITY_ATTRIBUTE_MISSING` / `_AMBIGUOUS` / `_INVALID`) with no
   fallback to the username, DN or mail. Supported encodings: `string`
   (for example OpenLDAP `entryUUID`), `guid-hex` (AD `objectGUID` in canonical
   `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` form), `hex`, `base64`. Binary
   attributes are read with ldapts `explicitBufferAttributes` and looked up with
   an `EqualityFilter` carrying the raw bytes. Two current entries that share
   one immutable id are refused as ambiguous.

3. **Just-in-time accounts start with zero roles.** Nothing grants a role by
   default. The role map is configuration: unknown roles, duplicate group
   rules, rules without a team scope, unknown fields and non-boolean options are
   rejected at load time. `platform-admin` is a system scope and cannot be
   granted from an external group unless `allowPlatformAdmin` is enabled
   explicitly. Two matched rules assigning different teams fail closed
   (`AUTH_ROLEMAP_TEAM_CONFLICT`).

4. **LDAP/AD is TLS-only and fail-closed.** `ldaps://`, or `ldap://` with
   `tls.startTLS:true`; `tls.rejectUnauthorized:false` is refused; the minimum
   version is `TLSv1.2` or `TLSv1.3`; a custom `ca` may be a PEM string or an
   array of non-empty PEM strings. A read-only service bind searches, then a
   separate client binds with the user password; an empty password is refused
   before any network call. A confirmed disabled account is refused; a status
   that cannot be determined (for example `userAccountControl` absent) is
   `IDENTITY_UNKNOWN`, never "active". The status attribute is always requested,
   in both `ad-user-account-control` and `attribute` modes. Attribute names are
   validated as RFC 4512 attribute descriptions before use and filter values are
   escaped with `Filter.escape`. Permission failures while reading groups are
   errors, never an empty group list.

   Status rules are explicit: in `ad-user-account-control` mode only a clean
   decimal value (or a real integer) is evaluated — an empty string, a
   whitespace-only value, a non-integer or an unsupported type is
   `IDENTITY_UNKNOWN`, because `Number("")` is `0` and must never read as
   active. In `attribute` mode `enabledValues` is required, values that appear
   in both `enabledValues` and `disabledValues` are a configuration error, and
   a value in neither list is `IDENTITY_UNKNOWN` rather than active.

   Every group mode is bounded, and the whole flow has its own deadline.
   `groups.limits` applies to `dn-attribute` and `search` alike, with defaults
   `maxGroups` 1000, `maxEntries` 2000, `maxQueue` 1000 and `maxBytes` 65536:
   the deduplicated group count, the number of directory entries visited, the
   pending nested frontier, and the byte length of the identifiers are all
   counted and fail closed, so a directory entry without an identifier cannot
   make the walk unbounded and the search mode is bounded even without
   recursion. `recursion.maxDepth` (≤10) still bounds nesting, and
   `timeouts.totalMs` (default `operationMs × 4`) bounds a sign-in or sync as a
   whole. The two deadlines are independent: a total deadline below the
   per-call timeout is valid and bounds the sequence of calls more tightly.

   Each public call owns its own flow: a client set, an absolute deadline and a
   termination state. When a flow's deadline fires, only that flow's connections
   are destroyed — a concurrent login or sync on the same provider instance is
   untouched. Ownership of a connection is released only after its cleanup has
   finished or the bounded cleanup deadline (`timeouts.cleanupMs`) forced the
   socket closed, so an unbind that never returns cannot keep a flow or a
   connection alive, and a cleanup that had to be forced is reported as a
   failure rather than a silent success. An unbind that rejects is a failed
   cleanup as well: the socket is destroyed and the flow reports the failure,
   instead of swallowing the rejection and treating the connection as released.
   Every step checks the cancellation state both before and after its call, so a
   cancelled flow issues no further directory call, a bind or search that
   resolves late is never used, and a resource created late is destroyed instead
   of joining the flow.

   `refreshIdentity` reads status and groups inside one flow, so the whole
   refresh is bounded by a single total deadline rather than one per read.

5. **Feishu uses the current OAuth v2 endpoints and documented JSON bodies.**
   Tenant scope is checked through `tenant_key`; unknown activation state is
   never assumed active; a missing contact permission is a permission error, not
   an empty group list. The contact response must carry the same stable
   identifier that was requested (never a display name or e-mail fallback), so
   another user's departments and activation state cannot be attached to a
   sign-in.

6. **WeCom uses the CorpApp login flow.** The login code is single-use and is
   never retried; the member read is retried once after the cached
   `access_token` is reported expired. The member `userid` comparison is
   case-insensitive and the directory value is authoritative. An
   `openid`/`external_userid` response never creates an internal employee
   account. Status 1 is active; 2, 4 and 5 are not; anything else is unknown.

   Both OAuth providers refuse an identity object that belongs to another
   provider, tenant or identity attribute: `fetchGroups`, `isActive` and
   `refreshIdentity` check any `providerId`, `providerType`, `tenant` and
   `externalIdType` present on the input against the provider's own boundary, so
   a reused object cannot silently switch the account being synced.

7. **Errors are stable and carry no upstream text.** Every failure is one of the
   `AUTH_PROVIDER_*` / `AUTH_ROLEMAP_*` codes with a category and retryability.
   Error `details` are a closed whitelist of primitives (`upstreamCode`,
   `httpStatus`, `phase`, `method`, `retryable`, `attempt`); driver or platform
   messages are dropped entirely, because a platform that echoes a password,
   code or token cannot be made safe by pattern matching. Credentials are never
   logged.

8. **HTTP calls are bounded in time and size.** The deadline covers the request,
   reading the body and parsing it, so a response that sends headers and then
   stalls cannot hold a caller open. Response bodies are capped (default 1 MiB)
   and an oversized body is refused. A timeout aborts the request.

9. **Capabilities are declared, not guessed.** `groupSource: "none"` means the
   provider makes no directory call: `capabilities.groups` and
   `capabilities.statusSync` are false, groups are empty by explicit
   configuration, and the identity status is reported as `"unknown"`, not
   "active". `fetchGroups`/`isActive` then fail with
   `AUTH_PROVIDER_CAPABILITY_UNAVAILABLE`.

## Primary sources actually read (2026-10-04)

Feishu, read through the documentation API (`document_portal/v1/document/get_detail`):

- Authorize code, `/document/common-capabilities/sso/api/obtain-oauth-code`:
  `GET https://accounts.feishu.cn/open-apis/authen/v1/authorize` with query
  `client_id`, `response_type=code`, `redirect_uri` (URL-encoded), `scope`
  (space separated), `state`, optional `code_challenge` and
  `code_challenge_method`; the success redirect carries `code` and `state`, the
  refusal carries `error=access_denied` and `state`.
- `user_access_token` v2,
  `/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token`:
  `POST https://open.feishu.cn/open-apis/authen/v2/oauth/token` with
  `Content-Type: application/json; charset=utf-8` and JSON body
  `grant_type=authorization_code`, `client_id`, `client_secret`, `code`, plus
  optional `redirect_uri`, `code_verifier`, `scope`; response `code`,
  `access_token`, `expires_in`, `token_type`, `scope`; documented errors include
  20003 not found, 20004 expired, 20065 used, 20002 client secret invalid, 20009
  app not installed, 20010 user without app permission, 20024 code/client
  mismatch, 20071 redirect mismatch. The page states that v2 does not reject a
  `code_verifier` sent without a `code_challenge`; this provider therefore sends
  `code_verifier` only when PKCE is enabled.
- User info,
  `/document/uAjLw4CM/ukTMukTMukTM/reference/authen-v1/user_info/get`:
  `GET /open-apis/authen/v1/user_info` with the user access token; response data
  `open_id`, `union_id`, `user_id`, `tenant_key`, `name`, `en_name`, `email`,
  `employee_no`; documented errors include 20005 invalid token, 20008 user not
  exist, 20021 user resigned.
- Contact user,
  `/document/uAjLw4CM/ukTMukTMukTM/reference/contact-v3/user/get`:
  `GET /open-apis/contact/v3/users/:user_id?user_id_type=open_id|union_id|user_id&department_id_type=open_department_id|department_id`;
  base scope `contact:contact.base:readonly` and field scope
  `contact:user.department:readonly`; response `department_ids` and `status`
  with optional booleans `is_frozen`, `is_resigned`, `is_activated`,
  `is_exited`, `is_unjoin`.
- App token,
  `/document/server-docs/authentication-management/access-token/tenant_access_token_internal`:
  `POST /open-apis/auth/v3/tenant_access_token/internal` with JSON
  `app_id`/`app_secret`; response `tenant_access_token` and `expire`.
- Official Lark client source for the same paths:
  `https://github.com/larksuite/cli/blob/7beffb086d7fa3c5b843d8affa7c089f49cfc65e/internal/auth/paths.go`.

WeCom (developer.work.weixin.qq.com, HTML read directly):

- Web login component, `/document/path/98152`:
  `https://login.work.weixin.qq.com/wwlogin/sso/login` with `login_type=CorpApp`,
  `appid` = CorpID, `agentid`, `redirect_uri` (URL-encoded, must be a trusted
  domain) and `state`.
- Get login identity, `/document/path/98176`:
  `GET https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?access_token=&code=`;
  the `code` is single-use and expires after five minutes; the member response
  key is the lower-case `userid`; external contacts return `openid` or
  `external_userid`.
- Get access token, `/document/path/91039`:
  `GET /cgi-bin/gettoken?corpid=&corpsecret=`; response `access_token` and
  `expires_in`; the token must be cached per application.
- Read member, `/document/path/90196`:
  `GET /cgi-bin/user/get?access_token=&userid=`; `department` is an id list;
  `status` is 1 active, 2 disabled, 4 not activated, 5 left the enterprise;
  `userid` is not case-sensitive; the application needs view permission.
- Global error codes, `/document/path/90313`: 40029 invalid oauth code, 42003
  code expired, 40014 invalid access_token, 42001 access_token expired, 40013
  invalid CorpID, 40001 invalid secret, 46004 user not exist, 48002/60011/60020
  permission or trusted-IP restrictions, 60111 userid not found.

LDAP:

- Microsoft, object names and identities:
  `https://learn.microsoft.com/en-us/windows/win32/ad/object-names-and-identities`
  (`objectGUID` is the immutable identity; `sAMAccountName` can be renamed).
- RFC 4530 `entryUUID`: `https://datatracker.ietf.org/doc/html/rfc4530`.
- ldapts 9.0.0: `https://github.com/ldapts/ldapts/releases/tag/v9.0.0`,
  `https://github.com/ldapts/ldapts/blob/v9.0.0/src/Client.ts`,
  `https://github.com/ldapts/ldapts/blob/v9.0.0/src/filters/Filter.ts` and
  `https://github.com/ldapts/ldapts/blob/v9.0.0/src/filters/escapeFilter.ts`
  (verified `Client({url, timeout, connectTimeout, tlsOptions})`,
  `startTLS(tlsOptions)`, `bind(dn, password)`,
  `search(base, {scope, filter, attributes, sizeLimit, explicitBufferAttributes})`,
  `unbind()` and `Filter.escape()`). npm `ldapts@9.0.0` requires Node ≥ 22 and
  its `dist.integrity` matches the official registry value recorded in
  review-27.

## Verification status

- Simulated protocol tests: pass
  (`node --test tests/server/auth-providers*.test.js`).
- Local network evidence: pass. Against isolated local fixtures (not a real
  directory) the real ldapts client was observed to complete the TLS handshake
  before it sends a bind (LDAPS), to upgrade with StartTLS before any bind is
  sent (`plaintextBindRequests === 0`), to reject a self-signed certificate with
  no trust anchor as `AUTH_PROVIDER_TLS_ERROR`, to hit the deadline against a
  server that never answers, and to release the socket afterwards. The
  whole-flow deadline is exercised separately from the per-call timeout.
- Flow ownership: pass. Two concurrent flows on one provider instance were
  verified not to disturb each other when one times out; a stalled unbind was
  bounded, failed the call and closed the socket; a bind that resolved after the
  deadline did not continue or create another client; and a refresh whose two
  reads each stayed under the total deadline but together exceeded it was
  rejected at the original deadline. An unbind that rejected immediately (with
  the fixture keeping the socket open) was also destroyed and surfaced as a
  connection-cleanup failure.
- Real ldapts import: verified; the production module imports `Client`,
  `EqualityFilter` and `Filter` from the installed 9.0.0 package.
- Real OpenLDAP/AD bind, real Feishu tenant and real WeCom enterprise
  application: **pending**. No end-to-end login claim is made.

## Explicit non-guarantees

- Not wired into login, sessions, one-time `state` handling, CSRF or the CLI.
  That belongs to the later session work.
- No claim that a real directory or tenant returns the documented fields; the
  documents above are the basis and live acceptance testing is still required.
- No capacity, latency or availability claim.
