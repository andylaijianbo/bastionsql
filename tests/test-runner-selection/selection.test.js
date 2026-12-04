"use strict";

// Runner selection tests. They run through the PostgreSQL entry point (which
// includes this directory) and use only the pure helper plus the runner
// modules, so they never start a database themselves.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const selection = require("../../scripts/lib/test-selection");
const pgRunner = require("../../scripts/run-pg-tests");
const mysqlRunner = require("../../scripts/run-mysql-tests");

const REPO_ROOT = path.join(__dirname, "..", "..");

function tempEntries(prefix) {
  try {
    return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
}

function runEntryPoint(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, DATAAPI_TEST_MYSQL_URL: "", DATAAPI_TEST_PG_URL: "" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("close", (code) => resolve({ code, stderr, stdout }));
  });
}

test("test-selection: classifies MySQL files by directory and prefix", () => {
  assert.equal(selection.isMysqlTestFile("tests/integration/mysql-datasource-security.test.js"), true);
  assert.equal(selection.isMysqlTestFile("tests/mysql-harness/mysql-harness-lifecycle.test.js"), true);
  assert.equal(selection.isMysqlTestFile("tests/integration/pg-store.test.js"), false);
  assert.equal(selection.isMysqlTestFile("tests/store-contract/postgres.contract.test.js"), false);
  assert.equal(selection.isMysqlTestFile("tests/test-runner-selection/selection.test.js"), false);
});

test("test-selection: glob matching handles **, *, exact paths, and Windows separators", () => {
  assert.equal(selection.matchesPattern("tests/integration/mysql-a.test.js", "tests/integration/mysql-*.test.js"), true);
  assert.equal(selection.matchesPattern("tests/integration/pg.test.js", "tests/integration/mysql-*.test.js"), false);
  assert.equal(selection.matchesPattern("tests/mysql-harness/a/b.test.js", "tests/mysql-harness/**/*.test.js"), true);
  assert.equal(selection.matchesPattern("tests/integration/a/b.test.js", "tests/integration/**/*.test.js"), true);
  assert.equal(
    selection.matchesPattern("tests\\integration\\mysql-a.test.js", "tests/integration/mysql-*.test.js"),
    true
  );
  assert.equal(
    selection.matchesPattern("tests/integration/pg.test.js", "tests/integration/pg.test.js"),
    true
  );
});

test("test-selection: default patterns and partitioning keep the two runners apart", () => {
  const files = [
    "tests/integration/pg-store-snapshot.test.js",
    "tests/integration/harness-lifecycle.test.js",
    "tests/integration/mysql-datasource-security.test.js",
    "tests/mysql-harness/mysql-harness-lifecycle.test.js",
    "tests/store-contract/postgres.contract.test.js",
    "tests/test-runner-selection/selection.test.js"
  ];
  const pg = selection.resolveSelection({ runner: selection.RUNNERS.POSTGRES, files });
  const mysql = selection.resolveSelection({ runner: selection.RUNNERS.MYSQL, files });

  assert.equal(pg.ok, true);
  assert.deepEqual(pg.files, [
    "tests/integration/harness-lifecycle.test.js",
    "tests/integration/pg-store-snapshot.test.js",
    "tests/store-contract/postgres.contract.test.js",
    "tests/test-runner-selection/selection.test.js"
  ]);
  assert.equal(mysql.ok, true);
  assert.deepEqual(mysql.files, [
    "tests/integration/mysql-datasource-security.test.js",
    "tests/mysql-harness/mysql-harness-lifecycle.test.js"
  ]);
});

test("test-selection: a foreign explicit file is a hard error, not a silent skip", () => {
  const crossOver = selection.resolveSelection({
    runner: selection.RUNNERS.POSTGRES,
    patterns: ["tests/integration/mysql-datasource-security.test.js"],
    files: ["tests/integration/mysql-datasource-security.test.js"]
  });
  assert.equal(crossOver.ok, false);
  assert.equal(crossOver.code, "FOREIGN_DATABASE");
  assert.match(selection.describeSelectionFailure(crossOver), /run-mysql-tests\.js/);

  const reverse = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    patterns: ["tests/integration/pg-store.test.js"],
    files: ["tests/integration/pg-store.test.js"]
  });
  assert.equal(reverse.ok, false);
  assert.equal(reverse.code, "FOREIGN_DATABASE");
  assert.match(selection.describeSelectionFailure(reverse), /run-pg-tests\.js/);
});

test("test-selection: an empty explicit match is passed through so node --test fails", () => {
  const empty = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    patterns: ["tests/integration/mysql-does-not-exist.test.js"],
    files: ["tests/integration/mysql-datasource-security.test.js"]
  });
  assert.equal(empty.ok, true);
  assert.equal(empty.code, "PASSTHROUGH");
  assert.deepEqual(selection.selectionArguments(empty), ["tests/integration/mysql-does-not-exist.test.js"]);

  const defaultEmpty = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    files: ["tests/integration/pg-store.test.js"]
  });
  assert.equal(defaultEmpty.ok, false);
  assert.equal(defaultEmpty.code, "NO_MATCH");
  assert.match(selection.describeSelectionFailure(defaultEmpty), /zero tests/i);
});

test("test-selection: a matched explicit argument cannot hide an unmatched one", () => {
  const partial = selection.resolveSelection({
    runner: selection.RUNNERS.POSTGRES,
    patterns: ["tests/integration/pg-store.test.js", "tests/integration/not-present.test.js"],
    files: ["tests/integration/pg-store.test.js"]
  });
  assert.equal(partial.ok, false, "a dropped argument must not be reported as a normal selection");
  assert.equal(partial.code, "PARTIAL_MATCH");
  assert.deepEqual(partial.unmatched, ["tests/integration/not-present.test.js"]);
  assert.deepEqual(partial.files, ["tests/integration/pg-store.test.js"]);
  assert.match(
    selection.describeSelectionFailure(partial),
    /tests\/integration\/not-present\.test\.js/
  );

  const reversed = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    patterns: ["tests/integration/mysql-missing.test.js", "tests/integration/mysql-datasource-security.test.js"],
    files: ["tests/integration/mysql-datasource-security.test.js"]
  });
  assert.equal(reversed.ok, false);
  assert.equal(reversed.code, "PARTIAL_MATCH");
  assert.deepEqual(reversed.unmatched, ["tests/integration/mysql-missing.test.js"]);
});

test("test-selection: overlapping globs resolve once and Windows separators match exactly", () => {
  const files = ["tests/integration/mysql-a.test.js", "tests/integration/mysql-b.test.js"];
  const overlap = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    patterns: ["tests/integration/mysql-*.test.js", "tests/integration/mysql-a.test.js"],
    files
  });
  assert.equal(overlap.ok, true);
  assert.equal(overlap.code, "OK");
  assert.deepEqual(overlap.files, ["tests/integration/mysql-a.test.js", "tests/integration/mysql-b.test.js"]);
  assert.deepEqual(selection.selectionArguments(overlap), overlap.files);

  const windows = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    patterns: ["tests\\integration\\mysql-a.test.js"],
    files
  });
  assert.equal(windows.ok, true);
  assert.deepEqual(windows.files, ["tests/integration/mysql-a.test.js"]);

  const duplicated = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    patterns: ["tests/integration/mysql-a.test.js", "tests/integration/mysql-a.test.js"],
    files
  });
  assert.equal(duplicated.ok, true);
  assert.deepEqual(duplicated.files, ["tests/integration/mysql-a.test.js"]);
});

test("test-selection: a matched argument plus a foreign argument stays a hard error", () => {
  const mixed = selection.resolveSelection({
    runner: selection.RUNNERS.MYSQL,
    patterns: ["tests/integration/mysql-a.test.js", "tests/integration/pg-store.test.js"],
    files: ["tests/integration/mysql-a.test.js", "tests/integration/pg-store.test.js"]
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.code, "FOREIGN_DATABASE");
  assert.deepEqual(mixed.foreign, ["tests/integration/pg-store.test.js"]);
});

test("test-selection: the real repository defaults select the right files", () => {
  const files = selection.enumerateTestFiles(REPO_ROOT);
  const pg = selection.resolveSelection({ runner: selection.RUNNERS.POSTGRES, files });
  const mysql = selection.resolveSelection({ runner: selection.RUNNERS.MYSQL, files });

  assert.equal(pg.ok, true);
  assert.ok(pg.files.includes("tests/integration/pg-store-snapshot.test.js"));
  assert.ok(pg.files.includes("tests/integration/harness-lifecycle.test.js"));
  assert.ok(pg.files.includes("tests/store-contract/postgres.contract.test.js"));
  assert.ok(pg.files.includes("tests/test-runner-selection/selection.test.js"));
  assert.ok(!pg.files.some((file) => selection.isMysqlTestFile(file)), "no MySQL file may leak into the PG suite");

  assert.equal(mysql.ok, true);
  assert.ok(mysql.files.includes("tests/integration/mysql-datasource-security.test.js"));
  assert.ok(mysql.files.includes("tests/mysql-harness/mysql-harness-lifecycle.test.js"));
  assert.ok(!mysql.files.some((file) => file.includes("/pg-")), "no PG integration file may leak into MySQL");

  // The real-OpenLDAP suite needs an actual directory, which neither runner
  // provides. Selecting it by default would turn "there is no directory here"
  // into a red database run; its own CI job invokes it by name, and
  // tests/deploy/workflow-syntax.test.js asserts that job still does.
  //
  // It is still excluded now that it can start its own directory: it is not a
  // database suite, and its external mode (the gate) needs the container the
  // job starts. Running it under a database runner would either duplicate that
  // run in-process or fail for a directory the runner never starts.
  const realDirectory = "tests/ldap/openldap-real-bind.test.js";
  assert.ok(files.includes(realDirectory), "the suite the openldap job names must still be in the repository");
  assert.equal(pg.files.includes(realDirectory), false, "no database runner may select the directory suite");
  assert.equal(mysql.files.includes(realDirectory), false);
});

test("test-selection: runners export their selection helpers without starting a server", () => {
  assert.equal(typeof pgRunner.resolveRunnerSelection, "function");
  assert.equal(typeof mysqlRunner.resolveRunnerSelection, "function");
  assert.equal(typeof pgRunner.defaultTestPatterns, "function");

  assert.equal(pgRunner.parseArgs(["tests/integration/pg.test.js"]).explicit, true);
  assert.equal(pgRunner.parseArgs([]).explicit, false);
  assert.equal(mysqlRunner.parseArgs(["tests/integration/mysql-a.test.js"]).explicit, true);

  const pgSelection = pgRunner.resolveRunnerSelection(["tests/integration/pg-store.test.js"], true);
  assert.equal(pgSelection.ok, true);
  const mysqlSelection = mysqlRunner.resolveRunnerSelection(
    ["tests/integration/mysql-datasource-security.test.js"],
    true
  );
  assert.equal(mysqlSelection.ok, true);
  const mismatch = mysqlRunner.resolveRunnerSelection(["tests/integration/pg-store.test.js"], true);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "FOREIGN_DATABASE");
});

test("test-selection: both real entry points refuse a valid+missing argument mix before startup", async () => {
  const mysqlBefore = tempEntries("dataapi-mysql-test-");
  const mysql = await runEntryPoint([
    path.join(REPO_ROOT, "scripts", "run-mysql-tests.js"),
    "tests/integration/mysql-datasource-security.test.js",
    "tests/integration/mysql-not-present.test.js"
  ]);
  assert.equal(mysql.code, 1, "the MySQL entry point must exit non-zero");
  assert.match(mysql.stderr, /mysql-not-present\.test\.js/);
  assert.match(mysql.stderr, /matched no test file/i);
  assert.deepEqual(
    tempEntries("dataapi-mysql-test-"),
    mysqlBefore,
    "a refused selection must not prepare a local MySQL server"
  );

  const pgBefore = tempEntries("dataapi-pg-test-");
  const pg = await runEntryPoint([
    path.join(REPO_ROOT, "scripts", "run-pg-tests.js"),
    "--embedded",
    "tests/integration/pg.test.js",
    "tests/integration/pg-not-present.test.js"
  ]);
  assert.equal(pg.code, 1, "the PostgreSQL entry point must exit non-zero");
  assert.match(pg.stderr, /pg-not-present\.test\.js/);
  assert.match(pg.stderr, /matched no test file/i);
  assert.deepEqual(tempEntries("dataapi-pg-test-"), pgBefore, "a refused selection must not start PostgreSQL");
});
