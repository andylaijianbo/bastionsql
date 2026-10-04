const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");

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

function validateParamValue(paramDef, val) {
  if (val === undefined || val === null || val === "") {
    if (paramDef.required) return `Parameter '${paramDef.name}' is required.`;
    return null;
  }

  // Type checks
  const type = (paramDef.type || "STRING").toUpperCase();
  if (type === "INTEGER") {
    const num = Number(val);
    if (!Number.isInteger(num) || String(val).includes(".")) {
      return `Parameter '${paramDef.name}' must be an integer.`;
    }
  } else if (type === "NUMERIC" || type === "FLOAT") {
    if (Number.isNaN(Number(val))) {
      return `Parameter '${paramDef.name}' must be numeric.`;
    }
  } else if (type === "UUID") {
    if (!STRICT_UUID_REGEX.test(String(val))) {
      return `Parameter '${paramDef.name}' must be a valid UUID.`;
    }
  }

  // Constraints
  if (paramDef.min !== undefined && Number(val) < Number(paramDef.min)) {
    return `Parameter '${paramDef.name}' must be >= ${paramDef.min}.`;
  }
  if (paramDef.max !== undefined && Number(val) > Number(paramDef.max)) {
    return `Parameter '${paramDef.name}' must be <= ${paramDef.max}.`;
  }
  if (paramDef.maxLength !== undefined && String(val).length > Number(paramDef.maxLength)) {
    return `Parameter '${paramDef.name}' exceeds maxLength of ${paramDef.maxLength}.`;
  }
  if (paramDef.pattern) {
    if (paramDef.pattern.length > 200 || /(\+|\*)\s*(\+|\*)/.test(paramDef.pattern)) {
      return `Parameter '${paramDef.name}' has an unsafe pattern constraint.`;
    }
    const valStr = String(val);
    if (valStr.length > 256) {
      return `Parameter '${paramDef.name}' exceeds maximum value length of 256 characters for pattern checking.`;
    }
    try {
      if (!new RegExp(paramDef.pattern).test(valStr)) {
        return `Parameter '${paramDef.name}' does not match pattern '${paramDef.pattern}'.`;
      }
    } catch {
      return `Parameter '${paramDef.name}' has invalid pattern regex.`;
    }
  }
  if (Array.isArray(paramDef.enum)) {
    let compareVal;
    if (type === "INTEGER") {
      compareVal = Number(val);
    } else if (type === "NUMERIC" || type === "FLOAT") {
      compareVal = Number(val);
    } else if (type === "BOOLEAN") {
      compareVal = val === true || val === "true" ? true : val === false || val === "false" ? false : val;
    } else {
      compareVal = String(val);
    }
    const match = paramDef.enum.includes(compareVal);
    if (!match) {
      return `Parameter '${paramDef.name}' must be one of [${paramDef.enum.join(", ")}].`;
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

function createExecutionService({ store, identity, datasources, config = {} }) {
  const rateLimiter = createRateLimiter();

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

        // Step 2: Resolve Active Release
        activeRelease = await store.releases.getActive(apiId);
        if (!activeRelease) {
          throw new KernelError(CODES.SQLAPI_NO_ACTIVE_RELEASE, `No active release found for SQL API '${apiId}'`, { retry: false });
        }

        // Step 3: Authorize active Access Binding (and verify not expired - E3)
        const allBindings = await store.bindings.list({ consumerId: consumer.consumerId, apiId });
        binding = allBindings.find((b) => b.environment === environment && !b.revokedAt);
        if (!binding) {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            `Consumer '${consumer.consumerName}' has no active access binding for API '${apiId}' in '${environment}'`,
            { retry: false }
          );
        }

        if (binding.expiresAt && Date.parse(binding.expiresAt) < Date.now()) {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            `Access binding for API '${apiId}' has expired`,
            { retry: false }
          );
        }

        // Step 4: Rate limit
        const limitPerMin = Number(binding.rateLimitPerMin) || 100;
        if (!rateLimiter.check(binding.id, limitPerMin)) {
          throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Rate limit exceeded for this access binding", {
            retry: true,
            retryAfterMs: 60000
          });
        }

        // Step 5: Validate parameters
        const declaredParams = (activeRelease.definition && activeRelease.definition.params) || [];
        const paramErrors = [];
        const cleanParams = {};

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
          channel,
          paramHash: hmacParamHash(cleanParams),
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
              channel,
              paramHash: hmacParamHash(params),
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
