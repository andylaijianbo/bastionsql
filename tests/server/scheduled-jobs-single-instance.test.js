"use strict";

// Single-instance job scheduling and the manual trigger (G2/G3).
//
// On a memory/SQLite deployment the process IS the only instance, so the
// advisory-lock coordinator has nothing to elect. The scheduler used to require
// one anyway, which meant identity-sync, notification-dispatch and the other
// registered jobs had NO caller at all: their /manage/system/jobs rows reported
// `configured: true` while nothing ever ran them. These tests pin the behaviour
// that replaced that: the jobs run, they are reported as running, and an
// operator can trigger one on demand.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const LDAP_PROVIDER = {
  id: "corp",
  type: "ldap",
  url: "ldaps://ldap.corp.example:636",
  tenant: "corp",
  bindDn: "cn=svc,ou=service,dc=corp,dc=example",
  bindPasswordEnv: "DATAAPI_LDAP_BIND_PASSWORD",
  searchBase: "ou=people,dc=corp,dc=example",
  usernameAttribute: "sAMAccountName",
  identityAttribute: "objectGUID",
  identityEncoding: "guid-hex",
  displayNameAttribute: "displayName",
  status: { mode: "ad-user-account-control" },
  groups: { mode: "dn-attribute", attribute: "memberOf" }
};

function metricValue(server, job, result) {
  const value = server.metrics.value("job_runs_total", { job, result });
  return Number.isInteger(value) ? value : 0;
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return Boolean(await predicate());
}

test("single-instance deployments run their scheduled jobs and report them as scheduled", async () => {
  process.env.DATAAPI_LDAP_BIND_PASSWORD = "bind-secret";
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    // Short enough that the periodic loop is observable inside a test; the
    // default (a day) would only prove the startup run.
    retentionIntervalMs: 30,
    config: {
      retention: { invocationsDays: 1, auditEventsDays: 1 },
      identity: { syncIntervalMs: 3600000, providers: [LDAP_PROVIDER] }
    }
  });
  let running = null;
  try {
    running = await server.listen(0, "127.0.0.1");
    const status = await server.jobStatus();
    assert.equal(status.mode, "single-instance");
    assert.equal(status.schedule.running, true, "the scheduler runs without a coordinator");
    assert.ok(status.schedule.timers >= 2, `expected a timer per configured job, got ${status.schedule.timers}`);

    const byName = new Map(status.jobs.map((job) => [job.name, job]));
    assert.equal(byName.get("retention-purge").scheduled, true);
    assert.equal(byName.get("identity-sync").configured, true);
    assert.equal(byName.get("identity-sync").scheduled, true, "a configured identity sync must be scheduled");
    assert.equal(server.retentionStatus().scheduled, true);

    // The jobs RAN. With no persisted identity links the sync has no provider
    // call to make, so it succeeds without touching the directory — what is
    // being asserted is that a single-instance deployment reaches the job body
    // at all.
    assert.ok(
      metricValue(server, "identity-sync", "ran") >= 1,
      "identity-sync must have run on a single-instance deployment"
    );
    const initialPurges = metricValue(server, "retention-purge", "ran");
    assert.ok(initialPurges >= 1, "retention-purge must have run at startup");

    // ...and the timer keeps running them, which the startup run alone does not
    // prove.
    assert.equal(
      await waitFor(() => metricValue(server, "retention-purge", "ran") > initialPurges),
      true,
      "the retention job must keep running on its interval"
    );

    // --- the manual trigger (review-05 §3) -------------------------------
    await server.identity.createAccount({ id: "ops-admin", name: "Ops Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const admin = await server.identity.issueAuthorToken({ accountId: "ops-admin" });
    await server.identity.createAccount({ id: "ops-auditor", name: "Ops Auditor", roles: [ROLES.AUDITOR] });
    const auditor = await server.identity.issueAuthorToken({ accountId: "ops-auditor" });

    const run = await fetch(`${running.url}/manage/system/jobs/identity-sync/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.rawToken}` }
    });
    assert.equal(run.status, 200);
    const runBody = await run.json();
    assert.equal(runBody.job, "identity-sync");
    assert.equal(runBody.outcome.checked, 0, "no persisted links means nothing was checked");

    // An unconfigured or unknown name is refused instead of silently no-op'ing.
    const unknown = await fetch(`${running.url}/manage/system/jobs/not-a-job/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.rawToken}` }
    });
    assert.equal(unknown.status, 400);
    assert.match((await unknown.json()).message, /not a configured scheduled job/);

    // jobs.read is held by auditors; jobs.run deliberately is not.
    const forbidden = await fetch(`${running.url}/manage/system/jobs/identity-sync/run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auditor.rawToken}` }
    });
    assert.equal(forbidden.status, 403, "an auditor must not be able to trigger a job");

    const listed = await fetch(`${running.url}/manage/system/jobs`, {
      headers: { Authorization: `Bearer ${admin.rawToken}` }
    });
    assert.equal(listed.status, 200);
  } finally {
    delete process.env.DATAAPI_LDAP_BIND_PASSWORD;
    await server.close();
  }
});

test("an unconfigured job is refused rather than reported as something it did not do", async () => {
  const server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
  try {
    await server.listen(0, "127.0.0.1");
    // No retention window and no identity provider: nothing claims to be
    // scheduled, and a trigger for one must fail loudly.
    await assert.rejects(() => server.runScheduledJob("identity-sync"), /not a configured scheduled job/);
    await assert.rejects(() => server.runScheduledJob("ghost-job"), /not a configured scheduled job/);
  } finally {
    await server.close();
  }
});
