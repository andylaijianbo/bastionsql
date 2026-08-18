const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { makeWorkspace } = require("../helpers/workspace");
const { startServer } = require("../../src/serve/server");

async function withServer(fn, actor = "alice") {
  const workspace = makeWorkspace();
  const server = await startServer({ workspace, port: 0, actor });
  try {
    return await fn({ workspace, url: server.url });
  } finally {
    await server.close();
  }
}

async function jsonFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body !== undefined && typeof body !== "string") {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...options, headers, body });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, text };
}

test("POST /api/apis creates an API and GET /api/apis lists it", async () => {
  await withServer(async ({ url }) => {
    const created = await jsonFetch(`${url}/api/apis`, {
      method: "POST",
      body: { name: "客户余额", path: "/bal" }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(typeof created.body.id, "string");
    assert.ok(created.body.id.length > 0);

    const listed = await jsonFetch(`${url}/api/apis`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.ok(Array.isArray(listed.body));
    assert.ok(listed.body.some((row) => row.id === created.body.id));
  });
});

test("POST /api/apis/:id/publish as bob is 409 SQLAPI_LOCK_HELD while alice holds the lock", async () => {
  await withServer(async ({ url }) => {
    const created = await jsonFetch(`${url}/api/apis`, {
      method: "POST",
      body: { name: "客户余额", path: "/bal" }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    const published = await jsonFetch(`${url}/api/apis/${created.body.id}/publish`, {
      method: "POST",
      headers: { "X-DataAPI-Actor": "bob" }
    });
    assert.equal(published.status, 409);
    assert.equal(published.body.code, "SQLAPI_LOCK_HELD");
  });
});

test("POST /api/apis/missing/validate is 404", async () => {
  await withServer(async ({ url }) => {
    const result = await jsonFetch(`${url}/api/apis/missing/validate`, { method: "POST" });
    assert.equal(result.status, 404);
    assert.equal(result.body.code, "SQLAPI_NOT_FOUND");
  });
});

test("POST /api/apis/:id/validate with empty SQL is 400 SQLAPI_VALIDATION_FAILED", async () => {
  await withServer(async ({ workspace, url }) => {
    const created = await jsonFetch(`${url}/api/apis`, {
      method: "POST",
      body: { name: "客户余额", path: "/bal" }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.id;

    fs.writeFileSync(path.join(workspace, "apis", id, "query.sql"), "");

    const result = await jsonFetch(`${url}/api/apis/${id}/validate`, { method: "POST" });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "SQLAPI_VALIDATION_FAILED");
  });
});

test("POST /api/apis/:id/debug with empty SQL is 400 SQLAPI_VALIDATION_FAILED", async () => {
  await withServer(async ({ workspace, url }) => {
    const created = await jsonFetch(`${url}/api/apis`, {
      method: "POST",
      body: { name: "客户余额", path: "/bal" }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.id;

    fs.writeFileSync(path.join(workspace, "apis", id, "query.sql"), "");

    const result = await jsonFetch(`${url}/api/apis/${id}/debug`, { method: "POST" });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "SQLAPI_VALIDATION_FAILED");
  });
});

test("POST /api/apis/:id/debug with Denied field is 400 SQLAPI_FIELD_DENIED", async () => {
  await withServer(async ({ workspace, url }) => {
    const created = await jsonFetch(`${url}/api/apis`, {
      method: "POST",
      body: { name: "客户余额", path: "/bal" }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.id;

    const fieldsPath = path.join(workspace, "apis", id, "fields.yaml");
    const fields = yaml.parse(fs.readFileSync(fieldsPath, "utf8")) || [];
    fields.push({ name: "customer_count", type: "INTEGER", permission: "Denied" });
    fs.writeFileSync(fieldsPath, yaml.stringify(fields, { lineWidth: 0 }));

    const result = await jsonFetch(`${url}/api/apis/${id}/debug`, {
      method: "POST",
      body: { fields: ["customer_count"] }
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "SQLAPI_FIELD_DENIED");
  });
});

test("GET /api/gov catalogs are read-only", async () => {
  await withServer(async ({ url }) => {
    const packages = await jsonFetch(`${url}/api/gov/packages`);
    assert.equal(packages.status, 200);
    assert.ok(packages.body.some((row) => row.name === "pandas"));
    const policies = await jsonFetch(`${url}/api/gov/policies`);
    assert.equal(policies.status, 200);
    assert.ok(policies.body.some((row) => row.operation === "UPDATE"));
    const errors = await jsonFetch(`${url}/api/gov/errors`);
    assert.equal(errors.status, 200);
    assert.ok(errors.body.some((row) => row.code === "SQLAPI_FIELD_DENIED"));
  });
});

test("GET / serves index.html containing DataAPI Studio", async () => {
  await withServer(async ({ url }) => {
    const result = await jsonFetch(`${url}/`);
    assert.equal(result.status, 200);
    assert.match(result.text, /DataAPI Studio/);
  });
});
