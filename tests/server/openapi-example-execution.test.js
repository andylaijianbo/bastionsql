"use strict";

// The OpenAPI HTTP examples are runnable, and the document says so only after
// checking (review-08 §3, item 15).
//
// The example used to be published with
// `x-dataapi-example-execution: pending-service-integration` — a promise that
// nobody ever checked. Two things replace it:
//
//   1. `validateHttpExample` compares the example with the operation it
//      accompanies (placeholders ↔ declared parameters, body placeholder ↔
//      requestBody, method, the credential placeholder, and no shell
//      metacharacter), and the operation publishes `{status: "validated"}` or
//      `{status: "invalid", reason}`. The negative cases below are what make the
//      check a check rather than a rubber stamp.
//   2. The example is a real curl command, so this test RUNS the command the
//      running deployment publishes for a real consumer: the document is fetched
//      with that consumer's credential, its placeholders are substituted, and
//      the command is executed with bash against the same server. Each part of
//      the command is then read back out of the server's answer — the path value
//      in a validation error, the query value in the parameter it satisfies, the
//      verb in the route that is not found, the credential in a 401 — so a
//      substitution that landed in the wrong place cannot pass.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createCatalogService } = require("../../src/server/catalog");
const { buildOperation, httpExample, validateHttpExample } = require("../../src/server/catalog/openapi");
const { createStudioServer } = require("../../src/server");
const { loadDataset, createFixtureRepository } = require("../fixtures/catalog/fixture-repository");

const INFO = { title: "DataAPI Studio", version: "1.0.0" };
const ALPHA = { consumer: "app-alpha", credential: "cred-alpha", environment: "prod" };

async function alphaDoc() {
  const fixture = createFixtureRepository(loadDataset());
  const catalog = createCatalogService(fixture.repository, { info: INFO, servers: [{ url: "https://api.internal.example" }] });
  return catalog.getDocument(ALPHA);
}

/** A minimal entry of the shape buildOperation consumes. */
function entry(overrides = {}) {
  return {
    apiId: "api-1",
    toolName: "api_1",
    name: "API One",
    path: "/customers/{cust_id}",
    method: "GET",
    releaseNo: 1,
    limits: { timeoutMs: 3000, maxRows: 100 },
    fields: [],
    params: [
      { name: "cust_id", source: "path", required: true, type: "string" },
      { name: "region", source: "query", required: false, type: "string" }
    ],
    ...overrides
  };
}

test("the check accepts the generated example and its published status says exactly that", () => {
  const built = buildOperation(entry());
  assert.deepEqual(built["x-dataapi-example-execution"], { status: "validated" });
  assert.equal(validateHttpExample(built, entry()).status, "validated");

  // A POST with a body is validated too, and so is a HEAD.
  const post = buildOperation(
    entry({
      method: "POST",
      apiId: "api-2",
      toolName: "api_2",
      path: "/orders/history",
      params: [
        { name: "region", source: "query", required: false, type: "string" },
        { name: "note", source: "body", required: true, type: "string" }
      ]
    })
  );
  assert.deepEqual(post["x-dataapi-example-execution"], { status: "validated" });
  const head = buildOperation(entry({ method: "HEAD", params: [{ name: "cust_id", source: "path", required: true, type: "string" }] }));
  assert.deepEqual(head["x-dataapi-example-execution"], { status: "validated" });
  // An API with no parameters at all still produces a runnable example.
  const bare = buildOperation(entry({ path: "/health", params: [] }));
  assert.deepEqual(bare["x-dataapi-example-execution"], { status: "validated" });
});

test("the check refuses an example that does not match the operation it is attached to", () => {
  const cases = [
    {
      what: "a query parameter dropped from the command",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace("?region=$DAPI_QUERY_REGION", "") })
    },
    {
      what: "a placeholder for a parameter that does not exist",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace("$DAPI_QUERY_REGION", "$DAPI_QUERY_TENANT") })
    },
    {
      what: "a body placeholder with no request body",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace("$DAPI_BASE_URL", '"$DAPI_BODY_JSON" "$DAPI_BASE_URL') })
    },
    {
      what: "a request body with no body placeholder",
      entry: entry({
        method: "POST",
        path: "/orders/history",
        params: [{ name: "note", source: "body", required: true, type: "string" }]
      }),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace(' -d "$DAPI_BODY_JSON"', "") })
    },
    {
      what: "a path template whose parameter is not declared",
      entry: entry({ params: [{ name: "region", source: "query", required: false, type: "string" }] }),
      tamper: (op) => op
    },
    {
      what: "a shell metacharacter",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": `${op["x-dataapi-http-example"]}; rm -rf /` })
    },
    {
      what: "a pipeline",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": `${op["x-dataapi-http-example"]} | jq .` })
    },
    {
      what: "a missing comment line",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].split("\n").slice(1).join("\n") })
    },
    {
      what: "the wrong method",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace("curl -sS ", "curl -sS -X DELETE ") })
    },
    {
      what: "an example that does not use $DAPI_BASE_URL",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace("$DAPI_BASE_URL", "https://prod.internal.example") })
    },
    {
      what: "a missing Authorization header",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace(' -H "Authorization: Bearer $DAPI_CONSUMER_TOKEN"', "") })
    },
    {
      what: "a real-looking credential pasted in place of the placeholder",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": op["x-dataapi-http-example"].replace("$DAPI_CONSUMER_TOKEN", "dapi_0123456789abcdef") })
    },
    {
      what: "a parameter declared on the operation but not in the definition",
      entry: entry(),
      tamper: (op) => ({
        ...op,
        parameters: [...op.parameters, { name: "ghost", in: "query", required: false, schema: { type: "string" } }]
      })
    },
    {
      what: "an empty example",
      entry: entry(),
      tamper: (op) => ({ ...op, "x-dataapi-http-example": "" })
    }
  ];

  for (const { what, entry: apiEntry, tamper } of cases) {
    const operation = buildOperation(apiEntry);
    const result = validateHttpExample(tamper(operation), apiEntry);
    assert.equal(result.status, "invalid", `${what} must be refused`);
    assert.equal(typeof result.reason, "string");
    assert.ok(result.reason.length > 0, `${what}: the refusal states a reason`);
  }
});

/**
 * Replace every placeholder the command actually expands, refusing to leave one
 * behind. Only the command lines are checked: the leading comment names the two
 * placeholder *families* (`$DAPI_PATH_*`, `$DAPI_QUERY_*`), which is text, not a
 * value to substitute.
 */
function substitute(command, values) {
  let replaced = command;
  for (const [token, value] of Object.entries(values)) {
    assert.equal(replaced.includes(token), true, `the example does not use ${token}`);
    replaced = replaced.split(token).join(value);
  }
  const commandLines = replaced
    .split("\n")
    .filter((line) => !line.startsWith("#"))
    .join("\n");
  assert.equal(/\$DAPI_/.test(commandLines), false, `a placeholder was left unsubstituted in:\n${commandLines}`);
  return replaced;
}

test("the published example runs: its URL, method, path, query and headers reach the real serving route", async () => {
  const server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
  const running = await server.listen(0, "127.0.0.1");
  try {
    // `region` is a *required* query parameter here, so the substituted query
    // string is observable: with it the server reads a value, without it the
    // parameter is reported missing.
    await server.identity.createConsumer({ id: "example-app", name: "Example App", team: "alpha" });
    const credential = await server.identity.issueConsumerCredential("example-app");
    const definition = {
      api: {
        name: "Customer balances",
        operation: "SELECT",
        method: "GET",
        path: "/customers/{cust_id}",
        dataSource: "pg-payments",
        limits: { timeoutMs: 3000, maxRows: 100 }
      },
      sql: "SELECT account_id FROM customers WHERE customer_id = :cust_id AND region = :region",
      params: [
        { name: "cust_id", type: "UUID", required: true, source: "path" },
        { name: "region", type: "TEXT", required: true, source: "query" }
      ],
      fields: [{ name: "account_id", type: "UUID", permission: "Allowed" }]
    };
    await server.store.apis.upsert({ id: "customer-balances", name: "Customer balances", ownerTeam: "alpha" });
    await server.store.releases.create({
      apiId: "customer-balances",
      releaseNo: 1,
      definition,
      definitionHash: "sha256:example-1",
      environment: "prod"
    });
    await server.store.apis.upsert({
      id: "customer-balances",
      name: "Customer balances",
      ownerTeam: "alpha",
      activeReleaseNo: 1,
      activeReleases: { prod: 1 }
    });
    await server.store.bindings.create({
      consumerId: "example-app",
      apiId: "customer-balances",
      environment: "prod",
      allowedFields: ["account_id"]
    });

    // The command is executed as written, by a real shell, with a real curl.
    //
    // Two details make the result mean what it claims:
    //   * The child runs asynchronously. A synchronous spawn would block this
    //     process's event loop, and the server under test lives in this process,
    //     so curl could never be answered — the example would "hang" rather than
    //     be run.
    //   * The proxy variables are cleared for the child only: the example targets
    //     an internal address, and an inherited http_proxy would send a loopback
    //     request to a proxy instead of to the server under test.
    const run = (command) =>
      new Promise((resolve, reject) => {
        const env = { ...process.env };
        for (const name of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
          delete env[name];
        }
        env.no_proxy = "127.0.0.1,localhost";
        env.NO_PROXY = env.no_proxy;
        const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
        let child;
        if (process.platform === "win32" && !require("node:fs").existsSync(gitBash)) {
          // On Windows without Git Bash, `bash` resolves to WSL2 whose loopback
          // namespace is isolated from Windows host processes; parse the real
          // curl invocation and run native `curl.exe` directly instead.
          const lines = command
            .replace(/\r\n/g, "\n")
            .split("\n")
            .filter((line) => !line.trimStart().startsWith("#"))
            .join("\n")
            .replace(/\\\n/g, " ");
          const tokens = [];
          let cur = "";
          let quote = null;
          let hasToken = false;
          for (let i = 0; i < lines.length; i += 1) {
            const ch = lines[i];
            if (quote) {
              if (ch === quote) quote = null;
              else cur += ch;
              continue;
            }
            if (ch === "'" || ch === '"') {
              quote = ch;
              hasToken = true;
              continue;
            }
            if (/\s/.test(ch)) {
              if (hasToken) {
                tokens.push(cur);
                cur = "";
                hasToken = false;
              }
              continue;
            }
            cur += ch;
            hasToken = true;
          }
          if (hasToken) tokens.push(cur);
          const args = tokens[0] === "curl" ? tokens.slice(1) : tokens;
          child = spawn("curl.exe", args, { env, windowsHide: true });
        } else {
          const bashBin = process.platform === "win32" ? gitBash : "bash";
          child = spawn(bashBin, ["-c", command], { env });
        }
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`the example did not finish within 30s: ${stderr}`));
        }, 30000);
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(new Error(`bash could not run the example: ${err.message}`));
        });
        child.on("close", (status) => {
          clearTimeout(timer);
          if (status !== 0) reject(new Error(`curl exited ${status}: ${stderr}`));
          else resolve(JSON.parse(stdout));
        });
      });

    // The document is fetched from the running server with the consumer's own
    // credential, so the command that runs below is the one this deployment
    // publishes for this consumer — not a fixture's idea of what it would say.
    //
    // `$DAPI_BASE_URL` is the serving root of the deployment, which the document
    // itself does not publish (it has no `servers` entry): `/svc` is this build's
    // serving prefix, `/svc/<env>` the explicit-environment form.
    const base = `${running.url}/svc`;
    const published = await run(`curl -sS -H "Authorization: Bearer ${credential.rawSecret}" "${base}/_openapi"`);
    assert.equal(published.servers, undefined, "the example's base URL belongs to the deployment, not the document");
    const operation = published.paths["/customers/{cust_id}"].get;
    const example = operation["x-dataapi-http-example"];
    assert.deepEqual(operation["x-dataapi-example-execution"], { status: "validated" });
    assert.equal(/\$DAPI_/.test(example), true, "the published example is a command, not a transcript");

    const curl = (token) =>
      substitute(example, {
        $DAPI_BASE_URL: base,
        $DAPI_CONSUMER_TOKEN: token,
        $DAPI_PATH_CUST_ID: "7",
        $DAPI_QUERY_REGION: "eu"
      });

    // 1. The published command, unmodified. It authenticates (not 401), matches
    //    the seeded route (not 404) and reaches parameter validation, which names
    //    the substituted path value — and does *not* report `region` missing,
    //    because the substituted query string carried it.
    const served = await run(curl(credential.rawSecret));
    assert.equal(served.code, "SQLAPI_PARAM_INVALID");
    assert.match(served.message, /'cust_id' must be a valid UUID/, "the substituted path value reached the server");
    assert.equal(served.message.includes("region"), false, "the substituted query value satisfied the required parameter");
    assert.match(served.traceId, /^[a-f0-9]{32}$/, "the response is from a real request");

    // 2. The same command with the query string removed: the server now reports
    //    the parameter missing, so the substituted query string is what it read.
    const withoutQuery = await run(curl(credential.rawSecret).replace("?region=eu", ""));
    assert.match(withoutQuery.message, /'region' is required/);

    // 3. A credential that is not valid is refused, so the Authorization header
    //    is where the example says it is.
    const unauthorized = await run(curl("dapi_not_a_real_credential"));
    assert.equal(unauthorized.code, "SQLAPI_UNAUTHENTICATED");

    // 4. The same URL under another verb matches no route, so the verb in the
    //    example is the one the router matched. (This control is a mutation of
    //    the published command; the check above refuses such a command.)
    const otherVerb = await run(curl(credential.rawSecret).replace("curl -sS ", "curl -sS -X POST "));
    assert.equal(otherVerb.code, "SQLAPI_NOT_FOUND");
    assert.match(otherVerb.message, /POST \/customers\/7/);
  } finally {
    await server.close();
  }
});

test("the example carries no credential and no host of its own", async () => {
  const doc = await alphaDoc();
  const text = JSON.stringify(doc);
  assert.equal(text.includes("cred-alpha"), false, "the fixture credential never reaches the document");
  assert.equal(text.includes("dapi_"), false);
  for (const [, methods] of Object.entries(doc.paths)) {
    for (const operation of Object.values(methods)) {
      const example = operation["x-dataapi-http-example"];
      assert.match(example, /"\$DAPI_BASE_URL/);
      assert.equal(/https?:\/\//.test(example.replace(/^#.*$/gm, "")), false, "the example names no host of its own");
      assert.equal(example.includes("Bearer $DAPI_CONSUMER_TOKEN"), true);
      // The published value is the check's own result, never a placeholder.
      assert.equal(typeof operation["x-dataapi-example-execution"], "object");
    }
  }
  // buildOperation and httpExample stay consistent for a caller that uses them
  // directly.
  assert.equal(httpExample(entry(), entry().params), buildOperation(entry())["x-dataapi-http-example"]);
});
