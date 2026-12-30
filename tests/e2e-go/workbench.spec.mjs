import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(new URL("./package.json", import.meta.url));
const { chromium } = require("playwright");

const baseURL = process.env.BASTION_BASE_URL || "http://127.0.0.1:4188";
const saveScreenshots = process.env.BASTION_SAVE_SCREENSHOTS === "1";
const cjkRe = /[\u4e00-\u9fff]/;

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

const consoleErrors = [];
const pageErrors = [];
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});
page.on("pageerror", (err) => pageErrors.push(err.message));

async function assertZeroCJK(stage) {
  const txt = await page.locator("body").innerText();
  assert(!cjkRe.test(txt), `Gate 8 Violation — Chinese character leaked in EN mode during [${stage}]: ${txt.slice(0, 300)}`);
}

async function clickForResponse(buttonName, method, pathname) {
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === method && new URL(res.url()).pathname === pathname),
    page.getByRole("button", { name: buttonName, exact: true }).click(),
  ]);
  assert(response.ok(), `${method} ${pathname} returned HTTP ${response.status()}`);
  return response;
}

async function signOut(target) {
  // Sign out lives in the account menu in the top bar.
  await target.locator("header").getByRole("button", { name: /^(Platform Admin|Security Reviewer|API Author|Alice Chen|Bob Miller)$/ }).click();
  await target.getByRole("menuitem", { name: "Sign out" }).click();
}

function assertScopedCustomers(result, channel) {
  assert(result?.meta?.environment === "dev" && result.meta.api === "customer-profiles", `${channel} must execute the dev customer release`);
  assert(result.data?.length > 0 && result.data.every((row) =>
    Object.keys(row).length === 1 && typeof row.email === "string" && /^.[*]{3}@/.test(row.email)),
  `${channel} must return only the masked email field`);
}

const financeApp = "e2e-finance-stock";
const pendingApp = "e2e-finance-planning";
async function seedFinanceApps() {
  async function post(endpoint, data) {
    const res = await page.request.post(baseURL + "/api/v1/" + endpoint, {
      headers: { Authorization: "Bearer bsql_a_demo_admin_01" }, data,
    });
    assert(res.ok(), `test fixture ${endpoint}: HTTP ${res.status()}`);
    return res.json();
  }
  for (const id of [financeApp, pendingApp]) {
    await post("consumers", { id, name: id, kind: "service", team: "finance" });
  }
  await post("bindings", { consumerId: financeApp, apiId: "inventory-restock", environment: "dev" });
  await post("bindings", { consumerId: financeApp, apiId: "commerce-orders", environment: "dev", allowedFields: ["order_no", "status"] });
  return (await post("consumers/" + financeApp + "/credentials", { name: "workbench-e2e" })).token;
}

async function exerciseInventoryWrite(tab, credential) {
  const token = tab.locator("#sandbox-credential");
  const preview = tab.getByRole("button", { name: "Preview over HTTP", exact: true });
  const commit = tab.getByRole("group", { name: "Confirm changes in dev", exact: true })
    .getByRole("button", { name: "Submit changes", exact: true });
  assert(await token.inputValue() === "" && await preview.isDisabled(), "A scoped sandbox must require the selected application's credential");
  assert(await commit.count() === 0, "The first write action must be a preview");
  await token.fill(credential);
  await tab.getByLabel(/^sku ·/).fill("SKU-100");
  const delta = tab.getByLabel(/^delta ·/);
  await delta.fill("2");
  async function run(button) {
    const [response] = await Promise.all([
      tab.waitForResponse(res => res.request().method() === "POST" && new URL(res.url()).pathname === "/svc/inventory/restock"),
      button.press("Enter"),
    ]);
    assert(response.ok(), `inventory returned HTTP ${response.status()}`);
    assert(response.request().headers()["x-bastion-expected-consumer"] === financeApp, "The request must be bound to the selected application");
    const { meta } = await response.json();
    assert(meta.consumerId === financeApp && meta.environment === "dev" && meta.release === 1, "The response must identify the authorized dev release");
    return meta.metadata;
  }
  const estimate = await run(preview);
  assert(estimate.dryRun && estimate.impactSummary.estimatedRows === 1, "Preview must estimate the one matching SKU");
  await tab.getByText(/Preview complete.*1 rows/).waitFor();
  assert(await commit.isDisabled(), "Actual submission requires an idempotency key");
  await delta.fill("3");
  await commit.waitFor({ state: "detached" });
  await run(preview);
  await tab.getByLabel(/Idempotency-Key/).fill("e2e-finance-stock-adjustment");
  const first = await run(commit);
  await tab.getByText(/Committed.*1 rows affected/).waitFor();
  const replay = await run(commit);
  assert(first.affectedRows === 1 && first.replayed === false && replay.affectedRows === 1 && replay.replayed === true,
    "Repeating the submission must replay the first adjustment");
}

try {
  // 1. Fresh load -> English mode with ZERO Chinese characters
  await page.goto(baseURL, { waitUntil: "networkidle" });
  await page.waitForSelector('input[name="username"]');
  await assertZeroCJK("login");

  // 2. Author flow: Sign in as author, lock API, run debug-run, propose candidate
  await page.fill('input[name="username"]', "author");
  await page.fill('input[name="password"]', "demo");
  await page.click('button[type="submit"]');
  await page.waitForSelector('[data-tab="overview"]');
  await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
  await page.getByRole("cell", { name: /commerce-orders/ }).waitFor();
  await assertZeroCJK("overview");

  if (saveScreenshots) {
    fs.mkdirSync(path.resolve("docs/screenshots"), { recursive: true });
    await page.screenshot({ path: path.resolve("docs/screenshots/workbench-overview-en.png") });
  }

  await page.click('[data-tab="studio"]');
  await page.waitForSelector('[data-testid="sql-codemirror-editor"] .cm-content');
  await assertZeroCJK("studio-initial");

  // Editing one API must survive a round trip through another API and its controls.
  const apiRail = page.locator("#studio-api-list");
  const inventory = apiRail.getByRole("button", { name: /Inventory Restock/ });
  const orders = apiRail.getByRole("button", { name: /Commerce Orders Query/ });
  const guardrails = page.getByRole("tab", { name: "Settings", exact: true });
  const maxRows = page.getByRole("spinbutton", { name: "Max rows", exact: true });
  await inventory.click();
  await guardrails.click();
  assert(await maxRows.inputValue() === "50", "Seeded inventory row limit");
  await maxRows.fill("49");
  await page.getByText("Unsaved changes", { exact: true }).waitFor();
  await orders.click();
  await page.getByText("Saved", { exact: true }).waitFor();
  await inventory.click();
  assert(await maxRows.inputValue() === "49", "Switching APIs must preserve the inventory draft");
  await page.click('[data-tab="catalog"]');
  await page.click('[data-tab="studio"]');
  await inventory.click();
  await guardrails.click();
  assert(await maxRows.inputValue() === "49", "Returning to Studio must preserve the inventory draft");
  await page.getByRole("tab", { name: /^Releases/ }).click();
  await page.getByText("api.limits.maxRows", { exact: true }).waitFor();
  await page.getByText("+ 49", { exact: true }).waitFor();
  await guardrails.click();
  await maxRows.fill("50");
  await orders.click();
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.getByRole("button", { name: "Collapse API list" }).click();
  const pagination = page.locator("select").filter({ has: page.locator('option[value="keyset"]') });
  assert(await pagination.evaluate((el) => el.clientWidth) >= 100, "Pagination mode should fit its control");
  await page.getByRole("button", { name: "Expand API list" }).click();
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole("button", { name: "Start editing", exact: true }).click();
  await page.getByText(/^Editing: /).waitFor();

  await page.getByRole("button", { name: "Debug Run" }).click();
  await page.waitForSelector('text=ORD-2026-0101');
  await assertZeroCJK("studio-debug-run");

  if (saveScreenshots) {
    await page.screenshot({ path: path.resolve("docs/screenshots/workbench-studio-en.png") });
  }

  await page.getByRole("button", { name: "Propose Candidate" }).click();
  await page.getByText("Candidate submitted for review.", { exact: true }).waitFor();

  // Sign out as author -> sign in as reviewer to approve & activate (SoD enforcement!)
  await signOut(page);
  await page.waitForSelector('input[name="username"]');

  await page.fill('input[name="username"]', "reviewer");
  await page.fill('input[name="password"]', "demo");
  await page.click('button[type="submit"]');
  await page.waitForSelector('[data-tab="governance"]');

  await page.click('[data-tab="governance"]');
  await page.waitForSelector('text=customer-profiles');
  await assertZeroCJK("governance-en");

  // Approve and activate the newly proposed candidate (or pending candidate)
  const approveBtns = page.getByRole("button", { name: "Approve", exact: true });
  const appCount = await approveBtns.count();
  assert(appCount >= 1, "Expected at least 1 PROPOSED candidate waiting for approval");
  await approveBtns.first().click();
  const activateBtn = page.getByRole("button", { name: "Activate", exact: true }).first();
  await activateBtn.waitFor();
  await activateBtn.click();
  await page.getByRole("status").filter({ hasText: /Activated/ }).waitFor();

  // 3. Datasources + Schema Browser
  await page.click('[data-tab="datasources"]');
  await page.waitForSelector('text=Commerce Demo SQLite');
  await page.getByRole("button", { name: "Test connection", exact: true }).first().click();
  await page.waitForSelector('text=ms)');
  await page.getByRole("button", { name: "Browse schema", exact: true }).first().click();
  await page.waitForSelector('text=main.orders');
  await assertZeroCJK("datasources");

  // 4. Consumers + Sandbox (HTTP + MCP)
  await page.click('[data-tab="consumers"]');
  await page.waitForSelector('text=Demo AI Assistant');
  await page.getByRole("button", { name: "Try API", exact: true }).click();
  await page.getByRole("button", { name: "Run over HTTP", exact: true }).click();
  await page.waitForSelector('pre:has-text("ORD-2026-0101")');
  await page.getByRole("button", { name: "Run over MCP", exact: true }).click();
  await page.waitForSelector('pre:has-text("structuredContent")');
  await assertZeroCJK("consumers");

  // 5. Observability + Audit Chain Verified
  await page.click('[data-tab="observability"]');
  await page.waitForSelector('text=Audit Hash Chain Verified');
  await assertZeroCJK("observability");

  // 6. Bilingual EN -> ZH toggle, persistence across reload, and ZH -> EN restore
  await page.click("#langToggleBtn");
  await page.waitForSelector('text=审计哈希链校验通过');
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-tab="governance"]');
  await page.click('[data-tab="governance"]');
  await page.getByRole("heading", { name: "审批治理" }).waitFor();

  if (saveScreenshots) {
    await page.screenshot({ path: path.resolve("docs/screenshots/workbench-governance-zh.png") });
  }

  await page.click("#langToggleBtn");
  await page.getByRole("heading", { name: "Governance" }).waitFor();
  await assertZeroCJK("after-zh-roundtrip");

  // Only dev and prod are seeded. Check the empty environment before using a live dev release.
  await signOut(page);
  const financeCredential = await seedFinanceApps();
  await page.goto(baseURL + "/catalog");
  await page.fill('input[name="username"]', "bob");
  await page.fill('input[name="password"]', "demo");
  await page.click('button[type="submit"]');
  await page.click('[data-tab="catalog"]');
  const environment = page.getByRole("combobox", { name: "Environment", exact: true });
  const application = page.getByRole("combobox", { name: "Application", exact: true });
  await application.selectOption(financeApp);
  await environment.selectOption("test");
  await page.getByText("No API is published in test.", { exact: true }).waitFor();
  assert(await page.getByRole("button", { name: "Try in sandbox" }).count() === 0, "An empty environment must not offer a stale target");
  await environment.selectOption("dev");
  await page.getByRole("textbox", { name: /Search APIs/ }).fill("inventory");
  await page.getByRole("heading", { name: /Inventory Restock/ }).waitFor();
  await page.getByRole("button", { name: /Inventory Restock.*POST/ }).waitFor();
  await page.getByRole("combobox", { name: "Version", exact: true }).selectOption("1");
  const inventoryDocs = "/catalog?api=inventory-restock&env=dev&version=1&app=" + financeApp;
  await page.waitForURL(url => url.pathname + url.search === inventoryDocs);
  const shared = await context.newPage();
  try {
    await shared.setViewportSize({ width: 390, height: 844 });
    await shared.goto(page.url());
    await shared.getByRole("heading", {name:/Inventory Restock/}).waitFor();
    await shared.reload();
    await shared.getByRole("heading", {name:/Inventory Restock/}).waitFor();
    assert(await shared.getByRole("combobox", { name: "Version", exact: true }).inputValue() === "1" && await shared.getByRole("combobox", { name: "Environment", exact: true }).inputValue() === "dev", "Shared catalog link must restore the environment and version");
    const expandList = shared.getByRole("button", { name: "Expand API list" });
    assert(await expandList.getAttribute("aria-expanded") === "false", "A narrow shared link must open on API details");
    const inventoryHeading = shared.getByRole("heading", { name: /Inventory Restock/ });
    const inventoryName = await inventoryHeading.innerText();
    const detailHeading = await inventoryHeading.boundingBox();
    assert(detailHeading && detailHeading.y >= 0 && detailHeading.y < 844, "The linked API must appear in the first viewport");
    assert(await shared.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Catalog must fit a narrow viewport");

    const menu = shared.locator('header [data-sidebar="trigger"]');
    await menu.click();
    const drawer = shared.getByRole("dialog", { name: "Main navigation" });
    await drawer.waitFor();
    await shared.keyboard.press("Tab");
    assert(await drawer.evaluate((el) => el.contains(document.activeElement)), "Keyboard navigation must stay inside the open drawer");
    await shared.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    assert(await menu.evaluate((el) => el === document.activeElement), "Dismissing navigation must return focus to the menu");

    await shared.getByRole("tab", { name: "HTTP", exact: true }).press("ArrowRight");
    const mcpTab = shared.getByRole("tab", { name: "MCP", exact: true });
    assert(await mcpTab.getAttribute("aria-selected") === "true", "ArrowRight must activate the next documentation tab");
    const launch = shared.getByRole("button", { name: "Try in sandbox", exact: true });
    await launch.focus();
    const originalTop = await launch.evaluate((el) => { el.scrollIntoView({ block: "center" }); return el.getBoundingClientRect().top; });
    await launch.press("Enter");
    const back = shared.getByRole("button", { name: "API documentation", exact: true });
    await back.waitFor();
    assert(await shared.getByRole("combobox", { name: "API", exact: true }).inputValue() === "inventory-restock", "Sandbox must open the selected API");
    await exerciseInventoryWrite(shared, financeCredential);
    await back.press("Enter");
    await shared.waitForURL(url => url.pathname + url.search === inventoryDocs);
    await launch.waitFor();
    assert(await mcpTab.getAttribute("aria-selected") === "true", "Returning to a release must restore its documentation tab");
    assert(await launch.evaluate((el, top) => el === document.activeElement && Math.abs(el.getBoundingClientRect().top - top) < 3, originalTop), "Catalog must restore focus and scroll to the launch point");

    await shared.keyboard.press("Control+k");
    const palette = shared.getByRole("dialog");
    await palette.getByRole("textbox").fill("inventory");
    await palette.getByRole("button", {name:/Inventory Restock.*dev/}).waitFor();
    await shared.keyboard.press("ArrowDown");
    await shared.keyboard.press("Enter");
    await palette.waitFor({ state: "hidden" });
    await shared.waitForURL(url => url.pathname + url.search === "/catalog?api=inventory-restock&env=dev&app=" + financeApp);
    await shared.keyboard.press("Control+k");
    await palette.getByRole("textbox").waitFor();
    await palette.getByRole("textbox").fill("inventory");
    assert(await palette.getByRole("button", {name:/Edit .* in Studio/}).count() === 0, "Viewer search must not offer a draft edit");
    await palette.getByRole("textbox").fill("试调 inventory");
    // Click the command itself instead of pressing Enter on the first DOM button:
    // the palette re-sorts and re-renders as its queries settle, so keyboard focus
    // order is not a stable way to pick the dev sandbox command.
    await palette.getByRole("button", { name: `Try ${inventoryName} in the sandbox dev` }).click();
    await back.waitFor();
    assert(await shared.getByRole("combobox", { name: "Environment", exact: true }).inputValue() === "dev", "A try command must keep the current environment");
    assert(await shared.getByRole("combobox", { name: "API", exact: true }).inputValue() === "inventory-restock", "A try command must select its matching API");
  } finally {
    await shared.close();
  }
  await application.selectOption(pendingApp);
  await page.getByRole("button", { name: "Request access", exact: true }).click();
  await page.getByRole("textbox", { name: "Reason", exact: true }).fill("Inventory reconciliation");
  const submitted = await clickForResponse("Submit request", "POST", "/api/v1/access-requests");
  const request = submitted.request().postDataJSON();
  assert(request.apiId === "inventory-restock" && request.environment === "dev" && request.consumerId === pendingApp, "The request must match the selected application and release");
  await page.getByRole("button", { name: "Request progress", exact: true }).waitFor();
  assert(await page.getByRole("button", { name: "Try in sandbox" }).count() === 0, "A pending application must see its request progress");
  await application.selectOption(financeApp);
  await page.getByRole("button", { name: "Try in sandbox" }).waitFor();
  await page.goto(baseURL + "/catalog?api=commerce-orders&env=dev&app=" + financeApp);
  await page.getByRole("heading", { name: "Fields granted to " + financeApp }).waitFor();
  await page.getByRole("button", { name: "Try in sandbox" }).press("Enter");
  await page.locator("#sandbox-credential").fill(financeCredential);
  // Filter to the two shipped orders so the page is untruncated; a truncated page
  // ordered by denied "id" is asserted below via API (outside browser console).
  await page.getByText("Edit as JSON", { exact: true }).click();
  await page.getByLabel("Request parameters (JSON object)").fill('{"status":"shipped"}');
  const [orderResponse] = await Promise.all([
    page.waitForResponse(res => res.request().method() === "GET" && new URL(res.url()).pathname === "/svc/commerce/orders"),
    page.getByRole("button", { name: "Run over HTTP", exact: true }).press("Enter"),
  ]);
  const order = await orderResponse.json();
  assert(orderResponse.ok() && order.meta.consumerId === financeApp && !order.meta.truncated && order.data.length === 2 &&
    order.data.every(row => Object.keys(row).sort().join(",") === "order_no,status"), "The viewer must receive only the two fields granted to this application");
  await page.getByText("Trace · " + order.meta.traceId, { exact: true }).waitFor();

  const defaultPage = await page.request.get(baseURL + "/svc/commerce/orders?env=dev", { headers: { Authorization: `Bearer ${financeCredential}` } });
  const defaultPageBody = await defaultPage.json();
  assert(defaultPage.status() === 400 && defaultPageBody.code === "BASTION_VALIDATION_FAILED",
    "A truncated page ordered by a column outside the binding's allowedFields must fail explicitly rather than return an empty cursor");

  // Grant one masked field in dev and exercise the saved scope through both data-plane entry points.
  await signOut(page);
  await page.fill('input[name="username"]', "admin");
  await page.fill('input[name="password"]', "demo");
  await page.click('button[type="submit"]');
  await page.click('[data-tab="consumers"]');
  await environment.selectOption("dev");
  await page.getByRole("button", { name: "Grant access", exact: true }).click();
  const grantSheet = page.getByRole("dialog", { name: "Grant access" });
  await grantSheet.getByRole("combobox", { name: "Consumer", exact: true }).selectOption("demo-ai-assistant");
  await grantSheet.getByRole("combobox", { name: "API", exact: true }).selectOption("customer-profiles");
  await grantSheet.getByRole("checkbox", { name: /^email\b/ }).check();
  await grantSheet.getByText("Effective fields: email", { exact: true }).waitFor();
  await grantSheet.getByText("email · email → r***@example.org", { exact: true }).waitFor();
  await grantSheet.getByRole("spinbutton", { name: "Rate limit (per minute)", exact: true }).fill("37");
  const expiresLocal = `${new Date().getUTCFullYear() + 1}-07-15T12:30`;
  await grantSheet.getByLabel(/Expires at/).fill(expiresLocal);
  const expiresAt = await page.evaluate((value) => new Date(value).getTime(), expiresLocal);
  const saved = await clickForResponse("Save", "POST", "/api/v1/bindings");
  const grant = await saved.json();
  assert(grant.consumerId === "demo-ai-assistant" && grant.apiId === "customer-profiles" && grant.environment === "dev", "Saved binding target");
  assert(grant.allowedFields.length === 1 && grant.allowedFields[0] === "email" && grant.rateLimitPerMin === 37, "Saved binding fields and quota");
  assert(Date.parse(grant.expiresAt) === expiresAt, "Saved binding expiration must match local input");
  await page.getByText("email · 37/min", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Try API", exact: true }).click();
  await page.getByRole("combobox", { name: "API", exact: true }).selectOption("customer-profiles");
  const http = await clickForResponse("Run over HTTP", "GET", "/svc/crm/customers");
  assertScopedCustomers(await http.json(), "HTTP");
  const mcp = await clickForResponse("Run over MCP", "POST", "/mcp");
  assertScopedCustomers((await mcp.json()).result?.structuredContent, "MCP");

  const caseForm = page.locator("details").filter({has:page.getByText("Save as acceptance case", {exact:true})});
  await caseForm.locator("summary").click();
  await caseForm.getByLabel("Case name").fill("sandbox-email-contract");
  await caseForm.getByLabel("Minimum rows").fill("1");
  await caseForm.getByLabel("email", {exact:true}).check();
  await caseForm.getByLabel(/Forbidden fields/).fill("ssn_last4");
  const [caseSaved] = await Promise.all([
    page.waitForResponse((res) => res.url().endsWith("/customer-profiles/acceptance-cases") && res.request().method() === "POST"),
    caseForm.getByRole("button", {name:"Save", exact:true}).click(),
  ]);
  const example = caseSaved.request().postDataJSON();
  assert(caseSaved.ok() && example.expectFields[0] === "email" && example.forbiddenFields[0] === "ssn_last4" && example.environment === "dev", "Saved assertions must describe the completed sandbox run");
  assert(!JSON.stringify(example).includes("bsql_") && !("data" in example), "Examples contain only inputs and assertions");

  let liveCalls = 0;
  const countLiveCall = (req) => { if (/^\/(svc\/|mcp$)/.test(new URL(req.url()).pathname)) liveCalls++; };
  page.on("request", countLiveCall);
  await page.getByRole("combobox", { name: "Mode", exact: true }).selectOption("mock");
  await page.locator("pre").filter({hasText:"r***@example.org"}).waitFor();
  await page.getByRole("combobox", { name: "Scenario", exact: true }).selectOption("empty");
  await page.locator("pre").filter({hasText:'"data": []'}).waitFor();
  const quota = await page.request.get(baseURL + "/api/v1/catalog/mock?apiId=customer-profiles&env=dev&version=1&scenario=quota");
  assert(quota.status() === 429 && (await quota.json()).meta.mock === true && liveCalls === 0, "Contract fixtures must simulate quota without live calls");
  page.off("request", countLiveCall);

  await page.goto(baseURL + "/consumers?api=regional-orders&env=prod");
  const failure = await clickForResponse("Run over MCP", "POST", "/mcp");
  const failedResult = (await failure.json()).result;
  const failedTool = failedResult.structuredContent?.error ?? {};
  assert(failure.status() === 200 && failedResult.isError && failedTool.traceId && failedTool.code === "BASTION_OBO_REQUIRED", "MCP tool failure must have a trace and a successful transport");
  await page.getByText("Call failed", {exact:true}).waitFor();
  await page.getByText("Provide a delegated user token, then run the call again.", {exact:true}).waitFor();
  await page.getByRole("link", {name:"View trace", exact: true}).click();
  const traceRow = page.getByRole("row").filter({hasText:failedTool.traceId});
  await traceRow.getByText("regional-orders", {exact:true}).waitFor();
  assert((await traceRow.innerText()).includes("BASTION_OBO_REQUIRED"), "Trace lookup must find the actual denied MCP call");

  await page.goto(baseURL + "/studio?api=customer-profiles&env=dev");
  await page.getByRole("tab", {name:/^Releases/}).click();
  await page.getByRole("button", {name:"Promote to prod"}).click();
  await page.getByLabel("Production datasource").selectOption("demo-commerce");
  const promotion = await clickForResponse("Submit for production approval", "POST", "/api/v1/apis/customer-profiles/promotions");
  const {candidate, risk} = await promotion.json();
  assert(candidate.state === "PROPOSED" && candidate.environment === "prod" && candidate.definition.api.dataSource === "demo-commerce", "Promotion must create a production candidate with the mapped datasource");
  assert(risk.source.environment === "dev" && risk.source.releaseNo === 1 && risk.source.definitionHash && risk.acceptance.passed, "Promotion must retain release provenance and pass both acceptance channels");
  assert(risk.acceptance.cases.some((c) => c.name === "sandbox-email-contract" && c.httpPassed && c.mcpPassed), "The saved sandbox case must run against the promoted contract");
  await page.click('[data-tab="governance"]');
  const card = page.locator("article").filter({hasText:candidate.id});
  await card.getByRole("button", {name:"Review impact", exact: true}).click();
  await card.getByRole("heading", {name:"Recent consumers (30 days)", exact: true}).waitFor();

  await page.goto(baseURL + "/my-apps?env=dev&app=demo-ai-assistant");
  const appGrant = page.locator("article").filter({hasText:"customer-profiles"});
  await appGrant.getByRole("button", {name:/customer-profiles/}).click();
  await appGrant.getByLabel("Requested expiry").fill(expiresLocal.replace(/^\d{4}/, String(new Date().getUTCFullYear() + 2)));
  await clickForResponse("Request renewal", "POST", "/api/v1/my-apps/demo-ai-assistant/renewals");
  await appGrant.getByText("Renewal pending", {exact:true}).waitFor();

  await page.click('[data-tab="datasources"]');
  const devSource = page.locator("div.rounded-xl.border").filter({has:page.getByText("demo-commerce-dev", {exact:true})});
  await devSource.getByRole("button", {name:"Browse schema", exact: true}).click();
  const table = page.locator("div.overflow-hidden").filter({has:page.getByText("main.orders", {exact:true})}).filter({has:page.getByRole("button", {name:"Create query API"})}).last();
  await table.getByRole("button", { name: "Downstream dependencies", exact: true }).click();
  await table.getByLabel("Source column").selectOption("order_no");
  const dependent = table.getByRole("link", { name: /commerce-orders/ });
  await dependent.waitFor();
  assert((await dependent.getAttribute("href")).includes("env=dev"), "Column impact must link to the release in the datasource environment");
  await table.getByRole("button", {name:"Create query API", exact: true}).click();
  await page.getByLabel("API ID", {exact:true}).fill("order-status-query");
  await page.getByLabel("Return order_no", {exact:true}).check();
  await page.getByLabel("Filter by status", {exact:true}).check();
  const created = await clickForResponse("Create and open draft", "POST", "/api/v1/apis");
  const generated = created.request().postDataJSON().definition;
  assert(generated.api.dataSource === "demo-commerce-dev" && generated.sql.includes('"order_no"') && generated.sql.includes(':f1_status'), "Generated draft must retain the datasource, columns, and bound filter");
  await page.waitForURL(/\/studio\?api=order-status-query&env=dev$/);
  await page.getByLabel("Request parameters (JSON object)").fill('{"f1_status":"paid"}');
  await page.getByRole("button", {name:"Debug Run", exact:true}).click();
  await page.getByText("ORD-2026-0101", {exact:true}).waitFor();

  await page.click('[data-tab="governance"]');
  await page.getByRole("tab", { name: "Batches", exact: true }).click();
  await page.getByRole("button", { name: "New release batch", exact: true }).click();
  await page.getByLabel("Batch name").fill("Orders and profiles");
  for (const id of ["commerce-orders", "customer-profiles"]) {
    await page.getByRole("checkbox", { name: id, exact: true }).check();
  }
  await page.getByLabel("demo-commerce-dev → prod").selectOption("demo-commerce");
  const batch = await (await clickForResponse("Submit batch for approval", "POST", "/api/v1/release-batches")).json();
  assert(batch.items.length === 2 && batch.items.every(item =>
    item.passed && item.state === "PROPOSED" && item.sourceEnvironment === "dev" && item.targetDataSource === "demo-commerce"
  ), "Each batch member must run acceptance with the mapped production datasource");
  await page.getByRole("heading", { name: /Orders and profiles/ }).waitFor();

  await page.getByRole("tab", { name: "Reviews", exact: true }).click();
  await environment.selectOption("dev");
  await page.getByLabel("Review filter").selectOption("sensitive");
  await page.getByRole("checkbox", { name: /demo-ai-assistant.*customer-profiles/ }).check();
  const reminder = "Confirm the customer email grant with the app owner";
  await page.getByLabel(/Review note/).fill(reminder);
  await clickForResponse("Remind owner", "POST", "/api/v1/grant-reviews");
  await page.goto(baseURL + "/my-apps?env=dev&app=demo-ai-assistant");
  await page.getByText(reminder, { exact: false }).waitFor();

  await page.goto(baseURL + "/observability");
  await page.getByRole("button", { name: "Invocation trends" }).click();
  await environment.selectOption("dev");
  await page.getByLabel("Period").selectOption("30");
  await page.getByLabel("API ID", { exact: true }).fill("customer-profiles");
  await page.getByLabel("Application ID").fill("demo-ai-assistant");
  const trendResponse = page.waitForResponse(res => {
    const url = new URL(res.url());
    return url.pathname === "/api/v1/invocations/trends" && url.searchParams.get("env") === "dev" &&
      url.searchParams.get("days") === "30" && url.searchParams.get("apiId") === "customer-profiles" &&
      url.searchParams.get("consumerId") === "demo-ai-assistant";
  });
  await page.getByRole("button", { name: "Apply filters" }).click();
  const trends = await (await trendResponse).json();
  assert(trends.days?.length === 30 && trends.total?.calls >= 2 && Number.isInteger(trends.total.p95Ms),
    "The trend must include both real sandbox calls and every UTC day in the selected month");

  await page.goto(baseURL + "/studio?env=dev");
  await page.getByRole("button", { name: "New API", exact: true }).click();
  const workflowID = "orders-e2e-workflow";
  await page.getByLabel("API ID", { exact: true }).fill(workflowID);
  await page.getByLabel("Kind", { exact: true }).selectOption("workflow");
  await page.getByLabel("Published read API").selectOption("commerce-orders");
  await page.getByLabel("Initial output field").fill("order_no");
  await clickForResponse("Create", "POST", "/api/v1/apis");
  await page.getByRole("button", { name: "Add step" }).click();
  const step = page.getByRole("group", { name: "Step 2", exact: true });
  await step.getByLabel("Published read API").selectOption("customer-profiles");
  const mapping = page.getByRole("group", { name: "Output field mapping", exact: true });
  await mapping.getByRole("button", { name: "Add mapping" }).click();
  await mapping.getByLabel("Field or parameter name").nth(1).fill("customer_email");
  await mapping.getByLabel("Value expression").nth(1).fill("steps.step2.email");
  await clickForResponse("Save Draft", "POST", "/api/v1/apis");
  const flow = await (await clickForResponse("Debug Run", "POST", "/api/v1/apis/" + workflowID + "/debug-run")).json();
  assert(flow.data?.length && flow.data.every(row => row.order_no && /[*]{3}@/.test(row.customer_email)),
    "The workflow must merge rows after each child applies its field masking");
  await page.getByText("Save as acceptance case", { exact: true }).click();
  await page.getByLabel("Case name").fill("merged-order-fields");
  await page.getByRole("checkbox", { name: "customer_email", exact: true }).check();
  const flowCase = await clickForResponse("Save", "POST", "/api/v1/apis/" + workflowID + "/acceptance-cases");
  assert(flowCase.request().postDataJSON().draft === true, "An unpublished workflow must accept a case from a saved, tested draft");

  assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(" | ")}`);
  assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(" | ")}`);
  console.log("PLAYWRIGHT_FULL_E2E_OK: catalog links, approvals, promotion, Mock, sandbox cases, traces, renewal, schema drafts, lineage, release batches, grant notices, trends and API workflows passed");
} finally {
  await browser.close();
}
