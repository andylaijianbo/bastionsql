import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const baseURL = process.env.BASTION_BASE_URL || "http://127.0.0.1:4188";
const consumerToken = process.env.BASTION_CONSUMER_TOKEN || "bsql_c_demo_ai_assistant_01";
const authorToken = process.env.BASTION_AUTHOR_TOKEN || "bsql_a_demo_author_01";
const aliceToken = process.env.BASTION_ALICE_TOKEN || "bsql_a_demo_alice_01";

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function testConsumerMCP() {
  const client = new Client({ name: "bastionsql-node-consumer-interop", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp?env=prod`), {
    requestInit: {
      headers: { Authorization: `Bearer ${consumerToken}` },
    },
  });
  await client.connect(transport);

  try {
    const toolsResp = await client.listTools();
    const names = toolsResp.tools.map((t) => t.name);
    assert(names.includes("bastion_discover_apis") && names.includes("bastion_invoke_api") && names.length === 3,
      `Expected 3 progressive consumer tools, got ${JSON.stringify(names)}`);

    const discRes = await client.callTool({ name: "bastion_discover_apis", arguments: {} });
    const apis = discRes.structuredContent?.apis || [];
    assert(apis.length >= 4, `Expected >=4 discovered APIs, got ${apis.length}`);

    const invRes = await client.callTool({
      name: "bastion_invoke_api",
      arguments: { apiId: "commerce-orders", params: { status: "paid" } },
    });
    assert(!invRes.isError, `Expected commerce-orders call to succeed: ${JSON.stringify(invRes)}`);
    const rows = invRes.structuredContent?.data || [];
    assert(rows.length >= 1, "Expected >=1 order row");
    assert(rows[0].customer_email === "***", `Expected masked email '***', got ${rows[0].customer_email}`);

    const resList = await client.listResources();
    assert((resList.resources || []).length >= 1, "Expected >=1 MCP resource");
    const firstUri = resList.resources[0].uri;
    const readRes = await client.readResource({ uri: firstUri });
    assert((readRes.contents || []).length === 1, "Expected resource contents");
  } finally {
    await client.close();
  }

  // Verify OBO Row-Scope via Alice's X-Delegated-User-Token
  const oboClient = new Client({ name: "bastionsql-node-obo-interop", version: "1.0.0" });
  const oboTransport = new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp?env=prod`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${consumerToken}`,
        "X-Delegated-User-Token": aliceToken,
      },
    },
  });
  await oboClient.connect(oboTransport);
  try {
    const regRes = await oboClient.callTool({
      name: "bastion_invoke_api",
      arguments: { apiId: "regional-orders", params: {} },
    });
    assert(!regRes.isError, `OBO regional-orders failed: ${JSON.stringify(regRes)}`);
    const rows = regRes.structuredContent?.data || [];
    assert(rows.length >= 1 && rows.every((r) => r.region === "cn-east"),
      `Expected only cn-east rows for Alice, got ${JSON.stringify(rows)}`);
  } finally {
    await oboClient.close();
  }
}

async function testAuthorMCP() {
  const client = new Client({ name: "bastionsql-node-author-interop", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp-author`), {
    requestInit: {
      headers: { Authorization: `Bearer ${authorToken}` },
    },
  });
  await client.connect(transport);
  try {
    const toolsResp = await client.listTools();
    assert(toolsResp.tools.length === 6, `Expected strictly 6 /mcp-author tools, got ${toolsResp.tools.length}`);

    const schemaRes = await client.callTool({
      name: "bastion_author_introspect_schema",
      arguments: { datasourceId: "demo-commerce" },
    });
    assert(!schemaRes.isError, "Expected /mcp-author introspect schema to succeed");
    const tblNames = (schemaRes.structuredContent?.tables || []).map((t) => t.name);
    assert(tblNames.includes("orders") && tblNames.includes("inventory"),
      `Expected orders and inventory tables, got ${JSON.stringify(tblNames)}`);

    // Forbidden lifecycle call MUST fail with BASTION_FORBIDDEN
    let forbiddenErr = "";
    try {
      await client.callTool({ name: "approve_candidate", arguments: {} });
    } catch (err) {
      forbiddenErr = err instanceof Error ? err.message : String(err);
    }
    assert(forbiddenErr.includes("BASTION_FORBIDDEN"), `Expected BASTION_FORBIDDEN for approve_candidate, got: ${forbiddenErr}`);
  } finally {
    await client.close();
  }

  // Cross-plane credential rejection check
  const wrongClient = new Client({ name: "bastionsql-node-wrong-plane", version: "1.0.0" });
  const wrongTransport = new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp-author`), {
    requestInit: {
      headers: { Authorization: `Bearer ${consumerToken}` },
    },
  });
  let crossRejected = false;
  try {
    await wrongClient.connect(wrongTransport);
  } catch {
    crossRejected = true;
  }
  assert(crossRejected, "Consumer token bsql_c_* must be rejected on /mcp-author");
}

await testConsumerMCP();
await testAuthorMCP();
console.log("NODE_MCP_SDK_INTEROP_OK: Consumer /mcp (progressive, OBO, resources) + Author /mcp-author (6 tools, forbidden check, token boundary) passed");
