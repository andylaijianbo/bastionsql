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
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await page.locator(".rail").getByRole("button", { name: new RegExp(escaped) }).click();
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
  // The lock banner also mentions lock state, so the operation feedback is
  // asserted on the toast itself while the read-only controls stay asserted
  // above.
  await expect(page2.locator("#toast")).toContainText("SQLAPI_LOCK_HELD");
  await expect(page2.locator(".lock-banner")).toContainText("local-dev");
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
      allowedHosts: ["127.0.0.1", "localhost"],
      config: {
        session: {
          secure: false,
          allowInsecureLoopback: true,
          devLoopbackHosts: ["127.0.0.1", "localhost"]
        }
      }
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

  // ①‑b G3 会话登录：服务端会话通过 HttpOnly Cookie 直接进入工作台，无需
  // 在 localStorage 保存任何 token；退出会真正吊销服务端会话。
  test("①-b 会话 Cookie 登录：无 token 直接进入已验证工作台，退出后回到登录卡片", async ({ browser }) => {
    const issued = await studioServer.auth.sessionManager.issue({ accountId: "admin-root" });
    const context = await browser.newContext();
    await context.addCookies([
      { name: "dataapi_session", value: issued.token, url: serverUrl, httpOnly: true, sameSite: "Lax" },
      { name: "dataapi_session_csrf", value: issued.csrfToken, url: serverUrl, sameSite: "Lax" }
    ]);
    const page = await context.newPage();

    await page.goto(serverUrl);
    // The cookie session is adopted without any token in the browser storage.
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");
    await expect(page.locator(".actor-chip")).toContainText("admin-root");
    await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toHaveCount(0);
    const stored = await page.evaluate(() => localStorage.getItem("dataapi_author_token"));
    expect(stored).toBeNull();
    // No provider is configured in this fixture, so no enterprise button is shown.
    await expect(page.getByRole("heading", { name: "企业身份登录" })).toHaveCount(0);

    // Logout revokes the server session and clears the cookie session.
    await page.locator("#logoutBtn").click();
    await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toBeVisible();
    const revoked = await studioServer.auth.sessionManager.inspect({ sessionId: issued.sessionId });
    expect(Boolean(revoked && revoked.revokedAt)).toBe(true);

    await context.close();
  });

  test("①-c 已配置的 LDAP 提供方在登录卡片展示企业登录表单，未配置则不展示", async ({ browser }) => {
    const providerServer = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      config: {
        store: { type: "memory" },
        identity: {
          providers: [
            {
              id: "corp-ldap",
              type: "ldap",
              url: "ldaps://ldap.corp.example:636",
              tenant: "corp",
              bindDn: "cn=svc-dataapi,ou=service,dc=corp,dc=example",
              bindPassword: "svc-secret-value",
              searchBase: "ou=people,dc=corp,dc=example",
              usernameAttribute: "sAMAccountName",
              identityAttribute: "objectGUID",
              identityEncoding: "guid-hex",
              displayNameAttribute: "displayName",
              status: { mode: "ad-user-account-control" },
              groups: { mode: "dn-attribute", attribute: "memberOf" },
              timeouts: { operationMs: 5000, connectMs: 2000 }
            }
          ]
        }
      }
    });
    const listenRes = await providerServer.listen(0, "127.0.0.1");
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(listenRes.url);
      await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toBeVisible();
      // The configured password provider renders a real form...
      await expect(page.getByRole("heading", { name: "企业身份登录" })).toBeVisible();
      await expect(page.locator("#providerLoginForm")).toBeVisible();
      await expect(page.locator("#providerUsername")).toBeVisible();
      await expect(page.locator("#providerPassword")).toBeVisible();
      // ...while the token form remains as the explicit migration/dev path.
      await expect(page.locator("#loginTokenInput")).toBeVisible();
      await context.close();
    } finally {
      await providerServer.close();
    }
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

/* ------------------------------------------------------------------ *
 * Section 30: 真实设置值、加载状态、reviewer 同团队审核与文本转义
 * ------------------------------------------------------------------ */

async function loginWithToken(page, url, token) {
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toBeVisible();
  await page.locator("#loginTokenInput").fill(token);
  await page.getByRole("button", { name: "登录工作台" }).click();
  await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");
}

async function openSettingsTab(page, tabName) {
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: tabName }).click();
}

test.describe("Section 30: 工作台真实设置、reviewer 范围与转义", () => {
  let studioServer;
  let serverUrl;
  let adminToken;
  let reviewerToken;
  let developerToken;
  let alphaCandidateId;

  const alphaDefinition = {
    api: {
      id: "alpha-api",
      name: "Alpha Orders Service",
      path: "/alpha/orders/{id}",
      method: "GET",
      operation: "SELECT",
      dataSource: "orders-db",
      owner: "dev-alice",
      security: "read-only"
    },
    sql: "SELECT id, status FROM orders WHERE id = :id",
    params: [{ name: "id", source: "Path", type: "TEXT", example: "1" }],
    fields: [
      { name: "id", type: "INTEGER", permission: "Allowed" },
      { name: "status", type: "TEXT", permission: "Allowed" }
    ],
    risk: "High"
  };
  const betaDefinition = {
    api: {
      id: "beta-api",
      name: "Beta Inventory Service",
      path: "/beta/inventory",
      method: "GET",
      operation: "SELECT",
      dataSource: "inventory-db",
      owner: "bob",
      security: "read-only"
    },
    sql: "SELECT sku FROM inventory",
    params: [],
    fields: [{ name: "sku", type: "TEXT", permission: "Allowed" }],
    risk: "High"
  };

  test.beforeAll(async () => {
    process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
    process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

    studioServer = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const listenRes = await studioServer.listen(0, "127.0.0.1");
    serverUrl = listenRes.url;

    adminToken = (
      await studioServer.identity.bootstrapAdmin({ id: "admin-root", name: "Platform Admin" })
    ).rawToken;

    await studioServer.identity.createAccount({
      id: "rev-amy",
      name: "Reviewer Amy",
      roles: [ROLES.REVIEWER],
      team: "team-alpha",
      status: "active"
    });
    reviewerToken = (
      await studioServer.identity.issueAuthorToken({ accountId: "rev-amy", name: "Amy Token" })
    ).rawToken;

    await studioServer.identity.createAccount({
      id: "dev-alice",
      name: "Developer Alice",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "team-alpha",
      status: "active"
    });
    developerToken = (
      await studioServer.identity.issueAuthorToken({ accountId: "dev-alice", name: "Alice Token" })
    ).rawToken;

    await studioServer.store.apis.upsert({
      id: "alpha-api",
      name: "Alpha Orders Service",
      ownerTeam: "team-alpha",
      owner: "dev-alice",
      status: "Review"
    });
    await studioServer.store.apis.upsert({
      id: "beta-api",
      name: "Beta Inventory Service",
      ownerTeam: "team-beta",
      owner: "bob",
      status: "Review"
    });

    alphaCandidateId = (
      await studioServer.store.candidates.create({
        apiId: "alpha-api",
        state: "AwaitingApproval",
        definitionHash: "hash-alpha-1",
        definition: alphaDefinition,
        proposedBy: "dev-alice",
        proposedVia: "cli"
      })
    ).id;
    await studioServer.store.candidates.create({
      apiId: "beta-api",
      state: "AwaitingApproval",
      definitionHash: "hash-beta-1",
      definition: betaDefinition,
      proposedBy: "bob",
      proposedVia: "cli"
    });

    // A hostile audit row proves every value is rendered as text.
    await studioServer.store.auditEvents.create({
      actorId: 'attacker<script>window.__xss30=1</script>',
      actorRoles: [ROLES.PLATFORM_ADMIN],
      actorTeam: "team-alpha",
      action: "settings.update",
      targetType: "settings",
      targetId: "tls-listener",
      summary: '"><img src=x onerror="window.__xss30=2">'
    });
  });

  test.afterAll(async () => {
    if (studioServer && studioServer.close) {
      await studioServer.close();
    }
  });

  test("④ 全角色主要路径与横向隔离（developer/reviewer/api-admin/platform-admin/auditor）", async ({ browser }) => {
    const extra = [
      { id: "rev-beta", role: ROLES.REVIEWER, team: "team-beta" },
      { id: "api-admin", role: ROLES.API_ADMIN, team: "platform" },
      { id: "auditor-user", role: ROLES.AUDITOR, team: "platform" }
    ];
    const tokens = { "dev-alice": developerToken, "rev-amy": reviewerToken, "admin-root": adminToken };
    for (const entry of extra) {
      await studioServer.identity.createAccount({ id: entry.id, name: entry.id, roles: [entry.role], team: entry.team });
      tokens[entry.id] = (await studioServer.identity.issueAuthorToken({ accountId: entry.id })).rawToken;
    }
    const openAs = async (accountId) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await loginWithToken(page, serverUrl, tokens[accountId]);
      await expect(page.locator(".actor-chip")).toContainText(accountId);
      return { context, page };
    };
    const railVisibility = async (page, name, expected) => {
      await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "API", exact: true }).click();
      await expect(page.getByRole("heading", { name: "API 目录" })).toBeVisible();
      await expect(page.locator(".rail").getByText(name)).toHaveCount(expected ? 1 : 0);
    };

    // developer-owner / reviewer of team-alpha see only their own team's API.
    for (const accountId of ["dev-alice", "rev-amy"]) {
      const session = await openAs(accountId);
      await railVisibility(session.page, "Alpha Orders Service", true);
      await railVisibility(session.page, "Beta Inventory Service", false);
      await session.context.close();
    }

    // The other team's reviewer is isolated in the opposite direction.
    const revBeta = await openAs("rev-beta");
    await railVisibility(revBeta.page, "Beta Inventory Service", true);
    await railVisibility(revBeta.page, "Alpha Orders Service", false);
    await revBeta.context.close();

    // api-admin: unrestricted catalogue, but account management is closed.
    const apiAdmin = await openAs("api-admin");
    await railVisibility(apiAdmin.page, "Alpha Orders Service", true);
    await railVisibility(apiAdmin.page, "Beta Inventory Service", true);
    await openSettingsTab(apiAdmin.page, "账号与权限");
    await expect(apiAdmin.page.getByText(/403 无权限/).first()).toBeVisible();
    await apiAdmin.context.close();

    // platform-admin: account management is available.
    const platformAdmin = await openAs("admin-root");
    await openSettingsTab(platformAdmin.page, "账号与权限");
    await expect(platformAdmin.page.getByText(/403 无权限/)).toHaveCount(0);
    await platformAdmin.context.close();

    // auditor: read-only compliance surface; account management stays closed.
    const auditor = await openAs("auditor-user");
    await openSettingsTab(auditor.page, "管理审计日志");
    await expect(auditor.page.getByText(/403 无权限/)).toHaveCount(0);
    // The management tabs are not offered at all, so the interface never
    // implies a capability the server refuses.
    await expect(auditor.page.getByRole("button", { name: "账号与权限" })).toHaveCount(0);
    await expect(auditor.page.getByRole("button", { name: "数据源管理" })).toHaveCount(0);
    await expect(auditor.page.getByRole("button", { name: "Token 凭据" })).toHaveCount(0);
    await auditor.context.close();
  });

  test("⑤ 系统设置显示真实生效值与来源，不伪造 TTL/存储，工作台顶栏快捷跳转可用", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, adminToken);

    // Server mode workbench home hides local-only "治理" and shows "已发布服务" + admin shortcuts
    const mainNav = page.getByRole("navigation", { name: "主导航" });
    await expect(mainNav.getByRole("button", { name: "治理", exact: true })).toHaveCount(0);
    await expect(page.locator('[data-panel="published-services"]')).toBeVisible();
    await mainNav.getByRole("button", { name: "数据源", exact: true }).click();
    await expect(page.getByText("数据源连接与状态")).toBeVisible();

    await openSettingsTab(page, "系统状态与限制");

    const storeRow = page.locator('[data-setting="storeType"]');
    await expect(storeRow).toContainText(studioServer.store.kind);
    if (studioServer.store.kind !== "sqlite") {
      await expect(storeRow).not.toContainText("SQLite 嵌入式存储");
    }
    await expect(page.locator('[data-setting="tls"]')).toContainText("未启用");
    await expect(page.locator('[data-setting="tokenTtl"]')).toContainText(/未配置|未提供/);
    await expect(page.locator('[data-setting="tokenTtl"]')).not.toContainText("30 天");
    await expect(page.locator('[data-setting="retention"]')).toContainText("0");
    await expect(page.locator('[data-setting="retention"]')).toContainText("不自动清理");

    await context.close();
  });

  test("⑥ 设置加载失败区分 5xx/401 与真实空结果", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, adminToken);
    await openSettingsTab(page, "系统状态与限制");

    // 5xx：调用记录加载失败必须显示错误与重试，而不是空表。
    await page.route("**/manage/invocations", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "SQLAPI_EXECUTION_FAILED", message: "boom" }) })
    );
    await page.getByRole("button", { name: "调用记录" }).click();
    const errorPanel = page.locator('[data-settings-state="error"]');
    await expect(errorPanel).toContainText("HTTP 500");
    await expect(page.getByText("暂无消费调用记录")).toHaveCount(0);

    await page.unroute("**/manage/invocations");
    await page.getByRole("button", { name: "重新加载" }).click();
    await expect(page.getByText("暂无消费调用记录")).toBeVisible();

    // 401：认证失效必须显示未认证状态，而不是空表或本地模式。
    await page.route("**/manage/accounts", (route) =>
      route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ code: "SQLAPI_UNAUTHENTICATED", message: "token expired" })
      })
    );
    await page.getByRole("button", { name: "账号与权限" }).click();
    await expect(page.locator('[data-settings-state="unauthorized"]')).toContainText("401");
    await expect(page.locator(".mode-badge")).not.toContainText("本地 · 未验证");
    await page.unroute("**/manage/accounts");

    await context.close();
  });

  test("⑦ reviewer 只见本团队待审项、可合法审批，不能发布/调试", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, reviewerToken);

    const pendingPanel = page.locator(".panel", { hasText: "待我审的" });
    await expect(pendingPanel).toContainText("Alpha Orders Service");
    await expect(pendingPanel).not.toContainText("Beta Inventory Service");

    await pendingPanel.getByRole("button", { name: /Alpha Orders Service/ }).click();
    await expect(page.locator(".api-tab.active")).toHaveText("发布评审");
    await expect(page.getByRole("button", { name: "立即发布" })).toHaveCount(0);

    // Change impact (review-06 §3): the review page renders the real impact
    // panel; an unreadable result would still show the panel with a failure
    // notice rather than a false "no impact".
    await expect(page.locator(".panel").filter({ hasText: "影响分析" })).toBeVisible();

    await page.getByRole("button", { name: "通过审批" }).click();
    await expect(page.getByText("发布评审已通过")).toBeVisible();
    await expect(page.locator(".panel").filter({ hasText: "发布控制" })).toContainText("已审批");

    const approvals = await studioServer.store.approvals.listForCandidate(alphaCandidateId);
    expect(approvals.length).toBeGreaterThan(0);
    expect(approvals[0].reviewer).toBe("rev-amy");

    // 不能调试：调试页对 reviewer 不提供运行入口。
    await page.locator(".api-tabs").getByRole("button", { name: "调试", exact: true }).click();
    await expect(page.getByRole("button", { name: "运行调试" })).toHaveCount(0);

    await context.close();
  });

  test("⑧ 审计与配置文本按文本转义，不执行注入脚本", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, adminToken);
    await openSettingsTab(page, "管理审计日志");

    const xssRow = page.locator("tbody tr", { hasText: "attacker<script>" });
    await expect(xssRow.locator("[data-audit-actor]")).toContainText("attacker<script>");
    await expect(xssRow.locator("[data-audit-summary]")).toContainText('"><img src=x');
    expect(await page.evaluate(() => window.__xss30)).toBeUndefined();
    await expect(page.locator("img[src='x']")).toHaveCount(0);

    await context.close();
  });

  test("⑨ 无效 token 停留在 401 登录页，不回退本地模式", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(serverUrl);
    await page.locator("#loginTokenInput").fill("dpat_invalid_token_value");
    await page.getByRole("button", { name: "登录工作台" }).click();

    await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toBeVisible();
    await expect(page.locator(".mode-badge")).not.toContainText("本地 · 未验证");
    await expect(page.getByRole("heading", { name: "工作台" })).toHaveCount(0);

    await context.close();
  });

  test("⑩ 待审项与审计读取失败显示错误状态并可重试（错误状态用 route stub 模拟）", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, adminToken);

    let failCandidates = true;
    let failAudit = true;
    await page.route("**/manage/candidates", (route) =>
      failCandidates
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "candidates down" }) })
        : route.continue()
    );
    await page.route("**/manage/audit*", (route) =>
      failAudit
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "audit down" }) })
        : route.continue()
    );
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "工作台" }).click();

    const pendingPanel = page.locator(".panel", { hasText: "待我审的" });
    await expect(pendingPanel.locator('[data-workbench-state="error"]')).toContainText("HTTP 500");
    await expect(pendingPanel).not.toContainText("没有待审的 SQL API");
    const auditPanel = page.locator(".panel", { hasText: "最近发布/回滚" });
    await expect(auditPanel.locator('[data-workbench-state="error"]')).toContainText("HTTP 500");

    failCandidates = false;
    failAudit = false;
    await pendingPanel.getByRole("button", { name: "重新加载" }).click();
    // The earlier reviewer scenario already approved the team-alpha candidate,
    // so the real pending list now contains the team-beta item: the assertion
    // is that a real list replaced the error state, not an empty success.
    await expect(pendingPanel.locator('[data-workbench-state="error"]')).toHaveCount(0);
    await expect(pendingPanel).toContainText("Beta Inventory Service");
    await expect(auditPanel.locator('[data-workbench-state="error"]')).toHaveCount(0);
    await page.unroute("**/manage/candidates");
    await page.unroute("**/manage/audit*");

    await context.close();
  });

  test("⑪ 设置布尔与 TTL 按字段是否存在显示，缺失不是 false（route stub）", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, adminToken);
    await openSettingsTab(page, "系统状态与限制");

    await page.route("**/manage/settings", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ environment: "staging", storeType: "postgres", configSource: "env", limits: {} })
      })
    );
    await page.getByRole("button", { name: "系统状态与限制" }).click();
    for (const key of ["tls", "behindTls", "trustProxy", "cors"]) {
      await expect(page.locator(`[data-setting="${key}"] .setting-value`)).toContainText("未提供");
      await expect(page.locator(`[data-setting="${key}"] .setting-value`)).not.toContainText("未启用");
    }
    await expect(page.locator('[data-setting="tokenTtl"]')).toContainText("未配置");

    await page.unroute("**/manage/settings");
    await page.route("**/manage/settings", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          environment: "prod",
          storeType: "sqlite",
          configSource: "file",
          listen: { host: "127.0.0.1", port: 4174, tls: false, allowInsecureHttp: true },
          behindTls: true,
          trustProxy: false,
          secrets: { secretKeyEnv: "DATAAPI_SECRET_KEY", paramHashKeyEnv: "DATAAPI_PARAM_HASH_KEY", configured: { secretKey: true, paramHashKey: false } },
          limits: { defaultMaxRows: 50 },
          tokenTtlDays: 7,
          retention: { invocationsDays: 3, auditEventsDays: 0 },
          cors: { enabled: false, allowedOrigins: ["https://a.example"] }
        })
      })
    );
    await page.getByRole("button", { name: "系统状态与限制" }).click();
    await expect(page.locator('[data-setting="tls"] .setting-value')).toContainText("未启用");
    await expect(page.locator('[data-setting="behindTls"] .setting-value')).toContainText("已启用");
    await expect(page.locator('[data-setting="trustProxy"] .setting-value')).toContainText("未启用");
    await expect(page.locator('[data-setting="cors"] .setting-value')).toContainText("未启用");
    await expect(page.locator('[data-setting="tokenTtl"]')).toContainText("7 天");
    await expect(page.locator('[data-setting="secrets"]')).toContainText("secretKey：是");
    await expect(page.locator('[data-setting="secrets"]')).toContainText("paramHashKey：否");
    await expect(page.locator('[data-setting="retention"]')).toContainText("不自动清理");
    await page.unroute("**/manage/settings");

    await context.close();
  });

  test("⑫ 消费端页面的 bindings 失败按该资源重试并恢复（route stub）", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, adminToken);

    const bindingRequests = [];
    page.on("request", (request) => {
      if (request.url().includes("/manage/bindings")) bindingRequests.push(request.url());
    });

    await page.route("**/manage/bindings", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "bindings down" }) })
    );
    await openSettingsTab(page, "消费端与授权");
    const errorPanel = page.locator('[data-settings-state="error"]');
    await expect(errorPanel).toContainText("HTTP 500");
    await expect(page.getByText("暂无 Access Binding 授权记录。")).toHaveCount(0);
    await expect(errorPanel.getByRole("button", { name: "重新加载" })).toHaveAttribute("data-settings-retry-keys", "bindings");

    await page.unroute("**/manage/bindings");
    await errorPanel.getByRole("button", { name: "重新加载" }).click();
    await expect(page.getByText("暂无 Access Binding 授权记录。")).toBeVisible();
    expect(bindingRequests.length).toBeGreaterThanOrEqual(2);

    await context.close();
  });

  test("⑬ 退出或切换账号后迟到的旧请求不能写回旧团队数据", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, reviewerToken);

    await page.route("**/manage/apis", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      // The page may have navigated away while this stale response was pending.
      await route
        .fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify([
            { id: "stale-api", name: "STALE-TEAM-ALPHA-API", ownerTeam: "team-alpha", status: "Draft" }
          ])
        })
        .catch(() => {});
    });
    await page.evaluate(() => {
      const { Store } = window.DataAPIStudioArchitecture;
      window.__staleRefresh = Store.refresh().catch(() => null);
    });

    await page.getByRole("button", { name: "退出" }).click();
    await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toBeVisible();
    await page.unroute("**/manage/apis");
    await loginWithToken(page, serverUrl, adminToken);
    await new Promise((resolve) => setTimeout(resolve, 1100));

    await expect(page.locator(".actor-chip")).toContainText("admin-root");
    await expect(page.getByText("STALE-TEAM-ALPHA-API")).toHaveCount(0);
    await openCatalog(page);
    await expect(page.locator(".rail").getByText("Alpha Orders Service")).toBeVisible();

    await context.close();
  });

  test("⑭ 审批记录读取失败时显示失败并禁用审批，重试后恢复（route stub）", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, reviewerToken);

    await page.route("**/manage/candidates/*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "approvals down" }) })
    );
    const pendingPanel = page.locator(".panel", { hasText: "待我审的" });
    await pendingPanel.getByRole("button", { name: /Alpha Orders Service/ }).click();
    const releasePanel = page.locator(".panel").filter({ hasText: "发布控制" });
    await expect(releasePanel).toContainText("读取失败");
    await expect(page.getByRole("button", { name: "通过审批" })).toHaveCount(0);

    await page.unroute("**/manage/candidates/*");
    await releasePanel.getByRole("button", { name: "重新加载" }).click();
    await expect(page.getByRole("button", { name: "通过审批" })).toBeVisible();
    await expect(releasePanel).not.toContainText("读取失败");

    await context.close();
  });

  async function staleRefreshScenario(browser, { status, body }) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginWithToken(page, serverUrl, reviewerToken);
    let stalePending = true;
    await page.route("**/manage/apis", async (route) => {
      if (!stalePending) return route.continue();
      stalePending = false;
      // Long enough that the stale answer lands after the new login finished;
      // otherwise a pre-guard write could be masked by the new session setup.
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await route
        .fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
        .catch(() => {});
    });
    await page.evaluate(() => {
      const { Store } = window.DataAPIStudioArchitecture;
      window.__staleRefresh = Store.refresh().catch(() => null);
    });
    // Switch accounts inside the same document: a page navigation would cancel
    // the pending request and hide the race this scenario is about.
    await page.getByRole("button", { name: "退出" }).click();
    await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toBeVisible();
    await page.locator("#loginTokenInput").fill(adminToken);
    await page.getByRole("button", { name: "登录工作台" }).click();
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");
    await new Promise((resolve) => setTimeout(resolve, 2900));
    // Force a render after the stale answer landed: a late response must not
    // have changed what the new session sees.
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "工作台" }).click();
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");
    await page.unroute("**/manage/apis");
    return { context, page };
  }

  test("⑮ 旧会话迟到的 401 不会踢掉新登录的会话（route stub）", async ({ browser }) => {
    const { context, page } = await staleRefreshScenario(browser, {
      status: 401,
      body: { code: "SQLAPI_UNAUTHENTICATED", message: "token expired" }
    });

    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");
    await expect(page.locator(".actor-chip")).toContainText("admin-root");
    await expect(page.getByRole("heading", { name: "工作台" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "DataAPI Studio Server 登录" })).toHaveCount(0);

    await context.close();
  });

  test("⑯ 旧会话迟到的 500 不会污染新会话的数据状态（route stub）", async ({ browser }) => {
    const { context, page } = await staleRefreshScenario(browser, {
      status: 500,
      body: { code: "SQLAPI_EXECUTION_FAILED", message: "old session failed" }
    });

    await expect(page.locator(".actor-chip")).toContainText("admin-root");
    await expect(page.locator("[data-workbench-state]")).toHaveCount(0);
    await openCatalog(page);
    await expect(page.locator(".rail").getByText("Alpha Orders Service")).toBeVisible();
    await expect(page.locator(".rail").getByText("Beta Inventory Service")).toBeVisible();

    await context.close();
  });
});

// review-08 §4: in server mode the 版本差异 panel must compare the candidate with
// the release it was proposed from. It previously had no base in server mode, so
// both columns showed the candidate and the panel reported "0 项变化" for a
// change that alters the route and adds a field.
test.describe("Section 6 Test 18: 服务端模式的版本差异以候选的真实基线 release 为准", () => {
  let studioServer;
  let serverUrl;
  let adminToken;

  const ADMIN = { id: "admin-root", roles: [ROLES.PLATFORM_ADMIN], team: "team-alpha" };

  function definition(options = {}) {
    return {
      api: {
        id: options.id || "alpha-orders",
        name: options.name || "Alpha Orders",
        description: "Orders for one customer",
        operation: "SELECT",
        method: "GET",
        path: options.path || "/orders",
        dataSource: "default",
        environment: "prod",
        limits: { timeoutMs: 1000, maxRows: 10 }
      },
      sql: options.sql || "SELECT id FROM orders",
      params: options.params || [],
      fields: options.fields || [{ name: "id", type: "INTEGER", permission: "Allowed" }]
    };
  }

  test.beforeAll(async () => {
    process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
    process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

    studioServer = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const listenRes = await studioServer.listen(0, "127.0.0.1");
    serverUrl = listenRes.url;

    const boot = await studioServer.identity.bootstrapAdmin({ id: "admin-root", name: "Platform Admin" });
    adminToken = boot.rawToken;

    await studioServer.store.datasources.create({
      id: "default",
      name: "Default",
      dialect: "postgresql",
      status: "connected",
      environment: "prod",
      connection: { host: "127.0.0.1", port: 5432, database: "testdb" }
    });

    // Release 1 of alpha-orders is live; the candidate changes the route and
    // adds a field, so its diff must be a real change against release 1.
    await studioServer.store.apis.upsert({ id: "alpha-orders", name: "Alpha Orders", ownerTeam: "team-alpha" });
    await studioServer.store.releases.create({
      apiId: "alpha-orders",
      releaseNo: 1,
      definition: definition(),
      definitionHash: "sha256:1a2b3c4d5e6f7a8b9c0d",
      environment: "prod"
    });
    await studioServer.store.apis.upsert({
      id: "alpha-orders",
      name: "Alpha Orders",
      ownerTeam: "team-alpha",
      activeReleaseNo: 1,
      activeReleases: { prod: 1 }
    });
    const proposed = await studioServer.publication.propose({
      apiId: "alpha-orders",
      definition: definition({
        path: "/orders/v2",
        sql: "SELECT id, total FROM orders",
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "total", type: "NUMERIC", permission: "Allowed" }
        ]
      }),
      proposedBy: ADMIN,
      actor: ADMIN
    });
    if (!["Ready", "AwaitingApproval"].includes(proposed.candidate.state)) {
      throw new Error(`the fixture candidate is not reviewable: ${proposed.candidate.state}`);
    }

    // A second API whose only change has no previous release to compare with.
    await studioServer.publication.propose({
      apiId: "draft-only",
      definition: definition({ id: "draft-only", name: "Draft Only", path: "/draft" }),
      proposedBy: ADMIN,
      actor: ADMIN
    });
  });

  test.afterAll(async () => {
    if (studioServer && studioServer.close) await studioServer.close();
  });

  test("① 版本差异列的是候选的基线 release，且变化项按真实基线计算", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(serverUrl);
    await page.locator("#loginTokenInput").fill(adminToken);
    await page.getByRole("button", { name: "登录工作台" }).click();
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");

    await openApi(page, "Alpha Orders", "发布评审");
    const panel = page.locator(".panel").filter({ has: page.getByRole("heading", { name: "版本差异" }) });
    await expect(panel).toBeVisible();
    // The base is named: release 1 and its definition hash.
    await expect(panel.locator(".tiny")).toContainText("v1");
    await expect(panel.locator(".tiny")).toContainText("sha256:1a2b3");
    await expect(panel.locator(".tiny")).not.toContainText("0 项变化");

    // 路由: the base release's path on the left, the candidate's on the right.
    const pathCells = await panel.locator("tr").filter({ hasText: "路由" }).locator("td").allInnerTexts();
    expect(pathCells).toEqual(["路由", "/orders", "/orders/v2"]);

    // 回传字段: the base's one field on the left, the candidate's two on the right.
    const fieldCells = await panel.locator("tr").filter({ hasText: "回传字段" }).locator("td").allInnerTexts();
    expect(fieldCells[0]).toBe("回传字段");
    expect(fieldCells[1]).toBe("id");
    expect(fieldCells[2]).toBe("id, total");

    // 数据源 is unchanged, and the base's data source is read from the stored
    // `dataSource`, not shown as "无".
    const sourceCells = await panel.locator("tr").filter({ hasText: "数据源" }).locator("td").allInnerTexts();
    expect(sourceCells).toEqual(["数据源", "default", "default"]);
    await expect(panel.locator("tr.changed").filter({ hasText: "数据源" })).toHaveCount(0);

    await context.close();
  });

  test("② 没有上一版本时不声称已比较", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(serverUrl);
    await page.locator("#loginTokenInput").fill(adminToken);
    await page.getByRole("button", { name: "登录工作台" }).click();
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");

    await openApi(page, "Draft Only", "发布评审");
    const panel = page.locator(".panel").filter({ has: page.getByRole("heading", { name: "版本差异" }) });
    await expect(panel.locator(".tiny")).toContainText("无对比基线");
    await expect(panel.locator(".tiny")).not.toContainText("项变化");

    await context.close();
  });
});

// Phase 6: the 调用记录 tab shows traffic aggregated by API, consumer and
// outcome, read from the same records the table below lists — and the panel
// states the window it covers and how many records it read.
test.describe("Section 6 Test 19: 调用统计按 API / 消费者 / 结果聚合真实记录", () => {
  let studioServer;
  let serverUrl;
  let adminToken;

  test.beforeAll(async () => {
    process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
    process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

    studioServer = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const listenRes = await studioServer.listen(0, "127.0.0.1");
    serverUrl = listenRes.url;
    const boot = await studioServer.identity.bootstrapAdmin({ id: "admin-root", name: "Platform Admin" });
    adminToken = boot.rawToken;

    const now = Date.now();
    await studioServer.store.invocations.create({
      apiId: "alpha-orders",
      consumerId: "app-alpha",
      consumerKind: "system",
      outcome: "OK",
      channel: "http",
      at: new Date(now - 60 * 60 * 1000).toISOString()
    });
    await studioServer.store.invocations.create({
      apiId: "alpha-orders",
      consumerId: "app-beta",
      consumerKind: "external",
      outcome: "SQLAPI_FIELD_DENIED",
      channel: "http",
      at: new Date(now - 30 * 60 * 1000).toISOString()
    });
  });

  test.afterAll(async () => {
    if (studioServer && studioServer.close) await studioServer.close();
  });

  test("① 调用统计显示窗口、读取条数，并按 API/消费者/结果列出真实计数", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(serverUrl);
    await page.locator("#loginTokenInput").fill(adminToken);
    await page.getByRole("button", { name: "登录工作台" }).click();
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");

    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "调用记录" }).click();

    const panel = page.locator(".panel").filter({ has: page.getByRole("heading", { name: "调用统计" }) });
    await expect(panel).toBeVisible();
    // The window and the number of records read are on the panel, not implied.
    await expect(panel.locator(".panel-head .chip")).toContainText("最近 7 天");
    await expect(panel.locator(".tiny")).toContainText("已读取 2 条");
    await expect(panel.locator(".tiny")).not.toContainText("只统计了最新");

    const row = (label) => panel.locator(".kv-row").filter({ hasText: label }).locator("strong");
    await expect(row("调用次数")).toHaveText("2");
    await expect(row("失败次数")).toHaveText("1");
    await expect(row("失败率")).toHaveText("50.0%");
    await expect(panel.locator(".kv-row").filter({ hasText: "结果分布" })).toContainText("OK · 1");
    await expect(panel.locator(".kv-row").filter({ hasText: "结果分布" })).toContainText("SQLAPI_FIELD_DENIED · 1");

    // By API.
    const apiRow = panel.locator("table").first().locator("tbody tr").filter({ hasText: "alpha-orders" });
    await expect(apiRow.locator("td").nth(1)).toHaveText("2");
    await expect(apiRow.locator("td").nth(2)).toHaveText("1");
    await expect(apiRow.locator("td").nth(3)).toHaveText("50.0%");

    // By consumer, including the kind the record carried.
    const consumers = panel.locator("table").nth(1).locator("tbody tr");
    await expect(consumers.filter({ hasText: "app-alpha" })).toContainText("system");
    await expect(consumers.filter({ hasText: "app-beta" })).toContainText("external");
    await expect(consumers.filter({ hasText: "app-beta" }).locator("td").nth(3)).toHaveText("1");

    // The raw record table below is unchanged and still lists both records.
    const records = page.locator(".panel").filter({ has: page.getByRole("heading", { name: "消费调用审计记录" }) });
    await expect(records.locator("tbody tr")).toHaveCount(2);

    await context.close();
  });

  test("② 统计读取失败时不显示为窗口内没有调用", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    // The record list succeeds while the aggregate fails: the two are separate
    // reads, and a failed aggregate must never render as a clean zero.
    await page.route("**/manage/invocations/summary**", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "SQLAPI_EXECUTION_FAILED", message: "boom" }) })
    );
    await page.goto(serverUrl);
    await page.locator("#loginTokenInput").fill(adminToken);
    await page.getByRole("button", { name: "登录工作台" }).click();
    await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");

    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "调用记录" }).click();

    const panel = page.locator(".panel").filter({ has: page.getByRole("heading", { name: "调用统计" }) });
    await expect(panel).toContainText("读取失败");
    await expect(panel).not.toContainText("窗口内没有消费调用记录");
    await expect(panel.getByRole("button", { name: "重新加载" })).toBeVisible();
    // The record list is unaffected by the aggregate's failure.
    await expect(page.locator(".panel").filter({ has: page.getByRole("heading", { name: "消费调用审计记录" }) }).locator("tbody tr")).toHaveCount(2);

    await context.close();
  });
});

test.describe("Agentic 平台工作台能力", () => {
  test("① 编写页支持 Agentic 能力类型、Toolset、字节预算、OBO 配置持久化与 IR 预览", async ({ page }) => {
    await openApp(page);
    await openApi(page, "获取客户余额", "编写");

    await expect(page.locator('[data-agentic-config="true"]')).toBeVisible();
    await page.locator("#capabilityKindSelect").selectOption("http-upstream");
    await expect(page.locator("#upstreamUrlInput")).toBeVisible();
    await page.locator("#upstreamMethodSelect").selectOption("POST");
    await page.locator("#upstreamUrlInput").fill("https://crm.internal.example/v1/accounts/{customer_id}");
    await page.locator("#toolsetInput").fill("commerce-crm");
    await page.locator("#maxResponseBytesInput").fill("32768");
    await page.locator("#oboEnabledCheckbox").uncheck();

    await expect(page.locator('[data-inspector="capability-ir"]')).toContainText("http-upstream");
    await expect(page.locator('[data-inspector="capability-ir"]')).toContainText("customer_balances");

    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.locator(".statusbar")).toContainText("所有修改已保存");
    await expect(page.locator('[data-inspector="capability-ir"]')).toContainText("commerce-crm");

    await page.reload();
    await openApi(page, "获取客户余额", "编写");
    await expect(page.locator("#capabilityKindSelect")).toHaveValue("http-upstream");
    await expect(page.locator("#upstreamMethodSelect")).toHaveValue("POST");
    await expect(page.locator("#upstreamUrlInput")).toHaveValue("https://crm.internal.example/v1/accounts/{customer_id}");
    await expect(page.locator("#toolsetInput")).toHaveValue("commerce-crm");
    await expect(page.locator("#maxResponseBytesInput")).toHaveValue("32768");
    await expect(page.locator("#oboEnabledCheckbox")).not.toBeChecked();

    await openTab(page, "调试");
    await expect(page.locator('[data-agentic-debug-hint="true"]')).toContainText("dataapi_describe_api");
    await expect(page.locator('[data-agentic-debug-hint="true"]')).toContainText("customer_balances");
  });

  test("② 服务器模式系统状态页如实展示 role、/mcp、/mcp-author 与运行护栏", async ({ browser }) => {
    process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
    process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const listen = await srv.listen(0, "127.0.0.1");
    const token = (await srv.identity.bootstrapAdmin({ id: "agentic-admin", name: "Agentic Admin" })).rawToken;

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await loginWithToken(page, listen.url, token);
      await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();

      await expect(page.locator('[data-setting="role"]')).toContainText("all");
      const agenticPanel = page.locator('[data-settings-panel="agentic"]');
      await expect(agenticPanel).toBeVisible();
      await expect(agenticPanel).toContainText("/mcp");
      await expect(agenticPanel).toContainText("/mcp-author");
      await expect(agenticPanel).toContainText("sql-read, sql-write, http-upstream, python-transform");
    } finally {
      await context.close();
      await srv.close();
    }
  });

  test("③ 工作台命令面板、调试 JSON/代码片段、差异过滤、错误码搜索与表单控件排版正常", async ({ page }) => {
    await openApp(page);

    // 1. Ctrl+K Command Palette opens, filters and navigates to Inventory Adjustment
    await page.keyboard.press("Control+k");
    await expect(page.locator("#cmdInput")).toBeVisible();
    await page.locator("#cmdInput").fill("库存调整");
    await page.locator("#cmdResults button", { hasText: "库存调整" }).click();
    await expect(page.locator(".api-title-row h1")).toHaveText("库存调整");

    // 2. Review diff filter toggle
    await openTab(page, "发布评审");
    await page.locator("#toggleDiffOnlyBtn").click();
    await expect(page.locator("#toggleDiffOnlyBtn")).toHaveText("查看全部");

    // 3. Author checkbox (16x16, not stretched) & multi-line python-transform textarea
    await openTab(page, "编写");
    const oboBox = await page.locator("#oboEnabledCheckbox").boundingBox();
    expect(oboBox.width).toBeLessThanOrEqual(24);
    expect(oboBox.height).toBeLessThanOrEqual(24);
    await page.locator("#capabilityKindSelect").selectOption("python-transform");
    const pyBox = await page.locator("#pythonScriptEditor").boundingBox();
    expect(pyBox.height).toBeGreaterThanOrEqual(80);

    // 4. Debug JSON view toggle & MCP snippet tab
    await openTab(page, "调试");
    await page.locator("#runDebugBtn").click();
    await page.locator('[data-debug-view="json"]').click();
    await expect(page.locator("#debugJsonPre")).toContainText("[");
    await page.locator('[data-snippet-tab="mcp"]').click();
    await expect(page.locator("#debugSnippetPre")).toContainText("dataapi_invoke_api");

    // 5. Governance live error code filter
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "治理", exact: true }).click();
    await page.locator("#errorCodeSearch").fill("LOOP_DETECTED");
    await expect(page.locator("#errorCodeRows tr")).toHaveCount(1);
    await expect(page.locator("#errorCodeRows")).toContainText("SQLAPI_LOOP_DETECTED");
  });

  test("④ 服务端模式支持发布相容性判定、紧急撤权开关与 HTTP + MCP 可重复验收闭环", async ({ browser }) => {
    const { createMockPgAdapter } = require("./helpers/mock-datasource");
    process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";
    process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";

    const mockPg = createMockPgAdapter();
    const srv = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: mockPg }
    });
    const listen = await srv.listen(0, "127.0.0.1");
    const token = (await srv.identity.bootstrapAdmin({ id: "gate-admin", name: "Gate Admin" })).rawToken;

    try {
      await srv.datasources.register({ id: "pg-main", name: "Main DB" });
      mockPg.seedMockTable("pg-main", "orders", [
        { order_id: "ord-1", status: "paid", amount: 88, internal_secret: "hide-me" }
      ]);

      const baseDef = {
        api: {
          name: "Orders Gate Demo",
          description: "Orders gate demo",
          operation: "SELECT",
          method: "GET",
          path: "/orders/gate",
          dataSource: "pg-main",
          limits: { timeoutMs: 3000, maxRows: 50 }
        },
        sql: "SELECT order_id, status, amount, internal_secret FROM orders WHERE status = :status",
        params: [{ name: "status", type: "TEXT", required: true }],
        fields: [
          { name: "order_id", type: "TEXT", permission: "Allowed" },
          { name: "status", type: "TEXT", permission: "Allowed" },
          { name: "amount", type: "INTEGER", permission: "Allowed" },
          { name: "internal_secret", type: "TEXT", permission: "Denied" }
        ]
      };
      const actor = { id: "gate-admin", roles: [ROLES.PLATFORM_ADMIN], team: "platform" };
      const c1 = await srv.publication.propose({ apiId: "orders-gate", definition: baseDef, proposedBy: actor });
      await srv.publication.activate({ candidateId: c1.candidate.id, actor });

      const consumer = await srv.identity.createConsumer({ id: "gate-consumer", name: "Gate Consumer", kind: "system", team: "platform" });
      await srv.store.bindings.create({
        consumerId: consumer.id,
        apiId: "orders-gate",
        environment: "prod",
        allowedFields: ["order_id", "status", "amount"],
        rateLimitPerMin: 100
      });

      // Candidate 2 removes 'amount' -> migration_required + emergency revocation allowed
      const cand2Def = {
        ...baseDef,
        sql: "SELECT order_id, status, internal_secret FROM orders WHERE status = :status",
        fields: baseDef.fields.filter((f) => f.name !== "amount")
      };
      const c2 = await srv.publication.propose({ apiId: "orders-gate", definition: cand2Def, proposedBy: actor });
      await srv.publication.approve({
        candidateId: c2.candidate.id,
        reviewer: { id: "gate-rev", roles: [ROLES.API_ADMIN], team: "platform" },
        actor: { id: "gate-rev", roles: [ROLES.API_ADMIN], team: "platform" }
      });

      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        await loginWithToken(page, listen.url, token);
        await openApi(page, "Orders Gate Demo", "调试");

        // Add, edit, save, and run acceptance case on Debug tab
        await expect(page.locator('[data-panel="acceptance-cases"]')).toBeVisible();
        await page.locator("#addAcceptanceCaseBtn").click();
        await page.locator('input[data-acceptance-idx="0"][data-acceptance-field="consumerId"]').fill("gate-consumer");
        await page.locator('input[data-acceptance-idx="0"][data-acceptance-field="paramsJson"]').fill('{"status":"paid"}');
        await page.locator('input[data-acceptance-idx="0"][data-acceptance-field="requiredFields"]').fill("order_id, status");
        await page.locator('input[data-acceptance-idx="0"][data-acceptance-field="forbiddenFields"]').fill("internal_secret");
        await page.locator("#saveAcceptanceCasesBtn").click();
        await expect(page.locator(".toast")).toContainText("已保存 1 组验收示例");

        await page.locator("#runAcceptanceBtn").click();
        await expect(page.locator('[data-panel="acceptance-cases"]')).toContainText("通过 1/1");
        await expect(page.locator('[data-panel="acceptance-cases"]')).toContainText("HTTP: PASS");
        await expect(page.locator('[data-panel="acceptance-cases"]')).toContainText("MCP: PASS");

        // Switch to Review tab: see compatibility verdict, acceptance status, and emergency revocation control
        await openTab(page, "发布评审");
        await expect(page.locator('[data-compatibility-verdict="migration_required"]')).toContainText("需调用方迁移");
        await expect(page.locator('[data-panel="acceptance-review"]')).toContainText("通过 1/1");
        await expect(page.locator('[data-panel="acceptance-review"]')).toContainText("HTTP: PASS");
        await expect(page.locator('[data-panel="acceptance-review"]')).toContainText("MCP: PASS");

        await page.locator("#emergencyRevocationToggle").check();
        await page.locator("#emergencyRevocationReason").fill("Incident-77: tighten exposed amount field immediately");
        await page.getByRole("button", { name: "立即发布" }).click();
        await expect(page.locator(".toast")).toContainText("已发布 v2");

        // Propose and review a write API to verify rollback business-data compensation warning
        const writeDef = {
          api: {
            name: "Orders Restock Write",
            description: "Controlled write endpoint",
            kind: "sql-write",
            operation: "UPDATE",
            method: "POST",
            path: "/orders/restock",
            dataSource: "pg-main",
            limits: { timeoutMs: 3000, maxRows: 50, batchThreshold: 5 }
          },
          sql: "UPDATE orders SET status = :status WHERE order_id = :order_id RETURNING order_id",
          params: [
            { name: "order_id", type: "TEXT", required: true },
            { name: "status", type: "TEXT", required: true }
          ],
          fields: [{ name: "order_id", type: "TEXT", permission: "Allowed" }]
        };
        await srv.store.apis.upsert({ id: "orders-restock", name: "Orders Restock Write", ownerTeam: "platform", activeReleaseNo: 1 });
        await srv.store.releases.create({
          apiId: "orders-restock",
          releaseNo: 1,
          definition: writeDef,
          definitionHash: "h-orders-restock-1",
          environment: "prod"
        });
        await page.reload();
        await expect(page.locator(".mode-badge")).toContainText("服务器 · 已验证");
        await openApi(page, "Orders Restock Write", "发布评审");
        await expect(page.locator('[data-write-rollback-warning="true"]')).toContainText("不会自动回退此前已修改的业务数据");

        // Issue and revoke formal write approval ticket in Review panel
        await expect(page.locator('[data-panel="write-tickets"]')).toBeVisible();
        await page.locator("#writeTicketMaxRows").fill("25");
        await page.locator("#writeTicketReason").fill("Approved batch restock window for incident-88");
        await page.locator("#issueWriteTicketBtn").click();
        await expect(page.locator(".toast")).toContainText("已签发审批单");
        await expect(page.locator('[data-panel="write-tickets"]')).toContainText("wtk_");
        await expect(page.locator('[data-panel="write-tickets"]')).toContainText("有效");

        await page.locator('[data-panel="write-tickets"] [data-revoke-write-ticket]').first().click();
        await expect(page.locator(".toast")).toContainText("已撤销审批单");
        await expect(page.locator('[data-panel="write-tickets"]')).toContainText("已撤销");

        // Verify Authoring governance controls (Keyset Pagination + OBO Row Scope)
        await openTab(page, "编写");
        const govPanel = page.locator('[data-panel="author-governance"]');
        await expect(govPanel).toBeVisible();
        await expect(page.locator("#paginationModeSelect")).toBeVisible();
        await expect(page.locator("#oboRequiredCheckbox")).toBeVisible();
        await expect(page.locator("#rowScopeDeptInput")).toBeVisible();
        await expect(page.locator("#rowScopeRegionInput")).toBeVisible();
        await page.locator("#paginationModeSelect").selectOption("keyset");
        await expect(page.locator("#paginationOrderByInput")).toBeVisible();
      } finally {
        await context.close();
      }
    } finally {
      await srv.close();
    }
  });

  test("⑤ 服务端模式全闭环：Web 编写自动推导 + Schema 探查 + 设置页增删改 + 消费演练", async ({ browser }) => {
    const { startDemoServer } = require("../src/demo/demo-server");
    const demo = await startDemoServer({ port: 0, quiet: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await loginWithToken(page, demo.url, demo.adminToken);

      // 1. Authoring full loop: New draft -> Schema Explorer -> SQL write -> Auto-infer -> Validate -> Submit Candidate
      await page.locator("#workbenchNewApiBtn").click();
      await expect(page.locator("#apiIdInput")).toBeVisible();
      await page.locator("#apiIdInput").fill("demo-orders-mini");
      await page.locator("#apiPath").fill("/v1/orders-mini");

      await page.locator("#loadSchemaBtn").click();
      const explorer = page.locator('[data-panel="schema-explorer"]');
      await expect(explorer).toContainText("orders");
      await expect(explorer).toContainText("customers");

      await page.locator("#sqlEditor").fill("SELECT order_id, amount FROM orders WHERE status = :status");
      await page.locator("#inferSqlBtn").click();
      await expect(page.locator(".toast")).toContainText("已同步提取 1 个参数、2 个回传字段");
      await page.locator('input[data-param="0"][data-field="example"]').fill("paid");

      await page.getByRole("button", { name: "验证" }).click();
      await expect(page.locator(".toast")).toContainText("验证通过");

      await page.getByRole("button", { name: "提交候选版本" }).click();
      await expect(page.locator(".toast")).toContainText("已提交候选版本");

      // 2. Settings Datasources: test existing + register new
      await openSettingsTab(page, "数据源管理");
      await page.locator('[data-test-datasource="demo-commerce"]').click();
      await expect(page.locator(".toast")).toContainText("连接测试通过");
      await page.locator("#dsIdInput").fill("pg-reporting");
      await page.locator("#dsNameInput").fill("Reporting DB");
      await page.locator("#dsDbInput").fill("reporting");
      await page.locator("#dsUserInput").fill("ro_user");
      await page.locator("#createDatasourceBtn").click();
      await expect(page.locator(".toast")).toContainText("已注册数据源 pg-reporting");
      await expect(page.locator("table").getByText("pg-reporting", { exact: true })).toBeVisible();

      // 3. Settings Consumers & Bindings: create consumer -> issue secret -> bind -> revoke binding
      await openSettingsTab(page, "消费端与授权");
      await page.locator("#consumerNameInput").fill("OrderBot Agent");
      await page.locator("#consumerTeamInput").fill("commerce");
      await page.locator("#createConsumerBtn").click();
      await expect(page.locator(".toast")).toContainText("已创建消费端");

      const orderBotRow = page.locator('[data-panel="consumers-manage"] tr', { hasText: "OrderBot Agent" });
      await orderBotRow.locator("[data-issue-cred]").click();
      await expect(page.locator('[data-issued-secret="true"]')).toContainText("dapi_");

      await page.locator("#bindingFieldsInput").fill("order_id, amount, status");
      await page.locator("#createBindingBtn").click();
      await expect(page.locator(".toast")).toContainText("已授权绑定");
      await page.locator("[data-revoke-binding]").last().click();
      await expect(page.locator(".toast")).toContainText("已撤销授权绑定");

      // 4. Debug Consumer Playground: live HTTP /svc/* + Keyset Next Page
      await openApi(page, "Commerce Orders (Keyset)", "调试");
      const playground = page.locator('[data-panel="consumer-playground"]');
      await expect(playground).toBeVisible();
      await page.locator("#playgroundCredInput").fill(demo.consumerSecret);
      await page.locator("#playgroundRunHttpBtn").click();
      await expect(playground).toContainText("200 OK");
      await expect(playground).toContainText("ord-1001");
      await expect(page.locator("#playgroundNextPageBtn")).toBeVisible();
      await page.locator("#playgroundNextPageBtn").click();
      await expect(playground).toContainText("ord-1005");
    } finally {
      await context.close();
      await demo.close();
    }
  });
});
