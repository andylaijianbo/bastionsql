const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { checkSafePattern } = require("../../kernel/safe-pattern");
const { validateParamDefinitions } = require("../../kernel/param-schema");
const { bindingIsExpired } = require("../support");

const STRICT_UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function getHmacKey() {
  const key = process.env.DATAAPI_PARAM_HASH_KEY;
  if (key) return key;
  if (process.env.DATAAPI_DEV_INSECURE === "1" || process.env.NODE_ENV === "test") {
    return "dev_param_hash_key_default_32bytes_value";
  }
  throw new KernelError(
    CODES.SQLAPI_VALIDATION_FAILED,
    "DATAAPI_PARAM_HASH_KEY environment variable is required for execution service"
  );
}

function hmacParamHash(params, secret = null) {
  const key = secret || getHmacKey();
  if (!params || Object.keys(params).length === 0) return "none";
  const sorted = Object.keys(params)
    .sort()
    .reduce((acc, k) => {
      acc[k] = params[k];
      return acc;
    }, {});
  return "hmac-sha256:" + crypto.createHmac("sha256", key).update(JSON.stringify(sorted)).digest("hex");
}

// Finite pattern grammar: only literals, escapes, character classes and bounded
// quantifiers on single atoms are accepted. Groups, alternation, backrefs and
// lookarounds are rejected outright and matching never uses RegExp, so a
// pattern like (a|aa)+ cannot consume CPU.
function compileSafePattern(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 100) return null;
  let index = 0;
  let anchoredStart = false;
  let anchoredEnd = false;
  const atoms = [];
  const isDigit = (ch) => ch >= "0" && ch <= "9";
  const isWord = (ch) => /[A-Za-z0-9_]/.test(ch);
  while (index < pattern.length) {
    const ch = pattern[index];
    if (ch === "^" && atoms.length === 0) { anchoredStart = true; index += 1; continue; }
    if (ch === "$" && index === pattern.length - 1) { anchoredEnd = true; index += 1; continue; }
    let test = null;
    if (ch === "(" || ch === "|" || ch === ")") return null;
    if (ch === "\\") {
      const next = pattern[index + 1];
      if (next === undefined) return null;
      if (isDigit(next)) return null; // backreference
      if (next === "d") test = isDigit;
      else if (next === "w") test = isWord;
      else if (next === "s") test = (c) => /\s/.test(c);
      else if (next === "D") test = (c) => !isDigit(c);
      else if (next === "W") test = (c) => !isWord(c);
      else if (next === "S") test = (c) => !/\s/.test(c);
      else test = (c) => c === next;
      index += 2;
    } else if (ch === "[") {
      const close = pattern.indexOf("]", index + 1);
      if (close === -1) return null;
      const body = pattern.slice(index + 1, close);
      if (!body) return null;
      const negated = body.startsWith("^");
      const items = (negated ? body.slice(1) : body);
      const predicates = [];
      for (let i = 0; i < items.length; i++) {
        if (items[i + 1] === "-" && items[i + 2] !== undefined) {
          const from = items.charCodeAt(i);
          const to = items.charCodeAt(i + 2);
          if (to < from) return null;
          predicates.push(((f, t) => (c) => c >= f && c <= t)(String.fromCharCode(from), String.fromCharCode(to)));
          i += 2;
        } else {
          const literal = items[i];
          predicates.push((c) => c === literal);
        }
      }
      test = (c) => {
        const inside = predicates.some((fn) => fn(c));
        return negated ? !inside : inside;
      };
      index = close + 1;
    } else if ("?*+{}".includes(ch)) {
      return null; // quantifier without an atom
    } else {
      test = (c) => c === ch;
      index += 1;
    }
    let min = 1;
    let max = 1;
    const quant = pattern[index];
    if (quant === "?") { min = 0; max = 1; index += 1; }
    else if (quant === "*") { min = 0; max = Infinity; index += 1; }
    else if (quant === "+") { min = 1; max = Infinity; index += 1; }
    else if (quant === "{") {
      const close = pattern.indexOf("}", index + 1);
      if (close === -1) return null;
      const spec = pattern.slice(index + 1, close);
      const m = /^(\d+)(?:,(\d+))?$/.exec(spec);
      if (!m) return null;
      min = Number(m[1]);
      max = m[2] === undefined ? min : Number(m[2]);
      if (min > max || max > 100) return null;
      index = close + 1;
    }
    if (pattern[index] === "?" || pattern[index] === "*" || pattern[index] === "+" || pattern[index] === "{") {
      return null; // adjacent overlapping quantifiers
    }
    atoms.push({ test, min, max });
  }
  if (atoms.length === 0) return null;
  return { atoms, anchoredStart, anchoredEnd };
}

function safePatternMatches(compiled, value) {
  const text = String(value);
  const memo = new Map();
  const atoms = compiled.atoms;
  const matchAt = (atomIndex, pos) => {
    if (atomIndex === atoms.length) {
      return compiled.anchoredEnd ? pos === text.length : true;
    }
    const key = atomIndex + ":" + pos;
    if (memo.has(key)) return memo.get(key);
    const atom = atoms[atomIndex];
    let consumed = 0;
    let ok = false;
    while (consumed <= (atom.max === Infinity ? text.length - pos : atom.max)) {
      if (consumed >= atom.min) {
        if (matchAt(atomIndex + 1, pos + consumed)) { ok = true; break; }
      }
      if (pos + consumed >= text.length || !atom.test(text[pos + consumed])) break;
      consumed += 1;
    }
    memo.set(key, ok);
    return ok;
  };
  if (compiled.anchoredStart) return matchAt(0, 0);
  for (let start = 0; start <= text.length; start++) {
    if (matchAt(0, start)) return true;
  }
  return false;
}

function validateParamValue(paramDef, val) {
  if (val === undefined || val === null || val === "") {
    if (paramDef.required) return `Parameter '${paramDef.name}' is required.`;
    return null;
  }

  const type = (paramDef.type || "STRING").toUpperCase();
  const KNOWN_TYPES = ["STRING", "TEXT", "INTEGER", "NUMERIC", "FLOAT", "BOOLEAN", "UUID", "DATE"];
  if (!KNOWN_TYPES.includes(type)) {
    return `Parameter '${paramDef.name}' has an unsupported type '${paramDef.type}'.`;
  }
  const isScalar = (v) => typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
  if (type === "INTEGER") {
    if (!isScalar(val) || typeof val === "boolean") return `Parameter '${paramDef.name}' must be an integer.`;
    const asString = typeof val === "string" ? val : String(val);
    if (!/^-?\d+$/.test(asString) || !Number.isInteger(Number(val)) || Math.abs(Number(val)) > Number.MAX_SAFE_INTEGER) {
      return `Parameter '${paramDef.name}' must be an integer.`;
    }
  } else if (type === "NUMERIC" || type === "FLOAT") {
    if (!isScalar(val)) return `Parameter '${paramDef.name}' must be numeric.`;
    const num = Number(val);
    if (Number.isNaN(num) || !Number.isFinite(num)) {
      return `Parameter '${paramDef.name}' must be numeric.`;
    }
  } else if (type === "BOOLEAN") {
    const normalized = typeof val === "string" ? val.toLowerCase() : val;
    if (![true, false, "true", "false"].includes(normalized)) {
      return `Parameter '${paramDef.name}' must be a boolean.`;
    }
  } else if (type === "DATE") {
    if (typeof val !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      return `Parameter '${paramDef.name}' must be a valid date (YYYY-MM-DD).`;
    }
    const [y, m, d] = val.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    if (
      m < 1 || m > 12 || d < 1 ||
      date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d
    ) {
      return `Parameter '${paramDef.name}' must be a valid date (YYYY-MM-DD).`;
    }
  } else if (type === "UUID") {
    if (!STRICT_UUID_REGEX.test(String(val))) {
      return `Parameter '${paramDef.name}' must be a valid UUID.`;
    }
  }

  const numericConstraint = (value, label) => {
    if (value === undefined) return null;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `Parameter '${paramDef.name}' has an invalid constraint '${label}'.`;
    }
    return null;
  };
  for (const [key, label] of [["min", "min"], ["max", "max"], ["maxLength", "maxLength"]]) {
    const invalid = numericConstraint(paramDef[key], label);
    if (invalid) return invalid;
  }
  if (paramDef.min !== undefined && Number(val) < paramDef.min) {
    return `Parameter '${paramDef.name}' must be >= ${paramDef.min}.`;
  }
  if (paramDef.max !== undefined && Number(val) > paramDef.max) {
    return `Parameter '${paramDef.name}' must be <= ${paramDef.max}.`;
  }
  if (paramDef.maxLength !== undefined && String(val).length > paramDef.maxLength) {
    return `Parameter '${paramDef.name}' exceeds maxLength of ${paramDef.maxLength}.`;
  }

  if (paramDef.pattern) {
    const valStr = String(val);
    if (valStr.length > 256) {
      return `Parameter '${paramDef.name}' exceeds maximum value length of 256 characters for pattern checking.`;
    }
    const verdict = checkSafePattern(paramDef.pattern, valStr);
    if (verdict === "unsafe") {
      return `Parameter '${paramDef.name}' has an unsafe pattern constraint.`;
    }
    if (verdict === "mismatch") {
      return `Parameter '${paramDef.name}' does not match pattern (declared).`;
    }
  }

  if (Array.isArray(paramDef.enum)) {
    let compareVal;
    if (type === "INTEGER") {
      compareVal = Number(val);
    } else if (type === "NUMERIC" || type === "FLOAT") {
      compareVal = Number(val);
    } else if (type === "BOOLEAN") {
      compareVal = typeof val === "string" ? val.toLowerCase() === "true" : val === true;
    } else {
      compareVal = String(val);
    }
    if (!paramDef.enum.includes(compareVal)) {
      return `Parameter '${paramDef.name}' must be one of the allowed values.`;
    }
  }

  return null;
}

function createRateLimiter() {
  // Fixed window rate limiter per minute per binding
  const windows = new Map(); // bindingId -> { count, windowStart }

  return {
    check(bindingId, limitPerMin = 100) {
      const now = Date.now();
      let b = windows.get(bindingId);
      if (!b) {
        b = { count: 0, windowStart: now };
        windows.set(bindingId, b);
      }
      const elapsedMs = now - b.windowStart;
      if (elapsedMs >= 60000) {
        b.count = 0;
        b.windowStart = now;
      }
      if (b.count >= limitPerMin) {
        return false;
      }
      b.count++;
      return true;
    }
  };
}

function createExecutionService({
  store,
  identity,
  datasources,
  config = {},
  env = process.env,
  paramHashKey = null,
  sharedRateLimiter = null,
  sharedRateLimitKey = null,
  servingMetrics = null
}) {
  // A shared (PostgreSQL) limiter is used when the deployment coordinates
  // across instances; the in-process limiter stays the single-instance path for
  // SQLite and memory exactly as before, never as a fallback for a failed
  // PostgreSQL decision.
  const rateLimiter = sharedRateLimiter ? null : createRateLimiter();
  const RATE_LIMIT_WINDOW_MS = 60000;

  // Every rate-limit decision is recorded, allowed and limited alike, so
  // `dataapi_rate_limit_hits_total` measures the limiter rather than only its
  // refusals — an alert on the refusal ratio needs both sides of the fraction,
  // and a binding that is never limited must still be visible as traffic.
  // A binding id is never a label: the bounded `result` dimension is the whole
  // point of the metric.
  function recordRateLimitDecision(allowed) {
    if (servingMetrics && typeof servingMetrics.recordRateLimitHit === "function") {
      servingMetrics.recordRateLimitHit(allowed ? "allowed" : "limited");
    }
  }

  const DEV_PARAM_HASH_KEY = "dev_param_hash_key_default_32bytes_value";

  function resolveParamHashKey() {
    if (typeof paramHashKey === "string" && paramHashKey) return paramHashKey;
    // Only the configured environment variable name is consulted, so a server
    // using a custom key name never falls back to the default variable.
    const envName = config?.secrets?.paramHashKeyEnv || "DATAAPI_PARAM_HASH_KEY";
    const value = env[envName];
    if (value) return value;
    if (env.DATAAPI_DEV_INSECURE === "1" || env.NODE_ENV === "test") return DEV_PARAM_HASH_KEY;
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `${envName} environment variable is required for execution service`
    );
  }

  return {
    async execute({
      credentialToken,
      apiId,
      requestedFields = null,
      params = {},
      environment = "prod",
      channel = "http",
      requestId = null
    }) {
      const startTime = Date.now();
      const traceId = crypto.randomBytes(4).toString("hex");
      let consumer = null;
      let binding = null;
      let activeRelease = null;

      try {
        // Step 1: Authenticate consumer credential
        consumer = await identity.authenticateConsumer(credentialToken);
        if (!consumer) {
          throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential", { retry: false });
        }

        // Step 2: Resolve the active release of THIS environment, so a dev
        // binding can never execute the prod release (review-06 §1).
        activeRelease = await store.releases.getActive(apiId, environment);
        if (!activeRelease) {
          throw new KernelError(CODES.SQLAPI_NO_ACTIVE_RELEASE, `No active release found for SQL API '${apiId}'`, { retry: false });
        }

        // Step 3: Authorize active Access Binding (and verify not expired - E3)
        // The store applies the environment filter; listing every environment
        // and filtering here would move the same rule to a second layer.
        const environmentBindings = await store.bindings.list({ consumerId: consumer.consumerId, apiId, environment });
        const candidates = environmentBindings.filter((b) => !b.revokedAt);
        // A renewal is a new binding, so an older expired record may still be
        // in the list. Choose an unexpired one before deciding: taking the
        // first record would let yesterday's expired binding mask today's
        // valid replacement.
        binding = candidates.find((b) => !bindingIsExpired(b)) || null;
        if (!binding) {
          if (candidates.length > 0) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              `Access binding for API '${apiId}' has expired`,
              { retry: false }
            );
          }
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            `Consumer '${consumer.consumerName}' has no active access binding for API '${apiId}' in '${environment}'`,
            { retry: false }
          );
        }

        // Step 4: Rate limit. The shared counter is keyed by binding and
        // environment, so two instances draw from one quota; a decision the
        // shared limiter cannot make refuses the call instead of granting it.
        const limitPerMin = Number(binding.rateLimitPerMin) || 100;
        if (sharedRateLimiter) {
          const key = sharedRateLimitKey
            ? sharedRateLimitKey({ bindingId: binding.id, environment })
            : `${binding.id}|${environment}`;
          const decision = await sharedRateLimiter.consume({
            key,
            limit: limitPerMin,
            windowMs: RATE_LIMIT_WINDOW_MS
          });
          if (!decision.allowed) {
            const retryAfterMs = Math.max(1, Number(decision.retryAfterMs) || RATE_LIMIT_WINDOW_MS);
            recordRateLimitDecision(false);
            throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Rate limit exceeded for this access binding", {
              retry: true,
              retryAfterMs,
              retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000))
            });
          }
          recordRateLimitDecision(true);
        } else if (!rateLimiter.check(binding.id, limitPerMin)) {
          recordRateLimitDecision(false);
          throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Rate limit exceeded for this access binding", {
            retry: true,
            retryAfterMs: RATE_LIMIT_WINDOW_MS,
            retryAfterSeconds: Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)
          });
        } else {
          recordRateLimitDecision(true);
        }

        // Step 5: Validate parameters
        const declaredParams = (activeRelease.definition && activeRelease.definition.params) || [];
        const paramErrors = [];
        const cleanParams = {};

        // Definition-level errors (bad type/constraints/pattern/enum) must fail
        // even when an optional value is absent.
        const definitionErrors = validateParamDefinitions(declaredParams);
        if (definitionErrors.length > 0) {
          throw new KernelError(CODES.SQLAPI_PARAM_INVALID, definitionErrors.join(" "), {
            details: definitionErrors,
            retry: false
          });
        }

        for (const p of declaredParams) {
          const val = params[p.name];
          const err = validateParamValue(p, val);
          if (err) {
            paramErrors.push(err);
          } else if (val !== undefined) {
            // Type-cast for clean parameter object
            const type = (p.type || "STRING").toUpperCase();
            if (type === "INTEGER") {
              cleanParams[p.name] = parseInt(val, 10);
            } else if (type === "NUMERIC" || type === "FLOAT") {
              cleanParams[p.name] = Number(val);
            } else if (type === "BOOLEAN") {
              cleanParams[p.name] = typeof val === "string" ? val.toLowerCase() === "true" : val === true;
            } else {
              cleanParams[p.name] = val;
            }
          }
        }

        // Reject undeclared params
        const declaredNames = new Set(declaredParams.map((p) => p.name));
        for (const k of Object.keys(params)) {
          if (!declaredNames.has(k)) {
            paramErrors.push(`Unknown parameter: '${k}'`);
          }
        }

        if (paramErrors.length > 0) {
          throw new KernelError(CODES.SQLAPI_PARAM_INVALID, paramErrors.join(" "), { details: paramErrors, retry: false });
        }

        // Step 6: Resolve fields permission (with deduplication - E5)
        const releaseFields = (activeRelease.definition && activeRelease.definition.fields) || [];
        const releaseAllowedNames = new Set(
          releaseFields.filter((f) => f.permission !== "Denied").map((f) => f.name)
        );
        const bindingAllowedNames = new Set(binding.allowedFields || []);

        const effectiveAllowed = new Set(
          [...releaseAllowedNames].filter((name) => bindingAllowedNames.has(name))
        );

        let fieldsToReturn = [];
        if (Array.isArray(requestedFields) && requestedFields.length > 0) {
          const uniqueRequested = [...new Set(requestedFields)];
          const denied = uniqueRequested.filter((f) => !effectiveAllowed.has(f));
          if (denied.length > 0) {
            throw new KernelError(CODES.SQLAPI_FIELD_DENIED, `Field '${denied[0]}' is denied by policy or access binding`, {
              fields: denied,
              retry: false
            });
          }
          fieldsToReturn = uniqueRequested;
        } else {
          fieldsToReturn = Array.from(effectiveAllowed);
        }

        const omittedFields = releaseFields
          .map((f) => f.name)
          .filter((f) => !fieldsToReturn.includes(f));

        // Step 7: Execute query against data source (capped by server limits per N7)
        const dsId = activeRelease.definition.api.dataSource || activeRelease.definition.api.source || "default";
        const serverDefaultMaxRows = config.limits?.defaultMaxRows ?? 100;
        const serverMaxMaxRows = config.limits?.maxMaxRows ?? 1000;
        const serverDefaultTimeoutMs = config.limits?.defaultTimeoutMs ?? 3000;
        const serverMaxTimeoutMs = config.limits?.maxTimeoutMs ?? 5000;

        const effectiveTimeoutMs = Math.min(
          Number(activeRelease.definition.api.limits?.timeoutMs) || serverDefaultTimeoutMs,
          serverMaxTimeoutMs
        );
        const effectiveMaxRows = Math.min(
          Number(activeRelease.definition.api.limits?.maxRows) || serverDefaultMaxRows,
          serverMaxMaxRows
        );

        let queryResult;
        try {
          // R207-04: the data source's OWN environment must match the release
          // environment. Propose-time checks are not enough: a data source whose
          // environment was changed after the proposal must not silently serve
          // the wrong environment's data.
          if (datasources && typeof datasources.get === "function") {
            const dsRecord = await datasources.get(dsId);
            const dsEnvironment = dsRecord && dsRecord.environment ? dsRecord.environment : "prod";
            if (dsEnvironment !== environment) {
              throw new KernelError(
                CODES.SQLAPI_FORBIDDEN,
                `Data source '${dsId}' is scoped to environment '${dsEnvironment}' and cannot serve '${environment}'`,
                { retry: false }
              );
            }
          }
          queryResult = await datasources.executeQuery(dsId, {
            sql: activeRelease.definition.sql,
            params: cleanParams,
            timeoutMs: effectiveTimeoutMs,
            maxRows: effectiveMaxRows
          });
        } catch (dsErr) {
          if (dsErr instanceof KernelError) throw dsErr;
          throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database query execution failed");
        }

        const rawRows = queryResult.rows || [];
        const isTruncated = Boolean(queryResult.truncated) || rawRows.length > effectiveMaxRows;
        const effectiveRows = rawRows.slice(0, effectiveMaxRows);

        // Step 8: Contract check: verify result columns against contract (E1)
        if (effectiveRows.length > 0) {
          const firstRow = effectiveRows[0];
          for (const f of fieldsToReturn) {
            if (!(f in firstRow)) {
              throw new KernelError(
                CODES.SQLAPI_CONTRACT_MISMATCH,
                `Query result is missing declared column '${f}' in contract`
              );
            }
          }
        }

        // Step 9: Project fields
        const projectedRows = effectiveRows.map((row) => {
          const projected = {};
          for (const f of fieldsToReturn) {
            projected[f] = row[f] !== undefined ? row[f] : null;
          }
          return projected;
        });

        const durationMs = Date.now() - startTime;

        // Step 10: Record Invocation Record
        await store.invocations.create({
          traceId,
          consumerId: consumer.consumerId,
          consumerKind: consumer.consumerKind,
          bindingId: binding.id,
          apiId,
          releaseNo: activeRelease.releaseNo,
          environment,
          channel,
          paramHash: hmacParamHash(cleanParams, resolveParamHashKey()),
          fieldsReturned: fieldsToReturn,
          rowCount: projectedRows.length,
          truncated: isTruncated,
          outcome: "OK",
          durationMs,
          requestId
        });

        return {
          data: projectedRows,
          meta: {
            api: apiId,
            release: activeRelease.releaseNo,
            rowCount: projectedRows.length,
            truncated: isTruncated,
            omittedFields,
            freshness: activeRelease.definition.api.freshness || "Replicated from primary",
            traceId
          }
        };
      } catch (err) {
        const durationMs = Date.now() - startTime;
        if (consumer) {
          // Record failed invocation from Step 2 onwards (E2)
          try {
            await store.invocations.create({
              traceId,
              consumerId: consumer.consumerId,
              consumerKind: consumer.consumerKind,
              bindingId: binding ? binding.id : null,
              apiId: apiId || null,
              releaseNo: activeRelease ? activeRelease.releaseNo : null,
              environment,
              channel,
              paramHash: hmacParamHash(params, resolveParamHashKey()),
              fieldsReturned: [],
              rowCount: 0,
              truncated: false,
              outcome: err.code || "SQLAPI_EXECUTION_FAILED",
              durationMs,
              requestId
            });
          } catch (auditErr) {
            console.error("Failed to write invocation record:", auditErr);
          }
        }
        if (err instanceof KernelError) {
          err.traceId = traceId;
          throw err;
        }
        const masked = new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Query execution failed");
        masked.traceId = traceId;
        throw masked;
      }
    }
  };
}

module.exports = { createExecutionService, hmacParamHash, validateParamValue };
