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
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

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
  await page.waitForSelector('text=ADR-0031');
  await assertZeroCJK("overview");

  if (saveScreenshots) {
    fs.mkdirSync(path.resolve("docs/screenshots"), { recursive: true });
    await page.screenshot({ path: path.resolve("docs/screenshots/workbench-overview-en.png") });
  }

  await page.click('[data-tab="studio"]');
  await page.waitForSelector('[data-testid="sql-codemirror-editor"] .cm-content');
  await assertZeroCJK("studio-initial");

  await page.getByRole("button", { name: "Acquire Edit Lock" }).click();
  await page.waitForSelector('text=Locked by');

  await page.getByRole("button", { name: "Debug Run" }).click();
  await page.waitForSelector('text=ORD-2026-0101');
  await assertZeroCJK("studio-debug-run");

  if (saveScreenshots) {
    await page.screenshot({ path: path.resolve("docs/screenshots/workbench-studio-en.png") });
  }

  await page.getByRole("button", { name: "Propose Candidate" }).click();
  await page.waitForSelector('text=Release candidate proposed');

  // Sign out as author -> sign in as reviewer to approve & activate (SoD enforcement!)
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForSelector('input[name="username"]');

  await page.fill('input[name="username"]', "reviewer");
  await page.fill('input[name="password"]', "demo");
  await page.click('button[type="submit"]');
  await page.waitForSelector('[data-tab="governance"]');

  await page.click('[data-tab="governance"]');
  await page.waitForSelector('text=customer-profiles');
  await assertZeroCJK("governance-en");

  // Approve and activate the newly proposed candidate (or pending candidate)
  const approveBtns = page.getByRole("button", { name: "Approve" });
  const appCount = await approveBtns.count();
  assert(appCount >= 1, "Expected at least 1 PROPOSED candidate waiting for approval");
  await approveBtns.first().click();
  await page.waitForSelector('button:has-text("Activate Release")');
  await page.getByRole("button", { name: "Activate Release" }).first().click();
  await page.waitForSelector('text=Activated release');

  // 3. Datasources + Schema Browser
  await page.click('[data-tab="datasources"]');
  await page.waitForSelector('text=Commerce Demo SQLite');
  await page.getByRole("button", { name: "Test Connection" }).first().click();
  await page.waitForSelector('text=ms)');
  await page.getByRole("button", { name: "Browse Schema" }).first().click();
  await page.waitForSelector('text=main.orders');
  await assertZeroCJK("datasources");

  // 4. Consumers + Sandbox (HTTP + MCP)
  await page.click('[data-tab="consumers"]');
  await page.waitForSelector('text=Demo AI Assistant');
  await page.getByRole("button", { name: "Execute HTTP /svc/*" }).click();
  await page.waitForSelector('pre:has-text("ORD-2026-0101")');
  await page.getByRole("button", { name: "Execute MCP tools/call" }).click();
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
  await page.waitForSelector('text=人类审批与发布队列');

  if (saveScreenshots) {
    await page.screenshot({ path: path.resolve("docs/screenshots/workbench-governance-zh.png") });
  }

  await page.click("#langToggleBtn");
  await page.waitForSelector('text=Human Approval & Release Queue');
  await assertZeroCJK("after-zh-roundtrip");

  assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(" | ")}`);
  assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(" | ")}`);
  console.log("PLAYWRIGHT_FULL_E2E_OK: Gate 8 zero-CJK, Lock->Debug->Propose->Reviewer Approve->Activate, Datasources, Sandbox, Audit & EN/ZH persistence passed");
} finally {
  await browser.close();
}
