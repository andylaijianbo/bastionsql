"use strict";

// Phase 6: GET /manage/invocations/summary aggregates the consumption records
// the list endpoint already serves, so the workbench can show traffic by API,
// consumer and outcome instead of only the raw rows.
//
// Two things have to hold and are what most of this file checks: the aggregate
// must cover exactly the records the caller may read (the same visibility as the
// list), and it must state what it covered — a window, how many records were
// read, and whether the read was capped. A total that quietly drops records is
// worse than no total.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function jsonFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  const res = await fetch(url, { ...options, headers });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

async function setup(serverOptions = {}) {
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    ...serverOptions
  });
  const running = await server.listen(0, "127.0.0.1");
  const boot = await server.identity.bootstrapAdmin({ id: "admin-root", name: "Platform Admin" });
  return { server, url: running.url, adminToken: boot.rawToken };
}

async function tokenFor(server, { id, roles, team }) {
  await server.identity.createAccount({ id, name: id, roles, team, status: "active" });
  const issued = await server.identity.issueAuthorToken({ accountId: id, name: `${id} token` });
  return issued.rawToken;
}

async function record(server, { apiId, consumerId = "app-1", consumerKind = "system", outcome = "OK", at, durationMs = 5 }) {
  return server.store.invocations.create({ apiId, consumerId, consumerKind, outcome, at, durationMs, channel: "http" });
}

async function summary(url, token, query = "") {
  const res = await jsonFetch(`${url}/manage/invocations/summary${query}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  return res;
}

test("the summary aggregates by API, consumer and outcome over its stated window", async () => {
  const { server, url, adminToken } = await setup();
  try {
    const now = Date.now();
    await record(server, { apiId: "api-a", consumerId: "app-1", outcome: "OK", at: new Date(now - 2 * HOUR).toISOString() });
    await record(server, { apiId: "api-a", consumerId: "app-1", outcome: "OK", at: new Date(now - 1 * HOUR).toISOString() });
    await record(server, {
      apiId: "api-a",
      consumerId: "app-2",
      consumerKind: "external",
      outcome: "SQLAPI_FIELD_DENIED",
      at: new Date(now - 30 * 60 * 1000).toISOString()
    });
    await record(server, { apiId: "api-b", consumerId: "app-2", consumerKind: "external", outcome: "OK", at: new Date(now - 10 * 60 * 1000).toISOString() });
    // Outside the default window: it must not be counted, and it must not be
    // counted by a longer window either if that window does not cover it.
    await record(server, { apiId: "api-a", consumerId: "app-1", outcome: "OK", at: new Date(now - 30 * DAY).toISOString() });

    const res = await summary(url, adminToken);
    assert.equal(res.status, 200, res.text);
    const body = res.body;
    assert.equal(body.window.days, 7, "the default window is a week");
    assert.equal(body.scanned, 4, "the 30-day-old record is outside the window");
    assert.equal(body.truncated, false);
    assert.deepEqual(body.totals, { calls: 4, failures: 1 });

    assert.deepEqual(body.byOutcome, [
      { outcome: "OK", calls: 3, failures: 0 },
      { outcome: "SQLAPI_FIELD_DENIED", calls: 1, failures: 1 }
    ]);
    assert.deepEqual(body.byApi, [
      { apiId: "api-a", calls: 3, failures: 1 },
      { apiId: "api-b", calls: 1, failures: 0 }
    ]);
    assert.deepEqual(body.byConsumer, [
      { consumerId: "app-1", calls: 2, failures: 0, kind: "system" },
      { consumerId: "app-2", calls: 2, failures: 1, kind: "external" }
    ]);

    // The window is reported as an interval, not just a number of days.
    const since = Date.parse(body.window.since);
    const until = Date.parse(body.window.until);
    assert.equal(until - since, 7 * DAY);
    assert.ok(Number.isFinite(since));

    // The longer window picks the old record up, and only that changes.
    const wide = await summary(url, adminToken, "?days=90");
    assert.equal(wide.status, 200, wide.text);
    assert.equal(wide.body.window.days, 90);
    assert.equal(wide.body.scanned, 5);
    assert.deepEqual(wide.body.totals, { calls: 5, failures: 1 });

    // The summary counts exactly the records the record list returns for the
    // same window: the two can never disagree about what was visible.
    const listed = await jsonFetch(`${url}/manage/invocations`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(listed.status, 200);
    const inWindow = listed.body.filter((row) => Date.parse(row.at) >= since);
    assert.equal(body.scanned, inWindow.length);
    assert.equal(
      body.totals.failures,
      inWindow.filter((row) => row.outcome !== "OK").length,
      "the failure count is read off the same rows"
    );
  } finally {
    await server.close();
  }
});

test("the filters are honoured, and an unusable window is refused rather than guessed", async () => {
  const { server, url, adminToken } = await setup();
  try {
    const now = Date.now();
    await record(server, { apiId: "api-a", consumerId: "app-1", outcome: "OK", at: new Date(now - HOUR).toISOString() });
    await record(server, { apiId: "api-a", consumerId: "app-2", outcome: "SQLAPI_RATE_LIMITED", at: new Date(now - HOUR).toISOString() });
    await record(server, { apiId: "api-b", consumerId: "app-1", outcome: "OK", at: new Date(now - HOUR).toISOString() });

    const byApi = await summary(url, adminToken, "?apiId=api-a");
    assert.deepEqual(byApi.body.totals, { calls: 2, failures: 1 });
    assert.deepEqual(byApi.body.byApi, [{ apiId: "api-a", calls: 2, failures: 1 }]);

    const byConsumer = await summary(url, adminToken, "?consumerId=app-1");
    assert.deepEqual(byConsumer.body.totals, { calls: 2, failures: 0 });

    const byOutcome = await summary(url, adminToken, "?outcome=SQLAPI_RATE_LIMITED");
    assert.deepEqual(byOutcome.body.totals, { calls: 1, failures: 1 });
    assert.deepEqual(byOutcome.body.byOutcome, [{ outcome: "SQLAPI_RATE_LIMITED", calls: 1, failures: 1 }]);

    for (const query of ["?days=0", "?days=91", "?days=abc", "?days=1.5", "?days=-1"]) {
      const res = await summary(url, adminToken, query);
      assert.equal(res.status, 400, `${query} must be refused`);
      assert.equal(res.body.code, "SQLAPI_PARAM_INVALID", query);
      assert.match(res.body.message, /days must be an integer between 1 and 90/);
    }
    const edge = await summary(url, adminToken, "?days=90");
    assert.equal(edge.status, 200);
    assert.equal(edge.body.window.days, 90);
  } finally {
    await server.close();
  }
});

test("the summary only ever counts what the caller may read, and refuses the rest", async () => {
  const { server, url, adminToken } = await setup();
  try {
    const now = Date.now();
    await server.store.apis.upsert({ id: "alpha-api", name: "Alpha", ownerTeam: "team-alpha" });
    await server.store.apis.upsert({ id: "beta-api", name: "Beta", ownerTeam: "team-beta" });
    await record(server, { apiId: "alpha-api", consumerId: "app-1", outcome: "OK", at: new Date(now - HOUR).toISOString() });
    await record(server, { apiId: "beta-api", consumerId: "app-1", outcome: "OK", at: new Date(now - HOUR).toISOString() });
    await record(server, { apiId: "beta-api", consumerId: "app-2", outcome: "SQLAPI_FORBIDDEN", at: new Date(now - HOUR).toISOString() });

    const devToken = await tokenFor(server, { id: "dev-alice", roles: [ROLES.DEVELOPER_OWNER], team: "team-alpha" });
    const dev = await summary(url, devToken);
    assert.equal(dev.status, 200, dev.text);
    assert.deepEqual(dev.body.totals, { calls: 1, failures: 0 }, "only the team's own API is counted");
    assert.deepEqual(dev.body.byApi, [{ apiId: "alpha-api", calls: 1, failures: 0 }]);
    assert.deepEqual(dev.body.byConsumer, [{ consumerId: "app-1", calls: 1, failures: 0, kind: "system" }]);

    // Asking about another team's API is refused, not answered with an empty
    // total that would be indistinguishable from "no traffic".
    const foreign = await summary(url, devToken, "?apiId=beta-api");
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body.code, "SQLAPI_FORBIDDEN");

    // A developer with no API of its own sees an empty window, not an error.
    const emptyToken = await tokenFor(server, { id: "dev-bob", roles: [ROLES.DEVELOPER_OWNER], team: "team-empty" });
    const empty = await summary(url, emptyToken);
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.body.totals, { calls: 0, failures: 0 });

    // The action's role set is the one the record list has always enforced:
    // platform/api admins and developers. A reviewer and a read-only auditor are
    // refused, so the summary cannot become a wider door than the list.
    for (const roles of [[ROLES.REVIEWER], [ROLES.AUDITOR]]) {
      const token = await tokenFor(server, { id: `user-${roles[0]}`, roles, team: "team-alpha" });
      const refused = await summary(url, token);
      assert.equal(refused.status, 403, `${roles[0]} must not read the summary`);
      assert.equal(refused.body.code, "SQLAPI_FORBIDDEN");
    }

    // The list agrees with the summary for the same actor.
    const listed = await jsonFetch(`${url}/manage/invocations`, { headers: { Authorization: `Bearer ${devToken}` } });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, dev.body.scanned);
  } finally {
    await server.close();
  }
});

async function threeApis(serverOptions) {
  const { server, url, adminToken } = await setup(serverOptions);
  const now = Date.now();
  await record(server, { apiId: "api-c", consumerId: "app-3", outcome: "OK", at: new Date(now - 3 * HOUR).toISOString() });
  await record(server, { apiId: "api-b", consumerId: "app-2", outcome: "OK", at: new Date(now - 2 * HOUR).toISOString() });
  await record(server, { apiId: "api-a", consumerId: "app-1", outcome: "OK", at: new Date(now - 1 * HOUR).toISOString() });
  return { server, url, adminToken };
}

test("a window holding more records than the cap says so instead of reporting a partial total as a whole one", async () => {
  const capped = await threeApis({ invocationSummaryLimits: { maxRows: 2 } });
  try {
    const res = await summary(capped.url, capped.adminToken);
    assert.equal(res.status, 200, res.text);
    const body = res.body;
    assert.equal(body.maxRows, 2, "the response states the cap it was read under");
    assert.equal(body.truncated, true, "the window held more records than the cap");
    assert.equal(body.scanned, 2);
    // The newest records are the ones counted, which is what makes the window
    // meaningful rather than arbitrary.
    assert.deepEqual(body.totals, { calls: 2, failures: 0 });
    assert.deepEqual(
      body.byApi.map((entry) => entry.apiId),
      ["api-a", "api-b"]
    );
    // `omitted` counts groups beyond the group cap, not records the row cap
    // dropped: those are what `truncated` reports.
    assert.deepEqual(body.omitted, { outcomes: 0, apis: 0, consumers: 0 });
  } finally {
    await capped.server.close();
  }

  // A group cap below the number of groups reports how many were left out.
  const grouped = await threeApis({ invocationSummaryLimits: { maxGroups: 2 } });
  try {
    const res = await summary(grouped.url, grouped.adminToken);
    assert.equal(res.status, 200, res.text);
    const body = res.body;
    assert.equal(body.truncated, false);
    assert.deepEqual(body.totals, { calls: 3, failures: 0 });
    assert.equal(body.byApi.length, 2);
    assert.equal(body.byConsumer.length, 2);
    assert.equal(body.byOutcome.length, 1);
    assert.deepEqual(body.omitted, { outcomes: 0, apis: 1, consumers: 1 });
  } finally {
    await grouped.server.close();
  }

  // A cap that is not a positive integer is a programming error, refused at
  // construction instead of silently aggregating over nothing.
  assert.throws(
    () => require("../../src/server").createStudioServer({ ephemeral: true, invocationSummaryLimits: { maxRows: 0 } }),
    /invocationSummaryLimits\.maxRows must be a positive integer/
  );
});
