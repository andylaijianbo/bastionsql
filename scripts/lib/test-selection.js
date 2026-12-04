"use strict";

// Pure, cross-platform test selection for the database runners.
//
// Convention: `tests/integration/mysql-*.test.js` and `tests/mysql-harness/**`
// belong to the MySQL runner; every other integration test and the store
// contract suite belong to the PostgreSQL runner. Selection returns concrete
// file paths so Windows and Linux behave identically and an empty match is a
// failure instead of a silent no-op.

const fs = require("node:fs");
const path = require("node:path");

const RUNNERS = Object.freeze({ POSTGRES: "postgres", MYSQL: "mysql" });
const TEST_FILE_SUFFIX = ".test.js";
const MYSQL_INTEGRATION_PREFIX = "tests/integration/mysql-";
const MYSQL_HARNESS_PREFIX = "tests/mysql-harness/";
const DEFAULT_IGNORED_DIRS = Object.freeze([
  "node_modules",
  ".git",
  ".cache",
  ".worktrees",
  "test-results",
  "playwright-report",
  "docs",
  "apis",
  "skills"
]);

const DEFAULT_PATTERNS = Object.freeze({
  // The PG suite also carries the runner-selection tests: they validate both
  // database entry points and do not need a database of their own.
  [RUNNERS.POSTGRES]: [
    "tests/integration/**/*.test.js",
    "tests/store-contract/**/*.test.js",
    "tests/test-runner-selection/**/*.test.js"
    // Store tooling that needs real PostgreSQL (backup/restore, snapshot
    // transfer, TLS tools, migration tooling). These suites existed but were
    // matched by no runner, so CI never executed them; they belong to the
    // PostgreSQL entry point.
    ,
    "tests/pg-backup-tools/**/*.test.js",
    "tests/store-tools/**/*.test.js",
    "tests/store-tools-tls/**/*.test.js",
    "tests/store-snapshot/**/*.test.js",
    "tests/store-transfer-fixture/**/*.test.js",
    "tests/store-transfer-integration/**/*.test.js"
  ],
  [RUNNERS.MYSQL]: ["tests/integration/mysql-*.test.js", "tests/mysql-harness/**/*.test.js"]
});

const regexCache = new Map();

function toPosix(value) {
  return String(value).split(path.sep).join("/").replace(/\\/g, "/");
}

function isTestFile(relativePath) {
  return toPosix(relativePath).endsWith(TEST_FILE_SUFFIX);
}

function isMysqlTestFile(relativePath) {
  const file = toPosix(relativePath);
  return file.startsWith(MYSQL_INTEGRATION_PREFIX) || file.startsWith(MYSQL_HARNESS_PREFIX);
}

function belongsToRunner(relativePath, runner) {
  return isMysqlTestFile(relativePath) === (runner === RUNNERS.MYSQL);
}

function defaultPatterns(runner) {
  if (runner !== RUNNERS.POSTGRES && runner !== RUNNERS.MYSQL) {
    throw new Error(`Unknown database runner '${runner}'`);
  }
  return [...DEFAULT_PATTERNS[runner]];
}

function globToRegExp(pattern) {
  const key = toPosix(pattern);
  const cached = regexCache.get(key);
  if (cached) return cached;
  let source = "^";
  for (let index = 0; index < key.length; index += 1) {
    const char = key[index];
    if (char === "*") {
      if (key[index + 1] === "*") {
        index += 1;
        if (key[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  source += "$";
  const regex = new RegExp(source);
  regexCache.set(key, regex);
  return regex;
}

function matchesPattern(relativePath, pattern) {
  return globToRegExp(pattern).test(toPosix(relativePath));
}

function selectByPatterns(files, patterns) {
  const matched = new Set();
  for (const file of files) {
    const normalized = toPosix(file);
    if (patterns.some((pattern) => matchesPattern(normalized, pattern))) matched.add(normalized);
  }
  return [...matched].sort();
}

function partitionByRunner(files) {
  const postgres = [];
  const mysql = [];
  for (const file of files) {
    if (isMysqlTestFile(file)) mysql.push(toPosix(file));
    else postgres.push(toPosix(file));
  }
  return { postgres: postgres.sort(), mysql: mysql.sort() };
}

function resolveSelection({ runner, patterns = [], files = [] } = {}) {
  if (runner !== RUNNERS.POSTGRES && runner !== RUNNERS.MYSQL) {
    throw new Error(`Unknown database runner '${runner}'`);
  }
  const explicit = Array.isArray(patterns) && patterns.length > 0;
  const wanted = explicit ? patterns.map(toPosix) : defaultPatterns(runner);
  if (explicit) {
    // Every explicit argument is matched on its own: an argument that matches
    // nothing must never be hidden by another argument that matched.
    const matched = new Set();
    const unmatched = [];
    for (const pattern of wanted) {
      let hits = 0;
      for (const file of files) {
        const normalized = toPosix(file);
        if (!matchesPattern(normalized, pattern)) continue;
        hits += 1;
        matched.add(normalized);
      }
      if (hits === 0) unmatched.push(pattern);
    }
    const matchedFiles = [...matched].sort();
    // An explicit argument that resolves to the other database's suite is a
    // hard error with a runner hint.
    const foreign = matchedFiles.filter((file) => !belongsToRunner(file, runner));
    if (foreign.length > 0) {
      return { ok: false, code: "FOREIGN_DATABASE", runner, patterns: wanted, foreign, files: [] };
    }
    if (unmatched.length > 0 && matchedFiles.length > 0) {
      // Refusing before startup is explicit: running only the matched files
      // would look green while an argument was silently dropped.
      return {
        ok: false,
        code: "PARTIAL_MATCH",
        runner,
        patterns: wanted,
        unmatched,
        foreign: [],
        files: matchedFiles
      };
    }
    if (matchedFiles.length === 0) {
      // No argument matched anything: pass them all through unchanged so
      // `node --test` reports the missing paths as failures. This keeps the
      // harness startup-signal tests able to start and be terminated.
      return {
        ok: true,
        code: "PASSTHROUGH",
        runner,
        patterns: wanted,
        unmatched,
        files: [],
        passthrough: wanted
      };
    }
    return {
      ok: true,
      code: "OK",
      runner,
      patterns: wanted,
      unmatched: [],
      files: matchedFiles,
      passthrough: []
    };
  }
  const allMatched = selectByPatterns(files, wanted);
  // Default selection excludes the other runner's directory automatically.
  const matched = allMatched.filter((file) => belongsToRunner(file, runner));
  if (matched.length === 0) {
    return { ok: false, code: "NO_MATCH", runner, patterns: wanted, files: [] };
  }
  return { ok: true, code: "OK", runner, patterns: wanted, files: matched, passthrough: [] };
}

/** The arguments a runner should hand to `node --test`. */
function selectionArguments(result) {
  return result.passthrough && result.passthrough.length > 0 ? result.passthrough : result.files;
}

function describeSelectionFailure(result) {
  if (result.code === "NO_MATCH") {
    return (
      `No test files matched for the ${result.runner} runner: ${result.patterns.join(", ")}. ` +
      "Refusing to report a green run with zero tests."
    );
  }
  if (result.code === "PARTIAL_MATCH") {
    return (
      `Some arguments matched no test file for the ${result.runner} runner: ${result.unmatched.join(", ")}. ` +
      "Refusing to run only the matched arguments and report a green run."
    );
  }
  if (result.code === "FOREIGN_DATABASE") {
    const other = result.runner === RUNNERS.MYSQL ? "PostgreSQL" : "MySQL";
    const hint = result.runner === RUNNERS.MYSQL ? "run-pg-tests.js" : "run-mysql-tests.js";
    return (
      `The ${result.runner} runner cannot serve ${other} test files: ${result.foreign.join(", ")}. ` +
      `Use scripts/${hint} for those, or they would fail for a missing ${other} test environment.`
    );
  }
  return `Test selection failed for the ${result.runner} runner (${result.code}).`;
}

function enumerateTestFiles(rootDir, options = {}) {
  const ignored = new Set(options.ignoredDirs || DEFAULT_IGNORED_DIRS);
  const results = [];
  function walk(directory, relative) {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const entry of entries) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (ignored.has(entry.name)) continue;
        walk(path.join(directory, entry.name), childRelative);
      } else if (entry.isFile() && entry.name.endsWith(TEST_FILE_SUFFIX)) {
        results.push(toPosix(childRelative));
      }
    }
  }
  walk(rootDir, "");
  return results.sort();
}

module.exports = {
  RUNNERS,
  TEST_FILE_SUFFIX,
  MYSQL_INTEGRATION_PREFIX,
  MYSQL_HARNESS_PREFIX,
  DEFAULT_PATTERNS,
  toPosix,
  isTestFile,
  isMysqlTestFile,
  belongsToRunner,
  defaultPatterns,
  globToRegExp,
  matchesPattern,
  selectByPatterns,
  partitionByRunner,
  resolveSelection,
  selectionArguments,
  describeSelectionFailure,
  enumerateTestFiles
};
