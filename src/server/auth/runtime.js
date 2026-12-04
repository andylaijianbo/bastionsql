"use strict";

// Server-side identity runtime (review-05 §2/§3, ADR-0028).
//
// This is the integration layer the roadmap asks for: a real session manager
// over the store's Sessions repository, the CLI device-code confirmation flow
// over the store's OneTimeStore, JIT account linking with role recomputation
// from the configured group map, and the configured IdP adapters. It performs
// no network call of its own; every external check goes through a configured
// provider.

const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { createSessionManager, createCookiePolicy, createAesGcmSealer } = require("./session");
const { createCliConfirmationFlow, createOAuthStateFlow } = require("./login-flow");
const { createRoleMap } = require("./role-map");
const { createIdentityProvider, identityKey, PROVIDER_TYPES, AuthProviderError } = require("./providers");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_CONFIG = Object.freeze({
  session: {
    idleTtlMs: 8 * HOUR_MS,
    absoluteTtlMs: 7 * DAY_MS,
    cookieName: "dataapi_session",
    secure: true,
    allowInsecureLoopback: false,
    devLoopbackHosts: [],
    allowedOrigins: []
  },
  identity: {
    providers: [],
    roleMap: { rules: [] },
    syncIntervalMs: HOUR_MS,
    // How long an external identity may stay in an unknown state before the
    // account is disabled (review-05 §3: "unknown" is bounded, never held
    // indefinitely at its old high privilege).
    unknownStatusGraceMs: 24 * HOUR_MS,
    linkSecretEnv: null,
    deviceRequestTtlMs: 5 * 60 * 1000,
    devicePollIntervalMs: 1000
  }
});

// Secret references a provider configuration may use instead of a literal
// secret. `bindPasswordEnv: DATAAPI_LDAP_BIND_PASSWORD` reads the value from the
// injected environment and never appears in the settings surface or a log.
const PROVIDER_SECRET_REFS = Object.freeze({
  bindPasswordEnv: "bindPassword",
  appSecretEnv: "appSecret",
  corpSecretEnv: "corpSecret"
});

/**
 * Replace `*Env` references with the referenced environment value, and refuse a
 * configuration that names a variable which is not set: a provider must never be
 * created with a missing secret and then fail its first login mysteriously.
 */
function resolveProviderSecrets(entry, env, providerId = entry && entry.id) {
  const resolved = { ...entry };
  for (const [refKey, literalKey] of Object.entries(PROVIDER_SECRET_REFS)) {
    if (resolved[refKey] === undefined) continue;
    const envName = resolved[refKey];
    delete resolved[refKey];
    if (typeof envName !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
      throw authError(CODES.SQLAPI_VALIDATION_FAILED, `identity provider '${providerId}' has an invalid ${refKey} reference`);
    }
    const value = env ? env[envName] : undefined;
    if (typeof value !== "string" || value === "") {
      throw authError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `identity provider '${providerId}' references ${envName}, but that variable is not set`
      );
    }
    resolved[literalKey] = value;
  }
  return resolved;
}

function authError(code, message, details) {
  return new KernelError(code, message, details);
}

function hashKey(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Build the identity runtime. Every collaborator is injected so this module
 * never reads process.env and never reaches a network on its own.
 */
function createAuthRuntime({ store, config = {}, env = process.env, accounts, audit }) {
  const sessionConfig = { ...DEFAULT_CONFIG.session, ...(config.session || {}) };
  const identityConfig = { ...DEFAULT_CONFIG.identity, ...(config.identity || {}) };

  if (!store || !store.sessions || !store.oneTime) {
    return { enabled: false, reason: "the store does not provide Sessions/OneTimeStore namespaces" };
  }

  // The session key comes from the configured secret reference name, so a
  // deployment that renames `secrets.secretKeyEnv` is honoured (R207-11); the
  // default name stays as a compatibility fallback for direct callers.
  const secretKeyEnvName =
    config && config.secrets && typeof config.secrets.secretKeyEnv === "string"
      ? config.secrets.secretKeyEnv
      : "DATAAPI_SECRET_KEY";
  const secretKey = sessionConfig.signingKey || env[secretKeyEnvName] || env.DATAAPI_SECRET_KEY;
  if (typeof secretKey !== "string" || secretKey.length < 32) {
    return { enabled: false, reason: "a signing key of at least 32 characters is required for sessions" };
  }
  // Domain-separated HMAC key for token/state digests, derived from the signing
  // key so the raw key is never used directly as the digest key.
  const key = crypto.createHash("sha256").update("dataapi-auth-v1\u0000" + secretKey, "utf8").digest();
  const sealer = createAesGcmSealer(key);

  const accountsReader = { get: (id) => accounts.get(id) };
  const clock = { now: () => Date.now() };
  const unitOfWork = {
    run: (work) =>
      store.transaction(() =>
        work({
          repository: store.sessions,
          audit: {
            record: (event) =>
              audit
                ? audit(event)
                : store.auditEvents
                  ? store.auditEvents.create({
                      actor: { id: event.accountId || "system", roles: [] },
                      action: event.action,
                      targetType: "session",
                      targetId: event.sessionId || event.accountId || null,
                      summary: event.action
                    })
                  : Promise.resolve()
          }
        })
      )
  };

  const sessionManager = createSessionManager({
    repository: store.sessions,
    accounts: accountsReader,
    clock,
    unitOfWork,
    key,
    config: {
      idleTtlMs: sessionConfig.idleTtlMs,
      absoluteTtlMs: sessionConfig.absoluteTtlMs
    }
  });

  const sessionReader = {
    resolve: async (token) => {
      try {
        const actor = await sessionManager.authenticate({ token });
        return actor ? { sessionId: actor.sessionId, accountId: actor.accountId } : null;
      } catch {
        return null;
      }
    },
    getActive: async (sessionId) => {
      const record = await sessionManager.inspect({ sessionId });
      return record && !record.revokedAt && !record.consumedAt ? { accountId: record.accountId } : null;
    }
  };

  const deviceFlow = createCliConfirmationFlow({
    store: store.oneTime,
    clock,
    key,
    sessions: sessionReader,
    accounts: accountsReader,
    config: {
      requestTtlMs: identityConfig.deviceRequestTtlMs,
      pollIntervalMs: identityConfig.devicePollIntervalMs
    }
  });

  const roleMap = createRoleMap(identityConfig.roleMap || { rules: [] }, {
    allowPlatformAdmin: identityConfig.allowPlatformAdmin === true
  });

  const providers = [];
  for (const entry of Array.isArray(identityConfig.providers) ? identityConfig.providers : []) {
    // `id` is the runtime's key. The provider config carries `providerId`; when
    // the operator only supplies `id`, it is reused as the providerId so a
    // single name identifies the provider everywhere (and `id` is never passed
    // through as an unknown provider-config key).
    const { id, ...providerConfig } = entry;
    if (providerConfig.providerId === undefined) providerConfig.providerId = id;
    providers.push({
      id,
      provider: createIdentityProvider(resolveProviderSecrets(providerConfig, env, id), {
        env,
        allowInsecure: identityConfig.allowInsecureProviderAddress === true
      })
    });
  }
  const providerById = new Map(providers.map((p) => [p.id, p.provider]));

  // One OAuth state flow per authorization-code provider: the state must be
  // bound to that provider's fixed, pre-registered redirect address, so a flow
  // can never be replayed against another provider or another redirect.
  const oauthFlows = new Map();
  function oauthFlowFor(providerId) {
    if (oauthFlows.has(providerId)) return oauthFlows.get(providerId);
    const entry = (Array.isArray(identityConfig.providers) ? identityConfig.providers : []).find((item) => item.id === providerId);
    if (!entry || typeof entry.redirectUri !== "string" || entry.redirectUri === "") return null;
    const flow = createOAuthStateFlow({
      store: store.oneTime,
      clock,
      key,
      sealer,
      config: {
        stateTtlMs: identityConfig.oauthStateTtlMs || 5 * 60 * 1000,
        codeTtlMs: identityConfig.oauthCodeTtlMs || 5 * 60 * 1000,
        redirectUri: entry.redirectUri,
        allowInsecureLoopbackRedirect: identityConfig.allowInsecureProviderAddress === true
      }
    });
    oauthFlows.set(providerId, flow);
    return flow;
  }

  const cookiePolicy = createCookiePolicy({
    name: sessionConfig.cookieName,
    sameSite: sessionConfig.sameSite || "Lax",
    secure: sessionConfig.secure !== false,
    allowInsecureLoopback: sessionConfig.allowInsecureLoopback === true,
    devLoopbackHosts: Array.isArray(sessionConfig.devLoopbackHosts) ? sessionConfig.devLoopbackHosts : []
  });

  /**
   * Bind an external identity to an internal account (JIT): the internal id is
   * a digest of provider+tenant+externalId, so two tenants or providers never
   * share an account even with the same external id. Roles are recomputed from
   * the group map on every login and the mapping result is what is stored; a
   * just-in-time user with no matching group gets no role at all.
   */
  async function linkExternalIdentity(identity, { actor = null } = {}) {
    const keyString = identityKey({ providerId: identity.providerId, tenant: identity.tenant, externalId: identity.externalId });
    const accountId = "ext_" + hashKey(keyString).slice(0, 32);
    const mapped = roleMap.resolve(identity.groups || []);
    const desired = { roles: mapped.roles, team: mapped.team };

    let account = await accounts.get(accountId);
    if (!account) {
      account = await store.accounts.create({
        id: accountId,
        name: identity.displayName || identity.externalId,
        kind: "person",
        roles: desired.roles,
        team: desired.team || "unassigned",
        status: "active"
      });
      await safeAudit(actor || { id: "system", roles: [] }, "account.jit.create", accountId, {
        providerId: identity.providerId,
        externalId: identity.externalId,
        roles: desired.roles
      });
    } else {
      const changed =
        JSON.stringify([...account.roles].sort()) !== JSON.stringify([...desired.roles].sort()) ||
        (account.team || null) !== (desired.team || "unassigned");
      if (changed) {
        account = await store.accounts.update(accountId, {
          roles: desired.roles,
          team: desired.team || "unassigned"
        });
        await safeAudit(actor || { id: "system", roles: [] }, "account.roles.recompute", accountId, {
          providerId: identity.providerId,
          roles: desired.roles,
          team: desired.team
        });
      }
    }
    // Persist the full external link so the sync job can refresh this account
    // without the person logging in again. The link is store-local operational
    // state, never a credential.
    await rememberIdentityLink(accountId, identity);
    return account;
  }

  const IDENTITY_LINK_PREFIX = "identity.link/";

  /**
   * Apply one account change and its audit record as a single unit of work.
   * When the store exposes transactions, a failure of either write rolls both
   * back; the caller therefore never observes a changed role/status that has no
   * audit trail (R207-01).
   */
  async function applyAccountChange(actor, accountId, patch, action, details) {
    const run = async () => {
      const updated = await store.accounts.update(accountId, patch);
      const who = actor || { id: "system", roles: [] };
      if (store.auditEvents && typeof store.auditEvents.create === "function") {
        await store.auditEvents.create({
          actor: { id: who.id || "system", roles: who.roles || [], team: who.team || null },
          action,
          targetType: "account",
          targetId: accountId,
          summary: action,
          details: details || {}
        });
      }
      return updated;
    };
    if (typeof store.transaction === "function") {
      return store.transaction(run);
    }
    return run();
  }

  async function rememberIdentityLink(accountId, identity) {
    if (typeof store.meta?.set !== "function") return;
    await store.meta.set(IDENTITY_LINK_PREFIX + accountId, {
      providerId: identity.providerId,
      tenant: identity.tenant,
      externalId: identity.externalId,
      externalIdType: identity.externalIdType || null,
      displayName: identity.displayName || null,
      email: identity.email || null,
      linkedAt: new Date().toISOString(),
      lastVerifiedAt: new Date().toISOString(),
      unknownSince: null
    });
  }

  async function readIdentityLinks() {
    if (typeof store.meta?.list !== "function") return [];
    const entries = await store.meta.list(IDENTITY_LINK_PREFIX);
    return entries
      .map((entry) => ({ accountId: entry.key.slice(IDENTITY_LINK_PREFIX.length), link: entry.value }))
      .filter((entry) => entry.link && typeof entry.link.externalId === "string");
  }

  async function safeAudit(actor, action, targetId, details) {
    if (!store.auditEvents) return;
    try {
      await store.auditEvents.create({
        actor: { id: actor.id || "system", roles: actor.roles || [], team: actor.team || null },
        action,
        targetType: "account",
        targetId,
        summary: action,
        details: details || {}
      });
    } catch {
      // An audit failure must not turn a successful login into a failure, but
      // it is never silently reported as a success elsewhere either.
    }
  }

  function sessionCookie(token, host, maxAgeSeconds) {
    return cookiePolicy.build({ value: token, host, maxAgeSeconds });
  }

  function clearedCookie(host) {
    return cookiePolicy.clear({ host });
  }

  // The CSRF token must be readable by the workbench so it can echo it back in
  // the `x-csrf-token` header (double submit). It is deliberately NOT HttpOnly,
  // but it keeps the same SameSite/Secure treatment as the session cookie and it
  // is never the session secret itself: a cross-site page cannot read it (same
  // origin policy) and cannot set the header without a CORS preflight.
  const csrfCookieName = cookiePolicy.name + "_csrf";

  function csrfCookie(token, host, maxAgeSeconds) {
    const parts = [csrfCookieName + "=" + token, "Path=/", "SameSite=" + cookiePolicy.sameSite];
    if (cookiePolicy.secure) parts.push("Secure");
    if (maxAgeSeconds !== undefined) parts.push("Max-Age=" + maxAgeSeconds);
    void host;
    return parts.join("; ");
  }

  function clearedCsrfCookie() {
    const parts = [csrfCookieName + "=", "Path=/", "Max-Age=0", "SameSite=" + cookiePolicy.sameSite];
    if (cookiePolicy.secure) parts.push("Secure");
    return parts.join("; ");
  }

  function readCookie(headerValue) {
    try {
      const parsed = cookiePolicy.parse(headerValue);
      return parsed[cookiePolicy.name] || null;
    } catch {
      return null;
    }
  }

  async function loginWithExternalIdentity(identity, { actor = null } = {}) {
    const account = await linkExternalIdentity(identity, { actor });
    if (account.status !== "active") {
      throw authError(CODES.SQLAPI_FORBIDDEN, "the account is not active");
    }
    const issued = await sessionManager.issue({ accountId: account.id });
    return { ...issued, account };
  }

  return {
    enabled: true,
    sessionManager,
    deviceFlow,
    cookiePolicy,
    sessionCookie,
    clearedCookie,
    csrfCookie,
    clearedCsrfCookie,
    csrfCookieName,
    readCookie,
    providerById,
    roleMap,

    describeProviders() {
      return providers.map((entry) => {
        const type = entry.provider.type || null;
        return {
          id: entry.id,
          type,
          // The browser talks to an OAuth authorization page; a directory
          // provider takes a username and password form.
          flow: type === PROVIDER_TYPES.LDAP ? "password" : "authorization-code",
          simulated: entry.provider.simulated === true,
          liveVerification: entry.provider.liveVerification || "pending"
        };
      });
    },

    provider(id) {
      return providerById.get(id) || null;
    },

    /** Resolve the current actor from a session cookie value. */
    async resolveSession(token) {
      try {
        return await sessionManager.authenticate({ token });
      } catch {
        return null;
      }
    },

    async logout(token) {
      if (typeof token !== "string" || token === "") return false;
      return sessionManager.revoke({ token });
    },

    async renew(token) {
      return sessionManager.renew({ token });
    },

    async loginPassword({ providerId, username, password }) {
      const provider = providerById.get(providerId);
      if (!provider) throw authError(CODES.SQLAPI_NOT_FOUND, "unknown identity provider");
      const identity = await provider.authenticate({ username, password });
      return loginWithExternalIdentity(identity);
    },

    async loginCode({ providerId, code, state, clientBinding }) {
      const provider = providerById.get(providerId);
      if (!provider) throw authError(CODES.SQLAPI_NOT_FOUND, "unknown identity provider");
      // R207-16: an authorization-code login must go through the same one-time,
      // browser-bound state as the callback. Accepting a bare code here would
      // let a caller skip the server-issued state entirely and turn the login
      // endpoint into a CSRF/replay surface.
      const flow = oauthFlowFor(providerId);
      if (!flow) {
        throw authError(
          CODES.SQLAPI_VALIDATION_FAILED,
          "this provider has no configured redirect address and cannot complete a code login"
        );
      }
      const consumed = await flow.consume({ state, providerId, tenant: providerId, clientBinding, purpose: "browser" });
      // R207-16 protected the STATE; the authorization CODE is the other
      // one-time value in this exchange and needs the same treatment. Without
      // it the same code could be exchanged repeatedly — the provider would
      // re-validate it every time and mint a fresh session, which is exactly
      // the replay this flow has to refuse.
      await flow.claimCode({ providerId, tenant: providerId, code });
      const identity = await provider.authenticate(
        consumed.codeVerifier ? { code, codeVerifier: consumed.codeVerifier } : { code }
      );
      return loginWithExternalIdentity(identity);
    },

    /**
     * Begin a browser authorization-code login: the state is created and
     * consumed through the store's one-time flow, and the returned URL is the
     * provider's own authorization page.
     */
    async oauthBegin({ providerId, clientBinding }) {
      const provider = providerById.get(providerId);
      if (!provider) throw authError(CODES.SQLAPI_NOT_FOUND, "unknown identity provider");
      if (typeof provider.buildAuthorizeUrl !== "function") {
        throw authError(CODES.SQLAPI_VALIDATION_FAILED, "this provider does not support a browser authorization-code flow");
      }
      const flow = oauthFlowFor(providerId);
      if (!flow) {
        throw authError(CODES.SQLAPI_VALIDATION_FAILED, "this provider has no configured redirect address");
      }
      const begin = await flow.begin({ providerId, tenant: providerId, clientBinding, purpose: "browser" });
      return {
        state: begin.state,
        expiresAt: begin.expiresAt,
        authorizeUrl: provider.buildAuthorizeUrl({ state: begin.state })
      };
    },

    /** Complete a browser authorization-code login exactly once. */
    async oauthComplete({ providerId, state, code, clientBinding }) {
      const provider = providerById.get(providerId);
      if (!provider) throw authError(CODES.SQLAPI_NOT_FOUND, "unknown identity provider");
      const flow = oauthFlowFor(providerId);
      if (!flow) throw authError(CODES.SQLAPI_VALIDATION_FAILED, "this provider has no configured redirect address");
      const consumed = await flow.consume({ state, providerId, tenant: providerId, clientBinding, purpose: "browser" });
      // See loginCode: the state and the code are two separate one-time values
      // and both have to be spent exactly once.
      await flow.claimCode({ providerId, tenant: providerId, code });
      const identity = await provider.authenticate(
        consumed.codeVerifier ? { code, codeVerifier: consumed.codeVerifier } : { code }
      );
      return loginWithExternalIdentity(identity);
    },

    async deviceStart({ clientBinding }) {
      return deviceFlow.start({ clientBinding });
    },

    async deviceApprove({ userCode, sessionToken }) {
      return deviceFlow.approve({ userCode, sessionToken });
    },

    /**
     * Claim an approved device request and issue a real session. A still-pending
     * request is reported as `pending` rather than as an error so the CLI can
     * poll at the advertised interval.
     */
    async deviceClaim({ requestSecret, clientBinding }) {
      let claimed;
      try {
        claimed = await deviceFlow.claim({ requestSecret, clientBinding });
      } catch (error) {
        if (isErrorCode(error, "AUTH_LOGIN_REQUEST_NOT_APPROVED")) return { status: "pending" };
        throw error;
      }
      const issued = await sessionManager.issue({ accountId: claimed.accountId });
      return { status: "approved", ...issued };
    },

    /**
     * Recompute roles/team/status for every LINKED account through the real
     * provider contract (R207-01).
     *
     * The previous implementation only worked when a provider exposed a
     * `syncAccounts()` method that no provider actually implements, so a
     * configured deployment reported success without checking anything. This
     * walks the persisted external links and calls `refreshIdentity`, which the
     * LDAP/Feishu/WeCom providers all implement. Each account's change and its
     * audit record are one unit of work: an audit failure rolls the change back
     * so a permission change can never happen without a record.
     */
    async syncIdentities({ actor = null } = {}) {
      const summary = {
        providers: providers.length,
        syncable: providers.filter((entry) => typeof entry.provider.refreshIdentity === "function").length,
        checked: 0,
        disabled: 0,
        recomputed: 0,
        unknown: 0,
        pendingUnknown: 0,
        errors: []
      };
      const links = await readIdentityLinks();
      for (const { accountId, link } of links) {
        // The provider map is the single source of truth for a configured
        // provider, so the sync always uses the same object the login path uses.
        const provider = providerById.get(link.providerId);
        if (!provider) {
          summary.errors.push({ providerId: link.providerId, category: "provider-not-configured" });
          continue;
        }
        if (typeof provider.refreshIdentity !== "function") {
          summary.errors.push({ providerId: link.providerId, category: "refresh-unsupported" });
          continue;
        }
        const entry = { id: link.providerId };
        summary.checked += 1;
        let refreshed;
        try {
          refreshed = await provider.refreshIdentity({
            providerId: link.providerId,
            tenant: link.tenant,
            externalId: link.externalId,
            externalIdType: link.externalIdType || undefined,
            displayName: link.displayName || null,
            email: link.email || null
          });
        } catch (error) {
          const category = error && error.code ? error.code : "unknown";
          summary.errors.push({ providerId: entry.id, category });
          if (category === "AUTH_PROVIDER_IDENTITY_UNKNOWN" || category === "IDENTITY_UNKNOWN") {
            // An unverifiable status is bounded: after the grace period the
            // account is disabled rather than keeping its old privilege.
            summary.unknown += 1;
            const unknownSince = link.unknownSince || new Date().toISOString();
            const expired = Date.now() - Date.parse(unknownSince) >= identityConfig.unknownStatusGraceMs;
            if (expired && !link.disabledForUnknown) {
              await applyAccountChange(actor, accountId, { status: "disabled" }, "account.disabled.unknown-status", {
                providerId: entry.id,
                unknownSince
              });
              summary.disabled += 1;
              link.disabledForUnknown = true;
            } else {
              summary.pendingUnknown += 1;
            }
            await store.meta.set(IDENTITY_LINK_PREFIX + accountId, { ...link, unknownSince, disabledForUnknown: link.disabledForUnknown || false });
          }
          continue;
        }

        const account = await accounts.get(accountId);
        if (!account) {
          await store.meta.delete(IDENTITY_LINK_PREFIX + accountId);
          continue;
        }
        const active = refreshed.status ? refreshed.status === "active" : refreshed.active !== false;
        if (!active) {
          await applyAccountChange(actor, accountId, { status: "disabled" }, "account.disabled.sync", { providerId: entry.id });
          await sessionManager.revokeByAccount({ accountId });
          summary.disabled += 1;
          await store.meta.set(IDENTITY_LINK_PREFIX + accountId, { ...link, unknownSince: null, disabledForUnknown: false });
          continue;
        }
        const mapped = roleMap.resolve(refreshed.groups || []);
        const accountRoles = Array.isArray(account.roles) ? account.roles : [];
        const rolesChanged = JSON.stringify([...accountRoles].sort()) !== JSON.stringify([...mapped.roles].sort());
        const team = mapped.team || account.team || "unassigned";
        const teamChanged = (account.team || null) !== team;
        if (rolesChanged || teamChanged || account.status !== "active") {
          await applyAccountChange(
            actor,
            accountId,
            { roles: mapped.roles, team, status: "active" },
            "account.roles.recompute",
            { providerId: entry.id, roles: mapped.roles, team }
          );
          summary.recomputed += 1;
        }
        await store.meta.set(IDENTITY_LINK_PREFIX + accountId, {
          ...link,
          lastVerifiedAt: new Date().toISOString(),
          unknownSince: null,
          disabledForUnknown: false,
          displayName: refreshed.displayName || link.displayName || null,
          email: refreshed.email || link.email || null
        });
      }
      return summary;
    }
  };
}

function isErrorCode(error, code) {
  return Boolean(error) && (error.code === code || (error.details && error.details.code === code));
}

module.exports = { DEFAULT_CONFIG, createAuthRuntime, HOUR_MS, DAY_MS };
