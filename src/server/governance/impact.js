"use strict";

const { computeDefinitionHash } = require("../../kernel/hash");
const { deepFreeze, assertEnvironment } = require("./common");

const LIMIT_KEYS = Object.freeze(["timeoutMs", "maxRows"]);

function definitionOf(release) {
  if (!release) return null;
  return release.definition || release;
}

// Copy only known, well-formed limit values. The caller's limits object is
// never returned, so freezing the result cannot freeze the caller's input and
// no extra key (for example a stray secret) can leak into the output.
function sanitizeLimits(limits) {
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) return null;
  const clean = {};
  let hasValue = false;
  for (const key of LIMIT_KEYS) {
    const value = limits[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      clean[key] = value;
      hasValue = true;
    }
  }
  return hasValue ? clean : null;
}

function describeFields(activeFields, candidateFields) {
  const activeMap = new Map((Array.isArray(activeFields) ? activeFields : []).map((f) => [f.name, f]));
  const candidateMap = new Map((Array.isArray(candidateFields) ? candidateFields : []).map((f) => [f.name, f]));
  const activeList = Array.isArray(activeFields) ? activeFields : [];
  const candidateList = Array.isArray(candidateFields) ? candidateFields : [];

  const added = candidateList.filter((f) => !activeMap.has(f.name)).map((f) => f.name);
  const removed = activeList.filter((f) => !candidateMap.has(f.name)).map((f) => f.name);

  const typeChanged = [];
  const permissionChanged = [];
  const newlyExposed = [];
  const newSensitive = [];
  const sensitiveRemoved = [];

  for (const field of candidateList) {
    const before = activeMap.get(field.name);
    const candidateExposes = field.permission !== "Denied";
    if (before) {
      if (before.type !== field.type) {
        typeChanged.push({ name: field.name, from: before.type ?? null, to: field.type ?? null });
      }
      if (before.permission !== field.permission) {
        permissionChanged.push({ name: field.name, from: before.permission ?? null, to: field.permission ?? null });
      }
      if (before.permission === "Denied" && candidateExposes) newlyExposed.push(field.name);
      const beforeSensitive = before.sensitive === true && before.permission !== "Denied";
      const candidateSensitive = field.sensitive === true && candidateExposes;
      if (!beforeSensitive && candidateSensitive) newSensitive.push(field.name);
      if (beforeSensitive && !candidateSensitive) sensitiveRemoved.push(field.name);
    } else if (field.sensitive === true && candidateExposes) {
      newSensitive.push(field.name);
    }
  }

  for (const field of activeList) {
    if (candidateMap.has(field.name)) continue;
    if (field.sensitive === true && field.permission !== "Denied") sensitiveRemoved.push(field.name);
  }

  return { added, removed, typeChanged, permissionChanged, newlyExposed, newSensitive, sensitiveRemoved };
}

function describeParams(activeParams, candidateParams) {
  const activeList = Array.isArray(activeParams) ? activeParams : [];
  const candidateList = Array.isArray(candidateParams) ? candidateParams : [];
  const activeMap = new Map(activeList.map((p) => [p.name, p]));
  const candidateMap = new Map(candidateList.map((p) => [p.name, p]));

  const added = candidateList.filter((p) => !activeMap.has(p.name)).map((p) => p.name);
  const removed = activeList.filter((p) => !candidateMap.has(p.name)).map((p) => p.name);
  const typeChanged = [];
  const requiredChanged = [];

  for (const param of candidateList) {
    const before = activeMap.get(param.name);
    if (!before) continue;
    if (before.type !== param.type) {
      typeChanged.push({ name: param.name, from: before.type ?? null, to: param.type ?? null });
    }
    if (Boolean(before.required) !== Boolean(param.required)) {
      requiredChanged.push({ name: param.name, from: Boolean(before.required), to: Boolean(param.required) });
    }
  }

  return { added, removed, typeChanged, requiredChanged };
}

function describeTables(activeAnalysis, candidateAnalysis, activePresent) {
  if (!activePresent) return { added: [], removed: [] };
  const activeTables = Array.isArray(activeAnalysis && activeAnalysis.tables) ? activeAnalysis.tables : [];
  const candidateTables = Array.isArray(candidateAnalysis && candidateAnalysis.tables) ? candidateAnalysis.tables : [];
  const activeSet = new Set(activeTables);
  const candidateSet = new Set(candidateTables);
  return {
    added: candidateTables.filter((table) => !activeSet.has(table)),
    removed: activeTables.filter((table) => !candidateSet.has(table))
  };
}

function bindingFieldNames(binding) {
  if (Array.isArray(binding.allowedFields) && binding.allowedFields.length > 0) {
    return new Set(binding.allowedFields);
  }
  return null;
}

function impactReasonsForBinding(binding, change) {
  const reasons = [];
  if (change.route.methodChanged || change.route.pathChanged) reasons.push("route");
  if (change.datasource.changed) reasons.push("datasource");

  const fields = bindingFieldNames(binding);
  const intersects = (names) => names.some((name) => (fields ? fields.has(name) : true));
  const removedFields = change.fields.removed;
  const changedFields = [
    ...change.fields.typeChanged.map((entry) => entry.name),
    ...change.fields.permissionChanged.filter((entry) => entry.to === "Denied").map((entry) => entry.name)
  ];
  if (removedFields.length > 0 && intersects(removedFields)) reasons.push("field-removed");
  if (changedFields.length > 0 && intersects(changedFields)) reasons.push("field-changed");

  const params = change.params;
  if (params.added.length > 0 || params.removed.length > 0 || params.typeChanged.length > 0 || params.requiredChanged.length > 0) {
    reasons.push("params");
  }

  return reasons;
}

function summarizeBindings(bindings, change, environment) {
  const list = Array.isArray(bindings) ? bindings : [];
  const byEnvironment = { dev: 0, test: 0, prod: 0 };
  let revoked = 0;
  const impacted = [];

  for (const binding of list) {
    if (binding.environment && byEnvironment[binding.environment] !== undefined) {
      byEnvironment[binding.environment] += 1;
    }
    if (binding.revokedAt) {
      revoked += 1;
      continue;
    }
    // A binding without an environment is not treated as matching every
    // environment; the future migration assigns the historical default.
    if (binding.environment !== environment) continue;

    const reasons = impactReasonsForBinding(binding, change);
    if (reasons.length === 0) continue;
    impacted.push({
      id: binding.id || null,
      consumerId: binding.consumerId || null,
      environment: binding.environment === undefined ? null : binding.environment,
      allowedFields: Array.isArray(binding.allowedFields) ? [...binding.allowedFields] : null,
      rateLimitPerMin: binding.rateLimitPerMin === undefined ? null : binding.rateLimitPerMin,
      expiresAt: binding.expiresAt === undefined ? null : binding.expiresAt,
      revoked: false,
      reasons
    });
  }

  return { total: list.length, revoked, byEnvironment, impacted };
}

function summarizeConsumers(consumerRecords, impactedBindings) {
  const byId = new Map(
    (Array.isArray(consumerRecords) ? consumerRecords : [])
      .filter((consumer) => consumer && consumer.id)
      .map((consumer) => [
        consumer.id,
        {
          id: consumer.id,
          name: consumer.name === undefined ? null : consumer.name,
          kind: consumer.kind === undefined ? null : consumer.kind,
          team: consumer.team === undefined ? null : consumer.team
        }
      ])
  );

  const grouped = new Map();
  for (const binding of impactedBindings) {
    if (!binding.consumerId) continue;
    if (!grouped.has(binding.consumerId)) {
      const known = byId.get(binding.consumerId);
      grouped.set(binding.consumerId, {
        id: binding.consumerId,
        name: known ? known.name : null,
        kind: known ? known.kind : null,
        team: known ? known.team : null,
        bindingIds: [],
        reasons: []
      });
    }
    const entry = grouped.get(binding.consumerId);
    entry.bindingIds.push(binding.id);
    for (const reason of binding.reasons) {
      if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    }
  }

  const impacted = [...grouped.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { count: impacted.length, impacted };
}

function analyzeImpact({
  candidate = {},
  activeRelease = null,
  bindings = [],
  consumers = [],
  environment = "prod"
} = {}) {
  assertEnvironment(environment);

  const activeDefinition = definitionOf(activeRelease);
  const activeApi = (activeDefinition && activeDefinition.api) || {};
  const candidateApi = candidate.api || {};
  const activePresent = Boolean(activeDefinition);

  const change = {
    fields: describeFields(
      activeDefinition ? activeDefinition.fields : [],
      candidate.fields || []
    ),
    params: describeParams(
      activeDefinition ? activeDefinition.params : [],
      candidate.params || []
    )
  };

  change.route = {
    methodChanged: (activeApi.method || null) !== (candidateApi.method || null),
    pathChanged: (activeApi.path || null) !== (candidateApi.path || null),
    method: { from: activeApi.method ?? null, to: candidateApi.method ?? null },
    path: { from: activeApi.path ?? null, to: candidateApi.path ?? null }
  };
  change.datasource = {
    changed: (activeApi.dataSource || null) !== (candidateApi.dataSource || null),
    from: activeApi.dataSource ?? null,
    to: candidateApi.dataSource ?? null
  };
  const activeLimits = sanitizeLimits(activeApi.limits);
  const candidateLimits = sanitizeLimits(candidateApi.limits);
  change.limits = {
    changed:
      (activeLimits ? activeLimits.timeoutMs : null) !== (candidateLimits ? candidateLimits.timeoutMs : null) ||
      (activeLimits ? activeLimits.maxRows : null) !== (candidateLimits ? candidateLimits.maxRows : null),
    from: activeLimits,
    to: candidateLimits
  };
  change.tables = describeTables(
    activeRelease && activeRelease.analysis,
    candidate.analysis,
    activePresent
  );

  const bindingsSummary = summarizeBindings(bindings, change, environment);
  const consumersSummary = summarizeConsumers(consumers, bindingsSummary.impacted);

  return deepFreeze({
    environment,
    base: {
      releaseNo: activeRelease ? (activeRelease.releaseNo ?? null) : null,
      definitionHash: activeRelease
        ? activeRelease.definitionHash || (activeDefinition ? computeDefinitionHash(activeDefinition) : null)
        : null
    },
    api: {
      id: candidate.apiId || null,
      ownerTeam: candidate.ownerTeam || activeApi.ownerTeam || null,
      name: candidateApi.name || activeApi.name || null
    },
    fields: change.fields,
    params: change.params,
    route: change.route,
    datasource: change.datasource,
    limits: change.limits,
    tables: change.tables,
    bindings: bindingsSummary,
    consumers: consumersSummary
  });
}

module.exports = { analyzeImpact };
