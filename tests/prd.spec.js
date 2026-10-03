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
