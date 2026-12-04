const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const http = require("node:http");
const { createStudioServer } = require("../../src/server");
const { CODES } = require("../../src/kernel/errors");
const { createSelfSignedCert } = require("../helpers/self-signed-cert");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

function httpsGet(targetUrl, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(targetUrl, { rejectUnauthorized: false, ...options }, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
  });
}

function httpGet(targetUrl) {
  return new Promise((resolve, reject) => {
    const req = http.get(targetUrl, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
  });
}

describe("R03 real TLS listening", () => {
  test("listen creates a real HTTPS endpoint and reports an https URL", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-tls-"));
    const { cert, key } = createSelfSignedCert();
    const certPath = path.join(tmp, "cert.pem");
    const keyPath = path.join(tmp, "key.pem");
    fs.writeFileSync(certPath, cert);
    fs.writeFileSync(keyPath, key);

    const srv = createStudioServer({
      env: { NODE_ENV: "test" },
      config: {
        listen: { host: "127.0.0.1", port: 1, tls: { cert: certPath, key: keyPath } },
        store: { type: "memory" },
        allowedHosts: ["127.0.0.1", "localhost"]
      }
    });
    try {
      const { url, tls } = await srv.listen(0, "127.0.0.1");
      assert.equal(tls, true);
      assert.ok(url.startsWith("https://"), `expected https url, got ${url}`);

      const health = await httpsGet(`${url}/healthz`);
      assert.equal(health.status, 200);
      assert.equal(JSON.parse(health.body).status, "ok");

      // A plain HTTP request to the TLS port must not authenticate or return data.
      let plainResult = null;
      try {
        plainResult = await httpGet(`${url}/healthz`);
      } catch (err) {
        plainResult = { error: err };
      }
      assert.ok(
        plainResult.error || plainResult.status !== 200,
        "plain HTTP must not be served by the HTTPS listener"
      );
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });

  test("unreadable TLS material refuses to start", () => {
    assert.throws(
      () =>
        createStudioServer({
          env: { NODE_ENV: "test" },
          config: {
            listen: { host: "127.0.0.1", port: 1, tls: { cert: "/nope/cert.pem", key: "/nope/key.pem" } },
            store: { type: "memory" }
          }
        }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  });

  test("trustProxy alone does not authorise plaintext non-loopback listening", async () => {
    const srv = createStudioServer({
      env: { NODE_ENV: "test" },
      config: { store: { type: "memory" }, trustProxy: true, allowedHosts: ["127.0.0.1"] }
    });
    try {
      await assert.rejects(
        () => srv.listen(0, "0.0.0.0"),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    } finally {
      await srv.close();
    }

    const behindTls = createStudioServer({
      env: { NODE_ENV: "test" },
      config: { store: { type: "memory" }, behindTls: true, allowedHosts: ["127.0.0.1"] }
    });
    try {
      const { url } = await behindTls.listen(0, "127.0.0.1");
      assert.ok(url.startsWith("http://"));
    } finally {
      await behindTls.close();
    }

    // behindTls (and even a trusted proxy list) describe the network path; they
    // are not a substitute for the explicit plaintext-listener opt-in.
    const behindTlsOnly = createStudioServer({
      env: { NODE_ENV: "test" },
      config: {
        store: { type: "memory" },
        behindTls: true,
        trustedProxies: ["127.0.0.1/32"],
        allowedHosts: ["127.0.0.1"]
      }
    });
    try {
      await assert.rejects(
        () => behindTlsOnly.listen(0, "0.0.0.0"),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    } finally {
      await behindTlsOnly.close();
    }
  });

  test("listen failures reject instead of throwing unhandled errors", async () => {
    const first = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1"] });
    const second = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1"] });
    try {
      const { port } = await first.listen(0, "127.0.0.1");
      await assert.rejects(() => second.listen(port, "127.0.0.1"));
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("R04 retention scheduling and shutdown", () => {
  test("periodic purge runs repeatedly, purges old records and audits", async () => {
    const srv = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1"],
      retentionIntervalMs: 50,
      config: { store: { type: "memory" }, retention: { invocationsDays: 1, auditEventsDays: 1 }, allowedHosts: ["127.0.0.1"] }
    });
    try {
      const oldDate = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
      await srv.store.invocations.create({ id: "old-inv", apiId: "old", at: oldDate });

      await new Promise((resolve) => setTimeout(resolve, 220));
      const status = srv.retentionStatus();
      assert.ok(status.scheduled, "timer must be scheduled");
      assert.ok(status.runs >= 2, `expected at least two runs, got ${status.runs}`);
      assert.equal(status.inFlight, false);
      assert.ok(status.lastSuccessAt, "success must be recorded");

      const remaining = await srv.store.invocations.list();
      assert.equal(remaining.some((i) => i.id === "old-inv"), false, "old invocation must be purged");
      const audits = await srv.store.auditEvents.list({ action: "retention.purge" });
      assert.ok(audits.length >= 1, "purge must be audited");
    } finally {
      await srv.close();
    }
  });

  test("purge failure is recorded and does not delete data", async () => {
    const srv = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1"],
      retentionIntervalMs: 0,
      config: { store: { type: "memory" }, retention: { invocationsDays: 1, auditEventsDays: 1 }, allowedHosts: ["127.0.0.1"] }
    });
    try {
      const oldDate = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
      await srv.store.invocations.create({ id: "keep-inv", apiId: "keep", at: oldDate });

      const original = srv.store.auditEvents.create.bind(srv.store.auditEvents);
      srv.store.auditEvents.create = async () => {
        throw new Error("audit sink down");
      };
      try {
        await assert.rejects(() => srv.executeRetentionPurge(), /audit sink down/);
      } finally {
        srv.store.auditEvents.create = original;
      }

      const status = srv.retentionStatus();
      assert.ok(status.lastFailure, "failure must be recorded");
      assert.match(status.lastFailure.message, /audit sink down/);
      const remaining = await srv.store.invocations.list();
      assert.ok(remaining.some((i) => i.id === "keep-inv"), "failed purge must roll back the deletion");
    } finally {
      await srv.close();
    }
  });

  test("close cancels the timer, drains in-flight work, and is safe without listening", async () => {
    const srv = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1"],
      retentionIntervalMs: 30,
      config: { store: { type: "memory" }, retention: { invocationsDays: 1, auditEventsDays: 1 }, allowedHosts: ["127.0.0.1"] }
    });
    await new Promise((resolve) => setTimeout(resolve, 90));
    const before = srv.retentionStatus().runs;
    await srv.close();
    assert.equal(srv.retentionStatus().scheduled, false, "timer must be cleared");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(srv.retentionStatus().runs, before, "no purge may run after close");

    const neverListened = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1"] });
    await neverListened.close();
  });

  test("purge is single-flight and does not overlap", async () => {
    const srv = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1"],
      retentionIntervalMs: 0,
      config: { store: { type: "memory" }, retention: { invocationsDays: 1, auditEventsDays: 1 }, allowedHosts: ["127.0.0.1"] }
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = srv.retentionStatus().runs;
      await Promise.all([srv.executeRetentionPurge(), srv.executeRetentionPurge()]);
      const after = srv.retentionStatus().runs;
      assert.equal(after - before, 1, "concurrent purge calls must share one run");
      assert.equal(srv.retentionStatus().inFlight, false);
    } finally {
      await srv.close();
    }
  });
});
