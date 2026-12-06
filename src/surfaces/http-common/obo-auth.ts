"use strict";

import type { IncomingMessage } from "node:http";
import type { DelegatedUser } from "../../data-plane/guardrails/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");

export interface ResolveVerifiedDelegatedUserInput {
  req: IncomingMessage;
  auth?: any;
  identity?: any;
  store?: any;
  cookieSessionTransportAllowed?: ((req: IncomingMessage) => boolean) | null;
}

/**
 * Resolve and verify the end-user identity on HTTP consumer and MCP entrances.
 * Never trusts caller-supplied user attributes; only verifies server-issued
 * enterprise session tokens/cookies or author tokens, checks live account status,
 * and loads server-owned department/region/field scope.
 */
async function resolveVerifiedDelegatedUser({
  req,
  auth = null,
  identity = null,
  store = null,
  cookieSessionTransportAllowed = null
}: ResolveVerifiedDelegatedUserInput): Promise<DelegatedUser | null> {
  if (!req || !req.headers) return null;

  const rawHeader = req.headers["x-delegated-user-token"];
  const headerToken = Array.isArray(rawHeader)
    ? typeof rawHeader[0] === "string"
      ? rawHeader[0].trim()
      : ""
    : typeof rawHeader === "string"
      ? rawHeader.trim()
      : "";

  let resolved: Record<string, any> | null = null;
  if (headerToken) {
    if (auth && auth.enabled === true && typeof auth.resolveSession === "function") {
      resolved = await auth.resolveSession(headerToken).catch(() => null);
    }
    if (!resolved && identity && typeof identity.authenticateAuthor === "function") {
      resolved = await identity.authenticateAuthor(headerToken).catch(() => null);
    }
    if (!resolved) {
      throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Invalid, expired, or revoked delegated user token", {
        retry: false
      });
    }
  } else if (
    auth &&
    auth.enabled === true &&
    typeof auth.readCookie === "function" &&
    typeof cookieSessionTransportAllowed === "function" &&
    cookieSessionTransportAllowed(req)
  ) {
    const cookieHeader = typeof req.headers.cookie === "string" ? req.headers.cookie : "";
    const cookieToken = cookieHeader ? auth.readCookie(cookieHeader) : null;
    if (cookieToken) {
      resolved = await auth.resolveSession(cookieToken).catch(() => null);
      if (!resolved) {
        throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Invalid or expired delegated user session", {
          retry: false
        });
      }
    }
  }

  if (!resolved) return null;

  const accountId = resolved.accountId || resolved.id;
  if (!accountId) {
    throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Delegated user token resolved to an empty identity", {
      retry: false
    });
  }

  const account =
    store && store.accounts && typeof store.accounts.get === "function"
      ? await store.accounts.get(String(accountId)).catch(() => null)
      : null;
  if (account && account.status !== "active") {
    throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Delegated user account is disabled", {
      retry: false
    });
  }

  const scope =
    identity && typeof identity.getAccountScope === "function"
      ? await identity.getAccountScope(String(accountId)).catch(() => null)
      : null;

  const team = (account && account.team) || resolved.team || null;
  const department = (scope && scope.department) || team || null;
  const region = (scope && scope.region) || null;
  const roles = Array.isArray(account?.roles)
    ? account.roles
    : Array.isArray(resolved.roles)
      ? resolved.roles
      : [];
  const allowedFields = Array.isArray(scope?.allowedFields) ? scope.allowedFields : null;

  return {
    id: String(accountId),
    team,
    department,
    region,
    roles,
    allowedFields,
    verified: true
  };
}

module.exports = { resolveVerifiedDelegatedUser };
