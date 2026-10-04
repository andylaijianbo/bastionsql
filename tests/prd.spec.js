const { test, expect } = require("playwright/test");

async function openApp(page) {
  await page.goto("/");
  await expect(page.getByText("DataAPI Studio")).toBeVisible();
  await expect(page.getByRole("heading", { name: "工作台" })).toBeVisible();
}

async function openCatalog(page) {
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "API", exact: true }).click();
  await expect(page.getByRole("heading", { name: "API 目录" })).toBeVisible();
}

async function openApi(page, name, tab) {
  await openCatalog(page);
  await page.locator(".rail").getByRole("button", { name: new RegExp(name) }).click();
  await expect(page.locator(".api-title-row h1")).toHaveText(name);
  if (tab) await openTab(page, tab);
}

async function openTab(page, label) {
  await page.locator(".api-tabs").getByRole("button", { name: label, exact: true }).click();
}

test("首屏是工作台：三列待办、未获取任何编辑锁", async ({ page }) => {
  await openApp(page);

  for (const heading of ["待我审的", "我锁着的", "最近发布/回滚"]) {
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  }
  await expect(page.locator(".mode-badge")).toContainText("本地 · 未验证");
  const state = await page.evaluate(() => {
    const { Store } = window.DataAPIStudioArchitecture;
    return { section: Store.section, selectedId: Store.selectedId, held: Store.heldLockIds.size };
  });
  expect(state).toEqual({ section: "workbench", selectedId: null, held: 0 });
  await expect(page.locator(".panel", { hasText: "我锁着的" })).not.toContainText("获取客户余额");

  await page.locator(".panel", { hasText: "待我审的" }).getByRole("button", { name: /库存调整/ }).click();
  await expect(page.locator(".api-tab.active")).toHaveText("发布评审");
  await expect(page.getByRole("heading", { name: "版本差异" })).toBeVisible();
});

test("中文界面支持 API 新建、编辑、搜索和筛选", async ({ page }) => {
  await openApp(page);
  await openCatalog(page);

  await page.getByRole("button", { name: "新建 SQL API", exact: true }).click();
  await expect(page.locator(".api-tab.active")).toHaveText(/编写/);
  await page.getByLabel("API 名称").fill("订单写入 API");
  await page.getByLabel("路由").fill("/orders/{orderId}/status");
  await page.getByLabel("SQL 操作").selectOption("UPDATE");
  await page.getByLabel("SQL 编辑器").fill("UPDATE orders SET status = :status WHERE order_id = :orderId");
  await page.locator('input[data-param="0"][data-field="name"]').fill("orderId");
  await page.locator('select[data-param="0"][data-field="source"]').selectOption("Path");

  await page.getByRole("button", { name: "验证", exact: true }).click();
  await expect(page.locator(".validation-row")).toContainText("验证通过");

  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".statusbar")).toContainText("所有修改已保存");

  await page.locator("#apiSearch").fill("订单");
  await expect(page.locator(".rail").getByRole("button", { name: /订单写入 API/ })).toBeVisible();
  await page.locator("[data-filter='draft']").click();
  await expect(page.locator(".rail").getByRole("button", { name: /订单写入 API/ })).toBeVisible();
  await page.locator("[data-filter='published']").click();
  await expect(page.locator(".rail").getByRole("button", { name: /订单写入 API/ })).toHaveCount(0);
});

test("验证会把未保存修改写入磁盘", async ({ page }) => {
  await openApp(page);
  await openApi(page, "获取客户余额", "编写");

  await page.getByLabel("路由").fill("/v1/flushed-by-validate");
  await page.getByRole("button", { name: "验证", exact: true }).click();
  await expect(page.locator(".validation-row")).toContainText("验证通过");
  expect(await page.evaluate(() => window.DataAPIStudioArchitecture.Store.dirty)).toBe(false);

  await page.locator(".rail").getByRole("button", { name: /月度收入/ }).click();
  await page.locator(".rail").getByRole("button", { name: /获取客户余额/ }).click();
  await expect(page.locator(".api-route")).toContainText("/v1/flushed-by-validate");
  await openTab(page, "编写");
  await expect(page.getByLabel("路由")).toHaveValue("/v1/flushed-by-validate");
});

test("参数、回传字段、权限和 SQL 高亮会更新", async ({ page }) => {
  await openApp(page);
  await openApi(page, "获取客户余额", "编写");

  await page.getByRole("button", { name: "添加" }).first().click();
  await page.locator('input[data-param="1"][data-field="name"]').fill("region");
  await page.locator('select[data-param="1"][data-field="type"]').selectOption("TEXT");
  await expect(page.locator('input[data-param="1"][data-field="name"]')).toHaveValue("region");

  await page.getByRole("button", { name: "添加" }).nth(1).click();
  await page.locator('input[data-response-field="6"][data-field="name"]').fill("internal_score");
  await page.locator('select[data-response-field="6"][data-field="permission"]').selectOption("Denied");
  await expect(page.locator(".inspector")).toContainText("5/7 允许");

  await page.getByLabel("SQL 编辑器").fill("select account_id from accounts where customer_id = :customerId");
  await expect(page.locator("#sqlHighlight .param")).toHaveText(":customerId");
  await page.getByRole("button", { name: "格式化 SQL" }).click();
  await expect(page.getByLabel("SQL 编辑器")).toHaveValue(/\nFROM accounts/);
});

test("调试运行在调试页签中按允许字段生成示例结果", async ({ page }) => {
  await openApp(page);
  await openApi(page, "获取客户余额", "调试");

  await expect(page.locator(".notice")).toContainText("示例数据");
  await page.getByRole("button", { name: "运行调试" }).click();
  const result = page.locator(".debug-result");
  await expect(result.getByText("200 OK")).toBeVisible();
  await expect(result.getByText("74 ms")).toBeVisible();
  await expect(result.getByText(/a8f3c2b0/)).toBeVisible();
  await expect(result).not.toContainText("customer_count");
});

test("发布评审显示版本差异，并支持审批、发布、审计和回滚", async ({ page }) => {
  await openApp(page);
  await openApi(page, "库存调整", "编写");

  await page.getByLabel("路由").fill("/inventory/stock-adjust-v2");
  await openTab(page, "发布评审");
  await expect(page.getByRole("heading", { name: "版本差异" })).toBeVisible();
  await expect(page.locator(".diff-table")).toContainText("/inventory/stock-adjust-v2");

  await page.getByRole("button", { name: "立即发布" }).click();
  await expect(page.getByText("高风险 API 需要审批后才能发布")).toBeVisible();

  await page.getByRole("button", { name: "通过审批" }).click();
  await expect(page.locator(".panel").filter({ hasText: "发布控制" })).toContainText("已审批是");
  await page.getByRole("button", { name: "定时发布" }).click();
  await expect(page.getByText("已安排今晚发布")).toBeVisible();

  await page.getByRole("button", { name: "立即发布" }).click();
  await expect(page.getByText(/已发布 v\d+/)).toBeVisible();

  await openTab(page, "概览");
  await expect(page.locator(".timeline")).toContainText("发布");

  await openTab(page, "发布评审");
  await page.getByRole("button", { name: "回滚" }).click();
  await expect(page.getByText(/已回滚到 v\d+/)).toBeVisible();

  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "工作台" }).click();
  const recent = page.locator(".panel", { hasText: "最近发布/回滚" });
  await expect(recent.getByRole("button", { name: /库存调整.*回滚/ }).first()).toBeVisible();
  await expect(recent.getByRole("button", { name: /库存调整.*发布/ }).first()).toBeVisible();
});

test("治理目录只读，并标注未执行的条目", async ({ page }) => {
  await openApp(page);
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "治理" }).click();

  await expect(page.getByRole("heading", { name: "Python 包注册" })).toBeVisible();
  await expect(page.getByRole("row", { name: /pandas/ })).toContainText("Nexus");
  await expect(page.getByRole("row", { name: /SQLAPI_FIELD_DENIED/ })).toBeVisible();
  await expect(page.locator(".panel", { hasText: "Python 包注册" })).toContainText("本版本未执行");
  await expect(page.locator(".panel", { hasText: "统一错误码" }).first()).toContainText("已执行");
});

test("数据模型暴露稳定行为且差异计算可用", async ({ page }) => {
  await openApp(page);
  const initial = await page.evaluate(() => {
    const { Store } = window.DataAPIStudioArchitecture;
    return { section: Store.section, selectedId: Store.selectedId };
  });
  expect(initial).toEqual({ section: "workbench", selectedId: null });

  await openApi(page, "获取客户余额");
  const model = await page.evaluate(() => {
    const { Store, ActionRegistry } = window.DataAPIStudioArchitecture;
    const methods = ["createApi", "validate", "runDebug", "publish", "rollback", "openApi", "setTab"];
    return {
      section: Store.section,
      tab: Store.tab,
      selected: Store.selectedApi.name,
      selectedId: Store.selectedId,
      visibleCount: Store.visibleApis().length,
      hasMethods: methods.every((method) => typeof Store[method] === "function"),
      hasVersionHistory: (Store.selectedApi.versionHistory || []).length > 0,
      validation: Store.validation.status,
      nextDebugMessage: ActionRegistry.messageFor("next-debug"),
      fallback: ActionRegistry.messageFor("unknown")
    };
  });

  expect(model.section).toBe("api");
  expect(model.tab).toBe("overview");
  expect(model.selected).toBe("获取客户余额");
  expect(model.selectedId).toBe("customer-balances");
  expect(model.visibleCount).toBeGreaterThan(0);
  expect(model.hasMethods).toBe(true);
  expect(model.hasVersionHistory).toBe(true);
  expect(model.validation).toBe("Not validated");
  expect(model.nextDebugMessage).toBe("已进入调试");
  expect(model.fallback).toBe("操作已完成");
});

test("第二操作者无法保存已锁定的 API", async ({ browser, page }) => {
  await openApp(page);
  await openApi(page, "获取客户余额", "编写");

  await page.getByLabel("API 名称").fill("客户余额（锁定）");
  await page.waitForFunction(() => {
    const { Store } = window.DataAPIStudioArchitecture;
    return Store.heldLockIds.has(Store.selectedId);
  });

  const second = await browser.newContext();
  await second.setExtraHTTPHeaders({ "X-DataAPI-Actor": "intruder" });
  const page2 = await second.newPage();
  await openApp(page2);
  await expect(page2.locator(".actor-chip")).toContainText("intruder");
  await openApi(page2, "获取客户余额");
  await expect(page2.locator(".api-title-row")).toContainText("local-dev 持有编辑锁");
  await openTab(page2, "编写");
  await expect(page2.locator(".lock-banner")).toContainText("local-dev");
  await expect(page2.getByLabel("API 名称")).toBeDisabled();
  await page2.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page2.getByText(/SQLAPI_LOCK_HELD/)).toBeVisible();
  await second.close();
});

const { createStudioServer } = require("../src/server");
const { ROLES } = require("../src/kernel/roles");

test.describe("Section 6 Test 17: Studio Server 模式登录、团队隔离、403 与本地模式断言", () => {
  let studioServer;
  let serverUrl;
  let adminToken;
  let devToken;

  test.beforeAll(async () => {
    process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
    process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

    studioServer = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"]
    });
    const listenRes = await studioServer.listen(0, "127.0.0.1");
    serverUrl = listenRes.url;

    // Bootstrap initial admin
    const boot = await studioServer.identity.bootstrapAdmin({
      id: "admin-root",
      name: "Platform Admin"
    });
    adminToken = boot.rawToken;

    // Create developer user in team-alpha
    await studioServer.identity.createAccount({
      id: "dev-alice",
      name: "Developer Alice",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "team-alpha",
      status: "active"
    });
    const devTokRes = await studioServer.identity.issueAuthorToken({
      accountId: "dev-alice",
      name: "Alice Token"
    });
    devToken = devTokRes.rawToken;

    // Create team-alpha API
    await studioServer.store.apis.upsert({
      id: "alpha-api",
      name: "Alpha Orders Service",
      ownerTeam: "team-alpha",
      owner: "dev-alice",
      status: "Draft"
    });

    // Create team-beta API
    await studioServer.store.apis.upsert({
      id: "beta-api",
      name: "Beta Inventory Service",
      ownerTeam: "team-beta",
      owner: "bob",
      status: "Draft"
    });
  });

  test.afterAll(async () => {
    if (studioServer && studioServer.close) {
      await studioServer.close();
    }
  });

  // ① 对 Studio Server 打开页面 → 要求输入 token；developer 登录后只见本团队 API
  test("① Studio Server 首屏展示登录卡片，developer 登录后仅可见本团队 API", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    // 1. 打开 Studio Server 未携带 token -> 要求输入 token
    await page.goto(serverUrl);
    await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toBeVisible();
    await expect(page.locator("#loginForm")).toBeVisible();
    await expect(page.locator("#loginTokenInput")).toBeVisible();

    // 2. 输入 developer token 登录
    await page.locator("#loginTokenInput").fill(devToken);
    await page.getByRole("button", { name: "登录工作台" }).click();

    // 登录后模式变为已验证
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");
    await expect(page.locator(".actor-chip")).toContainText("dev-alice");

    // 3. 打开 API 目录 -> 团队隔离：只可见 team-alpha 的 API，不可见 team-beta 的 API
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "API", exact: true }).click();
    await expect(page.getByRole("heading", { name: "API 目录" })).toBeVisible();

    await expect(page.locator(".rail").getByText("Alpha Orders Service")).toBeVisible();
    await expect(page.locator(".rail").getByText("Beta Inventory Service")).toHaveCount(0);

    await context.close();
  });

  // ② platform-admin 看到'设置'全部标签；③ developer 打开设置 → 显示'无权限'而非空表
  test("②/③ developer 打开设置显示 403 无权限警告；platform-admin 看到全部设置标签", async ({ browser }) => {
    // ③ developer context
    const devContext = await browser.newContext();
    const devPage = await devContext.newPage();
    await devPage.goto(serverUrl);
    await devPage.locator("#loginTokenInput").fill(devToken);
    await devPage.getByRole("button", { name: "登录工作台" }).click();
    await expect(devPage.locator(".mode-badge")).toContainText("服务器 · 已验证");

    // developer 打开设置 -> 显示 403 "无权限" 而非空表
    await devPage.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
    await expect(devPage.getByRole("heading", { name: "无权限访问平台设置 (403 Forbidden)" })).toBeVisible();
    await expect(devPage.getByText(/系统设置仅对 platform-admin 与 api-admin 开放/)).toBeVisible();
    await expect(devPage.locator(".tab-settings-item")).toHaveCount(0);
    await devContext.close();

    // ② platform-admin context
    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    await adminPage.goto(serverUrl);
    await adminPage.locator("#loginTokenInput").fill(adminToken);
    await adminPage.getByRole("button", { name: "登录工作台" }).click();
    await expect(adminPage.locator(".mode-badge")).toContainText("服务器 · 已验证");

    // platform-admin 看到设置全部标签
    await adminPage.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
    await expect(adminPage.getByRole("heading", { name: "系统设置与运维" })).toBeVisible();
    for (const tabName of ["系统状态与限制", "账号与权限", "Token 凭据", "数据源管理", "消费端与授权", "调用记录", "管理审计日志"]) {
      await expect(adminPage.getByRole("button", { name: tabName })).toBeVisible();
    }
    await adminContext.close();
  });

  // ④ 本地 serve 模式无服务器标签，不发出 /manage/* 请求（用 request 监听断言）
  test("④ 本地 serve 模式无服务器标签，不发出 /manage/* 请求", async ({ page }) => {
    const manageRequests = [];
    page.on("request", (req) => {
      if (req.url().includes("/manage/")) {
        manageRequests.push({ url: req.url(), method: req.method() });
      }
    });

    // 打开本地 serve 页面（Playwright baseURL 4179）
    await page.goto("/");
    await expect(page.getByText("DataAPI Studio")).toBeVisible();
    await expect(page.locator(".mode-badge")).toContainText("本地 · 未验证");

    // 打开设置页
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
    await expect(page.getByRole("heading", { name: "本地工作区设置" })).toBeVisible();
    await expect(page.getByText("连接到 Studio Server")).toBeVisible();

    // 确认无服务器设置标签
    await expect(page.getByRole("button", { name: "系统状态与限制" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "账号与权限" })).toHaveCount(0);

    // 断言全程没有发出任何 /manage/* 请求
    expect(manageRequests).toHaveLength(0);
  });
});

