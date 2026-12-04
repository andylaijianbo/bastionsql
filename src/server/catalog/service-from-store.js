"use strict";

// Store-backed, consumer-scoped catalog repository (R207-08).
//
// The OpenAPI/catalog foundation reads through a narrow read-only interface so
// it can never scan the whole store. This adapter implements exactly that
// interface over the real Store for one consumer and one environment: the
// environment is part of the closure, so a document can never mix releases or
// bindings from another environment.

const { createCatalogService } = require("./index");

function bindingView(binding) {
  return {
    id: binding.id,
    consumerId: binding.consumerId,
    apiId: binding.apiId,
    environment: binding.environment,
    revokedAt: binding.revokedAt || null,
    expiresAt: binding.expiresAt || null,
    status: binding.revokedAt ? "revoked" : "active",
    allowedFields: Array.isArray(binding.allowedFields) ? binding.allowedFields.slice() : []
  };
}

function createStoreCatalogRepository({ store, consumerId, environment }) {
  const boundConsumerId = consumerId;
  return {
    async getConsumer(id) {
      const consumer = await store.consumers.get(id);
      if (!consumer) return null;
      return {
        id: consumer.id,
        status: consumer.revokedAt ? "revoked" : "active",
        revokedAt: consumer.revokedAt || null,
        kind: consumer.kind || null
      };
    },
    async getApi(id) {
      const api = await store.apis.get(id);
      if (!api) return null;
      return { id: api.id, ownerTeam: api.ownerTeam || api.team || null };
    },
    async getCredential(id) {
      const rows = (await store.credentials.listForConsumer(boundConsumerId)) || [];
      const credential = rows.find((candidate) => candidate.id === id);
      if (!credential) return null;
      return {
        id: credential.id,
        consumerId: credential.consumerId,
        status: credential.revokedAt ? "revoked" : "active",
        revokedAt: credential.revokedAt || null,
        expiresAt: credential.expiresAt || null
      };
    },
    async listBindings({ consumerId: id, environment: requestedEnvironment }) {
      const rows = (await store.bindings.list({ consumerId: id, environment: requestedEnvironment })) || [];
      return rows.map(bindingView);
    },
    async resolveBinding({ consumerId: id, apiId, environment: requestedEnvironment }) {
      const rows = (await store.bindings.list({ consumerId: id, apiId, environment: requestedEnvironment })) || [];
      const match = rows.find((binding) => binding.apiId === apiId && !binding.revokedAt);
      return match ? bindingView(match) : null;
    },
    async getActiveRelease(apiId) {
      const release = await store.releases.getActive(apiId, environment);
      if (!release) return null;
      return {
        apiId: release.apiId,
        releaseNo: release.releaseNo,
        environment: release.environment,
        definitionHash: release.definitionHash,
        definition: release.definition
      };
    }
  };
}

/**
 * Build the catalog service for one consumer/environment pair. Cheap enough to
 * create per request; the caller may cache it.
 */
function createConsumerCatalogService({ store, consumerId, environment, info, servers, limits }) {
  const repository = createStoreCatalogRepository({ store, consumerId, environment });
  return createCatalogService(repository, {
    info,
    servers,
    ...(limits ? { enforcedLimits: limits } : {})
  });
}

module.exports = { createConsumerCatalogService, createStoreCatalogRepository };
