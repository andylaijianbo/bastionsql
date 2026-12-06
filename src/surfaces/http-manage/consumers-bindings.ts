"use strict";

import type { ManageRequestContext, MiddlewareHelpers } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { recordAudit, withTransaction, normalizeBindingExpiry } = require("../../server/support");
const { sendJson, readBody } = require("../http-common/transport.ts");

type ConsumersBindingsDeps = {
  store: any;
  identity: any;
  eventBus?: any;
  requireAuthorization: MiddlewareHelpers["requireAuthorization"];
  broadcastToolsChanged: (consumerId?: string | null) => void;
};

function createConsumersBindingsManageHandler({
  store,
  identity,
  eventBus = null,
  requireAuthorization,
  broadcastToolsChanged
}: ConsumersBindingsDeps) {
  function emitDomainEvent(event: Record<string, unknown>) {
    if (eventBus && typeof eventBus.publish === "function") {
      Promise.resolve(eventBus.publish({ ...event, timestamp: new Date().toISOString() })).catch(() => {});
    }
  }
  return async function handleConsumersBindingsManage(ctx: ManageRequestContext): Promise<boolean> {
    const { req, res, query, parts, resource, resourceId, subAction, actor } = ctx;

    // GET/POST /manage/consumers (A4: field whitelist)
    if (resource === "consumers" && !resourceId) {
      requireAuthorization(actor, "consumers.manage");
      if (req.method === "GET") {
        const list = await store.consumers.list();
        sendJson(res, 200, list);
        return true;
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        const { id, name, kind, team, responsiblePerson } = body;
        const created = await identity.createConsumer({ id, name, kind, team, responsiblePerson, actor });
        sendJson(res, 200, created);
        return true;
      }
    }

    // POST /manage/consumers/:id/credentials (A4)
    if (resource === "consumers" && resourceId && subAction === "credentials" && !parts[4] && req.method === "POST") {
      requireAuthorization(actor, "credentials.manage");
      const body = await readBody(req);
      const { name, expiresAt } = body;
      const cred = await identity.issueConsumerCredential(resourceId, { name, expiresAt, actor });
      sendJson(res, 200, cred);
      return true;
    }

    // POST /manage/consumers/:id/credentials/:credentialId/rotate (G4 §3):
    // the new secret is returned once and the previous one is revoked in the
    // same transaction.
    if (
      resource === "consumers" &&
      resourceId &&
      subAction === "credentials" &&
      parts[3] === "credentials" &&
      parts[4] &&
      parts[5] === "rotate" &&
      req.method === "POST"
    ) {
      requireAuthorization(actor, "credentials.manage");
      const body = await readBody(req);
      const rotated = await identity.rotateConsumerCredential(resourceId, {
        credentialId: parts[4],
        name: body.name,
        expiresAt: body.expiresAt,
        actor
      });
      sendJson(res, 200, rotated);
      return true;
    }

    // POST /manage/consumers/:id/revoke (R7: Existence check & Audit)
    if (resource === "consumers" && resourceId && subAction === "revoke" && req.method === "POST") {
      requireAuthorization(actor, "consumers.manage");
      await withTransaction(store, async () => {
        const existing = await store.consumers.get(resourceId);
        if (!existing) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${resourceId}' not found`);
        await store.consumers.update(resourceId, { revokedAt: new Date().toISOString() });
        await recordAudit(store, actor, "consumer.revoke", "consumer", resourceId, `Revoked consumer ${resourceId}`);
      });
      sendJson(res, 200, { revoked: true, consumerId: resourceId });
      return true;
    }

    // POST /manage/credentials/:id/revoke (R7)
    if (resource === "credentials" && resourceId && subAction === "revoke" && req.method === "POST") {
      requireAuthorization(actor, "credentials.manage");
      await withTransaction(store, async () => {
        const success = await store.credentials.revoke(resourceId);
        if (!success) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Credential '${resourceId}' not found`);
        await recordAudit(store, actor, "credential.revoke", "credential", resourceId, `Revoked credential ${resourceId}`);
      });
      sendJson(res, 200, { revoked: true, credentialId: resourceId });
      return true;
    }

    // GET/POST /manage/bindings (A4: field whitelist)
    if (resource === "bindings" && !resourceId) {
      requireAuthorization(actor, "bindings.manage");
      if (req.method === "GET") {
        const filter: Record<string, string> = {};
        if (query.consumerId) filter.consumerId = query.consumerId;
        if (query.apiId) filter.apiId = query.apiId;
        if (query.environment) filter.environment = query.environment;
        const list = await store.bindings.list(filter);
        sendJson(res, 200, list);
        return true;
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        const { consumerId, apiId, environment = "prod", allowedFields = [], rateLimitPerMin, expiresAt } = body;
        const created = await withTransaction(store, async () => {
          const consumer = await store.consumers.get(consumerId);
          if (!consumer) {
            throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${consumerId}' not found`);
          }
          const api = await store.apis.get(apiId);
          if (!api) {
            throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${apiId}' not found`);
          }
          const activeRelease = await store.releases.getActive(apiId);
          if (activeRelease && activeRelease.definition && Array.isArray(activeRelease.definition.fields)) {
            const allowedSet = new Set(
              activeRelease.definition.fields
                .filter((f: any) => f.permission !== "Denied")
                .map((f: any) => f.name)
            );
            for (const f of allowedFields) {
              if (!allowedSet.has(f)) {
                throw new KernelError(
                  CODES.SQLAPI_FIELD_DENIED,
                  `Field '${f}' is not allowed in active release of API '${apiId}'`
                );
              }
            }
          }

          const binding = await store.bindings.create({
            consumerId,
            apiId,
            environment,
            allowedFields,
            rateLimitPerMin: rateLimitPerMin || body.rateLimitRps || 100,
            expiresAt: normalizeBindingExpiry(expiresAt),
            approvedBy: actor.id
          });
          await recordAudit(
            store,
            actor,
            "binding.create",
            "binding",
            binding.id,
            `Created binding for ${consumerId} -> ${apiId}`,
            { consumerId, apiId, environment }
          );
          return binding;
        });
        // A new binding changes this consumer's tools/list.
        broadcastToolsChanged(created.consumerId);
        emitDomainEvent({
          type: "binding.changed",
          consumerId: created.consumerId,
          apiId: created.apiId,
          bindingId: created.id,
          environment: created.environment,
          action: "created"
        });
        sendJson(res, 200, created);
        return true;
      }
    }

    // POST /manage/bindings/:id/revoke (R7)
    if (resource === "bindings" && resourceId && subAction === "revoke" && req.method === "POST") {
      requireAuthorization(actor, "bindings.manage");
      await withTransaction(store, async () => {
        const existing = await store.bindings.get(resourceId);
        if (!existing) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Binding '${resourceId}' not found`);
        await store.bindings.update(resourceId, { revokedAt: new Date().toISOString() });
        await recordAudit(store, actor, "binding.revoke", "binding", resourceId, `Revoked binding ${resourceId}`);
      });
      const revokedBinding = await store.bindings.get(resourceId);
      if (revokedBinding) {
        broadcastToolsChanged(revokedBinding.consumerId);
        emitDomainEvent({
          type: "binding.changed",
          consumerId: revokedBinding.consumerId,
          apiId: revokedBinding.apiId,
          bindingId: revokedBinding.id,
          environment: revokedBinding.environment,
          action: "revoked"
        });
      }
      sendJson(res, 200, { revoked: true, bindingId: resourceId });
      return true;
    }

    return false;
  };
}

module.exports = { createConsumersBindingsManageHandler };
