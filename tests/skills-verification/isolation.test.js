"use strict";

/**
 * Negative and isolation tests for the skills verification tooling
 * (review-74).
 *
 * These tests never touch the developer's real workspace: they operate on
 * temporary run directories, on read-only file reads, and on sentinel files
 * that stand in for the real paths.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  ROOT,
  assertContained,
  assertSkillContains,
  createIsolation,
  createRunId,
  hashFile,
  hashTree,
  readSkill,
  registerOwnedRun,
  removeIsolation,
  skillPath,
  withDeadline
} = require("../../scripts/lib/skills-verification");

// Isolations used by tests that remove them must be registered exactly like the
// verification script registers its own run directory.
const ownedIsolation = () => registerOwnedRun(createIsolation(createRunId()));

describe("isolation boundaries", () => {
  test("each run gets its own temporary workspace and database", () => {
    const first = ownedIsolation();
    const second = ownedIsolation();
    try {
      assert.notEqual(first.base, second.base);
      assert.notEqual(first.workspace, second.workspace);
      assert.notEqual(first.dbPath, second.dbPath);
      assert.equal(fs.existsSync(first.workspace), true);
      assert.equal(fs.existsSync(second.workspace), true);
      assert.equal(first.base.startsWith(os.tmpdir()), true);
    } finally {
      removeIsolation(first);
      removeIsolation(second);
    }
  });

  test("a path outside the run directory is refused, never deleted", () => {
    const isolation = ownedIsolation();
    const sentinel = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-skills-sentinel-"));
    const sentinelFile = path.join(sentinel, "dataapi.sqlite");
    fs.writeFileSync(sentinelFile, "sentinel-content");
    const before = hashFile(sentinelFile);
    try {
      assert.throws(() => assertContained(isolation.base, path.join(sentinel, "dataapi.sqlite")), (error) => error.code === "SKILLS_PATH_ESCAPE");
      assert.throws(() => assertContained(isolation.base, path.join(isolation.base, "..", "..", "etc")), (error) => error.code === "SKILLS_PATH_ESCAPE");
      // The sentinel stands in for the real workspace file and is untouched.
      assert.equal(hashFile(sentinelFile), before);
    } finally {
      removeIsolation(isolation);
      fs.rmSync(sentinel, { recursive: true, force: true });
    }
  });

  test("removing an isolation only removes this run's directory", () => {
    const isolation = ownedIsolation();
    const sentinel = ownedIsolation();
    fs.writeFileSync(path.join(sentinel.workspace, "keep.txt"), "keep");
    try {
      removeIsolation(isolation);
      assert.equal(fs.existsSync(isolation.base), false);
      assert.equal(fs.existsSync(path.join(sentinel.workspace, "keep.txt")), true);
    } finally {
      removeIsolation(sentinel);
    }
  });

  test("a failing or hanging isolated operation is cleaned up and bounded", async () => {
    const isolation = ownedIsolation();
    try {
      await assert.rejects(
        withDeadline(async () => {
          throw new Error("fixture failure");
        }, 1000, "fixture"),
        /fixture failure/
      );
      await assert.rejects(
        withDeadline(() => new Promise(() => {}), 50, "hang"),
        (error) => error.code === "SKILLS_DEADLINE"
      );
      assert.equal(fs.existsSync(isolation.workspace), true);
    } finally {
      removeIsolation(isolation);
    }
    assert.equal(fs.existsSync(isolation.base), false);
  });

  test("concurrent isolations do not share state", async () => {
    const isolations = Array.from({ length: 4 }, () => ownedIsolation());
    try {
      await Promise.all(
        isolations.map(async (isolation, index) => {
          await withDeadline(async () => {
            fs.writeFileSync(path.join(isolation.workspace, "marker.txt"), String(index));
          }, 1000, "marker");
        })
      );
      const markers = isolations.map((isolation) => fs.readFileSync(path.join(isolation.workspace, "marker.txt"), "utf8"));
      assert.deepEqual(markers, ["0", "1", "2", "3"]);
    } finally {
      isolations.forEach(removeIsolation);
    }
  });
});

describe("skill rule assertions", () => {
  test("the real workspace skill files are read-only here", () => {
    for (const id of ["author-sql-api", "debug-run", "governed-consumption", "publish-review"]) {
      const file = skillPath(id);
      assert.equal(file.startsWith(path.join(ROOT, ".agents", "skills")), true);
      assert.equal(readSkill(id).length > 0, true);
      assert.equal(fs.existsSync(file), true);
    }
  });

  test("a missing or wrong rule is reported, not ignored", () => {
    assert.throws(
      () => assertSkillContains("publish-review", ["THIS RULE DOES NOT EXIST"], "publish-review"),
      (error) => error.code === "SKILLS_RULE_MISSING"
    );
  });

  test("publish-review forbids agent approval, activation and rollback", () => {
    const text = readSkill("publish-review");
    assert.match(text, /strictly forbidden/i);
    assert.match(text, /approve/);
    assert.match(text, /activate/);
    assert.match(text, /rollback/);
    // The verification script must assert the live self-approval refusal rather
    // than relying on the text alone.
    const script = fs.readFileSync(path.join(ROOT, "scripts", "e2e-verify-skills.js"), "utf8");
    assert.match(script, /SQLAPI_SELF_APPROVAL/);
    assert.match(script, /self-approval refus/);
  });

  test("the verification script never hardcodes the developer server or database", () => {
    const script = fs.readFileSync(path.join(ROOT, "scripts", "e2e-verify-skills.js"), "utf8");
    assert.equal(script.includes("127.0.0.1:4174"), false);
    // The real database may only appear in the read-only hash guard; it must
    // never be opened as a store and the server must use the isolated path.
    assert.equal(/createSqliteStore\(/.test(script), false);
    assert.equal(/createStoreFromConfig\(\s*\{\s*store:\s*\{\s*type:\s*"sqlite",\s*path:\s*path\.join\(ROOT/.test(script), false);
    assert.match(script, /sqlitePath: isolation\.dbPath/);
    assert.match(script, /port: 0/);
  });
});

describe("real workspace guard", () => {
  test("the guard hash set is unchanged by reading the skills", () => {
    const files = ["author-sql-api", "debug-run", "governed-consumption", "publish-review"].map(skillPath);
    const before = hashTree(files);
    for (const id of ["author-sql-api", "debug-run", "governed-consumption", "publish-review"]) readSkill(id);
    const after = hashTree(files);
    assert.deepEqual(after, before);
  });
});
