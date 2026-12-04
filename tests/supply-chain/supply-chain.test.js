const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { checkLockConsistency, loadNpmSemver } = require("../../scripts/supply-chain/lock-consistency");
const { parseAuditOutput } = require("../../scripts/supply-chain/audit");
const { runBounded, writeExclusive, snapshotLockfiles, diffSnapshots, redact } = require("../../scripts/supply-chain/lib");

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "supply-chain-"));
  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return dir;
}

function lockFor(name, range, version) {
  return JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { [name]: range } },
      [`node_modules/${name}`]: { version, resolved: "https://registry/" + name, integrity: "sha512-x" }
    }
  });
}

describe("supply-chain preparation (isolated fixtures)", () => {
  test("lock consistency detects a mismatched range and a missing lock entry", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ dependencies: { left: "^1.0.0", missing: "^2.0.0" } }),
      "package-lock.json": JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies: { left: "~1.0.0" } },
          "node_modules/left": { version: "1.0.5", resolved: "https://registry/left", integrity: "sha512-x" }
        }
      })
    });
    const result = checkLockConsistency(dir);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes("range differs")), result.problems.join("; "));
    assert.ok(result.problems.some((p) => p.includes("missing")), result.problems.join("; "));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("exclusive output refuses to overwrite an existing report", () => {
    const dir = fixture({});
    const target = path.join(dir, "report.json");
    writeExclusive(target, "{}");
    assert.throws(() => writeExclusive(target, "{}"), /EEXIST/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("bounded subprocess kills a stalled child and reports the timeout", async () => {
    const started = Date.now();
    const result = await runBounded(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 300 });
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 5000, "the stalled child must be killed promptly");
  });

  test("audit output that is not JSON or carries an error is a command failure", () => {
    assert.equal(parseAuditOutput(1, "registry unreachable", false).status, "command-failed");
    assert.equal(parseAuditOutput(1, JSON.stringify({ error: { code: "ENETUNREACH" } })).status, "command-failed");
    assert.equal(parseAuditOutput(0, "{}").status, "command-failed");
    assert.equal(parseAuditOutput(1, JSON.stringify({ metadata: {} })).status, "command-failed");
    assert.equal(parseAuditOutput(null, "", true).status, "command-failed");
  });

  test("real npm audit shape reports findings without double counting", () => {
    const payload = JSON.stringify({
      metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 0, critical: 0, total: 1 } }
    });
    const parsed = parseAuditOutput(1, payload);
    assert.equal(parsed.status, "vulnerabilities-found");
    assert.equal(parsed.total, 1);
  });

  test("inconsistent counts and unexpected exit codes are command failures", () => {
    assert.equal(
      parseAuditOutput(1, JSON.stringify({ metadata: { vulnerabilities: { high: 1, total: 5 } } })).status,
      "command-failed"
    );
    assert.equal(
      parseAuditOutput(2, JSON.stringify({ metadata: { vulnerabilities: { high: 1, total: 1 } } })).status,
      "command-failed"
    );
    assert.equal(
      parseAuditOutput(0, JSON.stringify({ metadata: { vulnerabilities: { high: 1, total: 1 } } })).status,
      "command-failed"
    );
  });

  test("lockfile snapshots detect mutation and redact secrets", () => {
    const dir = fixture({ "package.json": "{}", "package-lock.json": "{}" });
    const before = snapshotLockfiles(dir);
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{\"changed\":true}");
    const changed = diffSnapshots(before, snapshotLockfiles(dir));
    assert.deepEqual(changed, ["package-lock.json"]);
    process.env.SUPPLY_CHAIN_TEST_SECRET = "super-secret-value";
    assert.equal(redact("token=super-secret-value").includes("super-secret-value"), false);
    delete process.env.SUPPLY_CHAIN_TEST_SECRET;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("range satisfaction uses npm's bundled semver or is explicitly not verified", () => {
    const semverAvailable = Boolean(loadNpmSemver());
    const good = fixture({
      "package.json": JSON.stringify({ dependencies: { left: "^8.23.1" } }),
      "package-lock.json": lockFor("left", "^8.23.1", "8.24.0")
    });
    const bad = fixture({
      "package.json": JSON.stringify({ dependencies: { left: ">=10.0.0" } }),
      "package-lock.json": lockFor("left", ">=10.0.0", "9.0.0")
    });
    const goodResult = checkLockConsistency(good);
    const badResult = checkLockConsistency(bad);
    assert.equal(goodResult.ok, true, goodResult.problems.join("; "));
    if (semverAvailable) {
      assert.equal(goodResult.rangeSatisfaction, "npm-bundled-semver");
      assert.equal(badResult.ok, false);
      assert.ok(badResult.problems.some((p) => p.includes("does not satisfy")), badResult.problems.join("; "));
    } else {
      assert.equal(goodResult.rangeSatisfaction, "not-verified");
      assert.equal(badResult.rangeSatisfaction, "not-verified");
    }
    fs.rmSync(good, { recursive: true, force: true });
    fs.rmSync(bad, { recursive: true, force: true });
  });
});
