# ADR-0029: Network and TLS Assumptions for Identity Providers

## Context

The identity providers talk to systems outside the Studio process: a directory
(LDAP/AD), the Feishu open platform and the WeCom API, plus the browser round
trip through a provider's authorize page. The roadmap (§3.2) flags that the
browser return path and the server egress path are separate questions, and that
an internal deployment must not assume public inbound access. Review-05 §5 asked
for allow-listed HTTPS addresses and SSRF-safe configuration, and review-36
asked for a recorded, primary-source-based decision.

This ADR covers the two new modules only. Reverse-proxy trust, cookie flags and
the login callback route are session-layer work and are not implemented here.

## Decision

1. **Only HTTPS addresses are accepted.** `apiBase`, `authorizeBase`,
   `loginBase` and `redirectUri` are validated as `https:` URLs. A plain
   `http://` endpoint, or a URL with embedded credentials, is refused at
   configuration time. LDAP is the one intentional exception and is covered by
   rule 3.

2. **Addresses are explicit configuration, not derived.** The provider never
   builds an endpoint from user input or a request parameter. The operator
   configures the platform base addresses; the browser return address
   (`redirect_uri`) is pre-registered with the platform (Feishu redirect list,
   WeCom trusted domain) and cannot be changed per login.

3. **LDAP must be encrypted before any bind.** `ldaps://`, or `ldap://` with
   `tls.startTLS:true` where the upgrade is negotiated before the bind and the
   user bind. Certificate verification is always on;
   `tls.rejectUnauthorized:false` is refused. The minimum protocol version is
   `TLSv1.2` or `TLSv1.3`. A private CA may be supplied as a PEM string or an
   array of non-empty PEM strings; each element is type-checked.

4. **Egress and ingress are separate.** The server process must be able to reach
   the provider API (Feishu `open.feishu.cn`, WeCom `qyapi.weixin.qq.com`) and,
   for LDAP, the directory listener. The browser must be able to reach the
   provider authorize page and then the Studio callback. Whether that callback
   is reachable directly, through a reverse proxy, or through an internal
   gateway is a deployment decision; the providers only require that the
   configured `redirect_uri` is the one registered with the platform.

5. **Trusted-domain and trusted-IP restrictions stay on the platform side.**
   WeCom requires the callback domain to be a trusted domain and can reject
   calls from an untrusted source IP (error 60020); Feishu requires the
   `redirect_uri` to be in the app's redirect list. The provider surfaces those
   as configuration/permission errors (`AUTH_PROVIDER_CONFIG_INVALID` or
   `AUTH_PROVIDER_PERMISSION_DENIED`) instead of retrying them.

6. **Every outbound call is bounded.** Timeouts cover the request, the body read
   and parsing; a stalled body fails the call and aborts it. Response bodies are
   capped (default 1 MiB). A provider that cannot reach the platform or
   directory reports `AUTH_PROVIDER_UNAVAILABLE` or `AUTH_PROVIDER_TIMEOUT`,
   which are marked retryable; configuration and permission failures are not.

7. **Tokens and credentials stay in memory.** The WeCom access token and the
   Feishu tenant token are cached per provider instance with an expiry and a
   single in-flight refresh; nothing is persisted by these modules. LDAP service
   credentials and OAuth app secrets come from configuration and are never
   included in errors or logs.

## Evidence

- WeCom trusted domain requirement:
  `https://developer.work.weixin.qq.com/document/path/98152`
  ("redirect_uri 的域名必须配置为可信域名").
- WeCom trusted-IP error 60020 and permission errors 48002/60011:
  `https://developer.work.weixin.qq.com/document/path/90313`.
- Feishu redirect-URL registration and `state`/PKCE parameters:
  `https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code`.
- Feishu token endpoint, JSON content type and error codes:
  `https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token`.
- ldapts 9.0.0 TLS options and `startTLS()`:
  `https://github.com/ldapts/ldapts/blob/v9.0.0/src/Client.ts`.
- Bounded-server behaviour was verified locally: a real `node:http` server that
  sends headers and then never completes the body, one that sends an oversized
  body and one that destroys the socket mid-body are all failed by
  `httpJson()` instead of hanging or buffering without limit
  (`tests/server/auth-providers-contract.test.js`).

## Explicit non-guarantees

- No enterprise network, firewall, proxy or trusted-IP configuration is verified
  here; that is part of the final acceptance with the real tenant and directory.
- No reverse-proxy header trust (`X-Forwarded-*`), cookie attributes, CSRF or
  `state` one-time binding is implemented in this module; those belong to the
  session layer.
- No claim that the internal deployment can reach the platforms; that remains an
  operator decision recorded as an open item.
