"use strict";

import type { ManageRequestContext, MiddlewareHelpers } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { hasRole } = require("../../server/support");
const { sendJson, readBody } = require("../http-common/transport.ts");

type IdentityTokensDeps = {
  store: any;
  identity: any;
  auth: any;
  requireAuthorization: MiddlewareHelpers["requireAuthorization"];
};

function createIdentityTokensManageHandler({ store, identity, auth, requireAuthorization }: IdentityTokensDeps) {
  return async function handleIdentityTokensManage(ctx: ManageRequestContext): Promise<boolean> {
    const { req, res, query, sendResponse, resource, resourceId, subAction, actor, sessionToken } = ctx;

    // GET /manage/whoami (N11)
    if (resource === "whoami" && req.method === "GET") {
      sendResponse(200, {
        id: actor.id,
        roles: actor.roles || [],
        team: actor.team || "default"
      });
      return true;
    }

    // Session lifecycle for the workbench (review-05 §2).
    if (resource === "auth" && auth && auth.enabled === true) {
      if (resourceId === "session" && req.method === "GET") {
        const descriptor = auth.describeProviders();
        sendResponse(200, {
          id: actor.id,
          sessionId: actor.sessionId || null,
          roles: actor.roles || [],
          team: actor.team || "default",
          idleExpiresAt: actor.idleExpiresAt || null,
          absoluteExpiresAt: actor.absoluteExpiresAt || null,
          providers: descriptor
        });
        return true;
      }
      if (resourceId === "renew" && req.method === "POST" && sessionToken) {
        const renewed = await auth.renew(sessionToken);
        const perHost = String(req.headers.host || "").replace(/:\d+$/, "");
        const renewMaxAge = Math.max(1, Math.floor((Date.parse(renewed.absoluteExpiresAt) - Date.now()) / 1000));
        const renewHeaders = [auth.sessionCookie(sessionToken, perHost, renewMaxAge)];
        // The CSRF token value is unchanged; re-issue only when the caller
        // presented it, so a renew keeps the double-submit pair aligned.
        const presentedCsrf = req.headers["x-csrf-token"];
        if (typeof presentedCsrf === "string") renewHeaders.push(auth.csrfCookie(presentedCsrf, perHost, renewMaxAge));
        res.setHeader("Set-Cookie", renewHeaders);
        sendResponse(200, {
          renewed: true,
          idleExpiresAt: renewed.idleExpiresAt,
          absoluteExpiresAt: renewed.absoluteExpiresAt
        });
        return true;
      }
      if (resourceId === "logout" && req.method === "POST") {
        if (sessionToken) await auth.logout(sessionToken);
        res.setHeader("Set-Cookie", [
          auth.clearedCookie(String(req.headers.host || "").replace(/:\d+$/, "")),
          auth.clearedCsrfCookie()
        ]);
        sendResponse(200, { loggedOut: true });
        return true;
      }
    }

    // S3: Accounts Management (/manage/accounts)
    if (resource === "accounts") {
      requireAuthorization(actor, "accounts.manage");
      if (!resourceId && !subAction && req.method === "GET") {
        const list = await identity.listAccounts();
        sendJson(res, 200, list);
        return true;
      }
      if (!resourceId && !subAction && req.method === "POST") {
        const body = await readBody(req);
        const { id, name, roles, team, status, department, region, allowedFields } = body;
        const created = await identity.createAccount({
          id,
          name,
          roles,
          team,
          status,
          department,
          region,
          allowedFields,
          actor
        });
        sendJson(res, 200, created);
        return true;
      }
      if (resourceId && !subAction && req.method === "PATCH") {
        const patch = await readBody(req);
        const updated = await identity.updateAccount(resourceId, patch, actor);
        sendJson(res, 200, updated);
        return true;
      }
      if (resourceId && subAction === "scope" && req.method === "GET") {
        const scope = await identity.getAccountScope(resourceId);
        sendJson(res, 200, scope);
        return true;
      }
      if (resourceId && subAction === "scope" && req.method === "PUT") {
        const body = await readBody(req);
        const updatedScope = await identity.setAccountScope(resourceId, body, actor);
        sendJson(res, 200, updatedScope);
        return true;
      }
    }

    // S4: Author Tokens Management (/manage/tokens)
    if (resource === "tokens") {
      if (!resourceId && req.method === "GET") {
        requireAuthorization(actor, "tokens.read");
        const filter = hasRole(actor, ROLES.PLATFORM_ADMIN) ? query : { accountId: actor.id };
        const list = await identity.listAuthorTokens(filter);
        sendJson(res, 200, list);
        return true;
      }
      if (!resourceId && req.method === "POST") {
        requireAuthorization(actor, "tokens.manage");
        const body = await readBody(req);
        const targetAccountId = hasRole(actor, ROLES.PLATFORM_ADMIN) ? body.accountId || actor.id : actor.id;
        const tokenRes = await identity.issueAuthorToken({
          accountId: targetAccountId,
          name: body.name,
          ttlDays: body.ttlDays,
          expiresAt: body.expiresAt,
          // Source-address binding (G3): the server has always supported it,
          // but the HTTP surface never passed it through, so an operator
          // could not bind a static token to a network.
          ipAllowlist: body.ipAllowlist,
          actor
        });
        sendJson(res, 200, tokenRes);
        return true;
      }
      // POST /manage/tokens/:tokenId/rotate (G3 §3): the replacement secret
      // is returned once and the previous token is revoked in the same
      // transaction, so there is never a window with two live secrets and a
      // failed rotation never leaves the caller without a working token.
      if (resourceId && subAction === "rotate" && req.method === "POST") {
        requireAuthorization(actor, "tokens.manage");
        const body = await readBody(req);
        const tok = await store.authorTokens.getById(resourceId);
        if (!tok) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
        if (!hasRole(actor, ROLES.PLATFORM_ADMIN) && tok.accountId !== actor.id) {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            `Actor '${actor.id}' is not authorized to rotate token '${resourceId}'`
          );
        }
        const rotated = await identity.rotateAuthorToken(resourceId, {
          name: body.name,
          ttlDays: body.ttlDays,
          expiresAt: body.expiresAt,
          ipAllowlist: body.ipAllowlist,
          actor
        });
        sendJson(res, 200, rotated);
        return true;
      }
      if (resourceId && subAction === "revoke" && req.method === "POST") {
        requireAuthorization(actor, "tokens.manage");
        const tok = await store.authorTokens.getById(resourceId);
        if (!tok) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
        if (!hasRole(actor, ROLES.PLATFORM_ADMIN) && tok.accountId !== actor.id) {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            `Actor '${actor.id}' is not authorized to revoke token '${resourceId}'`
          );
        }
        const success = await identity.revokeAuthorToken(resourceId, { actor });
        if (!success) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
        sendJson(res, 200, { revoked: true, id: resourceId });
        return true;
      }
    }

    return false;
  };
}

module.exports = { createIdentityTokensManageHandler };
