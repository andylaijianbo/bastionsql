"use strict";

// .github/workflows/ci.yml, checked for the mistakes that make a job do
// nothing: a file that does not parse, a job that cannot start, a step that is
// neither a `uses` nor a `run`, and a `run` block that is not valid shell.
//
// The shell check is the one that matters most. A broken line fails at exactly
// the point where the check it was supposed to perform would have run, so a job
// that is supposed to assert something can quietly stop asserting it and still
// look green. GitHub runs a `run` block with `bash -e {0}` on Linux, so
// `bash -n` is the same parser on the same text.
//
// The openldap job is checked by name as well: it is the roadmap's real-bind
// gate, and the suite it runs is selected by no database runner, so nothing but
// this job would ever execute it (tests/test-runner-selection/selection.test.js
// keeps that true).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const yaml = require("yaml");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "ci.yml");
const REAL_BIND_SUITE = "tests/ldap/openldap-real-bind.test.js";

const { ENV_KEYS } = require("../fixtures/ldap/openldap-directory");

const workflow = yaml.parse(fs.readFileSync(WORKFLOW_PATH, "utf8"));
const jobs = workflow.jobs || {};

function stepsOf(name) {
  const job = jobs[name];
  return job && Array.isArray(job.steps) ? job.steps : [];
}

function runBlocks(name) {
  return stepsOf(name)
    .filter((step) => typeof step.run === "string")
    .map((step) => ({ name: step.name, script: step.run }));
}

// Actions interpolates `${{ ... }}` before the shell sees the line, so the
// shell's view of a run block is the block with those replaced.
function asShellSees(script) {
  return script.replace(/\r\n/g, "\n").replace(/\$\{\{[^}]*\}\}/g, "interpolation");
}

function shellCheck(script) {
  return spawnSync("bash", ["-n", "-s"], { input: asShellSees(script), encoding: "utf8" });
}

test("the CI workflow parses and every job declares a runner and runnable steps", () => {
  const names = Object.keys(jobs);
  assert.ok(names.length >= 5, "the CI workflow should carry the repository's jobs, not one");
  for (const name of names) {
    const job = jobs[name];
    assert.equal(typeof job["runs-on"], "string", `job ${name} declares no runner`);
    assert.ok(Array.isArray(job.steps) && job.steps.length > 0, `job ${name} has no steps`);
    for (const [index, step] of job.steps.entries()) {
      const hasRun = typeof step.run === "string";
      const hasUses = typeof step.uses === "string";
      // A step with neither does nothing while looking like work; one with both
      // is not a step Actions accepts.
      assert.ok(hasRun !== hasUses, `job ${name} step ${index} must be exactly one of 'uses' or 'run'`);
    }
  }
});

test("every run block is valid shell for the shell CI will use", () => {
  let checked = 0;
  for (const name of Object.keys(jobs)) {
    for (const block of runBlocks(name)) {
      const result = shellCheck(block.script);
      assert.equal(result.error, undefined, `checking job ${name} needs bash on PATH: ${result.error && result.error.message}`);
      assert.equal(result.status, 0, `job ${name} has a run block that bash cannot parse: ${result.stderr}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 10, `expected the workflow to carry real commands; parsed ${checked} run blocks`);
});

test("the real-bind gate's job runs its suite by name against a real directory", () => {
  const blocks = runBlocks("openldap");
  assert.ok(blocks.length > 0, "the openldap job is the only thing that can execute the real-bind suite");
  const scripts = blocks.map((block) => block.script);
  assert.ok(
    scripts.some((script) => script.includes(`node --test ${REAL_BIND_SUITE}`)),
    `the job must invoke ${REAL_BIND_SUITE} by name: no database runner selects it`
  );
  assert.ok(fs.existsSync(path.join(REPO_ROOT, REAL_BIND_SUITE)), "the suite the job names must exist");
  assert.ok(scripts.some((script) => script.includes("docker run")), "the suite needs a real directory, so the job must start one");
  assert.ok(scripts.some((script) => script.includes("rm -f")), "the job must remove the container it started");
  // The suite refuses to run without every one of these, and the list is the
  // suite's own: a variable added there fails here until the job sets it.
  const jobEnv = jobs.openldap.env || {};
  for (const key of Object.values(ENV_KEYS)) {
    assert.ok(Object.prototype.hasOwnProperty.call(jobEnv, key), `the openldap job does not set ${key}`);
  }
  // A named step is what makes a failure in this job readable, and this is the
  // job whose failure would be least familiar.
  for (const block of blocks) {
    assert.ok(typeof block.name === "string" && block.name.trim() !== "", "every run step in the openldap job must be named");
  }
});

// The suites that check the image and the chart need their tools installed by
// the job that runs them. Without these steps they do not skip — they fail with
// the install command — so a missing step would turn a green job red, but only
// after the whole job had run. Checking it here makes the omission local.
test("every job that runs a suite installs the tool that suite requires", () => {
  // `runs` lists the test globs the job executes. A requirement applies only to
  // the jobs whose globs actually reach that suite — the container job runs
  // tests/deploy/** but not tests/server/**, so it needs the deployment tools
  // and not the LDAP one.
  const requirements = [
    {
      suite: "tests/deploy/helm-render.test.js",
      tool: "tools/helm/install.js",
      label: "the pinned Helm release",
      runs: ["tests/deploy/**/*.test.js"]
    },
    {
      suite: "tests/deploy/dockerfile.test.js",
      tool: "tools/dockerfile/install.js",
      label: "the isolated Dockerfile parser",
      runs: ["tests/deploy/**/*.test.js"]
    },
    {
      // Reached through `npm run test:unit`'s `tests/server/**` glob, not by
      // name, so a missing install step would only show up as a red job.
      suite: "tests/server/ldap-in-process-directory.test.js",
      tool: "tools/ldap-directory/install.js",
      label: "the isolated LDAP directory",
      runs: ["tests/server/**/*.test.js"]
    }
  ];
  // The globs each job runs, derived from the job's own commands.
  function globsOf(name) {
    const scripts = runBlocks(name).map((block) => block.script);
    const globs = new Set();
    for (const requirement of requirements) {
      // A suite named explicitly is reached by that job.
      if (scripts.some((script) => script.includes(requirement.suite))) globs.add(requirement.runs[0]);
    }
    // `npm run test:unit` expands to the four globs in package.json.
    if (scripts.some((script) => script.includes("test:unit"))) {
      const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
      for (const match of manifest.scripts["test:unit"].matchAll(/"([^"]+\*\*[^"]*)"/g)) globs.add(match[1]);
    }
    return globs;
  }

  const checked = [];
  for (const name of Object.keys(jobs)) {
    const globs = globsOf(name);
    for (const requirement of requirements) {
      if (!globs.has(requirement.runs[0])) continue;
      const scripts = runBlocks(name).map((block) => block.script);
      assert.ok(
        scripts.some((script) => script.includes(requirement.tool)),
        `job ${name} runs ${requirement.runs[0]} (reaching ${requirement.suite}) but never installs ${requirement.label} (${requirement.tool})`
      );
      checked.push(`${name}:${requirement.tool}`);
    }
  }
  // At least the unit job and the container job must have been checked, or the
  // loop above silently verified nothing.
  assert.ok(checked.some((entry) => entry.startsWith("unit:")), "the unit job must run and install the deployment tools");
  assert.ok(checked.some((entry) => entry.startsWith("container:")), "the container job must run and install the deployment tools");
  // The unit job must actually reach them: `test:unit` is the glob that does.
  assert.ok(runBlocks("unit").some((block) => block.script.includes("test:unit")));
});

test("the openldap job supplies the directory, and a bare run falls back to the in-process one", () => {
  // The suite has two modes. The CI job is the external one — the gate — and it
  // must keep setting the variables, which the previous test checks. What this
  // one protects is the other half: with no variables the suite starts the
  // in-process directory instead of skipping, so a developer run is a real run.
  const suite = fs.readFileSync(path.join(REPO_ROOT, REAL_BIND_SUITE), "utf8");
  assert.match(suite, /inProcessSettings/, "the suite must be able to run without an external directory");
  assert.match(suite, /startDirectory\(/, "the fallback must be a real directory, not a stub");
  assert.doesNotMatch(suite, /test\.skip|\.skip\(/, "the suite must never skip: a skipped bind proves nothing");
  // A half-configured environment is a failure, never a silent fallback.
  assert.match(suite, /the LDAP environment is incomplete/);
  // And the in-process directory is a real tool with its own pin, installed by
  // name rather than resolved from the project's dependencies.
  const inProcess = fs.readFileSync(path.join(REPO_ROOT, "tests", "fixtures", "ldap", "in-process-directory.js"), "utf8");
  assert.match(inProcess, /tools", "ldap-directory"/, "the in-process directory must load its own pinned tool");
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tools", "ldap-directory", "package.json"), "utf8"));
  assert.ok(manifest.dependencies["ldapjs-promise"], "the tool must pin the directory implementation");
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "tools", "ldap-directory", "install.js")), "an isolated install script must exist");
});
