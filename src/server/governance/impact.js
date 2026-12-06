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
  const addedRequired = candidateList
    .filter((p) => !activeMap.has(p.name) && Boolean(p.required))
    .map((p) => p.name);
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

  return { added, addedRequired, removed, typeChanged, requiredChanged };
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

const WIRE_OR_ROUTE_REASON_CODES = new Set([
  "FIELD_TYPE_CHANGED",
  "PARAM_TYPE_CHANGED",
  "ROUTE_METHOD_CHANGED",
  "ROUTE_PATH_CHANGED"
]);

const EMERGENCY_REVOCATION_REASON_CODES = new Set(["FIELD_REMOVED", "FIELD_DENIED"]);

function bindingExposesField(binding, fieldName) {
  const fields = bindingFieldNames(binding);
  return !fields || fields.has(fieldName);
}

function classifyCompatibility({
  activePresent,
  activeFields = [],
  change,
  bindingsSummary,
  consumersSummary
}) {
  if (!activePresent) {
    return {
      verdict: "compatible",
      breaking: false,
      canEmergencyOverride: false,
      impactedBindingCount: 0,
      impactedConsumerCount: 0,
      reasons: [],
      structuralChanges: [],
      summary: "Compatible: initial release has no active callers."
    };
  }

  const activeFieldMap = new Map(
    (Array.isArray(activeFields) ? activeFields : [])
      .filter((f) => f && f.name)
      .map((f) => [f.name, f])
  );
  const structuralChanges = [];

  for (const fieldName of change.fields.removed || []) {
    const before = activeFieldMap.get(fieldName);
    if (before && before.permission === "Denied") continue;
    structuralChanges.push({
      code: "FIELD_REMOVED",
      target: fieldName,
      message: `Return field '${fieldName}' was removed.`
    });
  }

  for (const entry of change.fields.permissionChanged || []) {
    if (entry.from !== "Denied" && entry.to === "Denied") {
      structuralChanges.push({
        code: "FIELD_DENIED",
        target: entry.name,
        from: entry.from ?? null,
        to: entry.to ?? null,
        message: `Return field '${entry.name}' permission changed from ${entry.from ?? "Allowed"} to Denied.`
      });
    }
  }

  for (const entry of change.fields.typeChanged || []) {
    const before = activeFieldMap.get(entry.name);
    if (before && before.permission === "Denied") continue;
    structuralChanges.push({
      code: "FIELD_TYPE_CHANGED",
      target: entry.name,
      from: entry.from ?? null,
      to: entry.to ?? null,
      message: `Return field '${entry.name}' type changed from ${entry.from} to ${entry.to}.`
    });
  }

  for (const paramName of change.params.addedRequired || []) {
    structuralChanges.push({
      code: "REQUIRED_PARAM_ADDED",
      target: paramName,
      message: `New required parameter '${paramName}' was added.`
    });
  }

  for (const entry of change.params.requiredChanged || []) {
    if (entry.from === false && entry.to === true) {
      structuralChanges.push({
        code: "PARAM_MADE_REQUIRED",
        target: entry.name,
        from: false,
        to: true,
        message: `Optional parameter '${entry.name}' became required.`
      });
    }
  }

  for (const entry of change.params.typeChanged || []) {
    structuralChanges.push({
      code: "PARAM_TYPE_CHANGED",
      target: entry.name,
      from: entry.from ?? null,
      to: entry.to ?? null,
      message: `Parameter '${entry.name}' type changed from ${entry.from} to ${entry.to}.`
    });
  }

  if (change.route && change.route.methodChanged) {
    structuralChanges.push({
      code: "ROUTE_METHOD_CHANGED",
      target: "api.method",
      from: change.route.method?.from ?? null,
      to: change.route.method?.to ?? null,
      message: `HTTP method changed from ${change.route.method?.from} to ${change.route.method?.to}.`
    });
  }

  if (change.route && change.route.pathChanged) {
    structuralChanges.push({
      code: "ROUTE_PATH_CHANGED",
      target: "api.path",
      from: change.route.path?.from ?? null,
      to: change.route.path?.to ?? null,
      message: `Route path changed from ${change.route.path?.from} to ${change.route.path?.to}.`
    });
  }

  const impactedBindings = Array.isArray(bindingsSummary?.impacted) ? bindingsSummary.impacted : [];
  const consumerCountFromSummary = Number(consumersSummary?.count) || 0;
  const impactedConsumerCount =
    consumerCountFromSummary > 0 ? consumerCountFromSummary : impactedBindings.length;

  const activeReasons = [];
  for (const item of structuralChanges) {
    const isFieldReason =
      item.code === "FIELD_REMOVED" || item.code === "FIELD_DENIED" || item.code === "FIELD_TYPE_CHANGED";
    const affected = isFieldReason
      ? impactedBindings.some((binding) => bindingExposesField(binding, item.target))
      : impactedBindings.length > 0;
    if (!affected) continue;
    const isWire = WIRE_OR_ROUTE_REASON_CODES.has(item.code);
    activeReasons.push({
      ...item,
      severity: isWire || impactedConsumerCount >= 2 ? "parallel_version_required" : "migration_required"
    });
  }

  if (activeReasons.length === 0) {
    return {
      verdict: "compatible",
      breaking: false,
      canEmergencyOverride: false,
      impactedBindingCount: impactedBindings.length,
      impactedConsumerCount,
      reasons: [],
      structuralChanges,
      summary: "Compatible: existing callers continue working."
    };
  }

  const hasWireOrRoute = activeReasons.some((r) => WIRE_OR_ROUTE_REASON_CODES.has(r.code));
  const verdict = hasWireOrRoute || impactedConsumerCount >= 2 ? "parallel_version_required" : "migration_required";
  const canEmergencyOverride = activeReasons.every((r) => EMERGENCY_REVOCATION_REASON_CODES.has(r.code));
  const summary =
    verdict === "parallel_version_required"
      ? `Parallel version required: incompatible contract or route change impacts ${impactedConsumerCount} consumer(s).`
      : `Migration required: breaking contract change impacts ${impactedConsumerCount} consumer(s) and requires caller migration acknowledgement.`;

  return {
    verdict,
    breaking: true,
    canEmergencyOverride,
    impactedBindingCount: impactedBindings.length,
    impactedConsumerCount,
    reasons: activeReasons,
    structuralChanges,
    summary
  };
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
  const compatibility = classifyCompatibility({
    activePresent,
    activeFields: activeDefinition ? activeDefinition.fields : [],
    change,
    bindingsSummary,
    consumersSummary
  });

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
    consumers: consumersSummary,
    compatibility
  });
}

module.exports = { analyzeImpact, classifyCompatibility };
