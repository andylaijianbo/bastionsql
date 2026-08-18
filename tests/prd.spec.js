const { test, expect } = require("playwright/test");

async function openApp(page) {
  await page.goto("/");
  await expect(page.getByText("DataAPI Studio")).toBeVisible();
}

test("中文界面支持 API 新建、编辑、搜索和筛选", async ({ page }) => {
  await openApp(page);

  await page.getByRole("button", { name: "新建 SQL API" }).click();
  await page.getByLabel("API 名称").fill("订单写入 API");
  await page.getByLabel("路由").fill("/orders/{orderId}/status");
  await page.getByLabel("SQL 操作").selectOption("UPDATE");
  await page.getByLabel("SQL 编辑器").fill("UPDATE orders SET status = :status WHERE order_id = :orderId");
  await page.locator('input[data-param="0"][data-field="name"]').fill("orderId");
  await page.locator('select[data-param="0"][data-field="source"]').selectOption("Path");

  await page.getByRole("button", { name: "验证", exact: true }).click();
  await expect(page.locator(".validation-row")).toContainText("验证通过");

  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("所有修改已保存")).toBeVisible();

  await page.locator("#apiSearch").fill("订单");
  await expect(page.getByRole("button", { name: /订单写入 API/ })).toBeVisible();
  await page.locator("[data-filter='draft']").click();
  await expect(page.getByRole("button", { name: /订单写入 API/ })).toBeVisible();
});

test("验证会把未保存修改写入磁盘", async ({ page }) => {
  await openApp(page);

  await page.getByLabel("路由").fill("/v1/flushed-by-validate");
  await page.getByRole("button", { name: "验证", exact: true }).click();
  await expect(page.locator(".validation-row")).toContainText("验证通过");
  expect(await page.evaluate(() => window.DataAPIStudioArchitecture.Store.dirty)).toBe(false);

  await page.getByRole("button", { name: /月度收入/ }).click();
  await page.getByRole("button", { name: /获取客户余额/ }).click();
  await expect(page.getByLabel("路由")).toHaveValue("/v1/flushed-by-validate");
});

test("参数、回传字段、权限和 SQL 预览会更新", async ({ page }) => {
  await openApp(page);

  await page.getByRole("button", { name: "添加" }).first().click();
  await page.locator('input[data-param="1"][data-field="name"]').fill("region");
  await page.locator('select[data-param="1"][data-field="type"]').selectOption("TEXT");
  await expect(page.locator('input[data-param="1"][data-field="name"]')).toHaveValue("region");

  await page.getByRole("button", { name: "添加" }).nth(1).click();
  await page.locator('input[data-response-field="6"][data-field="name"]').fill("internal_score");
  await page.locator('select[data-response-field="6"][data-field="permission"]').selectOption("Denied");
  await expect(page.getByText("5/7 允许")).toBeVisible();

  await page.getByLabel("SQL 编辑器").fill("select account_id from accounts where customer_id = :customerId");
  await expect(page.locator(".code-preview")).toContainText("customerId");
  await page.getByRole("button", { name: "格式化 SQL" }).click();
  await expect(page.getByLabel("SQL 编辑器")).toContainText("FROM accounts");
});

test("调试运行会验证 SQL 并按允许字段生成结果", async ({ page }) => {
  await openApp(page);

  await page.getByRole("button", { name: "运行调试" }).click();
  await expect(page.locator(".debug-dock").getByText("200 OK")).toBeVisible();
  await expect(page.locator(".debug-dock").getByText("74 ms")).toBeVisible();
  await expect(page.locator(".debug-dock").getByText("a8f3c2b0")).toBeVisible();
  await expect(page.locator(".debug-dock")).not.toContainText("customer_count");
});

test("发布评审显示版本差异，并支持审批、发布、审计和回滚", async ({ page }) => {
  await openApp(page);

  await page.getByRole("button", { name: /库存调整/ }).click();
  await page.getByLabel("路由").fill("/inventory/stock-adjust-v2");
  await page.locator(".workflow").getByRole("button", { name: "发布评审" }).click();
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
  await page.locator(".workflow").getByRole("button", { name: "治理" }).click();
  await expect(page.getByRole("row", { name: /发布/ })).toContainText("SQL Server ERP");

  await page.locator(".workflow").getByRole("button", { name: "发布评审" }).click();
  await page.getByRole("button", { name: "回滚" }).click();
  await page.locator(".workflow").getByRole("button", { name: "治理" }).click();
  await expect(page.getByRole("row", { name: /回滚/ })).toContainText("SQL Server ERP");
  await expect(page.getByRole("heading", { name: "Python 包注册" })).toBeVisible();
  await expect(page.getByRole("row", { name: /pandas/ })).toContainText("Nexus");
  await expect(page.getByRole("row", { name: /SQLAPI_FIELD_DENIED/ })).toBeVisible();
});

test("数据模型暴露稳定行为且差异计算可用", async ({ page }) => {
  await openApp(page);

  const model = await page.evaluate(async () => {
    const { Store, ActionRegistry } = window.DataAPIStudioArchitecture;
    const before = Store.validation.status;
    const fallback = ActionRegistry.messageFor("unknown");
    const methods = ["createApi", "validate", "runDebug", "publish", "rollback"];
    return {
      selected: Store.selectedApi.name,
      selectedId: Store.selectedApi.id,
      visibleCount: Store.visibleApis().length,
      hasMethods: methods.every((method) => typeof Store[method] === "function"),
      hasVersionHistory: (Store.selectedApi.versionHistory || Store.selectedApi.snapshots || []).length > 0,
      validationBefore: before,
      validationAfterFallback: Store.validation.status,
      nextDebugMessage: ActionRegistry.messageFor("next-debug"),
      fallback
    };
  });

  expect(model.selected).toBe("获取客户余额");
  expect(model.selectedId).toBe("customer-balances");
  expect(model.visibleCount).toBeGreaterThan(0);
  expect(model.hasMethods).toBe(true);
  expect(model.hasVersionHistory).toBe(true);
  expect(model.validationBefore).toBe("Not validated");
  expect(model.validationAfterFallback).toBe("Not validated");
  expect(model.nextDebugMessage).toBe("已进入调试");
  expect(model.fallback).toBe("操作已完成");
});

test("第二操作者无法保存已锁定的 API", async ({ browser, page }) => {
  await openApp(page);

  await page.getByLabel("API 名称").fill("客户余额（锁定）");
  await page.waitForFunction(() => {
    const { Store } = window.DataAPIStudioArchitecture;
    return Store.heldLockIds.has(Store.selectedId);
  });

  const second = await browser.newContext();
  await second.setExtraHTTPHeaders({ "X-DataAPI-Actor": "intruder" });
  const page2 = await second.newPage();
  await page2.goto("/");
  await expect(page2.getByText("DataAPI Studio")).toBeVisible();
  await expect(page2.locator(".lock-banner")).toContainText("local-dev");
  await expect(page2.getByLabel("API 名称")).toBeDisabled();
  await page2.getByRole("button", { name: "保存" }).click();
  await expect(page2.getByText(/SQLAPI_LOCK_HELD/)).toBeVisible();
  await second.close();
});
