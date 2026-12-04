"use strict";

// Review-191 coverage for the performance entry point: strict CLI handling,
// the pure summary functions, and the real failure behaviour when no test
// PostgreSQL is configured (never a silent mock, never a fake success).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseArgs, percentile, summarize, UsageError } = require("../../scripts/perf/cluster-load");

const SCRIPT = path.resolve(__dirname, "../../scripts/perf/cluster-load.js");

function runCli(args, env = {}) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.DATAAPI_TEST_PG_URL;
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: path.resolve(__dirname, "../.."),
    env: childEnv,
    encoding: "utf8",
    windowsHide: true
  });
}

test("the CLI parses the documented options and defaults", () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.instances, 2);
  assert.equal(defaults.concurrency, 4);
  assert.equal(defaults.durationMs, 3000);
  assert.equal(defaults.scenario, "normal");
  assert.equal(defaults.rateLimitPerMin, 60000);
  const explicit = parseArgs(["--scenario", "throttled", "--instances", "3", "--concurrency", "8", "--duration", "5000", "--warmup", "750"]);
  assert.equal(explicit.scenario, "throttled");
  assert.equal(explicit.instances, 3);
  assert.equal(explicit.concurrency, 8);
  assert.equal(explicit.durationMs, 5000);
  assert.equal(explicit.warmupMs, 750);
  assert.equal(explicit.rateLimitPerMin, 30, "the throttled scenario needs a small default quota");
});

test("the CLI refuses unknown, malformed and out-of-range arguments", () => {
  const cases = [
    ["--unknown"],
    ["--instances"],
    ["--instances", "1"],
    ["--instances", "9"],
    ["--concurrency", "0"],
    ["--concurrency", "65"],
    ["--duration", "10"],
    ["--duration", "abc"],
    ["--warmup", "-5"],
    ["--scenario", "fast"],
    ["--rate-limit", "0"],
    ["--scenario", "throttled", "--rate-limit", "5000"]
  ];
  for (const args of cases) {
    assert.throws(() => parseArgs(args), UsageError, `arguments must be refused: ${args.join(" ")}`);
  }
});

test("percentiles and the summary are honest about empty stages", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([5], 0.5), 5);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  assert.equal(percentile([1, 2, 3, 4], 0.95), 4);
  const summary = summarize(
    [
      { phase: "measured", instance: 0, latencyMs: 10, status: 200, ok: true, category: null, retryAfter: null },
      { phase: "measured", instance: 1, latencyMs: 30, status: 429, ok: false, category: "rate-limited", retryAfter: 12 },
      { phase: "measured", instance: 1, latencyMs: 20, status: 500, ok: false, category: "http-500", retryAfter: null }
    ],
    "measured"
  );
  assert.equal(summary.requests, 3);
  assert.equal(summary.success, 1);
  assert.equal(summary.throttled, 1);
  assert.equal(summary.unexpected, 1);
  assert.deepEqual(summary.unexpectedCategories, ["http-500"]);
  assert.equal(summary.latencyMs.success.p50, 10);
  assert.equal(summary.latencyMs.throttled.p50, 30);
  assert.equal(summary.retryAfter.present, 1);
  assert.equal(summary.retryAfter.minSeconds, 12);
  assert.equal(summary.perInstance["0"].success, 1);
  assert.equal(summary.perInstance["1"].unexpected, 1);

  const empty = summarize([], "warmup");
  assert.equal(empty.requests, 0);
  assert.equal(empty.successRatePercent, null, "no samples must be null, never a fake 0");
  assert.equal(empty.latencyMs.success.p50, null);
  assert.equal(empty.latencyMs.throttled.p95, null);
});

test("--help documents the options and starts no resource", () => {
  const result = runCli(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /cluster-load\.js \[options\]/);
  assert.match(result.stdout, /--embedded/);
  assert.doesNotMatch(result.stdout, /PERF_RUN_COMPLETE/);
});

test("a usage error exits non-zero with the usage text", () => {
  const result = runCli(["--concurrency", "0"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--concurrency must be between 1 and 64/);
  assert.doesNotMatch(result.stdout, /PERF_RUN_COMPLETE/);
});

test("without a test PostgreSQL url the run fails instead of faking a baseline", () => {
  const result = runCli(["--scenario", "normal", "--instances", "2", "--concurrency", "2", "--duration", "200", "--warmup", "0"]);
  assert.equal(result.status, 1, "a missing database must be a real failure");
  assert.match(result.stderr, /DATAAPI_TEST_PG_URL is not configured/);
  assert.doesNotMatch(result.stdout, /PERF_RUN_COMPLETE/, "the completion marker must not be written");
});
