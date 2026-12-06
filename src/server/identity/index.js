const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES, VALID_ROLES } = require("../../kernel/roles");
const { withTransaction, recordAudit, auditActor } = require("../support");

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Consumer credentials are machine identities: they must always carry a real,
// bounded, future expiry (review-06 §3). A credential that never expires is
// refused outright, and an explicit date is validated before it is stored.
const DEFAULT_CREDENTIAL_TTL_DAYS = 90;
const MAX_CREDENTIAL_TTL_DAYS = 365;

// R207-02: a static `dpat_` token is a machine credential. People sign in
// through the identity runtime and hold a server session; a person only keeps a
// static token while the deployment's bounded migration window is open.
const ACCOUNT_KINDS = Object.freeze(["person", "service"]);
const DEFAULT_SERVICE_TTL_DAYS = 90;
const MAX_SERVICE_TTL_DAYS = 365;
const DEFAULT_PERSON_MIGRATION_TTL_DAYS = 30;
const OBO_SCOPE_PREFIX = "obo.scope.";

function normalizeAccountScope(raw = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account scope must be a plain object");
  }
  const allowedKeys = new Set(["department", "region", "allowedFields"]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unsupported account scope field '${key}'`);
    }
  }
  const normStr = (val, label) => {
    if (val === undefined || val === null || val === "") return null;
    if (typeof val !== "string" || val.trim().length > 128) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Account scope '${label}' must be a string <= 128 chars`);
    }
    return val.trim();
  };
  let allowedFields = null;
  if (raw.allowedFields !== undefined && raw.allowedFields !== null) {
    if (!Array.isArray(raw.allowedFields)) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account scope 'allowedFields' must be an array of strings");
    }
    const clean = [];
    for (const item of raw.allowedFields) {
      if (typeof item !== "string" || !item.trim()) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account scope 'allowedFields' entries must be non-empty strings");
      }
      const trimmed = item.trim();
      if (!clean.includes(trimmed)) clean.push(trimmed);
    }
    allowedFields = clean;
  }
  return {
    department: normStr(raw.department, "department"),
    region: normStr(raw.region, "region"),
    allowedFields
  };
}

function normalizeServiceTokenPolicy(options = {}) {
  const policy = options.serviceTokens || {};
  let personDeadlineMs = null;
  if (policy.personTokenDeadline !== undefined && policy.personTokenDeadline !== null && policy.personTokenDeadline !== "") {
    const parsed = Date.parse(policy.personTokenDeadline);
    if (!Number.isFinite(parsed)) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        "serviceTokens.personTokenDeadline must be a valid ISO-8601 timestamp"
      );
    }
    personDeadlineMs = parsed;
  }
  const allowPersonTokens = policy.allowPersonTokens !== false;
  const personMaxTtlDays =
    Number.isInteger(policy.personTokenMaxTtlDays) && policy.personTokenMaxTtlDays > 0
      ? policy.personTokenMaxTtlDays
      : DEFAULT_PERSON_MIGRATION_TTL_DAYS;
  const serviceMaxTtlDays =
    Number.isInteger(policy.serviceTokenMaxTtlDays) && policy.serviceTokenMaxTtlDays > 0
      ? policy.serviceTokenMaxTtlDays
      : MAX_SERVICE_TTL_DAYS;
  return { allowPersonTokens, personDeadlineMs, personMaxTtlDays, serviceMaxTtlDays };
}

/**
 * Resolve a bounded future expiry for a static author token. An explicit value
 * must be a real, finite, future instant within `maxTtlDays`; anything else is
 * refused. The previous code accepted an arbitrary string, and a NaN expiry
 * survived the authentication comparison, so an invalid date effectively never
 * expired.
 */
function resolveAuthorTokenExpiry(expiresAt, ttlDays, maxTtlDays, nowMs) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === "") {
    const ttl = Number.isInteger(ttlDays) && ttlDays > 0 ? ttlDays : DEFAULT_SERVICE_TTL_DAYS;
    const bounded = Math.min(ttl, maxTtlDays);
    return new Date(nowMs + bounded * DAY_MS).toISOString();
  }
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "author token expiresAt must be a valid ISO-8601 timestamp");
  }
  if (ms <= nowMs) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "author token expiresAt must be in the future");
  }
  if (ms > nowMs + maxTtlDays * DAY_MS) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `author token expiresAt must not exceed ${maxTtlDays} days from now`
    );
  }
  return new Date(ms).toISOString();
}

/**
 * The issuance policy for a static `dpat_` author token, given the account it
 * would be bound to. Shared by issuing and rotating: rotation must not become a
 * way to renew a credential the policy has since forbidden (a person token past
 * the migration deadline), so both paths resolve the policy through here.
 */
function resolveAuthorTokenPolicy(account, serviceTokenPolicy, nowMs) {
  const accountKind = account.kind === "service" ? "service" : "person";
  if (accountKind !== "service") {
    const windowOpen =
      serviceTokenPolicy.allowPersonTokens &&
      (serviceTokenPolicy.personDeadlineMs === null || nowMs < serviceTokenPolicy.personDeadlineMs);
    if (!windowOpen) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        "static author tokens are restricted to service accounts; the person-token migration window is closed. Use the identity login flow instead."
      );
    }
  }
  return {
    accountKind,
    maxTtlDays: accountKind === "service" ? serviceTokenPolicy.serviceMaxTtlDays : serviceTokenPolicy.personMaxTtlDays,
    defaultTtlDays: accountKind === "service" ? DEFAULT_SERVICE_TTL_DAYS : DEFAULT_PERSON_MIGRATION_TTL_DAYS
  };
}

function normalizeLocalAccountPolicy(options = {}) {
  const policy = options.localAccounts || {};
  return {
    enabled: policy.enabled !== false,
    emergencyAdminOnly: policy.emergencyAdminOnly === true,
    emergencyAdminIds: Array.isArray(policy.emergencyAdminIds) ? policy.emergencyAdminIds.slice() : []
  };
}

/**
 * Why a local (server-owned) person credential may not be issued or used for
 * this account, or `null` when it may.
 *
 * A local account is one this server owns outright — bootstrapped or created
 * through the management API — as opposed to an account provisioned just in
 * time from an enterprise IdP. ADR-0028 keeps those two apart: local accounts
 * exist for bootstrap and for the emergency administrator, and once the IdP is
 * the way people reach the server the whole local path is closed
 * (`enabled: false`) or narrowed to the emergency administrator
 * (`emergencyAdminOnly: true`).
 *
 * A service account is a machine identity, not a local person account, so it is
 * never subject to this policy — `serviceTokens` is what governs its lifetime.
 */
function localPersonCredentialRefusal(account, accountKind, policy) {
  if (accountKind !== "person") return null;
  if (!policy.enabled) {
    return "local person credentials are disabled on this deployment (localAccounts.enabled is false); sign in through the configured identity provider";
  }
  if (policy.emergencyAdminOnly && !policy.emergencyAdminIds.includes(account.id)) {
    return (
      "local person credentials are limited to the emergency administrator accounts " +
      `(localAccounts.emergencyAdminOnly is true), and '${account.id}' is not one of them; ` +
      "sign in through the configured identity provider"
    );
  }
  return null;
}

function normalizeIpAllowlist(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "author token ipAllowlist must be an array of addresses");
  }
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "author token ipAllowlist must contain non-empty strings");
    }
    return entry.trim();
  });
}

function normalizeCredentialTtl(options = {}) {
  const ttl = options.credentialTtl || {};
  const defaultTtlDays =
    Number.isInteger(ttl.defaultTtlDays) && ttl.defaultTtlDays > 0 ? ttl.defaultTtlDays : DEFAULT_CREDENTIAL_TTL_DAYS;
  const maxTtlDays =
    Number.isInteger(ttl.maxTtlDays) && ttl.maxTtlDays >= defaultTtlDays ? ttl.maxTtlDays : MAX_CREDENTIAL_TTL_DAYS;
  return { defaultTtlDays, maxTtlDays };
}

/**
 * Resolve the expiry of a new consumer credential. A missing value becomes the
 * configured default lifetime; an explicit value must be a valid future
 * instant that does not exceed the configured maximum lifetime.
 */
function resolveCredentialExpiry(expiresAt, ttl, nowMs) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === "") {
    return new Date(nowMs + ttl.defaultTtlDays * DAY_MS).toISOString();
  }
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "credential expiresAt must be a valid ISO-8601 timestamp");
  }
  if (ms <= nowMs) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "credential expiresAt must be in the future");
  }
  if (ms > nowMs + ttl.maxTtlDays * DAY_MS) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `credential expiresAt must not exceed ${ttl.maxTtlDays} days from now`
    );
  }
  return new Date(ms).toISOString();
}

function createIdentityService(store, options = {}) {
  const credentialTtl = normalizeCredentialTtl(options);
  const serviceTokenPolicy = normalizeServiceTokenPolicy(options);
  const localAccountPolicy = normalizeLocalAccountPolicy(options);
  return {
    /**
     * The effective local-account policy. Only the two switches may be
     * published (GET /auth/providers is public); the account ids behind
     * `emergencyAdminIds` are deliberately not part of what callers read back.
     */
    localAccountPolicy() {
      return {
        enabled: localAccountPolicy.enabled,
        emergencyAdminOnly: localAccountPolicy.emergencyAdminOnly
      };
    },

    async createAccount({
      id,
      name,
      kind = "person",
      roles = [ROLES.DEVELOPER_OWNER],
      team = "default",
      status = "active",
      department = undefined,
      region = undefined,
      allowedFields = undefined,
      actor = null
    }) {
      if (!id) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account id is required");
      }
      if (!ACCOUNT_KINDS.includes(kind)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Account kind must be one of: ${ACCOUNT_KINDS.join(", ")}`);
      }
      if (!Array.isArray(roles) || roles.length === 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account must have at least one role");
      }
      for (const r of roles) {
        if (!VALID_ROLES.includes(r)) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Invalid role '${r}'. Allowed roles: ${VALID_ROLES.join(", ")}`);
        }
      }
      const hasInlineScope = department !== undefined || region !== undefined || allowedFields !== undefined;
      const normalizedScope = hasInlineScope
        ? normalizeAccountScope({
            ...(department !== undefined ? { department } : {}),
            ...(region !== undefined ? { region } : {}),
            ...(allowedFields !== undefined ? { allowedFields } : {})
          })
        : null;
      const who = auditActor(actor, { id: "system" });
      return withTransaction(store, async () => {
        const existing = await store.accounts.get(id);
        if (existing) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Account '${id}' already exists`);
        }
        const created = await store.accounts.create({ id, name, kind, roles, team, status });
        if (normalizedScope && store && store.meta && typeof store.meta.set === "function") {
          await store.meta.set(OBO_SCOPE_PREFIX + created.id, {
            ...normalizedScope,
            updatedAt: new Date().toISOString()
          });
        }
        await recordAudit(store, who, "account.create", "account", created.id, `Created account ${created.id}`, {
          id,
          name,
          kind,
          roles,
          team
        });
        return normalizedScope ? { ...created, ...normalizedScope } : created;
      });
    },

    async getAccountScope(accountId) {
      if (!accountId) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account id is required");
      }
      const account = await store.accounts.get(accountId);
      if (!account) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${accountId}' not found`);
      }
      const stored =
        store && store.meta && typeof store.meta.get === "function"
          ? await store.meta.get(OBO_SCOPE_PREFIX + accountId)
          : null;
      return {
        accountId,
        department: stored && stored.department !== undefined ? stored.department : null,
        region: stored && stored.region !== undefined ? stored.region : null,
        allowedFields: stored && Array.isArray(stored.allowedFields) ? stored.allowedFields : null
      };
    },

    async setAccountScope(accountId, scope, actor = null) {
      if (!accountId) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account id is required");
      }
      const normalized = normalizeAccountScope(scope || {});
      const who = auditActor(actor, { id: "system" });
      return withTransaction(store, async () => {
        const account = await store.accounts.get(accountId);
        if (!account) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${accountId}' not found`);
        }
        if (!store || !store.meta || typeof store.meta.set !== "function") {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Store does not support metadata persistence for account scope");
        }
        await store.meta.set(OBO_SCOPE_PREFIX + accountId, {
          ...normalized,
          updatedAt: new Date().toISOString()
        });
        await recordAudit(store, who, "account.scope.update", "account", accountId, `Updated OBO scope for account ${accountId}`, normalized);
        return { accountId, ...normalized };
      });
    },

    async listAccounts() {
      return store.accounts.list();
    },

    /** Read-only view of the static-token policy (never a secret). */
    describeServiceTokenPolicy() {
      return {
        allowPersonTokens: serviceTokenPolicy.allowPersonTokens,
        personTokenDeadline:
          serviceTokenPolicy.personDeadlineMs === null ? null : new Date(serviceTokenPolicy.personDeadlineMs).toISOString(),
        personMaxTtlDays: serviceTokenPolicy.personMaxTtlDays,
        serviceMaxTtlDays: serviceTokenPolicy.serviceMaxTtlDays
      };
    },

    async updateAccount(id, patch, actor = null) {
      return withTransaction(store, async () => {
        const account = await store.accounts.get(id);
        if (!account) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${id}' not found`);
        }

        const allowedPatch = {};
        if (patch.name !== undefined) allowedPatch.name = patch.name;
        if (patch.team !== undefined) allowedPatch.team = patch.team;

        if (patch.roles !== undefined) {
          if (!Array.isArray(patch.roles) || patch.roles.length === 0) {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Account must have at least one role");
          }
          for (const r of patch.roles) {
            if (!VALID_ROLES.includes(r)) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Invalid role '${r}'. Allowed roles: ${VALID_ROLES.join(", ")}`);
            }
          }
          allowedPatch.roles = patch.roles;
        }

        if (patch.status !== undefined) {
          if (!["active", "disabled"].includes(patch.status)) {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Status must be 'active' or 'disabled'");
          }
          allowedPatch.status = patch.status;
        }

        // Check protection: at least one active platform-admin must remain (O1 & Test 14)
        const isCurrentlyPlatformAdmin = (account.roles || []).includes(ROLES.PLATFORM_ADMIN) && account.status === "active";
        const willBePlatformAdmin =
          (allowedPatch.roles ? allowedPatch.roles.includes(ROLES.PLATFORM_ADMIN) : (account.roles || []).includes(ROLES.PLATFORM_ADMIN)) &&
          (allowedPatch.status ? allowedPatch.status === "active" : account.status === "active");

        if (isCurrentlyPlatformAdmin && !willBePlatformAdmin) {
          const allAccounts = await store.accounts.list();
          const otherActiveAdmins = allAccounts.filter(
            (a) => a.id !== id && a.status === "active" && (a.roles || []).includes(ROLES.PLATFORM_ADMIN)
          );
          if (otherActiveAdmins.length === 0) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              "Cannot demote or disable the last active platform-admin"
            );
          }
          if (actor && actor.id === id) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              "Operators cannot demote their own platform-admin permissions"
            );
          }
        }

        // If disabling account, revoke all its author tokens immediately (O1)
        if (allowedPatch.status === "disabled") {
          const tokens = await store.authorTokens.list({ accountId: id });
          for (const tok of tokens) {
            if (!tok.revokedAt) {
              await store.authorTokens.revoke(tok.id);
            }
          }
        }

        const updated = await store.accounts.update(id, allowedPatch);
        const hasScopePatch =
          patch.department !== undefined || patch.region !== undefined || patch.allowedFields !== undefined;
        let savedScope = null;
        if (hasScopePatch && store && store.meta && typeof store.meta.set === "function") {
          const prev = (await store.meta.get(OBO_SCOPE_PREFIX + id)) || {};
          savedScope = normalizeAccountScope({
            department: patch.department !== undefined ? patch.department : prev.department ?? null,
            region: patch.region !== undefined ? patch.region : prev.region ?? null,
            allowedFields: patch.allowedFields !== undefined ? patch.allowedFields : prev.allowedFields ?? null
          });
          await store.meta.set(OBO_SCOPE_PREFIX + id, {
            ...savedScope,
            updatedAt: new Date().toISOString()
          });
        }
        const who = auditActor(actor, { id: actor?.id || "system" });
        await recordAudit(store, who, "account.update", "account", id, `Updated account ${id}`, {
          modifiedFields: [
            ...Object.keys(allowedPatch),
            ...(savedScope ? ["scope"] : [])
          ]
        });
        return savedScope ? { ...updated, ...savedScope } : updated;
      });
    },

    async issueAuthorToken({
      accountId,
      name = "CLI author token",
      expiresAt = null,
      ttlDays = null,
      ipAllowlist = null,
      actor = null,
      skipAudit = false
    }) {
      const who = auditActor(actor, { id: accountId });
      return withTransaction(store, async () => {
        const account = await store.accounts.get(accountId);
        if (!account) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${accountId}' not found`);
        }
        if (account.status === "disabled") {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Account '${accountId}' is disabled`);
        }
        const nowMs = Date.now();
        // Static `dpat_` tokens are machine credentials. A person account only
        // receives one while the configured migration window is open.
        const { accountKind, maxTtlDays, defaultTtlDays } = resolveAuthorTokenPolicy(account, serviceTokenPolicy, nowMs);
        const localRefusal = localPersonCredentialRefusal(account, accountKind, localAccountPolicy);
        if (localRefusal) {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, localRefusal);
        }
        const requestedTtl = Number.isInteger(ttlDays) && ttlDays > 0 ? ttlDays : defaultTtlDays;
        const computedExpiresAt = resolveAuthorTokenExpiry(expiresAt, requestedTtl, maxTtlDays, nowMs);
        const allowList = normalizeIpAllowlist(ipAllowlist);
        const rawToken = `dpat_${crypto.randomBytes(24).toString("hex")}`;
        const tokenHash = sha256(rawToken);
        const tokenPrefix = rawToken.slice(0, 10);

        const created = await store.authorTokens.create({
          tokenHash,
          accountId: account.id,
          roles: account.roles,
          team: account.team,
          scope: "author",
          tokenKind: accountKind,
          ipAllowlist: allowList,
          name,
          tokenPrefix,
          expiresAt: computedExpiresAt,
          revokedAt: null,
          createdAt: new Date().toISOString()
        });
        if (!skipAudit) {
          await recordAudit(store, who, "token.issue", "token", created.id, `Issued author token for account ${accountId}`, {
            tokenKind: accountKind,
            ipBound: allowList.length > 0,
            expiresAt: computedExpiresAt
          });
        }
        return {
          id: created.id,
          rawToken,
          token: rawToken,
          tokenPrefix,
          accountId: account.id,
          roles: account.roles,
          tokenKind: accountKind,
          ipAllowlist: allowList,
          expiresAt: computedExpiresAt
        };
      });
    },

    async listAuthorTokens(filter = {}) {
      return store.authorTokens.list(filter);
    },

    async revokeAuthorToken(tokenId, { actor = null, skipAudit = false } = {}) {
      if (!tokenId) return false;
      return withTransaction(store, async () => {
        // N1: revocation is by token id only. Raw tokens / hashes are never
        // accepted here, so a leaked credential cannot be replayed as an id.
        const tok = await store.authorTokens.getById(tokenId);
        if (!tok || tok.revokedAt) return false;
        const revoked = await store.authorTokens.revoke(tok.id);
        if (revoked && !skipAudit) {
          const who = auditActor(actor, { id: tok.accountId });
          await recordAudit(store, who, "token.revoke", "token", tok.id, `Revoked author token ${tok.id}`);
        }
        return revoked;
      });
    },

    /**
     * Rotate a static author token: a new secret is issued and the previous row
     * is revoked in the SAME transaction, so the old token stops working the
     * moment the new one exists and a failed rotation leaves the old one live
     * rather than leaving the caller with nothing.
     *
     * Everything the credential was bound to — account, kind, name, source
     * allow-list — is carried over, and the issuance policy is re-checked, so a
     * person token cannot be renewed past the migration deadline and a rotation
     * can never widen an IP binding by accident.
     */
    async rotateAuthorToken(tokenId, { name, expiresAt = null, ttlDays = null, ipAllowlist, actor = null, skipAudit = false } = {}) {
      if (!tokenId) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "author token id is required");
      }
      return withTransaction(store, async () => {
        // Rotation, like revocation, targets a token id only: a raw token or a
        // hash is never accepted here, so a leaked credential cannot name itself.
        const existing = await store.authorTokens.getById(tokenId);
        if (!existing) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Author token '${tokenId}' not found`);
        }
        if (existing.revokedAt) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Author token '${tokenId}' is already revoked`);
        }
        const account = await store.accounts.get(existing.accountId);
        if (!account) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Account '${existing.accountId}' not found`);
        }
        if (account.status === "disabled") {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Account '${account.id}' is disabled`);
        }
        const nowMs = Date.now();
        const policy = resolveAuthorTokenPolicy(account, serviceTokenPolicy, nowMs);
        // Rotation is not an exemption: a credential the local-account policy
        // no longer permits cannot be renewed into a working one.
        const localRefusal = localPersonCredentialRefusal(account, policy.accountKind, localAccountPolicy);
        if (localRefusal) {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, localRefusal);
        }
        const computedExpiresAt = resolveAuthorTokenExpiry(expiresAt, ttlDays, policy.maxTtlDays, nowMs);
        // `undefined` keeps the existing binding; an explicit value (including
        // null, which clears it) replaces it.
        const allowList =
          ipAllowlist === undefined ? normalizeIpAllowlist(existing.ipAllowlist) : normalizeIpAllowlist(ipAllowlist);
        const rawToken = `dpat_${crypto.randomBytes(24).toString("hex")}`;
        const tokenPrefix = rawToken.slice(0, 10);

        const created = await store.authorTokens.create({
          tokenHash: sha256(rawToken),
          accountId: account.id,
          roles: account.roles,
          team: account.team,
          scope: "author",
          tokenKind: policy.accountKind,
          ipAllowlist: allowList,
          name: name || existing.name || "CLI author token",
          tokenPrefix,
          expiresAt: computedExpiresAt,
          revokedAt: null,
          createdAt: new Date().toISOString()
        });
        // The old row is revoked only after the new one exists, and both writes
        // are in this transaction.
        await store.authorTokens.revoke(existing.id);
        if (!skipAudit) {
          const who = auditActor(actor, { id: account.id });
          // The details keys deliberately avoid the word "token": the audit
          // details masker redacts any key matching /pass|secret|token|key|
          // connection/i, and an id that is already visible through
          // GET /manage/tokens must stay readable here — it is the only record
          // of which credential this rotation replaced.
          await recordAudit(store, who, "token.rotate", "token", created.id, `Rotated author token for account ${account.id}`, {
            replacedId: existing.id,
            replacementId: created.id,
            kind: policy.accountKind,
            ipBound: allowList.length > 0,
            expiresAt: computedExpiresAt
          });
        }
        return {
          id: created.id,
          tokenId: created.id,
          previousTokenId: existing.id,
          rawToken,
          token: rawToken,
          tokenPrefix,
          accountId: account.id,
          tokenKind: policy.accountKind,
          ipAllowlist: allowList,
          expiresAt: computedExpiresAt
        };
      });
    },

    async authenticateAuthor(rawToken, { ip = null } = {}) {
      if (!rawToken) return null;
      const tokenHash = sha256(rawToken);
      const tokenInfo = await store.authorTokens.getByHash(tokenHash);
      if (!tokenInfo) return null;
      if (tokenInfo.revokedAt) return null;
      // A static token must carry a real, bounded, future expiry. A missing or
      // unparseable date is a broken credential and is refused rather than
      // silently treated as "never expires".
      const expiresAtMs = typeof tokenInfo.expiresAt === "string" ? Date.parse(tokenInfo.expiresAt) : NaN;
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
        return null;
      }
      // Source-address binding: when a token was issued with an allow-list, a
      // request from any other address is refused, and a request that cannot
      // present an address never bypasses the check.
      const allowList = Array.isArray(tokenInfo.ipAllowlist) ? tokenInfo.ipAllowlist : [];
      if (allowList.length > 0) {
        const presented = typeof ip === "string" ? ip.trim() : "";
        if (!presented || !allowList.includes(presented)) {
          return null;
        }
      }
      if (tokenInfo.expiresAt && Date.parse(tokenInfo.expiresAt) < Date.now()) {
        return null;
      }
      // Check if user account is disabled (Requirement 8)
      const account = await store.accounts.get(tokenInfo.accountId);
      if (!account || account.status === "disabled") {
        return null;
      }
      // The token's kind must still match the account: a person token can never
      // be used for an account that has since become a service account, and the
      // reverse is refused too.
      const accountKind = account.kind === "service" ? "service" : "person";
      if (tokenInfo.tokenKind && tokenInfo.tokenKind !== accountKind) {
        return null;
      }
      // The local-account policy is applied at use, not only at issue, so
      // narrowing it to the emergency administrator actually withdraws the
      // credentials that already exist instead of leaving them live until they
      // happen to expire.
      if (localPersonCredentialRefusal(account, accountKind, localAccountPolicy)) {
        return null;
      }
      // Update lastUsedAt (Requirement 9)
      await store.authorTokens.update(tokenHash, { lastUsedAt: new Date().toISOString() });

      return {
        id: tokenInfo.accountId,
        tokenId: tokenInfo.id,
        roles: account.roles || [],
        team: account.team || "default",
        scope: tokenInfo.scope,
        kind: accountKind
      };
    },

    async bootstrapAdmin({ id = "admin", name = "Platform Administrator", actor = null } = {}) {
      const who = auditActor(actor, { id: "system" });
      return withTransaction(store, async () => {
        const existing = await store.accounts.list();
        if (existing && existing.length > 0) {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, "Bootstrap can only be performed when store has no accounts");
        }
        const account = await store.accounts.create({
          id,
          name,
          roles: [ROLES.PLATFORM_ADMIN],
          team: "platform",
          status: "active"
        });
        const token = await this.issueAuthorToken({
          accountId: account.id,
          name: "Bootstrap admin token",
          ttlDays: 365,
          skipAudit: true
        });
        await recordAudit(store, who, "account.bootstrap", "account", account.id, `Bootstrapped platform administrator ${account.id}`);
        return {
          account,
          rawToken: token.rawToken,
          token: token.rawToken,
          tokenPrefix: token.tokenPrefix
        };
      });
    },

    async createConsumer({ id, name, kind = "system", team, responsiblePerson, actor = null }) {
      if (!["system", "agent", "person"].includes(kind)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Invalid consumer kind: ${kind}`);
      }
      const who = auditActor(actor, { id: "system" });
      return withTransaction(store, async () => {
        const created = await store.consumers.create({ id, name, kind, team, responsiblePerson });
        await recordAudit(store, who, "consumer.create", "consumer", created.id, `Created consumer '${created.name}'`, {
          id,
          name,
          kind,
          team
        });
        return created;
      });
    },

    async issueConsumerCredential(consumerId, { name = "Default Key", expiresAt = null, actor = null } = {}) {
      const who = auditActor(actor, { id: "system" });
      return withTransaction(store, async () => {
        const consumer = await store.consumers.get(consumerId);
        if (!consumer) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${consumerId}' not found`);
        }
        // Enforced for every caller, including direct service calls: a machine
        // credential can never be issued without a bounded future expiry.
        const computedExpiresAt = resolveCredentialExpiry(expiresAt, credentialTtl, Date.now());
        const rawSecret = `dapi_${crypto.randomBytes(24).toString("hex")}`;
        const tokenHash = sha256(rawSecret);
        const cred = await store.credentials.create({
          consumerId,
          name,
          tokenHash,
          tokenPrefix: rawSecret.slice(0, 10),
          expiresAt: computedExpiresAt,
          createdAt: new Date().toISOString(),
          lastUsedAt: null,
          revokedAt: null
        });
        await recordAudit(store, who, "credential.issue", "credential", cred.id, `Issued credential for consumer ${consumerId}`);
        return {
          credentialId: cred.id,
          rawSecret, // shown once!
          token: rawSecret,
          consumerId,
          expiresAt: computedExpiresAt
        };
      });
    },

    /**
     * Rotate a consumer credential: a new secret is issued and the previous one
     * is revoked in the SAME transaction, so the old token is invalid the
     * moment the new one exists and a failed rotation leaves the old one live.
     */
    async rotateConsumerCredential(consumerId, { credentialId, name, expiresAt = null, actor = null } = {}) {
      return withTransaction(store, async () => {
        const consumer = await store.consumers.get(consumerId);
        if (!consumer) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${consumerId}' not found`);
        }
        // The credentials namespace exposes listForConsumer (not a by-id read),
        // so the target is resolved inside this consumer's own key list.
        const owned = await store.credentials.listForConsumer(consumerId);
        const existing = (owned || []).find((credential) => credential.id === credentialId);
        if (!existing) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Credential '${credentialId}' not found for consumer '${consumerId}'`);
        }
        if (existing.revokedAt) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Credential '${credentialId}' is already revoked`);
        }
        const computedExpiresAt = resolveCredentialExpiry(expiresAt, credentialTtl, Date.now());
        const rawSecret = `dapi_${crypto.randomBytes(24).toString("hex")}`;
        const created = await store.credentials.create({
          consumerId,
          name: name || existing.name || "Rotated Key",
          tokenHash: sha256(rawSecret),
          tokenPrefix: rawSecret.slice(0, 10),
          expiresAt: computedExpiresAt,
          createdAt: new Date().toISOString(),
          lastUsedAt: null,
          revokedAt: null
        });
        // The old secret is revoked only after the new row exists, and both
        // writes are in this transaction.
        await store.credentials.revoke(existing.id);
        const who = auditActor(actor, { id: "system" });
        await recordAudit(store, who, "credential.rotate", "credential", created.id, `Rotated credential for consumer ${consumerId}`, {
          previousCredentialId: existing.id,
          credentialId: created.id
        });
        return {
          credentialId: created.id,
          previousCredentialId: existing.id,
          rawSecret,
          token: rawSecret,
          consumerId,
          expiresAt: computedExpiresAt
        };
      });
    },

    async issueConsumerToken(consumerId, options) {
      return this.issueConsumerCredential(consumerId, options);
    },

    async revokeConsumerCredential(credentialId) {
      return store.credentials.revoke(credentialId);
    },

    async authenticateConsumer(rawSecret) {
      if (!rawSecret) return null;
      const tokenHash = sha256(rawSecret);
      const cred = await store.credentials.getByHash(tokenHash);
      if (!cred) return null;
      if (cred.revokedAt) return null;
      if (cred.expiresAt && Date.parse(cred.expiresAt) < Date.now()) {
        return null;
      }
      // Update lastUsedAt
      await store.credentials.update(cred.id, { lastUsedAt: new Date().toISOString() });
      const consumer = await store.consumers.get(cred.consumerId);
      if (!consumer) return null;
      // Revoking the consumer withdraws every credential it owns. Checking this
      // only at credential level would leave a consumer whose record says
      // "revoked" (and whose catalog entry says so) still able to execute.
      if (consumer.revokedAt) return null;
      return {
        consumerId: consumer.id,
        consumerName: consumer.name,
        consumerKind: consumer.kind,
        team: consumer.team,
        credentialId: cred.id
      };
    }
  };
}

module.exports = {
  ACCOUNT_KINDS,
  DEFAULT_PERSON_MIGRATION_TTL_DAYS,
  DEFAULT_SERVICE_TTL_DAYS,
  createIdentityService,
  normalizeCredentialTtl,
  normalizeIpAllowlist,
  normalizeServiceTokenPolicy,
  resolveAuthorTokenExpiry,
  resolveCredentialExpiry,
  sha256,
  ROLES,
  VALID_ROLES
};
