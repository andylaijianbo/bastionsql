"use strict";

import type { IncomingMessage } from "node:http";
import type { RequestContext } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { readBody, extractBearer } = require("../http-common/transport.ts");

type AuthHandlerDeps = {
  auth: any;
  identity: any;
  trustedClientIp: (req: IncomingMessage) => string;
  cookieSessionTransportAllowed: (req: IncomingMessage) => boolean;
  registerAuthFailure: (req: IncomingMessage, phase: string) => Promise<void>;
  SESSION_COOKIE_TRANSPORT_MESSAGE: string;
};

function createAuthHandler({
  auth,
  identity,
  trustedClientIp,
  cookieSessionTransportAllowed,
  registerAuthFailure,
  SESSION_COOKIE_TRANSPORT_MESSAGE
}: AuthHandlerDeps) {
  return async function handleAuthRequest(ctx: RequestContext): Promise<boolean> {
    const { req, res, pathname, query, sendResponse } = ctx;

    if (pathname !== "/auth" && !pathname.startsWith("/auth/")) {
      return false;
    }

    // 0c. Identity and session channel (review-05 §2, ADR-0028). Public
    // endpoints are exactly the ones a browser or CLI must reach before it
    // has any credential; everything that approves or claims is authenticated.
    if (!auth || auth.enabled !== true) {
      sendResponse(404, { code: CODES.SQLAPI_NOT_FOUND, message: "Identity is not enabled on this instance" });
      return true;
    }

    const authParts = pathname.split("/").filter(Boolean); // ["auth", ...]
    const hostHeader = String(req.headers.host || "").replace(/:\d+$/, "");

    // GET /auth/providers (public): which providers exist, never a secret.
    if (authParts[1] === "providers" && req.method === "GET") {
      sendResponse(200, {
        providers: auth.describeProviders(),
        // ADR-0024: the login page may only claim what the server actually
        // enforces, so the local-account switches are published here. The
        // emergency administrator account ids are not: this endpoint is
        // public and they are not needed to render the page.
        localAccounts: identity && typeof identity.localAccountPolicy === "function" ? identity.localAccountPolicy() : null,
        session: { cookieName: auth.cookiePolicy.name, secure: auth.cookiePolicy.secure }
      });
      return true;
    }

    // GET /auth/login/:providerId/start: return the provider's own
    // authorization URL plus the one-time state bound to this browser.
    if (authParts[1] === "login" && authParts[2] && authParts[3] === "start" && req.method === "GET") {
      const providerId = decodeURIComponent(authParts[2]);
      const begin = await auth.oauthBegin({ providerId, clientBinding: trustedClientIp(req) });
      sendResponse(200, { authorizeUrl: begin.authorizeUrl, state: begin.state, expiresAt: begin.expiresAt });
      return true;
    }

    // GET /auth/login/:providerId/callback: consume the one-time state,
    // exchange the code and establish the session.
    if (authParts[1] === "login" && authParts[2] && authParts[3] === "callback" && req.method === "GET") {
      const providerId = decodeURIComponent(authParts[2]);
      const code = query.code;
      const state = query.state;
      let issued: any;
      try {
        issued = await auth.oauthComplete({ providerId, state, code, clientBinding: trustedClientIp(req) });
      } catch (callbackError: unknown) {
        await registerAuthFailure(req, "identity.callback");
        throw callbackError;
      }
      const maxAge = Math.max(1, Math.floor((Date.parse(issued.absoluteExpiresAt) - Date.now()) / 1000));
      res.setHeader("Set-Cookie", [
        auth.sessionCookie(issued.token, hostHeader, maxAge),
        auth.csrfCookie(issued.csrfToken, hostHeader, maxAge)
      ]);
      // A browser expects to land back in the workbench; an API-style
      // caller (Accept: application/json) gets the same data as /auth/login.
      const wantsJson = String(req.headers.accept || "").includes("application/json");
      if (wantsJson) {
        sendResponse(200, {
          id: issued.accountId,
          sessionId: issued.sessionId,
          csrfToken: issued.csrfToken,
          roles: issued.roles,
          team: issued.team,
          absoluteExpiresAt: issued.absoluteExpiresAt
        });
        return true;
      }
      res.writeHead(302, { Location: "/" });
      res.end();
      return true;
    }

    // POST /auth/login/:providerId
    if (authParts[1] === "login" && authParts[2] && req.method === "POST") {
      const providerId = decodeURIComponent(authParts[2]);
      const provider = auth.provider(providerId);
      if (!provider) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Unknown identity provider '${providerId}'`);
      const body = await readBody(req);
      let issued: any;
      try {
        if (body.code !== undefined || provider.type === "feishu" || provider.type === "wecom") {
          issued = await auth.loginCode({
            providerId,
            code: body.code,
            state: body.state,
            clientBinding: body.clientBinding || trustedClientIp(req)
          });
        } else {
          issued = await auth.loginPassword({ providerId, username: body.username, password: body.password });
        }
      } catch (loginError: unknown) {
        // R207-16: every enterprise login entry shares the same failed
        // attempt limiter as /manage. A burst spread over instances still
        // converges on one shared counter, and the failure is audited with
        // no credential material.
        await registerAuthFailure(req, "identity.login");
        throw loginError;
      }
      const maxAgeSeconds = Math.max(1, Math.floor((Date.parse(issued.absoluteExpiresAt) - Date.now()) / 1000));
      res.setHeader("Set-Cookie", [
        auth.sessionCookie(issued.token, hostHeader, maxAgeSeconds),
        auth.csrfCookie(issued.csrfToken, hostHeader, maxAgeSeconds)
      ]);
      sendResponse(200, {
        id: issued.accountId,
        sessionId: issued.sessionId,
        csrfToken: issued.csrfToken,
        roles: issued.roles,
        team: issued.team,
        absoluteExpiresAt: issued.absoluteExpiresAt
      });
      return true;
    }

    // POST /auth/device/start (public): the CLI begins a device confirmation.
    if (authParts[1] === "device" && authParts[2] === "start" && req.method === "POST") {
      const body = await readBody(req);
      const started = await auth.deviceStart({ clientBinding: body.clientBinding || trustedClientIp(req) });
      sendResponse(200, {
        requestSecret: started.requestSecret,
        userCode: started.userCode,
        expiresAt: started.expiresAt,
        intervalMs: started.intervalMs,
        maxPolls: started.maxPolls
      });
      return true;
    }

    // POST /auth/device/approve: an authenticated human confirms the code.
    if (authParts[1] === "device" && authParts[2] === "approve" && req.method === "POST") {
      const body = await readBody(req);
      const cookieToken = auth.readCookie(req.headers.cookie);
      const sessionToken = cookieToken && cookieSessionTransportAllowed(req) ? cookieToken : null;
      if (cookieToken && !sessionToken && !extractBearer(req)) {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, SESSION_COOKIE_TRANSPORT_MESSAGE);
      }
      const sessionActor = sessionToken ? await auth.resolveSession(sessionToken) : null;
      // R207-17: a cookie-authenticated write is ambient authority, so it
      // must present the same CSRF token as every other cookie write before
      // it can approve a device code.
      if (sessionActor) {
        const csrfHeader = req.headers["x-csrf-token"];
        const csrfOk =
          typeof csrfHeader === "string" &&
          (await auth.sessionManager.verifyCsrf({ sessionId: sessionActor.sessionId, token: csrfHeader }));
        if (!csrfOk) {
          throw new KernelError(CODES.SQLAPI_FORBIDDEN, "A session-authenticated write requires a valid CSRF token");
        }
      }
      let approverToken = sessionActor ? sessionToken : null;
      if (!approverToken) {
        // An author token is a person credential for automation; bridge it to
        // a real short session so the approval is bound to a live session.
        const authorActor = await identity.authenticateAuthor(extractBearer(req), { ip: trustedClientIp(req) });
        if (!authorActor) {
          throw new KernelError(
            CODES.SQLAPI_UNAUTHENTICATED,
            "Approving a device code requires a signed-in session or a valid author token"
          );
        }
        if (authorActor.kind === "service") {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            "A service-account token cannot approve a device login; a person must approve it in the workbench"
          );
        }
        const bridged = await auth.sessionManager.issue({ accountId: authorActor.id });
        approverToken = bridged.token;
      }
      const approved = await auth.deviceApprove({ userCode: body.userCode, sessionToken: approverToken });
      sendResponse(200, { approved: true, accountId: approved.accountId, approvedAt: approved.approvedAt });
      return true;
    }

    // POST /auth/device/token: the CLI polls/claims its approved session.
    if (authParts[1] === "device" && authParts[2] === "token" && req.method === "POST") {
      const body = await readBody(req);
      const claimed = await auth.deviceClaim({
        requestSecret: body.requestSecret,
        clientBinding: body.clientBinding || trustedClientIp(req)
      });
      if (claimed.status === "pending") {
        sendResponse(200, { status: "pending" });
        return true;
      }
      const claimMaxAge = Math.max(1, Math.floor((Date.parse(claimed.absoluteExpiresAt) - Date.now()) / 1000));
      res.setHeader("Set-Cookie", [
        auth.sessionCookie(claimed.token, hostHeader, claimMaxAge),
        auth.csrfCookie(claimed.csrfToken, hostHeader, claimMaxAge)
      ]);
      sendResponse(200, {
        status: "approved",
        sessionId: claimed.sessionId,
        token: claimed.token,
        csrfToken: claimed.csrfToken,
        accountId: claimed.accountId,
        roles: claimed.roles,
        team: claimed.team,
        absoluteExpiresAt: claimed.absoluteExpiresAt
      });
      return true;
    }

    // POST /auth/logout: revoke the presented session and clear the cookie.
    if (authParts[1] === "logout" && req.method === "POST") {
      const cookieToken = auth.readCookie(req.headers.cookie);
      // A plaintext cookie is not an authentication input. Logout still
      // clears the browser's cookie below, but the session is only revoked
      // when it arrived over a transport the cookie policy accepts.
      const usableCookieToken = cookieToken && cookieSessionTransportAllowed(req) ? cookieToken : null;
      // R207-17: logging out through the ambient cookie is a cookie write,
      // so it carries the same CSRF protection as every other one.
      if (usableCookieToken) {
        const sessionActor = await auth.resolveSession(usableCookieToken);
        if (sessionActor) {
          const csrfHeader = req.headers["x-csrf-token"];
          const csrfOk =
            typeof csrfHeader === "string" &&
            (await auth.sessionManager.verifyCsrf({ sessionId: sessionActor.sessionId, token: csrfHeader }));
          if (!csrfOk) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, "A session-authenticated write requires a valid CSRF token");
          }
        }
      }
      const token = usableCookieToken || extractBearer(req);
      if (token) await auth.logout(token);
      res.setHeader("Set-Cookie", [auth.clearedCookie(hostHeader), auth.clearedCsrfCookie()]);
      sendResponse(200, { loggedOut: true });
      return true;
    }

    sendResponse(404, { message: `Auth route not found: ${req.method} ${pathname}` });
    return true;
  };
}

module.exports = { createAuthHandler };
