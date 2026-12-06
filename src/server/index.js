const { createMemoryStore, createSqliteStore, createPostgresStore, createSecretBox } = require("./store");
const { createIdentityService } = require("./identity");
const { createPublicationService } = require("./publication");
const { createDataSourceRegistry } = require("./datasource");
const { createExecutionService } = require("./execution");
const { createMcpService } = require("./mcp");
const { createAuthoringMcpService } = require("../control-plane/authoring");
const { loadPolicy, policySummary, createAcceptanceService, createWriteTicketService } = require("./governance");
const { createStructuredLogger } = require("./operations/logging");
const { createAuthRuntime } = require("./auth/runtime");
const { createStudioServerApp } = require("./http");
const { loadServerConfig, normalizeServerConfig, assertEnvRefName, VALID_SERVER_ROLES } = require("./config");
const { createMemoryEventBus, createStoreChangeEventBus } = require("../infra/event-bus");
const {
  DISABLED_DATASOURCE_STATUSES,
  createDatasourceHealthStore,
  createHealthRoundDeadline,
  createPgJobCoordinator,
  createPgRateLimiter,
  rateLimitKey
} = require("./cluster");
const { createSharedAuthFailureLimiter } = require("./auth-failure-limiter");
const { withTransaction } = require("./support");
const { withTimeout } = require("./datasource/net");
const { createServingMetrics, createTraceAdapter, traceAdapterNames } = require("./operations");
const { rotateDatasourceSecrets } = require("./operations/key-rotation");
const { createWebhookChannel, createEmailChannel, dispatchDueNotifications, enqueueReminders } = require("./operations/notification-dispatch");
const { CODES, KernelError } = require("../kernel/errors");
const { ROLES } = require("../kernel/roles");
const fs = require("node:fs");

function isLoopbackHostName(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "::ffff:127.0.0.1";
}

function resolveTlsOptions(tlsConfig) {
  if (!tlsConfig) return null;
  try {
    const options = {
      cert: fs.readFileSync(tlsConfig.cert),
      key: fs.readFileSync(tlsConfig.key)
    };
    if (tlsConfig.ca) options.ca = fs.readFileSync(tlsConfig.ca);
    if (tlsConfig.passphrase) options.passphrase = tlsConfig.passphrase;
    return options;
  } catch (err) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Failed to read TLS certificate or key: ${err.message}`
    );
  }
}

function resolveSecretEnv(config = null, env = process.env) {
  // Reference names are validated here as well so a direct caller that bypasses
  // the configuration loader can never have an illegal value echoed back.
  const rawSecretKeyEnv = config?.secrets?.secretKeyEnv;
  const rawParamHashKeyEnv = config?.secrets?.paramHashKeyEnv;
  const secretKeyEnv = assertEnvRefName(
    rawSecretKeyEnv === undefined || rawSecretKeyEnv === null ? "DATAAPI_SECRET_KEY" : rawSecretKeyEnv,
    "secrets.secretKeyEnv"
  );
  const paramHashKeyEnv = assertEnvRefName(
    rawParamHashKeyEnv === undefined || rawParamHashKeyEnv === null ? "DATAAPI_PARAM_HASH_KEY" : rawParamHashKeyEnv,
    "secrets.paramHashKeyEnv"
  );
  return {
    secretKeyEnv,
    paramHashKeyEnv,
    secretKey: env[secretKeyEnv] || null,
    paramHashKey: env[paramHashKeyEnv] || null
  };
}

const MIN_SECRET_LENGTH = 32;

function validateServerSecrets(config = null, env = process.env) {
  const isDevInsecure = env.DATAAPI_DEV_INSECURE === "1";
  const isTest = env.NODE_ENV === "test";
  if (!isDevInsecure && !isTest) {
    const missing = [];
    const { secretKeyEnv, paramHashKeyEnv } = resolveSecretEnv(config, env);

    if (!env[secretKeyEnv]) missing.push(secretKeyEnv);
    if (!env[paramHashKeyEnv]) missing.push(paramHashKeyEnv);

    if (missing.length > 0) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Production security requirements failed: missing required secret environment variables [${missing.join(", ")}]. Set these variables or run with DATAAPI_DEV_INSECURE=1 for local development.`
      );
    }

    // Presence is not enough: the session runtime refuses a signing key below
    // 32 characters and silently disables sessions, and a short parameter-hash
    // key weakens the HMAC. Refuse at startup, where the operator can see it,
    // instead of starting a server whose login path is quietly unavailable.
    const tooShort = [];
    if (env[secretKeyEnv].length < MIN_SECRET_LENGTH) tooShort.push(secretKeyEnv);
    if (env[paramHashKeyEnv].length < MIN_SECRET_LENGTH) tooShort.push(paramHashKeyEnv);
    if (tooShort.length > 0) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Production security requirements failed: secret environment variables [${tooShort.join(", ")}] must be at least ${MIN_SECRET_LENGTH} characters.`
      );
    }
  }
}

// Single construction path for stores so every caller (server, CLI, tasks)
// uses the same instance-scoped secret box. No process.env side effects: the
// PostgreSQL URL is read from the injected environment by variable name and a
// dedicated crypto provider is handed to the store instead of letting the
// store touch the process environment. A missing URL is a hard failure, never
// a silent SQLite or in-memory fallback.
/**
 * Resolve the store's encryption provider. Without a configured key ring this is
 * the single-key secret box; with one, the material comes from the configured
 * master key source (an environment variable per version, or one JSON file — see
 * `operations/master-key-source.js`) and the provider writes versioned
 * envelopes.
 *
 * A remote source is asynchronous, so it is not read here: when
 * `options.masterKeyMaterial` is supplied the store uses it and the source is
 * consulted only for its reported facts. That keeps startup synchronous without
 * making a KMS/Vault source impossible.
 */
function createStoreCryptoProvider(config, env, secretOptions, options = {}) {
  const keyRing = config?.secrets?.keyRing;
  if (!keyRing) return createSecretBox(secretOptions);
  const { resolveMasterKeyMaterialSync } = require("./operations/master-key-source");
  let materials = options.masterKeyMaterial;
  let source;
  try {
    if (materials === undefined) {
      const resolved = resolveMasterKeyMaterialSync(keyRing, {
        env,
        factories: options.keySourceFactories
      });
      materials = resolved.material;
      source = resolved.source;
    } else {
      source = options.masterKeySource || { name: "injected", remote: true };
    }
  } catch (error) {
    // The source module reports configuration problems with its own stable
    // codes; the server reports them as a validation failure so a bad key
    // configuration is a startup failure and not a late decrypt failure.
    if (error && error.code === "KEY_CONFIG_INVALID") {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, error.message);
    }
    throw error;
  }
  const { createKeyRing } = require("./operations/key-ring");
  const { createKeyRingCrypto } = require("./store/key-ring-crypto");
  return createKeyRingCrypto({
    keyRing: createKeyRing({
      keys: materials,
      activeVersion: keyRing.activeVersion,
      legacyVersion: keyRing.legacyVersion
    }),
    keySource: source
  });
}

function createStoreFromConfig(config, env = process.env, options = {}) {
  const storeConfig = config?.store || {};
  const storeType = options.ephemeral ? "memory" : storeConfig.type || "postgres";
  // The URL reference is validated before anything else so an illegal value
  // (for example a real URL pasted into urlEnv) is rejected without being
  // echoed and before any pool could be created.
  const urlEnv =
    storeType === "postgres"
      ? assertEnvRefName(
          storeConfig.urlEnv === undefined || storeConfig.urlEnv === null ? "DATAAPI_STORE_PG_URL" : storeConfig.urlEnv,
          "store.urlEnv"
        )
      : null;
  const { secretKey } = resolveSecretEnv(config, env);
  const secretOptions = {
    secretKey,
    devInsecure: env.DATAAPI_DEV_INSECURE === "1",
    nodeEnv: env.NODE_ENV
  };
  // A configured key ring replaces the single-key provider, so every value the
  // store writes is a versioned envelope and an old key version can still read
  // what it wrote (review-07 §3, ADR-0034).
  const cryptoProvider = createStoreCryptoProvider(config, env, secretOptions, options);
  // The audit chain key must NOT rotate with the data source key ring: it is
  // derived from the instance secret whenever a key ring is configured, and
  // otherwise keeps the exact previous derivation.
  const keyRingConfigured = Boolean(config?.secrets?.keyRing);
  const auditKeyMaterial = keyRingConfigured ? secretKey : undefined;

  if (storeType === "memory") {
    return createMemoryStore({ ...secretOptions, crypto: cryptoProvider, auditKeyMaterial });
  }
  if (storeType === "sqlite") {
    const sqlitePath = options.path || storeConfig.path || "dataapi.sqlite";
    return createSqliteStore(sqlitePath, { ...secretOptions, crypto: cryptoProvider, auditKeyMaterial });
  }
  if (storeType !== "postgres") {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unsupported store type '${storeType}'`);
  }

  const url = env ? env[urlEnv] : undefined;
  if (typeof url !== "string" || url.trim() === "") {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `PostgreSQL store requires a connection URL in environment variable '${urlEnv}'. ` +
        "Set that variable or select store.type 'sqlite'/'memory' explicitly."
    );
  }

  const pgConfig = {
    connectionString: url,
    crypto: cryptoProvider,
    ...(keyRingConfigured ? { auditHmacKey: secretKey } : {})
  };
  if (storeConfig.schema !== undefined) pgConfig.schema = storeConfig.schema;
  for (const key of ["max", "connectTimeoutMs", "queryTimeoutMs", "idleInTransactionTimeoutMs", "closeTimeoutMs"]) {
    if (storeConfig[key] !== undefined) pgConfig[key] = storeConfig[key];
  }
  return createPostgresStore(pgConfig);
}

function createStudioServer(options = {}) {
  const env = options.env || process.env;
  // Strict option snapshot taken before any resource is created.
  if (options.closeTimeoutMs !== undefined && (!Number.isInteger(options.closeTimeoutMs) || options.closeTimeoutMs <= 0 || options.closeTimeoutMs > 60000)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "closeTimeoutMs must be a positive integer <= 60000");
  }
  const closeTimeoutMs = options.closeTimeoutMs !== undefined ? options.closeTimeoutMs : 5000;
  // Validated up front so an invalid interval cannot leak a store or pool.
  if (
    options.retentionIntervalMs !== undefined &&
    (!Number.isInteger(options.retentionIntervalMs) ||
      options.retentionIntervalMs < 0 ||
      options.retentionIntervalMs > 7 * 24 * 60 * 60 * 1000)
  ) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "retentionIntervalMs must be a non-negative integer <= 604800000"
    );
  }
  const retentionIntervalMs = options.retentionIntervalMs !== undefined ? options.retentionIntervalMs : 24 * 60 * 60 * 1000;
  let rawConfig = {};
  let configSource = "default";

  if (options.config) {
    rawConfig = options.config;
    configSource = options.configSource || "provided";
  } else if (options.configFile) {
    const loaded = loadServerConfig(options.configFile, env);
    rawConfig = loaded.config;
    configSource = loaded.source;
  } else {
    const loaded = loadServerConfig(null, env);
    rawConfig = loaded.config;
  }

  // Each caller-supplied store selection replaces the store section entirely:
  // merging a different type onto the default PostgreSQL keys would leave
  // inapplicable keys such as `urlEnv` behind.
  if (options.ephemeral) {
    rawConfig = { ...rawConfig, store: { type: "memory" } };
  } else if (options.storeConfig) {
    rawConfig = { ...rawConfig, store: { ...options.storeConfig } };
  } else if (options.sqlitePath) {
    rawConfig = { ...rawConfig, store: { type: "sqlite", path: options.sqlitePath } };
  }

  // Legacy option overrides are merged before the single normalization pass.
  if (options.limits) {
    rawConfig = { ...rawConfig, limits: { ...(rawConfig.limits || {}), ...options.limits } };
  }
  if (options.allowedHosts) {
    rawConfig = { ...rawConfig, allowedHosts: options.allowedHosts };
  }
  if (options.cors) {
    rawConfig = { ...rawConfig, cors: { ...(rawConfig.cors || {}), ...options.cors } };
  }

  const effectiveConfig = normalizeServerConfig(rawConfig, env);
  const role = options.role !== undefined ? options.role : effectiveConfig.role || "all";
  if (typeof role !== "string" || !VALID_SERVER_ROLES.has(role)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Invalid server role '${String(role)}'; must be one of: all, control, data`
    );
  }
  validateServerSecrets(effectiveConfig, env);

  // Versioned approval policy (review-06 §2). When a policy file is configured
  // it is loaded and validated here, before any listener or store is created,
  // so an unknown/invalid policy is a startup failure rather than a late one.
  // With no file configured the built-in safety rules are used unchanged.
  const approvalPolicy = loadPolicy(effectiveConfig.governance.approvalPolicyFile);

  // Structured JSON logging (review-07). Every emitted record uses the
  // controlled field set from operations/logging: a fixed set of validated,
  // bounded fields with secret-shaped keys redacted. Access logs are correlated
  // by traceId, taken from a client `x-request-id` when it is well-formed.
  const structuredLog = createStructuredLogger({
    service: "studio-server",
    // A caller may supply its own sink (for tests or an external collector);
    // the default writes one JSON object per line to stdout.
    sink:
      typeof options.logSink === "function"
        ? options.logSink
        : (line) => {
            try {
              process.stdout.write(line + "\n");
            } catch {
              /* a closed/failed stdout must never fail a request */
            }
          },
    allowFields: [
      "code",
      "phase",
      "route",
      "method",
      "status",
      "durationMs",
      "traceId",
      "outcome",
      "environment"
    ]
  });

  const { secretKey, paramHashKey } = resolveSecretEnv(effectiveConfig, env);
  const tlsOptions = resolveTlsOptions(effectiveConfig.listen.tls);

  let store = options.store;
  if (!store) {
    // The store type is explicit configuration (or the documented default).
    // There is no NODE_ENV shortcut and no fallback when a PostgreSQL URL is
    // missing.
    store = createStoreFromConfig(effectiveConfig, env, { ephemeral: options.ephemeral });
    if (store.kind === "memory" && env.NODE_ENV !== "test") {
      console.warn("[WARN] Ephemeral memory store in use. Data will be lost on server restart.");
    }
  }

  // ---------------------------------------------------------------------------
  // Shared PostgreSQL coordination (ADR-0027, G2).
  //
  // A PostgreSQL store always coordinates through PostgreSQL: the server asks
  // the store for a coordination pool with its own budget (review-184) and
  // builds the shared rate limiter, the authentication-failure counter, the
  // job coordinator and the health state on top of it. There is deliberately no
  // path that turns a PostgreSQL deployment into per-process limits: a store
  // that cannot provide the capability, or a configuration that cannot be
  // satisfied, refuses to start instead.
  // ---------------------------------------------------------------------------
  const clusterConfig = effectiveConfig.cluster;
  const isPostgresStore = Boolean(store && store.kind === "postgres");
  const clusterSchema = typeof store?.schema === "string" && store.schema ? store.schema : "public";
  // The shared business rate limit uses the same one-minute window as the
  // single-instance limiter, so a binding's per-minute budget means the same
  // thing in both modes.
  const RATE_LIMIT_WINDOW_MS = 60000;

  let coordination = null;
  let sharedRateLimiter = null;
  let sharedAuthFailureLimiter = null;
  let jobCoordinator = null;
  let datasourceHealthStore = null;

  if (isPostgresStore) {
    try {
      if (typeof store.createCoordinationPool !== "function") {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          "A PostgreSQL store must provide createCoordinationPool(); shared coordination is required, not optional"
        );
      }
      coordination = store.createCoordinationPool({
        max: clusterConfig.poolMax,
        connectTimeoutMs: clusterConfig.connectTimeoutMs,
        statementTimeoutMs: clusterConfig.statementTimeoutMs,
        closeTimeoutMs: clusterConfig.closeTimeoutMs
      });
      sharedRateLimiter = createPgRateLimiter({
        pool: coordination.pool,
        schema: clusterSchema,
        connectTimeoutMs: clusterConfig.connectTimeoutMs,
        statementTimeoutMs: clusterConfig.statementTimeoutMs,
        lockTimeoutMs: clusterConfig.lockTimeoutMs
      });
      sharedAuthFailureLimiter = createSharedAuthFailureLimiter({
        pool: coordination.pool,
        schema: clusterSchema,
        limitPerMin: effectiveConfig.limits.authFailureLimitPerMin,
        maxBuckets: effectiveConfig.limits.authFailureMaxBuckets,
        connectTimeoutMs: clusterConfig.connectTimeoutMs,
        statementTimeoutMs: clusterConfig.statementTimeoutMs,
        lockTimeoutMs: clusterConfig.lockTimeoutMs
      });
      jobCoordinator = createPgJobCoordinator({
        pool: coordination.pool,
        schema: clusterSchema,
        poolMax: clusterConfig.poolMax,
        maxConcurrent: clusterConfig.maxConcurrentJobs,
        connectTimeoutMs: clusterConfig.connectTimeoutMs,
        statementTimeoutMs: clusterConfig.statementTimeoutMs,
        closeTimeoutMs: clusterConfig.closeTimeoutMs
      });
      datasourceHealthStore = createDatasourceHealthStore({
        pool: coordination.pool,
        schema: clusterSchema,
        datasourcesSchema: clusterSchema,
        connectTimeoutMs: clusterConfig.connectTimeoutMs,
        statementTimeoutMs: clusterConfig.statementTimeoutMs
      });
    } catch (error) {
      // A half-built coordination stack must release the pool it already owns
      // before the construction error reaches the caller. The constructors here
      // are synchronous, so nothing is in flight; the close is still exposed on
      // the error so a caller can await the real `end()` instead of assuming it
      // finished.
      if (coordination) {
        const closeAttempt = Promise.resolve()
          .then(() => coordination.close())
          .catch(() => {
            if (error && typeof error === "object") error.coordinationCloseUnconfirmed = true;
          });
        if (error && typeof error === "object") {
          Object.defineProperty(error, "coordinationClose", {
            value: closeAttempt,
            enumerable: false,
            configurable: true
          });
        }
      }
      throw error;
    }
  }

  const identity =
    options.identity ||
    createIdentityService(store, {
      credentialTtl: effectiveConfig.credentials,
      serviceTokens: effectiveConfig.serviceTokens,
      localAccounts: effectiveConfig.localAccounts
    });
  // The approval policy is bound into the publication service so a configured
  // policy document is effective for propose/approve/activate (review-06 §2).
  const publication =
    options.publication || createPublicationService(store, { config: effectiveConfig, policy: approvalPolicy });
  const datasources =
    options.datasources ||
    createDataSourceRegistry(store, {
      allowedHosts: effectiveConfig.allowedHosts,
      datasourceAdapters: options.datasourceAdapters,
      isDevInsecure:
        options.isDevInsecure !== undefined ? options.isDevInsecure : env.DATAAPI_DEV_INSECURE === "1"
    });
  // G5 serving metrics (review-07 item 1). One registry per server process; the
  // /metrics body is only rendered for an authorized caller, and the pool
  // gauges are read at scrape time so they describe this process right now.
  // Created before the execution service so every rate-limit decision the
  // serving path makes is counted.
  const servingMetrics = createServingMetrics();
  // Optional trace export (ADR-0035). Built here so an unregistered or broken
  // adapter is a startup failure, not a request-time surprise. The default
  // adapter exports nothing and reports exactly that.
  const tracing = createTraceAdapter({
    adapter: effectiveConfig.tracing.adapter,
    // A registered factory receives whatever the embedding application injects
    // here; configuration carries only the adapter's name, so no collector
    // credential or endpoint can end up in a config file the server reads.
    options: options.tracingOptions || {}
  });
  const execution =
    options.execution ||
    createExecutionService({
      store,
      identity,
      datasources,
      config: effectiveConfig,
      env,
      paramHashKey,
      sharedRateLimiter,
      sharedRateLimitKey: rateLimitKey,
      servingMetrics
    });
  const acceptance =
    options.acceptance ||
    createAcceptanceService({
      store,
      datasources,
      config: effectiveConfig,
      env,
      paramHashKey
    });
  const writeTickets = options.writeTickets || createWriteTicketService(store);
  const mcp = options.mcp || createMcpService({ store, identity, execution });
  const authoringMcp =
    options.authoringMcp ||
    createAuthoringMcpService({
      store,
      identity,
      publication,
      execution,
      datasources,
      config: effectiveConfig
    });

  // Enterprise identity runtime (review-05 §2, ADR-0028): sessions over the
  // store's Sessions repository, the CLI device-code flow over the store's
  // OneTimeStore and the configured IdP adapters. A store without those
  // namespaces yields a disabled runtime instead of a half-wired login.
  const auth = createAuthRuntime({ store, config: effectiveConfig, env, accounts: store.accounts });

  const retentionView = {
    fn: () => ({ runs: 0, scheduled: false, inFlight: false, lastRunAt: null, lastSuccessAt: null, lastFailure: null })
  };

  // Shared job scheduling state. Declared before the app so the status
  // providers handed to it can read the real scheduler state.
  const jobTimers = [];
  let jobsStarted = false;

  // G5 serving metrics are created above, before the execution service.
  // Active runs of this process's own scheduler, published as a gauge. The
  // value is real: it is incremented when a run starts and decremented when the
  // run settles, so a job that is not running genuinely reports 0.
  const activeJobs = { "retention-purge": 0, "datasource-health": 0, "cluster-janitor": 0, "identity-sync": 0, "notification-dispatch": 0 };
  const metricsToken =
    typeof options.metricsToken === "string" && options.metricsToken.length > 0
      ? options.metricsToken
      : process.env.DATAAPI_METRICS_TOKEN || null;

  // Notification outbox (review-06 §3). Channels are built from configuration;
  // a disabled outbox builds none, so nothing can be delivered accidentally.
  const notificationConfig = effectiveConfig.notifications || { enabled: false, channels: {} };
  const NotificationChannels = new Map();
  if (notificationConfig.enabled) {
    for (const [name, channel] of Object.entries(notificationConfig.channels || {})) {
      if (channel.type === "email") {
        // Email needs a real SMTP transport. The deployment may inject one
        // (options.emailTransport); otherwise startup fails instead of silently
        // dropping mail.
        NotificationChannels.set(
          name,
          createEmailChannel({
            from: channel.from,
            to: channel.to,
            subjectPrefix: channel.subjectPrefix,
            transport: options.emailTransport
          })
        );
        continue;
      }
      NotificationChannels.set(
        name,
        createWebhookChannel({ type: channel.type, url: channel.url, allowedHosts: effectiveConfig.allowedHosts })
      );
    }
  }

  /**
   * Aggregate only counts for the business data source pools: the per-id pool
   * detail never becomes a metric label (bounded cardinality by construction).
   */
  function datasourcePoolCounts() {
    if (!datasources || typeof datasources.poolStats !== "function") return null;
    const stats = datasources.poolStats();
    const totals = (stats.pools || []).reduce(
      (accumulator, pool) => ({
        max: accumulator.max + (Number.isInteger(pool.max) ? pool.max : 0),
        totalCount: accumulator.totalCount + (pool.total || 0),
        idleCount: accumulator.idleCount + (pool.idle || 0),
        waitingCount: accumulator.waitingCount + (pool.waiting || 0)
      }),
      { max: 0, totalCount: 0, idleCount: 0, waitingCount: 0 }
    );
    return { ...totals, unconfirmed: Number.isInteger(stats.unconfirmed) ? stats.unconfirmed : 0 };
  }

  function publishMetricsGauges() {
    try {
      servingMetrics.observePools({
        store: typeof store.poolStats === "function" ? store.poolStats() : null,
        coordination: typeof store.coordinationPoolStats === "function" ? store.coordinationPoolStats() : null,
        datasource: datasourcePoolCounts()
      });
    } catch {
      // A scrape must never fail because one counter could not be read.
    }
  }

  // One shared EventBus per instance. When the store provides a cross-instance
  // change channel (PostgreSQL), wrap it for cross-instance MCP notifications
  // and domain events; otherwise keep an in-process memory bus.
  let eventBus = null;
  let hasStoreChangeChannel = false;
  if (typeof store.createChangeChannel === "function") {
    try {
      eventBus = createStoreChangeEventBus(store, { channelName: "dataapi_changes" });
      hasStoreChangeChannel = true;
    } catch (error) {
      eventBus = null;
      if (env.NODE_ENV !== "test") {
        console.warn("[Cluster] cross-instance change channel is unavailable:", error && error.message ? error.message : String(error));
      }
    }
  } else {
    eventBus = createMemoryEventBus();
  }

  const app = createStudioServerApp({
    store,
    identity,
    // Cross-instance change channel (review-08 §2): a tools/list_changed
    // produced by this instance is published so other instances re-broadcast it
    // to their own MCP streams. A single node has no channel and stays local.
    publishChange:
      hasStoreChangeChannel && eventBus
        ? (payload) => {
            const event =
              payload && payload.type === "mcp-tools-changed"
                ? { type: "tools.changed", consumerId: payload.consumerId || null }
                : payload;
            return eventBus.publish(event).catch(() => {});
          }
        : null,
    publication,
    acceptance,
    writeTickets,
    eventBus,
    datasources,
    execution,
    mcp,
    authoringMcp,
    auth,
    config: effectiveConfig,
    role,
    configSource,
    options,
    tls: tlsOptions,
    sharedAuthFailureLimiter,
    clusterStatus: describeCluster,
    // Read-only view of the effective approval policy (review-06 §2): version,
    // hash and source only. The rules themselves are never returned here.
    policyStatus: () => policySummary(approvalPolicy),
    // Full read-only rule list for the workbench (rule ids, roles and counts).
    policyDetail: () =>
      Array.isArray(approvalPolicy.rules)
        ? approvalPolicy.rules.map((rule) => ({
            id: rule.id,
            appliesTo: rule.appliesTo || null,
            outcome: rule.outcome,
            requiredRole: rule.requiredRole || null,
            requiredCount: rule.requiredCount || 0,
            environments: Array.isArray(rule.environments) ? rule.environments.slice() : null
          }))
        : [],
    jobsStatus: describeJobs,
    // Structured JSON access logging (review-07). The HTTP handler emits one
    // bounded, redacted record per request, correlated by traceId.
    logger: structuredLog,
    jobHistory: readJobHistory,
    jobsRun: (name) => triggerScheduledJob(name),
    datasourceHealth: readDatasourceHealth,
    servingMetrics,
    tracing,
    // Internal seam for the consumption-summary caps (see createStudioServerApp).
    invocationSummaryLimits: options.invocationSummaryLimits || null,
    metricsToken,
    publishMetricsGauges,
    retentionStatus: () => retentionView.fn(),
    // Secret *presence* only, resolved once at startup from the configured
    // env names. Never expose values, lengths, or digests.
    secretConfigured: {
      secretKey: Boolean(secretKey),
      paramHashKey: Boolean(paramHashKey)
    },
    isDevInsecure: env.DATAAPI_DEV_INSECURE === "1",
    paramHashKey,
    // Rotation runs through the registry, which owns the encryption boundary.
    keysRotate: (actor) => rotateDatasourceSecrets({ store, datasources, actor })
  });

  const retentionState = {
    timer: null,
    inFlight: null,
    runs: 0,
    lastRunAt: null,
    lastSuccessAt: null,
    lastFailure: null,
    lastError: null
  };

  const ownsStore = !options.store;

  // Subscribe this instance to the shared change channel so a change made on
  // another instance reaches the MCP streams held here (review-08 §2).
  if (hasStoreChangeChannel && eventBus) {
    eventBus
      .subscribe((event) => {
        if (event && (event.type === "tools.changed" || event.type === "mcp-tools-changed")) {
          app.notifyMcpToolsChanged(event.consumerId || null);
        }
      })
      .catch((error) => {
        if (env.NODE_ENV !== "test") {
          console.warn("[Cluster] change-channel subscribe failed; cross-instance notifications are off:", error && error.message);
        }
      });
  }
  const ownsDatasources = !options.datasources;

  // Startup/lifecycle state shared by `listen` and `close`. `closed` is set by
  // close() (or a failed startup) so a listen that is still waiting for the
  // store can never bind afterwards. A *successful* close is remembered so a
  // repeated close is a safe no-op; a failed close is never cached, so it can
  // be retried.
  const state = { closed: false, closedOk: false, closeInFlight: null };

  function stopRetentionTimer() {
    if (retentionState.timer) {
      clearInterval(retentionState.timer);
      retentionState.timer = null;
    }
  }

  /**
   * The protected retention body: the deletes and the matching audit entry are
   * one unit of work inside the caller's transaction. `check(phase)` is the
   * job's real fence - it fails on cancellation, an exhausted budget, or a lost
   * run - and is re-evaluated between the asynchronous steps so a late handler
   * cannot delete after its run stopped being current.
   */
  async function purgeRetentionWindow(actor, check) {
    let purgedInvocations = 0;
    let purgedAudit = 0;
    // retention days == 0 disables the corresponding purge.
    check("purge-invocations");
    if (effectiveConfig.retention?.invocationsDays > 0 && store.invocations?.purgeOlderThan) {
      purgedInvocations = await store.invocations.purgeOlderThan(effectiveConfig.retention.invocationsDays);
    }
    check("purge-audit");
    if (effectiveConfig.retention?.auditEventsDays > 0 && store.auditEvents?.purgeOlderThan) {
      purgedAudit = await store.auditEvents.purgeOlderThan(effectiveConfig.retention.auditEventsDays);
    }
    check("purge-record");
    if (purgedInvocations > 0 || purgedAudit > 0) {
      if (store.auditEvents) {
        await store.auditEvents.create({
          actor,
          action: "retention.purge",
          targetType: "system",
          targetId: "retention",
          summary: `Purged ${purgedInvocations} invocations and ${purgedAudit} audit events`
        });
      }
    }
    return { purgedInvocations, purgedAudit };
  }

  /**
   * The plain retention purge. It is single-flight inside one process and is
   * always invoked through the coordinated wrapper when a job coordinator
   * exists, so it never overlaps its own next tick on any instance.
   *
   * With a `fence` (a coordinated run) the whole purge runs inside the store's
   * fenced task transaction: the job row is locked inside the same transaction,
   * so a takeover either waits for this purge or the purge is rolled back. The
   * unguarded path is used only by a single-instance deployment, which has no
   * shared run to be fenced by.
   */
  async function performRetentionPurge({
    actor = { id: "system", roles: [ROLES.PLATFORM_ADMIN] },
    fence = null
  } = {}) {
    // Single-flight: a slow purge is never overlapped by the next tick.
    if (retentionState.inFlight) return retentionState.inFlight;
    const run = (async () => {
      retentionState.runs += 1;
      try {
        const result = fence
          ? await store.taskTransaction(
              {
                jobName: fence.jobName,
                runId: fence.runId,
                signal: fence.signal,
                timeoutMs: clusterConfig.jobDeadlineMs,
                description: "retention purge"
              },
              (context) => purgeRetentionWindow(actor, (phase) => context.assertAlive(phase))
            )
          : await withTransaction(store, () => purgeRetentionWindow(actor, () => {}));
        retentionState.lastSuccessAt = new Date().toISOString();
        retentionState.lastFailure = null;
        retentionState.lastError = null;
        return { ...result, runs: retentionState.runs, at: retentionState.lastSuccessAt };
      } catch (err) {
        retentionState.lastFailure = { message: err.message, at: new Date().toISOString() };
        retentionState.lastError = err;
        throw err;
      } finally {
        retentionState.lastRunAt = new Date().toISOString();
        retentionState.inFlight = null;
      }
    })();
    retentionState.inFlight = run;
    return run;
  }

  /**
   * Retention purge through the shared job coordinator when one exists, so a
   * cluster runs exactly one purge at a time across all instances. A caller
   * that asks while another instance holds the lock receives the coordinator's
   * "skipped" outcome instead of a second purge.
   */
  async function executeRetentionPurge(actor) {
    if (!jobCoordinator) return performRetentionPurge({ actor });
    return jobCoordinator.runOnce("retention-purge", (context) =>
      performRetentionPurge({
        actor,
        fence: {
          jobName: context.name,
          runId: context.runId,
          signal: context.signal
        }
      })
    );
  }

  // ---------------------------------------------------------------------------
  // Read-only status for the journal and settings surfaces. Every field is a
  // bounded budget or a stable classification; no connection detail, url,
  // secret or driver message is exposed.
  // ---------------------------------------------------------------------------
  function describeCluster() {
    if (!isPostgresStore || !coordination) {
      return {
        enabled: false,
        mode: "single-instance",
        reason: "store-type",
        storeType: store?.kind || "memory",
        shared: { rateLimit: false, authFailure: false, jobs: false },
        note: "SQLite and memory stores keep their bounded single-instance behaviour; no shared state is claimed."
      };
    }
    return {
      enabled: true,
      mode: "postgres-shared",
      reason: "configured",
      storeType: "postgres",
      schema: clusterSchema,
      coordinationPool: typeof coordination.stats === "function" ? coordination.stats() : null,
      budgets: {
        poolMax: clusterConfig.poolMax,
        maxConcurrentJobs: clusterConfig.maxConcurrentJobs,
        connectTimeoutMs: clusterConfig.connectTimeoutMs,
        statementTimeoutMs: clusterConfig.statementTimeoutMs,
        lockTimeoutMs: clusterConfig.lockTimeoutMs,
        closeTimeoutMs: clusterConfig.closeTimeoutMs
      },
      rateLimit: { shared: true, windowMs: RATE_LIMIT_WINDOW_MS },
      authFailure: {
        shared: true,
        limitPerMin: effectiveConfig.limits.authFailureLimitPerMin,
        maxBuckets: effectiveConfig.limits.authFailureMaxBuckets
      },
      health: {
        enabled: clusterConfig.healthIntervalMs > 0,
        intervalMs: clusterConfig.healthIntervalMs,
        batchSize: clusterConfig.healthBatchSize,
        concurrency: clusterConfig.healthConcurrency,
        deadlineMs: clusterConfig.healthDeadlineMs
      },
      scheduler: { running: jobsStarted, timers: jobTimers.length },
      jobBudget: jobCoordinator ? jobCoordinator.budget() : null
    };
  }

  function jobSchedule() {
    const retentionEnabled =
      effectiveConfig.retention?.invocationsDays > 0 || effectiveConfig.retention?.auditEventsDays > 0;
    return [
      {
        name: "retention-purge",
        intervalMs: retentionIntervalMs,
        configured: retentionEnabled,
        description: "Purge invocation records and audit events past the retention window."
      },
      {
        name: "datasource-health",
        intervalMs: clusterConfig.healthIntervalMs,
        // Both entries below operate on the COORDINATION schema: the health
        // results table and the shared rate-limit/authentication/job-history
        // rows only exist alongside a PostgreSQL coordinator. Reporting them as
        // configured without one would advertise a job whose body cannot run,
        // so the interval is not enough here and the flag stays tied to the
        // coordinator. (The scheduler itself no longer is — see
        // startJobScheduler.)
        configured: Boolean(jobCoordinator) && clusterConfig.healthIntervalMs > 0,
        description: "Probe every registered data source through the hardened testConnection path."
      },
      {
        name: "cluster-janitor",
        intervalMs: clusterConfig.janitorIntervalMs,
        configured: Boolean(jobCoordinator) && clusterConfig.janitorIntervalMs > 0,
        description: "Remove expired rate-limit windows, authentication-failure buckets and old job runs."
      },
      {
        name: "identity-sync",
        intervalMs: auth.enabled ? effectiveConfig.identity?.syncIntervalMs || 3600000 : null,
        // Only a runtime with at least one configured provider that can list
        // directory members runs this job; otherwise nothing claims a
        // synchronisation that never happened.
        configured:
          auth.enabled === true &&
          (effectiveConfig.identity?.providers || []).length > 0 &&
          (effectiveConfig.identity?.syncIntervalMs || 3600000) > 0,
        description: "Recompute roles/team and deactivate accounts from the configured identity providers."
      }
      ,
      {
        name: "notification-dispatch",
        intervalMs: notificationConfig.enabled ? notificationConfig.dispatchIntervalMs : null,
        configured: notificationConfig.enabled && NotificationChannels.size > 0 && notificationConfig.dispatchIntervalMs > 0,
        description: "Produce approval/credential reminders and deliver the notification outbox with bounded retries."
      }
    ];
  }

  async function describeJobs() {
    const schedule = jobSchedule();
    if (!jobCoordinator) {
      return {
        mode: "single-instance",
        shared: false,
        schedule: { running: jobsStarted, timers: jobTimers.length },
        jobs: schedule.map((entry) => ({
          ...entry,
          // A single-instance deployment really does schedule these now, so
          // the report says so instead of claiming nothing runs.
          scheduled: Boolean(jobsStarted && entry.configured && entry.intervalMs > 0),
          state: null
        }))
      };
    }
    const states = await jobCoordinator.status();
    const byName = new Map(states.map((row) => [row.name, row]));
    return {
      mode: "postgres-shared",
      shared: true,
      schedule: { running: jobsStarted, timers: jobTimers.length },
      jobs: schedule.map((entry) => ({
        name: entry.name,
        description: entry.description,
        intervalMs: entry.intervalMs,
        configured: entry.configured,
        scheduled: Boolean(jobsStarted && entry.configured && entry.intervalMs > 0),
        state: byName.get(entry.name) || null
      }))
    };
  }

  async function readJobHistory(name, limit) {
    if (!jobCoordinator) return [];
    return jobCoordinator.history(name, { limit });
  }

  /**
   * Run one registered job on demand through the same path the scheduler uses
   * (review-05 §3: an operator must be able to trigger an identity sync instead
   * of waiting for the interval). A name that is not a configured scheduled job
   * is refused: "triggered but silently did nothing" is worse than an error.
   */
  async function triggerScheduledJob(name) {
    const entry = scheduledJobs().find((job) => job.name === name);
    if (!entry) {
      const known = jobSchedule()
        .filter((job) => job.configured && job.intervalMs > 0)
        .map((job) => job.name);
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Job '${name}' is not a configured scheduled job${known.length ? ` (configured: ${known.join(", ")})` : ""}`
      );
    }
    return entry.run();
  }

  async function readDatasourceHealth() {
    if (!datasourceHealthStore) return [];
    return datasourceHealthStore.list();
  }

  const PROBE_CATEGORY_REGEX = /^[a-z][a-z0-9_]*$/;

  function probeCategory(value, fallback = "unreachable") {
    return typeof value === "string" && PROBE_CATEGORY_REGEX.test(value) ? value : fallback;
  }

  function hasConfiguredConnection(datasource) {
    return Boolean(
      datasource &&
        datasource.connection &&
        (datasource.connection.host || datasource.connection.connectionString)
    );
  }

  /**
   * The real data source health job (review-168, review-182 item 5). It probes
   * a bounded batch with bounded concurrency and a whole-round deadline, using
   * the registry's own hardened testConnection path (TLS, host allow-list, DNS
   * pinning, no secret echo). A result is only stored when the connection the
   * probe ran against is still the current one; a partial failure is reported
   * as a failed job run rather than a success.
   */
  async function runHealthCheckJob({ signal, runId, name }) {
    // One round, one total budget: the candidate page, every version read and
    // probe, and every result write draw from the same clock. Nothing new starts
    // once it is gone.
    const round = createHealthRoundDeadline(clusterConfig.healthDeadlineMs, {
      signal,
      label: "data source health round"
    });
    const remainingMs = () => round.remaining();
    const roundOptions = { deadline: round, signal };
    const page = await datasourceHealthStore.nextCandidates({
      limit: clusterConfig.healthBatchSize,
      ...roundOptions
    });
    const summary = {
      // No invented totals: this is the batch actually read and whether more
      // candidates remain for a later round.
      page: { limit: page.limit, returned: page.rows.length, hasMore: page.hasMore },
      totalKnown: false,
      probed: 0,
      healthy: 0,
      unhealthy: 0,
      unconfigured: 0,
      deferred: { deadline: 0, cancelled: 0 },
      notRecorded: { changed: 0, missing: 0, fenced: 0 },
      deadlineExceeded: false,
      cancelled: false,
      results: []
    };

    for (let index = 0; index < page.rows.length; index += clusterConfig.healthConcurrency) {
      if (signal && signal.aborted) {
        summary.cancelled = true;
        summary.deferred.cancelled += page.rows.length - index;
        break;
      }
      if (remainingMs() <= 0) {
        summary.deadlineExceeded = true;
        summary.deferred.deadline += page.rows.length - index;
        break;
      }
      const chunk = page.rows.slice(index, index + clusterConfig.healthConcurrency);
      const outcomes = await Promise.all(
        chunk.map(async (entry) => {
          const id = entry.id;
          if (signal && signal.aborted) return { id, outcome: "deferred-cancelled" };
          if (remainingMs() <= 0) return { id, outcome: "deferred-deadline" };
          if (DISABLED_DATASOURCE_STATUSES.has(entry.status)) return { id, outcome: "deferred-disabled" };
          // Version of the connection the probe is about to use. Everything
          // below is written only if this version is still current.
          const fingerprint = await datasourceHealthStore.readFingerprint(id, roundOptions);
          if (!fingerprint.exists) return { id, outcome: "deferred-missing" };
          if (signal && signal.aborted) return { id, outcome: "deferred-cancelled" };
          if (remainingMs() <= 0) return { id, outcome: "deferred-deadline" };
          // The row (and its decrypted connection) is read inside the same
          // round budget when the store offers the bounded read.
          const full =
            typeof store.datasources.getWithin === "function"
              ? await store.datasources.getWithin(id, round)
              : await store.datasources.get(id);
          // Re-check the lease after every await: a cancelled or superseded run
          // must not write even if its probe just finished.
          if (signal && signal.aborted) return { id, outcome: "deferred-cancelled" };
          if (remainingMs() <= 0) return { id, outcome: "deferred-deadline" };
          if (!hasConfiguredConnection(full)) {
            const recorded = await datasourceHealthStore.record(
              {
                datasourceId: id,
                fingerprint: fingerprint.fingerprint,
                status: "unconfigured",
                errorCategory: "no_connection",
                runId,
                checkedBy: name,
                fenceJob: name
              },
              roundOptions
            );
            return { id, outcome: "unconfigured", recorded: recorded.recorded, reason: recorded.reason };
          }
          // The probe gets exactly what is left of the round - never a clamped
          // minimum that would start a new side effect after the budget is gone.
          let probe;
          try {
            probe = await datasources.testConnection(id, roundOptions);
          } catch (error) {
            if (signal && signal.aborted) return { id, outcome: "deferred-cancelled" };
            probe = {
              ok: false,
              error:
                error && (error.name === "StageTimeoutError" || error.deadlineLabel)
                  ? "timeout"
                  : "unreachable"
            };
          }
          if (probe && probe.error === "cancelled") return { id, outcome: "deferred-cancelled" };
          if (probe && probe.error === "deadline") return { id, outcome: "deferred-deadline" };
          if (signal && signal.aborted) return { id, outcome: "deferred-cancelled" };
          if (remainingMs() <= 0) return { id, outcome: "deferred-deadline" };
          const status = probe && probe.ok ? "healthy" : "unhealthy";
          const category = status === "healthy" ? null : probeCategory(probe && probe.error);
          const recorded = await datasourceHealthStore.record(
            {
              datasourceId: id,
              fingerprint: fingerprint.fingerprint,
              status,
              errorCategory: category,
              runId,
              checkedBy: name,
              fenceJob: name
            },
            roundOptions
          );
          return { id, outcome: status, category, recorded: recorded.recorded, reason: recorded.reason };
        })
      );
      for (const outcome of outcomes) {
        summary.results.push({
          datasourceId: outcome.id,
          status: outcome.outcome,
          ...(outcome.category ? { errorCategory: outcome.category } : {}),
          ...(outcome.recorded === false ? { notRecorded: outcome.reason || "refused" } : {})
        });
        if (outcome.outcome === "healthy" || outcome.outcome === "unhealthy") summary.probed += 1;
        if (outcome.outcome === "healthy") summary.healthy += 1;
        if (outcome.outcome === "unhealthy") summary.unhealthy += 1;
        if (outcome.outcome === "unconfigured") summary.unconfigured += 1;
        if (outcome.outcome === "deferred-deadline") {
          summary.deferred.deadline += 1;
          summary.deadlineExceeded = true;
        }
        if (outcome.outcome === "deferred-cancelled") {
          summary.deferred.cancelled += 1;
          summary.cancelled = true;
        }
        if (outcome.recorded === false) {
          const reason = outcome.reason === "changed" ? "changed" : outcome.reason === "missing" ? "missing" : "fenced";
          summary.notRecorded[reason] += 1;
        }
      }
    }

    if (summary.cancelled || summary.deadlineExceeded || summary.deferred.deadline > 0 || summary.deferred.cancelled > 0) {
      // An unfinished round is a failed round: the remaining probes were not
      // performed and must not be reported as healthy.
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        `Data source health round did not complete (deadline=${summary.deferred.deadline}, cancelled=${summary.deferred.cancelled})`
      );
    }
    if (summary.unhealthy > 0) {
      // A partial failure is a failed health round, never a green one.
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        `Data source health check found ${summary.unhealthy} unhealthy of ${summary.probed} probed`
      );
    }
    return summary;
  }

  const JOB_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

  async function runJanitorJob({ signal }) {
    const deadlineAt = Date.now() + clusterConfig.jobDeadlineMs;
    const check = (phase) => {
      if (signal && signal.aborted) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Cluster janitor was cancelled during ${phase}`, {
          retry: true
        });
      }
      if (Date.now() >= deadlineAt) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Cluster janitor exceeded its budget during ${phase}`, {
          retry: true
        });
      }
    };
    check("start");
    const windows = await sharedRateLimiter.pruneIdle({ graceMs: 0 });
    if (windows.unavailable) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Cluster janitor could not prune rate limit windows", {
        retry: true
      });
    }
    check("rate-limit-windows");
    const authBuckets = await sharedAuthFailureLimiter.pruneIdle(0);
    if (authBuckets.unavailable) {
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        "Cluster janitor could not prune authentication-failure buckets",
        { retry: true }
      );
    }
    check("authentication-failure-buckets");
    const runs = await jobCoordinator.pruneHistory({ olderThanMs: JOB_HISTORY_RETENTION_MS });
    check("job-history");
    return {
      rateLimitWindows: windows.deleted,
      authFailureBuckets: authBuckets.deleted,
      jobRuns: runs.deleted
    };
  }

  function scheduledJobs() {
    /**
     * Produce reminders and deliver the due outbox in one bounded pass. With a
     * coordinator the whole pass is fenced by the advisory lock; without one it
     * runs directly (single-instance deployment).
     */
    async function runNotificationDispatch(context) {
      const alive = (phase) => {
        if (context && typeof context.assertAlive === "function") context.assertAlive(phase);
      };
      alive("notification-reminders");
      const reminders = await enqueueReminders({
        store,
        nowMs: Date.now(),
        config: {
          channel: notificationConfig.reminderChannel,
          maxAttempts: notificationConfig.maxAttempts,
          approvalSlaHours: notificationConfig.approvalSlaHours,
          credentialExpiryWarnDays: notificationConfig.credentialExpiryWarnDays,
          credentialUnusedWarnDays: notificationConfig.credentialUnusedWarnDays
        }
      });
      alive("notification-dispatch");
      const delivered = await dispatchDueNotifications({
        store,
        channels: Object.fromEntries(NotificationChannels),
        nowMs: Date.now(),
        limit: notificationConfig.batchLimit
      });
      alive("notification-commit");
      return { ...reminders, ...delivered };
    }
    /**
     * Run one job body under the cluster coordinator when there is one, or
     * directly when this process is the only instance. The distinction is about
     * WHO may run the job (an advisory lock elects one cluster member), not
     * about whether the job exists: a single-instance deployment has exactly one
     * instance, so it is trivially the elected one and runs the same body with a
     * null context (no liveness assertions to make against a lock it never
     * held).
     */
    function runCoordinated(name, body) {
      if (!jobCoordinator) return Promise.resolve().then(() => body(null));
      return jobCoordinator.runOnce(name, body);
    }
    return [
      { name: "retention-purge", run: () => runJobWithMetrics("retention-purge", () => executeRetentionPurge()) },
      {
        name: "datasource-health",
        run: () => runJobWithMetrics("datasource-health", () => runCoordinated("datasource-health", runHealthCheckJob))
      },
      {
        name: "cluster-janitor",
        run: () => runJobWithMetrics("cluster-janitor", () => runCoordinated("cluster-janitor", runJanitorJob))
      },
      {
        name: "identity-sync",
        run: () =>
          runJobWithMetrics("identity-sync", () =>
            runCoordinated("identity-sync", async (context) => {
              const alive = (phase) => {
                if (context && typeof context.assertAlive === "function") context.assertAlive(phase);
              };
              alive("identity-sync");
              const summary = await auth.syncIdentities({ actor: { id: "system", roles: [ROLES.PLATFORM_ADMIN] } });
              alive("identity-sync-commit");
              if (summary.errors.length > 0) {
                throw new KernelError(
                  CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
                  "identity sync could not reach every configured provider",
                  { retry: true, providers: summary.errors.map((entry) => entry.providerId) }
                );
              }
              return summary;
            })
          )
      },
      {
        name: "notification-dispatch",
        run: () =>
          runJobWithMetrics("notification-dispatch", () =>
            // A cluster runs exactly one dispatcher (the coordinator's advisory
            // lock); a single-instance deployment runs it directly.
            jobCoordinator
              ? jobCoordinator.runOnce("notification-dispatch", runNotificationDispatch)
              : runNotificationDispatch(null)
          )
      }
    ].filter((entry) => {
      const schedule = jobSchedule().find((item) => item.name === entry.name);
      return Boolean(schedule && schedule.configured && schedule.intervalMs > 0);
    });
  }

  /**
   * Record one real scheduled-job outcome for /metrics (review-07 item 1).
   * Only the coordinator's own status vocabulary is published; a thrown error
   * is a failed run, never a silent success.
   */
  function runJobWithMetrics(name, run) {
    const tracked = Object.prototype.hasOwnProperty.call(activeJobs, name);
    if (tracked) {
      activeJobs[name] += 1;
      servingMetrics.setJobsActive(activeJobs);
    }
    return Promise.resolve()
      .then(() => run())
      .then((outcome) => {
        servingMetrics.recordJobRun(name, outcome && outcome.status === "skipped" ? "skipped" : "ran");
        return outcome;
      })
      .catch((error) => {
        servingMetrics.recordJobRun(name, "failed");
        throw error;
      })
      .finally(() => {
        if (tracked) {
          activeJobs[name] = Math.max(0, activeJobs[name] - 1);
          servingMetrics.setJobsActive(activeJobs);
        }
      });
  }

  function startJobScheduler() {
    // No coordinator is required: with one instance this process IS the single
    // instance the lock would have elected, so skipping the scheduler here was
    // what left identity-sync, notification-dispatch, data source health and
    // the janitor with no caller at all on a memory/SQLite deployment.
    if (jobsStarted) return;
    jobsStarted = true;
    for (const entry of scheduledJobs()) {
      const schedule = jobSchedule().find((item) => item.name === entry.name);
      const timer = setInterval(() => {
        Promise.resolve()
          .then(() => entry.run())
          .catch((err) => {
            console.error(`[Jobs] ${entry.name} failed:`, err && err.message ? err.message : String(err));
          });
      }, schedule.intervalMs);
      if (typeof timer.unref === "function") timer.unref();
      jobTimers.push(timer);
    }
  }

  function stopJobScheduler() {
    while (jobTimers.length > 0) clearInterval(jobTimers.pop());
    jobsStarted = false;
  }

  const serverObj = {
    app,
    store,
    identity,
    publication,
    acceptance,
    writeTickets,
    eventBus,
    datasources,
    execution,
    mcp,
    authoringMcp,
    eventBus,
    role,
    config: effectiveConfig,
    executeRetentionPurge,
    /**
     * Run one registered job through the real coordinator (or locally when the
     * deploy is single-instance). Only the registered, configured jobs may be
     * triggered; an unconfigured job such as `identity-sync` is refused rather
     * than reported as something it did not do.
     */
    runScheduledJob: (name) => triggerScheduledJob(name),
    clusterStatus: describeCluster,
    // Effective approval policy summary (version/hash/source only), so a caller
    // can confirm which policy document this process loaded at startup.
    approvalPolicy: policySummary(approvalPolicy),
    // Full read-only rule list for the workbench (ids/roles/counts only).
    approvalPolicyRules: Array.isArray(approvalPolicy.rules)
      ? approvalPolicy.rules.map((rule) => ({
          id: rule.id,
          appliesTo: rule.appliesTo || null,
          outcome: rule.outcome,
          requiredRole: rule.requiredRole || null,
          requiredCount: rule.requiredCount || 0,
          environments: Array.isArray(rule.environments) ? rule.environments.slice() : null
        }))
      : [],
    // Identity runtime surface (review-05 §2): the session manager and the
    // device/OAuth flows, for the workbench, the CLI and operator scripts.
    auth,
    keys: {
      describe: () => (typeof store.describeKeys === "function" ? store.describeKeys() : { configured: false }),
      rotate: (actor) => rotateDatasourceSecrets({ store, datasources, actor })
    },
    /**
     * G5 metrics surface (review-07 item 1). `render()` publishes this
     * process's own pool gauges first, then returns the Prometheus text; the
     * HTTP endpoint applies the authorization boundary before calling it.
     */
    metrics: {
      enabled: true,
      render() {
        publishMetricsGauges();
        return servingMetrics.render();
      },
      snapshot() {
        publishMetricsGauges();
        return { text: servingMetrics.render() };
      },
      // Bounded read-back for tests and the ops evidence: a value that was never
      // written stays null instead of a fabricated 0.
      value: (name, labels) => servingMetrics.registry.value(name, labels),
      histogram: (name, labels) => servingMetrics.registry.histogramSnapshot(name, labels)
    },
    async datasourceHealth() {
      return readDatasourceHealth();
    },
    async jobStatus() {
      return describeJobs();
    },
    jobSchedule,
    /**
     * Live MCP transport counts. An open MCP stream owns a socket and two
     * timers; a disconnect that fails to release them is invisible from the
     * client side, so the server reports what it still holds.
     */
    mcpTransportStats() {
      return typeof app.mcpTransportStats === "function"
        ? app.mcpTransportStats()
        : { sessions: 0, streams: 0, subscriptions: 0 };
    },
    /**
     * The configured trace seam (ADR-0035): the adapter and whether it exports,
     * never a claim that a collector is receiving spans when it is not.
     */
    tracing,
    tracingStatus() {
      return { ...tracing.describe(), available: traceAdapterNames() };
    },
    cluster: {
      enabled: isPostgresStore,
      mode: isPostgresStore ? "postgres-shared" : "single-instance"
    },
    retentionStatus() {
      return {
        runs: retentionState.runs,
        // The periodic work is the job scheduler in both modes; the legacy
        // local timer is only kept in the report for a store that still sets it.
        scheduled: Boolean(retentionState.timer) || jobsStarted,
        inFlight: Boolean(retentionState.inFlight),
        lastRunAt: retentionState.lastRunAt,
        lastSuccessAt: retentionState.lastSuccessAt,
        lastFailure: retentionState.lastFailure
      };
    },
    listen(port, host) {
      // Nothing binds until the store is genuinely usable: `ready` must have
      // resolved and the migration version must be verified. A failed
      // initialisation therefore never occupies the listen port, and its owned
      // resources are released instead of being left behind.
      return startup(port, host);
    },
    async close() {
      state.closed = true;
      // A successful close is final: repeating it must not re-close an already
      // closed store (SQLite would throw) or re-run the HTTP shutdown.
      if (state.closedOk) return;
      // Concurrent close() calls share one attempt so a caller can never
      // observe a half-released instance.
      if (state.closeInFlight) return state.closeInFlight;
      const attempt = performClose();
      state.closeInFlight = attempt;
      try {
        await attempt;
        state.closedOk = true;
      } finally {
        state.closeInFlight = null;
      }
    }
  };

  /**
   * Bind the HTTP server after the readiness gate. Every failure path —
   * readiness rejection, the non-loopback TLS refusal, a synchronous
   * app.listen() throw and an asynchronous EADDRINUSE — releases the owned
   * store/datasources and stops retention before the original startup error is
   * rethrown, so a failed start never leaves a pool or a timer behind.
   */
  async function startup(port, host) {
    try {
      await readyPromise;
      if (state.closed) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Server is closed");
      }
      return await new Promise((resolve, reject) => {
        let settled = false;
        // The error listener is removed on every settle path so repeated calls
        // can never accumulate listeners on the same app.
        const onError = (err) => {
          if (settled) return;
          settled = true;
          app.removeListener("error", onError);
          reject(err);
        };
        const listenHost = host || effectiveConfig.listen?.host || "127.0.0.1";
        const isLoopback = isLoopbackHostName(listenHost);
        if (!isLoopback) {
          const hasTls = Boolean(tlsOptions);
          // trustProxy and behindTls are declarations about the network path,
          // not evidence that this socket is confidential. A non-loopback
          // plaintext listener therefore needs an explicit opt-in; trusting a
          // proxy still does not make the hop to the process TLS.
          const allowInsecure = Boolean(
            options.allowInsecureHttp || effectiveConfig.listen?.allowInsecureHttp
          );
          if (!hasTls && !allowInsecure) {
            return onError(
              new KernelError(
                CODES.SQLAPI_VALIDATION_FAILED,
                `Listening on non-loopback host '${listenHost}' requires TLS or explicit '--allow-insecure-http' / 'listen.allowInsecureHttp: true'; behindTls alone does not authorise a plaintext listener`
              )
            );
          }
        }

        app.once("error", onError);
        try {
          app.listen(port !== undefined ? port : (effectiveConfig.listen?.port || 0), listenHost, () => {
            const addr = app.address();
            const actualPort = typeof addr === "object" ? addr.port : port;
            const scheme = app.tlsEnabled ? "https" : "http";
            const urlHost = listenHost.includes(":") ? `[${listenHost}]` : listenHost;
            const url = `${scheme}://${urlHost}:${actualPort}`;
            try {
              structuredLog.log({
                level: "info",
                code: "server.listen",
                phase: "startup",
                environment: effectiveConfig.environment
              });
            } catch {
              /* logging must never fail startup */
            }
            settled = true;
            app.removeListener("error", onError);
            resolve({
              port: actualPort,
              url,
              tls: Boolean(app.tlsEnabled),
              close: () => new Promise((r) => app.close(r))
            });
          });
        } catch (err) {
          // A synchronous app.listen() failure (bad options/port) takes the
          // same release path as an asynchronous bind error.
          onError(err);
        }
      });
    } catch (error) {
      let shutdownError = null;
      try {
        await serverObj.close();
      } catch (err) {
        shutdownError = err;
      }
      // Retention must never keep ticking after a failed start, even when the
      // resource release itself failed and has to be retried.
      stopRetentionTimer();
      stopJobScheduler();
      if (shutdownError) {
        // Keep the original startup error as the failure the caller sees, but
        // record that the resource release is unconfirmed and retryable.
        if (error && typeof error === "object") {
          error.shutdownError = shutdownError;
          error.shutdownUnconfirmed = true;
        }
        console.error(
          "[Server] Startup failed and owned resources could not be closed; the release is unconfirmed and retryable."
        );
      }
      throw error;
    }
  }

  /**
   * Stop accepting new connections, let in-flight requests finish inside a
   * bounded grace period, then cancel what is left. Idle keep-alive sockets are
   * closed immediately; a genuinely in-flight request (including a long query
   * or a stream) is only destroyed when it did not finish in time.
   */
  function closeHttpBounded(graceMs) {
    return new Promise((resolve) => {
      let settled = false;
      let forceTimer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (forceTimer) clearTimeout(forceTimer);
        resolve();
      };
      try {
        // Open MCP server-to-client streams are ended first: they are long-lived
        // responses, so `close()` alone would wait for them until the force
        // timer instead of draining the ordinary in-flight requests.
        if (typeof app.closeMcpStreams === "function") app.closeMcpStreams();
        if (typeof app.closeManageStreams === "function") app.closeManageStreams();
        app.close(done);
        if (typeof app.closeIdleConnections === "function") app.closeIdleConnections();
        forceTimer = setTimeout(() => {
          if (typeof app.closeAllConnections === "function") app.closeAllConnections();
        }, graceMs);
      } catch {
        done();
      }
    });
  }

  async function performClose() {
      let resourceCloseError = null;
      const closeErrors = [];
      const recordCloseFailure = (label, error) => {
        const wrapped =
          error instanceof KernelError
            ? error
            : new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `${label} could not be closed`, { retry: true });
        closeErrors.push(wrapped);
        if (!resourceCloseError) resourceCloseError = wrapped;
      };
      const budget = closeTimeoutMs;
      // The jobs and their coordination pool are drained before the request
      // pools they share the database with, so an in-flight job is cancelled
      // while its own resources still exist.
      const phaseBudget = Math.max(1000, Math.floor(budget / 2));
      const cleanup = (async () => {
        stopRetentionTimer();
        stopJobScheduler();
        const tasks = [];
        // The retention drain is just one task: a hung purge must not delay the
        // HTTP stop or the other owned resources.
        if (retentionState.inFlight) {
          tasks.push(Promise.resolve(retentionState.inFlight).catch(() => {}));
        }
        // Stop accepting new connections FIRST: releasing a background resource
        // before the listener stops would leave a window that still accepts.
        tasks.push(closeHttpBounded(Math.max(250, Math.min(2000, Math.floor(budget / 4)))));
        // The trace adapter is flushed once the listener has stopped: no span
        // can be opened after this, so this is the last point at which the
        // exported spans are still complete. `shutdown` is synchronous and
        // best-effort (see operations/tracing.js), so a collector that is
        // unreachable cannot hold up the bounded shutdown.
        tasks.push(
          Promise.resolve()
            .then(() => tracing.shutdown())
            .catch(() => {})
        );
        // The shared EventBus / change channel owns a connection and is released in
        // parallel with, but never before, the listener shutdown.
        if (eventBus) {
          tasks.push(
            Promise.resolve()
              .then(() => eventBus.close())
              .catch((err) => recordCloseFailure("Change channel", err))
          );
        }
        // Every owned resource is attempted so one hang cannot prevent the
        // others from being closed; the coordination stack is drained first.
        const jobsDrain = (async () => {
          if (jobCoordinator) {
            await jobCoordinator.close({ timeoutMs: phaseBudget });
          }
          if (coordination) {
            await coordination.close({ timeoutMs: phaseBudget });
          }
        })();
        tasks.push(
          jobsDrain
            .catch((err) => recordCloseFailure("Cluster coordination", err))
            .then(async () => {
              const resources = [];
              if (ownsDatasources && datasources && typeof datasources.close === "function") {
                resources.push(
                  Promise.resolve()
                    .then(() => datasources.close())
                    .catch(() => {
                      recordCloseFailure(
                        "Data source resources",
                        new KernelError(
                          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
                          "Data source resources could not be closed",
                          { retry: true }
                        )
                      );
                    })
                );
              }
              if (ownsStore && store && typeof store.close === "function") {
                resources.push(
                  Promise.resolve()
                    .then(() => store.close())
                    .catch(() => {
                      recordCloseFailure(
                        "Store",
                        new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Store could not be closed", {
                          retry: true
                        })
                      );
                    })
                );
              }
              await Promise.allSettled(resources);
            })
        );
        await Promise.allSettled(tasks);
      })();
      const bounded = await withTimeout(cleanup, budget, "server close")
        .then(() => true)
        .catch(() => false);
      if (!bounded) {
        recordCloseFailure(
          "Server resources",
          new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            "Server resources could not be closed within the deadline",
            { retry: true }
          )
        );
      }
      if (resourceCloseError) {
        // Every observed close failure is preserved on the primary failure, so
        // a reporter never has to guess what else did not end.
        if (closeErrors.length > 1) {
          Object.defineProperty(resourceCloseError, "closeErrors", {
            value: closeErrors,
            enumerable: false,
            configurable: true
          });
        }
        throw resourceCloseError;
      }
  }

  const CLUSTER_TABLES = [
    "cluster_rate_limit_windows",
    "cluster_jobs",
    "cluster_auth_failure_buckets",
    "cluster_datasource_health"
  ];

  /**
   * Prove the coordination schema is really there before any request can be
   * served. The store's own `isMigrated()` only knows the registry it was built
   * with (an injected store carries its own), so the server verifies the tables
   * it is about to use through the coordination pool itself.
   */
  async function verifyClusterSchema() {
    let client = null;
    try {
      client = await withTimeout(coordination.pool.connect(), clusterConfig.connectTimeoutMs, "cluster connect");
      const names = CLUSTER_TABLES.map((table) => `"${clusterSchema}"."${table}"`);
      const result = await withTimeout(
        client.query(
          `SELECT ${names.map((_, index) => `to_regclass($${index + 1}) AS t${index}`).join(", ")}`,
          names
        ),
        clusterConfig.statementTimeoutMs,
        "cluster schema probe"
      );
      const row = result.rows[0] || {};
      const missing = CLUSTER_TABLES.filter((_, index) => row[`t${index}`] === null || row[`t${index}`] === undefined);
      if (missing.length > 0) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          `Cluster coordination tables are missing from schema '${clusterSchema}': ${missing.join(", ")}. Run the store migrations before serving.`
        );
      }
      return true;
    } catch (error) {
      if (error instanceof KernelError) throw error;
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        "Cluster coordination schema could not be verified",
        { retry: true }
      );
    } finally {
      if (client) {
        try {
          client.release();
        } catch {
          // The pool discarded the connection; the verification result stands.
        }
      }
    }
  }

  // Readiness gate: the store version and the coordination schema are verified
  // before any job is scheduled or a port is bound, so a store whose
  // initialisation failed never starts purging or serving.
  const readyPromise = (async () => {
    if (store && store.ready && typeof store.ready.then === "function") {
      await store.ready;
    }
    if (typeof store?.isMigrated === "function") {
      // isMigrated() may be synchronous (memory/sqlite/postgres) or a promise;
      // both are awaited so a pending check can never be read as "true".
      const migrated = await store.isMigrated();
      if (!migrated) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          "Store schema is not migrated to the version required by this build"
        );
      }
    }
    if (isPostgresStore) {
      await verifyClusterSchema();
    }
    if (state.closed) return false;

    const retentionEnabled =
      (effectiveConfig.retention?.invocationsDays > 0) || (effectiveConfig.retention?.auditEventsDays > 0);

    {
      // Every instance offers to run each configured job; with a coordinator
      // the session advisory lock elects one, and without one this process is
      // the only candidate so the same body runs directly. The initial runs are
      // chained rather than fired at once, so a one-job budget does not skip the
      // later ones as "budget" on the very first round.
      const initialRuns = (async () => {
        for (const entry of scheduledJobs()) {
          try {
            await entry.run();
          } catch (err) {
            console.error(`[Jobs] initial ${entry.name} failed:`, err && err.message ? err.message : String(err));
          }
        }
      })();
      initialRuns.catch(() => {});
      if (!retentionEnabled) {
        // Retention is off the schedule, but the startup purge still runs once
        // so a deployment that just turned the window down does not wait a day
        // to apply it.
        executeRetentionPurge().catch((err) => {
          console.error("[Retention] initial purge failed:", err.message);
        });
      }
      startJobScheduler();
    }
    return true;
  })();
  // A failed initialisation must not surface as an unhandled rejection; the
  // error still reaches `listen` because that awaits the same promise.
  readyPromise.catch(() => {});
  // Exposed so callers (CLI, tests) can await the same readiness gate that
  // `listen` uses without binding a port.
  serverObj.ready = readyPromise;

  return serverObj;
}

module.exports = {
  createStudioServer,
  createStoreFromConfig,
  resolveSecretEnv,
  validateServerSecrets,
  createMemoryStore,
  createIdentityService,
  createPublicationService,
  createDataSourceRegistry,
  createExecutionService,
  createAcceptanceService,
  createWriteTicketService,
  createMcpService,
  createAuthoringMcpService
};
