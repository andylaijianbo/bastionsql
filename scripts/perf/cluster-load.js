#!/usr/bin/env node
"use strict";

/**
 * G2 real performance baseline (review-03 §4, review-191).
 *
 *   node scripts/perf/cluster-load.js --embedded --scenario normal --concurrency 4 --duration 3000 --out docs/perf/x.json
 *
 * The load runs against real Studio HTTP instances over one real PostgreSQL
 * schema, with a real PostgreSQL business data source behind the served API.
 * Every number in the report comes from the raw samples this run collected; the
 * report is recomputable from the raw JSON with `--recompute`.
 *
 * It never points at a user's server and never falls back to a mock: without
 * `--embedded` a test PostgreSQL url must be configured, and without one the
 * run fails.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const {
  TEST_PG_URL_ENV,
  applyWindowsHidePatch,
  parsePostgresUrl,
  redactPostgresUrl,
  startEmbeddedPostgres
} = require("../lib/postgres-harness");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { createStudioServer } = require("../../src/server");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

const REPO_ROOT = path.resolve(__dirname, "../..");
const SERVICE_SOURCE_FILES = [
  "src/server/index.js",
  "src/server/http/index.js",
  "src/server/execution/index.js",
  "src/server/datasource/index.js",
  "src/server/store/postgres.js",
  "src/server/cluster/rate-limit.js",
  "src/server/cluster/jobs.js",
  "src/server/cluster/health.js",
  "scripts/perf/cluster-load.js"
];
const MAX_CONCURRENCY = 64;
const MAX_INSTANCES = 8;
const MAX_DURATION_MS = 600000;
const MAX_WARMUP_MS = 60000;
const REQUEST_TIMEOUT_MS = 5000;
const POOL_SAMPLE_INTERVAL_MS = 250;
const SCENARIOS = new Set(["normal", "throttled"]);
// A throttled run needs a quota small enough that the shared window really
// exhausts inside the measurement stage.
const DEFAULT_THROTTLED_LIMIT_PER_MIN = 30;
const DEFAULT_NORMAL_LIMIT_PER_MIN = 60000;
const EXIT_USAGE = 2;
const EXIT_FAILED = 1;

class UsageError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowMs = () => Number(process.hrtime.bigint() / 1000000n);
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex").toUpperCase();

function readInteger(value, name, min, max) {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) {
    throw new UsageError(`${name} must be a positive integer`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new UsageError(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

/** Strict CLI parsing: an unknown flag is refused, never ignored. */
function parseArgs(argv) {
  const args = {
    help: false,
    embedded: false,
    recompute: null,
    instances: 2,
    concurrency: 4,
    durationMs: 3000,
    warmupMs: 500,
    scenario: "normal",
    rateLimitPerMin: null,
    out: null
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new UsageError(`${flag} requires a value`);
      return argv[index];
    };
    switch (flag) {
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--embedded":
        args.embedded = true;
        break;
      case "--recompute":
        args.recompute = value();
        break;
      case "--instances":
        args.instances = readInteger(value(), "--instances", 1, MAX_INSTANCES);
        break;
      case "--concurrency":
        args.concurrency = readInteger(value(), "--concurrency", 1, MAX_CONCURRENCY);
        break;
      case "--duration":
        args.durationMs = readInteger(value(), "--duration", 200, MAX_DURATION_MS);
        break;
      case "--warmup":
        args.warmupMs = readInteger(value(), "--warmup", 0, MAX_WARMUP_MS);
        break;
      case "--scenario": {
        const scenario = value();
        if (!SCENARIOS.has(scenario)) throw new UsageError(`--scenario must be one of ${[...SCENARIOS].join(", ")}`);
        args.scenario = scenario;
        break;
      }
      case "--rate-limit":
        args.rateLimitPerMin = readInteger(value(), "--rate-limit", 1, 1000000);
        break;
      case "--out":
        args.out = value();
        break;
      default:
        throw new UsageError(`unknown argument '${flag}'`);
    }
  }
  if (args.recompute) return args;
  if (args.instances < 2) {
    throw new UsageError("--instances must be at least 2: the baseline is a multi-instance measurement");
  }
  if (args.rateLimitPerMin === null) {
    args.rateLimitPerMin =
      args.scenario === "throttled" ? DEFAULT_THROTTLED_LIMIT_PER_MIN : DEFAULT_NORMAL_LIMIT_PER_MIN;
  }
  if (args.scenario === "throttled" && args.rateLimitPerMin > 1000) {
    throw new UsageError("--scenario throttled needs a small --rate-limit to be predictable");
  }
  return args;
}

function usage() {
  return [
    "Usage: node scripts/perf/cluster-load.js [options]",
    "",
    "  --scenario normal|throttled   load profile (default normal)",
    "  --instances <2..8>            real HTTP instances sharing one schema (default 2)",
    "  --concurrency <1..64>         bounded workers (default 4)",
    "  --duration <ms>               measured stage length (default 3000)",
    "  --warmup <ms>                 warmup before measuring (default 500)",
    "  --rate-limit <n>              binding quota per minute (scenario default)",
    "  --out <path>                  raw JSON output path (default docs/perf/raw-<scenario>.json)",
    "  --embedded                    start an owned embedded PostgreSQL cluster",
    "  --recompute <raw.json>        recompute the summary from an existing raw report",
    "  --help                        print this text and exit without starting anything",
    "",
    `Without --embedded, ${TEST_PG_URL_ENV} must point at a real test PostgreSQL server.`
  ].join("\n");
}

function percentile(sortedValues, fraction) {
  if (sortedValues.length === 0) return null;
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(fraction * sortedValues.length) - 1));
  return sortedValues[index];
}

/**
 * One deterministic summary over one array of raw samples. The same function
 * computes the shipped report and the `--recompute` output.
 */
function summarize(samples, stage) {
  const driven = samples.filter((sample) => sample.phase === stage);
  const instant = (status) => driven.filter((sample) => sample.status === status);
  const success = driven.filter((sample) => sample.ok);
  const throttled = instant(429);
  const unexpected = driven.filter((sample) => !sample.ok && sample.status !== 429);
  const latencies = (list) => list.map((sample) => sample.latencyMs).sort((left, right) => left - right);
  const successLatencies = latencies(success);
  const throttleLatencies = latencies(throttled);
  const instances = {};
  for (const sample of driven) {
    const key = String(sample.instance);
    instances[key] = instances[key] || { requests: 0, success: 0, throttled: 0, unexpected: 0 };
    instances[key].requests += 1;
    if (sample.ok) instances[key].success += 1;
    else if (sample.status === 429) instances[key].throttled += 1;
    else instances[key].unexpected += 1;
  }
  const rate = (count) => (driven.length === 0 ? null : Number(((count / driven.length) * 100).toFixed(4)));
  return {
    requests: driven.length,
    success: success.length,
    throttled: throttled.length,
    unexpected: unexpected.length,
    unexpectedCategories: [...new Set(unexpected.map((sample) => sample.category))].sort(),
    successRatePercent: rate(success.length),
    throttledRatePercent: rate(throttled.length),
    unexpectedRatePercent: rate(unexpected.length),
    latencyMs: {
      note: "nearest-rank percentiles over the samples of this stage; null means no sample",
      success: {
        count: successLatencies.length,
        p50: percentile(successLatencies, 0.5),
        p95: percentile(successLatencies, 0.95),
        max: successLatencies.length ? successLatencies[successLatencies.length - 1] : null
      },
      throttled: {
        count: throttleLatencies.length,
        p50: percentile(throttleLatencies, 0.5),
        p95: percentile(throttleLatencies, 0.95),
        max: throttleLatencies.length ? throttleLatencies[throttleLatencies.length - 1] : null
      }
    },
    retryAfter: {
      present: throttled.filter((sample) => sample.retryAfter !== null).length,
      minSeconds: throttled.length
        ? Math.min(...throttled.map((sample) => (sample.retryAfter === null ? Infinity : sample.retryAfter)))
        : null
    },
    perInstance: instances
  };
}

function sourceHash() {
  const entries = SERVICE_SOURCE_FILES.map((relative) => {
    const absolute = path.join(REPO_ROOT, relative);
    return `${relative}:${sha256(fs.readFileSync(absolute))}`;
  });
  return { algorithm: "sha256-of-sorted-path-hashes", files: SERVICE_SOURCE_FILES, hash: sha256(entries.sort().join("\n")) };
}

function requireTestPostgresUrl(env = process.env) {
  const url = env[TEST_PG_URL_ENV];
  if (!url) {
    throw new Error(
      `${TEST_PG_URL_ENV} is not configured. Pass --embedded to start an owned PostgreSQL cluster, or export a test url.`
    );
  }
  return url;
}

function clientConfig(url) {
  const parsed = parsePostgresUrl(url);
  return {
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    user: parsed.user,
    password: parsed.password,
    ...(parsed.ssl ? { ssl: true } : {})
  };
}

function randomSchema() {
  return `dataapi_perf_${crypto.randomBytes(6).toString("hex")}`;
}

async function createIsolatedSchema(executor, schema, rows) {
  await executor.query(`CREATE SCHEMA "${schema}"`);
  await executor.query(`CREATE TABLE "${schema}".perf_rows (id serial PRIMARY KEY, name text NOT NULL, note text)`);
  for (const row of rows) {
    await executor.query(`INSERT INTO "${schema}".perf_rows (name, note) VALUES ($1, $2)`, [row.name, row.note]);
  }
}

/**
 * One bounded worker pool: `concurrency` workers each drive one request at a
 * time until the stage deadline passes. No request is started after the
 * deadline, and the stage returns only after every in-flight request settled.
 */
async function driveStage({ stage, durationMs, concurrency, urls, path: route, token, expectRows }) {
  const samples = [];
  const started = nowMs();
  const deadline = started + durationMs;
  let nextInstance = 0;
  const collect = async () => {
    while (nowMs() < deadline) {
      const instance = nextInstance % urls.length;
      nextInstance += 1;
      const requestStartedAt = nowMs();
      const sample = {
        phase: stage,
        instance,
        tRelMs: Number((requestStartedAt - started).toFixed(3)),
        latencyMs: null,
        status: 0,
        ok: false,
        category: null,
        retryAfter: null
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(`${urls[instance]}${route}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal
        });
        sample.status = response.status;
        const retryAfter = response.headers.get("retry-after");
        sample.retryAfter = retryAfter === null ? null : Number(retryAfter);
        const body = await response.json().catch(() => null);
        if (response.status === 200) {
          const rows = body && Array.isArray(body.data) ? body.data : null;
          if (!rows || rows.length !== expectRows) {
            sample.category = "payload-mismatch";
          } else {
            sample.ok = true;
          }
        } else if (response.status === 429) {
          sample.category = "rate-limited";
        } else {
          sample.category = `http-${response.status}`;
        }
      } catch (error) {
        sample.category = error && error.name === "AbortError" ? "request-timeout" : "network";
      } finally {
        clearTimeout(timer);
      }
      sample.latencyMs = Number((nowMs() - requestStartedAt).toFixed(3));
      samples.push(sample);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, collect));
  return samples;
}

/** Bounded, read-only observation of this run's own connections and pools. */
async function samplePools(executor, servers, applicationNames) {
  const observation = { atMs: Date.now(), instances: [], pg: null };
  for (let index = 0; index < servers.length; index += 1) {
    const server = servers[index];
    let datasourcePools = null;
    try {
      datasourcePools = typeof server.datasources.poolStats === "function" ? server.datasources.poolStats() : null;
    } catch (error) {
      datasourcePools = { error: "pool-stats-unavailable" };
    }
    observation.instances.push({
      index,
      storePool: server.store.poolStats(),
      coordinationPool: server.clusterStatus().coordinationPool,
      jobBudget: server.clusterStatus().jobBudget,
      datasourcePools
    });
  }
  const rows = await executor.query(
    `SELECT application_name, count(*)::int AS total,
            count(*) FILTER (WHERE state = 'active')::int AS active
       FROM pg_stat_activity
      WHERE application_name = ANY($1::text[])
      GROUP BY application_name
      ORDER BY application_name`,
    [applicationNames]
  );
  observation.pg = {
    // Only this run's own application names are counted: no other session's
    // details are read.
    ownedApplicationNames: applicationNames,
    byApplication: rows.rows
  };
  return observation;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  if (args.recompute) {
    const raw = JSON.parse(fs.readFileSync(args.recompute, "utf8"));
    const recomputed = {
      recomputedFrom: path.resolve(args.recompute),
      command: raw.command,
      startedAt: raw.startedAt,
      scenarios: raw.scenarios.map((scenario) => ({
        args: scenario.args,
        checks: scenario.checks,
        warmup: summarize(raw.rawSamples, "warmup"),
        measured: summarize(raw.rawSamples, "measured")
      }))
    };
    console.log(JSON.stringify(recomputed, null, 2));
    return 0;
  }

  // Ephemeral credentials for this run's own isolated schema only; they are
  // never written to the report.
  process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || crypto.randomBytes(32).toString("base64url");
  process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || crypto.randomBytes(32).toString("base64url");
  applyWindowsHidePatch();

  const startedAt = new Date().toISOString();
  const serverSecretNames = ["DATAAPI_SECRET_KEY", "DATAAPI_PARAM_HASH_KEY"];
  const startedClock = nowMs();
  let embedded = null;
  let adminPool = null;
  let schema = null;
  const stores = [];
  const servers = [];
  const urls = [];
  const cleanupErrors = [];
  const applicationNames = [];
  let report = null;
  let runError = null;

  try {
    const url = args.embedded ? null : requireTestPostgresUrl();
    if (args.embedded) {
      embedded = await startEmbeddedPostgres({});
    }
    const connectionUrl = embedded ? embedded.url : url;
    const pgConfig = clientConfig(connectionUrl);
    adminPool = new Pool({ ...pgConfig, max: 4, application_name: "dataapi-perf-admin" });
    applicationNames.push("dataapi-perf-admin");
    const serverVersion = (await adminPool.query("SHOW server_version")).rows[0].server_version;

    schema = randomSchema();
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    await adminPool.query(`CREATE TABLE "${schema}".perf_rows (id serial PRIMARY KEY, name text NOT NULL, note text)`);
    const seedRows = Array.from({ length: 5 }, (_value, index) => ({
      name: `perf-row-${index + 1}`,
      note: `baseline row ${index + 1}`
    }));
    for (const row of seedRows) {
      await adminPool.query(`INSERT INTO "${schema}".perf_rows (name, note) VALUES ($1, $2)`, [row.name, row.note]);
    }

    for (let index = 0; index < args.instances; index += 1) {
      stores.push(
        createPostgresStore({
          schema,
          pool: pgConfig,
          max: 5,
          applicationName: `dataapi-perf-${index}`
        })
      );
      applicationNames.push(`dataapi-perf-${index}`);
    }
    await Promise.all(stores.map((store) => store.ready));
    for (let index = 0; index < stores.length; index += 1) {
      const server = createStudioServer({
        store: stores[index],
        allowedHosts: [pgConfig.host],
        config: {
          cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 },
          retention: { invocationsDays: 0, auditEventsDays: 0 }
        },
        retentionIntervalMs: 3600000
      });
      servers.push(server);
      urls.push((await server.listen(0, "127.0.0.1")).url);
    }
    // Let the startup coordination round settle so the measured stage is not
    // competing with it.
    for (const server of servers) {
      const deadline = Date.now() + 15000;
      for (;;) {
        const budget = server.clusterStatus().jobBudget;
        if (!budget || budget.active === 0) break;
        if (Date.now() > deadline) throw new Error("the initial coordinated job round did not settle");
        await sleep(50);
      }
    }

    const [instanceA] = servers;
    const adminActor = {
      id: "perf-admin",
      roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
      team: "platform"
    };
    await instanceA.identity.bootstrapAdmin({ id: adminActor.id });
    const definition = {
      api: {
        name: "Perf Rows",
        description: "Performance baseline probe",
        path: "/perf-rows",
        method: "GET",
        operation: "SELECT",
        dataSource: "perf-ds",
        limits: { maxRows: 20, timeoutMs: 2000 }
      },
      sql: `SELECT id, name FROM "${schema}".perf_rows ORDER BY id`,
      params: [],
      fields: [
        { name: "id", type: "INTEGER", permission: "Allowed" },
        { name: "name", type: "TEXT", permission: "Allowed" }
      ]
    };
    const registry = require("../../src/server/datasource").createDataSourceRegistry(instanceA.store, {
      allowedHosts: [pgConfig.host]
    });
    try {
      await registry.register({
        id: "perf-ds",
        name: "Perf live PostgreSQL",
        dialect: "postgresql",
        connection: { connectionString: connectionUrl }
      });
    } finally {
      await registry.close();
    }
    const proposed = await instanceA.publication.propose({
      apiId: "perf-api",
      definition,
      proposedBy: { id: adminActor.id, roles: [ROLES.DEVELOPER_OWNER], team: "platform" }
    });
    await instanceA.publication.activate({ candidateId: proposed.candidate.id, actor: adminActor });
    await instanceA.store.consumers.create({ id: "perf-consumer", name: "Perf Consumer" });
    const credential = await instanceA.identity.issueConsumerCredential("perf-consumer");
    const token = credential.rawToken || credential.rawSecret;
    await instanceA.store.bindings.create({
      consumerId: "perf-consumer",
      apiId: "perf-api",
      environment: "prod",
      allowedFields: ["id", "name"],
      rateLimitPerMin: args.rateLimitPerMin
    });
    const clusterStatus = instanceA.clusterStatus();
    if (clusterStatus.mode !== "postgres-shared") {
      throw new Error(`the baseline needs the shared coordination mode, got '${clusterStatus.mode}'`);
    }

    const stageConfig = {
      urls,
      path: "/svc/perf-rows",
      token,
      expectRows: seedRows.length
    };
    const rawSamples = [];
    if (args.warmupMs > 0) {
      rawSamples.push(
        ...(await driveStage({ stage: "warmup", durationMs: args.warmupMs, concurrency: args.concurrency, ...stageConfig }))
      );
    }
    const observations = [];
    const sampler = setInterval(() => {
      samplePools(adminPool, servers, applicationNames)
        .then((observation) => observations.push(observation))
        .catch(() => {});
    }, POOL_SAMPLE_INTERVAL_MS);
    sampler.unref();
    try {
      rawSamples.push(
        ...(await driveStage({
          stage: "measured",
          durationMs: args.durationMs,
          concurrency: args.concurrency,
          ...stageConfig
        }))
      );
    } finally {
      clearInterval(sampler);
    }
    observations.push(await samplePools(adminPool, servers, applicationNames));

    const warmupSummary = summarize(rawSamples, "warmup");
    const measuredSummary = summarize(rawSamples, "measured");
    const perInstance = measuredSummary.perInstance;
    // The shared sliding window is consumed by both stages, so the whole-run
    // quota is what can be checked against the configured limit.
    const quota = {
      requests: rawSamples.length,
      success: rawSamples.filter((sample) => sample.ok).length,
      throttled: rawSamples.filter((sample) => sample.status === 429).length,
      unexpected: rawSamples.filter((sample) => !sample.ok && sample.status !== 429).length,
      limitPerMin: args.rateLimitPerMin,
      windowMs: clusterStatus.rateLimit.windowMs
    };
    const checks = [
      { name: "two-instances-have-success", pass: Object.values(perInstance).filter((entry) => entry.success > 0).length >= 2, detail: perInstance },
      {
        name: args.scenario === "normal" ? "no-unexpected-429" : "throttled-is-expected",
        pass: args.scenario === "normal" ? measuredSummary.throttled === 0 : measuredSummary.throttled > 0,
        detail: { throttled: measuredSummary.throttled }
      },
      { name: "no-unexpected-errors", pass: measuredSummary.unexpected === 0, detail: measuredSummary.unexpectedCategories },
      { name: "successful-samples-present", pass: measuredSummary.success > 0, detail: { success: measuredSummary.success } },
      {
        name: "shared-quota-not-exceeded",
        pass: quota.success <= args.rateLimitPerMin,
        detail: { success: quota.success, limitPerMin: args.rateLimitPerMin }
      },
      {
        name: "shared-quota-observed",
        pass:
          args.scenario === "normal"
            ? quota.throttled === 0
            : quota.success === args.rateLimitPerMin && quota.throttled > 0,
        detail: quota
      },
      {
        name: "retry-after-valid",
        pass: measuredSummary.throttled === 0 || (measuredSummary.retryAfter.present === measuredSummary.throttled && measuredSummary.retryAfter.minSeconds >= 1),
        detail: measuredSummary.retryAfter
      }
    ];
    const failedChecks = checks.filter((check) => !check.pass);

    report = {
      kind: "dataapi-studio-g2-cluster-load-baseline",
      version: 1,
      startedAt,
      finishedAt: new Date().toISOString(),
      elapsedMs: Number((nowMs() - startedClock).toFixed(3)),
      command: process.argv.join(" "),
      environment: {
        os: `${os.type()} ${os.release()} ${os.arch()}`,
        platform: process.platform,
        cpuModel: os.cpus()[0] ? os.cpus()[0].model : null,
        logicalCpuCount: os.cpus().length,
        totalMemoryBytes: os.totalmem(),
        nodeVersion: process.version,
        postgresServerVersion: serverVersion,
        postgresServerTarget: embedded ? "embedded-owned-cluster" : "external-test-cluster-url",
        databaseKind: "postgresql",
        secretEnvironmentNamesUsed: serverSecretNames,
        credentialsWrittenToReport: false
      },
      source: sourceHash(),
      config: {
        args,
        cluster: {
          mode: clusterStatus.mode,
          rateLimitWindowMs: clusterStatus.rateLimit.windowMs,
          budgets: clusterStatus.budgets
        },
        apiLimits: definition.api.limits,
        binding: { environment: "prod", rateLimitPerMin: args.rateLimitPerMin, allowedFields: ["id", "name"] }
      },
      poolObservations: observations,
      scenarios: [
        {
          args: {
            scenario: args.scenario,
            instances: args.instances,
            concurrency: args.concurrency,
            durationMs: args.durationMs,
            warmupMs: args.warmupMs,
            rateLimitPerMin: args.rateLimitPerMin
          },
          checks,
          quota,
          warmup: warmupSummary,
          measured: measuredSummary
        }
      ],
      rawSamples
    };
    if (failedChecks.length > 0) {
      runError = new Error(`load checks failed: ${failedChecks.map((check) => check.name).join(", ")}`);
    }
  } catch (error) {
    runError = error;
  } finally {
    for (const server of servers.reverse()) {
      try {
        await server.close();
      } catch (error) {
        cleanupErrors.push(`server close: ${error.message}`);
      }
    }
    for (const store of stores.reverse()) {
      try {
        await store.close();
      } catch (error) {
        cleanupErrors.push(`store close: ${error.message}`);
      }
    }
    if (adminPool) {
      try {
        if (schema) await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } catch (error) {
        cleanupErrors.push(`schema drop: ${error.message}`);
      }
    }
    if (adminPool) {
      try {
        await adminPool.end();
      } catch (error) {
        cleanupErrors.push(`admin pool end: ${error.message}`);
      }
    }
    if (embedded) {
      try {
        await embedded.stop();
      } catch (error) {
        cleanupErrors.push(`embedded postgres stop: ${error.message}`);
      }
    }
  }

  if (cleanupErrors.length > 0) {
    console.error(`[perf] cleanup failed: ${cleanupErrors.join("; ")}`);
    if (!runError) runError = new Error("cleanup failed");
  }
  if (report) {
    const out = args.out || path.join(REPO_ROOT, "docs", "perf", `raw-${args.scenario}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`[perf] raw report: ${out}`);
    const measured = report.scenarios[0].measured;
    console.log(
      `[perf] ${args.scenario}: ${measured.requests} requests, ${measured.success} 2xx, ${measured.throttled} 429, ` +
        `${measured.unexpected} unexpected, p50 ${measured.latencyMs.success.p50}ms, p95 ${measured.latencyMs.success.p95}ms`
    );
  }
  if (runError) {
    console.error(`[perf] failed: ${runError.message}`);
    return EXIT_FAILED;
  }
  console.log("PERF_RUN_COMPLETE");
  return 0;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      if (error instanceof UsageError) {
        console.error(`[perf] ${error.message}\n\n${usage()}`);
        process.exitCode = EXIT_USAGE;
        return;
      }
      console.error(`[perf] ${error && error.stack ? error.stack : error}`);
      process.exitCode = EXIT_FAILED;
    });
}

module.exports = { parseArgs, percentile, summarize, usage, UsageError };
