const initialApis = [
  {
    id: "api_customer_balances",
    group: "客户",
    name: "获取客户余额",
    method: "GET",
    operation: "SELECT",
    path: "/v1/customers/{customerId}/balances",
    status: "Draft",
    owner: "支付平台",
    source: "PostgreSQL Payments",
    schema: "public",
    security: "OAuth 2.0",
    cache: "60 sec",
    p95: "182 ms",
    risk: "Medium",
    version: 3,
    sql: `SELECT
  a.account_id,
  a.account_type,
  a.currency,
  coalesce(sum(t.amount), 0) AS balance,
  max(t.posted_at) AS last_transaction_at
FROM accounts a
LEFT JOIN transactions t
  ON t.account_id = a.account_id
  AND t.status = 'POSTED'
WHERE a.customer_id = :customerId
GROUP BY a.account_id, a.account_type, a.currency
ORDER BY a.account_type, a.account_id`,
    params: [{ name: "customerId", type: "UUID", source: "Path", example: "550e8400-e29b-41d4-a716-446655440000", required: true }],
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "account_type", type: "TEXT", permission: "Allowed" },
      { name: "currency", type: "TEXT", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed" },
      { name: "last_transaction_at", type: "TIMESTAMP", permission: "Allowed" },
      { name: "customer_count", type: "INTEGER", permission: "Denied" }
    ],
    review: { approved: false, changesRequested: false, scheduled: false, publishedAt: null },
    audit: []
  },
  {
    id: "api_monthly_revenue",
    group: "销售",
    name: "月度收入",
    method: "GET",
    operation: "SELECT",
    path: "/sales/monthly-revenue",
    status: "Published",
    owner: "数据平台",
    source: "ClickHouse Analytics",
    schema: "sales",
    security: "OAuth 2.0",
    cache: "60 sec",
    p95: "142 ms",
    risk: "Low",
    version: 12,
    sql: "SELECT month, region, revenue, order_count FROM sales.monthly_revenue WHERE month = :month",
    params: [{ name: "month", type: "TEXT", source: "Query", example: "2026-05", required: true }],
    fields: [
      { name: "month", type: "DATE", permission: "Allowed" },
      { name: "region", type: "TEXT", permission: "Allowed" },
      { name: "revenue", type: "NUMERIC", permission: "Allowed" },
      { name: "order_count", type: "INTEGER", permission: "Allowed" }
    ],
    review: { approved: true, changesRequested: false, scheduled: false, publishedAt: "2026-06-21 15:02" },
    audit: []
  },
  {
    id: "api_stock_adjustment",
    group: "库存",
    name: "库存调整",
    method: "PATCH",
    operation: "UPDATE",
    path: "/inventory/stock-adjust",
    status: "Review",
    owner: "供应链",
    source: "SQL Server ERP",
    schema: "dbo",
    security: "Service token",
    cache: "No cache",
    p95: "210 ms",
    risk: "High",
    version: 6,
    sql: "UPDATE inventory SET qty = :qty WHERE sku = :sku",
    params: [
      { name: "sku", type: "TEXT", source: "Body", example: "SKU-1024", required: true },
      { name: "qty", type: "INTEGER", source: "Body", example: "42", required: true }
    ],
    fields: [
      { name: "sku", type: "TEXT", permission: "Allowed" },
      { name: "qty", type: "INTEGER", permission: "Allowed" },
      { name: "updated_at", type: "TIMESTAMP", permission: "Allowed" }
    ],
    review: { approved: false, changesRequested: false, scheduled: false, publishedAt: null },
    audit: []
  }
];

const Store = {
  apis: structuredClone(initialApis),
  selectedId: "api_customer_balances",
  stage: "author",
  filter: "all",
  query: "",
  dirty: false,
  validation: { status: "Not validated", messages: [] },
  debugState: { status: "Not run", time: "-", rows: "-", cache: "-", resultRows: [] },
  env: "Dev",
  get selectedApi() {
    return this.apis.find((api) => api.id === this.selectedId) || this.apis[0];
  },
  visibleApis() {
    const query = this.query.trim().toLowerCase();
    return this.apis.filter((api) => {
      const matchesFilter = this.filter === "all" || api.status.toLowerCase() === this.filter;
      const matchesQuery = !query || `${api.name} ${api.path} ${api.group} ${api.owner}`.toLowerCase().includes(query);
      return matchesFilter && matchesQuery;
    });
  },
  selectApi(id) {
    this.selectedId = id;
    this.stage = "author";
    this.validation = { status: "Not validated", messages: [] };
    this.debugState = { status: "Not run", time: "-", rows: "-", cache: "-", resultRows: [] };
  },
  updateApi(patch) {
    this.selectedApi.compareBase = this.selectedApi.versionHistory?.at(-1) || createVersionSnapshot(this.selectedApi);
    Object.assign(this.selectedApi, patch);
    this.selectedApi.risk = computeRisk(this.selectedApi);
    this.dirty = true;
  },
  createApi() {
    const suffix = this.apis.length + 1;
    const api = {
      id: `api_new_${Date.now()}`,
      group: "草稿",
      name: `新建 SQL API ${suffix}`,
      method: "GET",
      operation: "SELECT",
      path: `/draft/new-api-${suffix}`,
      status: "Draft",
      owner: "数据平台",
      source: "PostgreSQL Payments",
      schema: "public",
      security: "OAuth 2.0",
      cache: "No cache",
      p95: "-",
      risk: "Medium",
      version: 1,
      sql: "SELECT id, name FROM example_table WHERE id = :id",
      params: [{ name: "id", type: "UUID", source: "Query", example: "example-id", required: true }],
      fields: [{ name: "id", type: "UUID", permission: "Allowed" }, { name: "name", type: "TEXT", permission: "Allowed" }],
      review: { approved: false, changesRequested: false, scheduled: false, publishedAt: null },
      audit: []
    };
    api.versionHistory = [makePreviousSnapshot(api)];
    api.compareBase = api.versionHistory[0];
    this.apis.unshift(api);
    this.selectedId = api.id;
    this.stage = "author";
    this.dirty = true;
  },
  save() {
    this.dirty = false;
    this.selectedApi.status = this.selectedApi.status === "Published" ? "Published" : "Draft";
    return "草稿已保存";
  },
  validate() {
    const api = this.selectedApi;
    const messages = [];
    if (!api.name.trim()) messages.push("名称必填。");
    if (!api.path.startsWith("/")) messages.push("路由必须以 / 开头。");
    if (!api.sql.trim()) messages.push("SQL 必填。");
    if (["UPDATE", "DELETE"].includes(api.operation) && !/\bwhere\b/i.test(api.sql)) messages.push(`${api.operation} 必须带 WHERE 条件。`);
    if (api.params.some((param) => !param.name.trim())) messages.push("所有参数都需要名称。");
    if (api.fields.some((field) => !field.name.trim())) messages.push("所有回传字段都需要名称。");
    this.validation = { status: messages.length ? "Failed" : "Passed", messages };
    return messages.length ? "验证未通过" : "验证通过";
  },
  runDebug() {
    const status = this.validate();
    if (status === "验证未通过") {
      this.stage = "debug";
      this.debugState = { status: "Blocked", time: "-", rows: "0", cache: "-", resultRows: [] };
      return "调试被验证问题阻止";
    }
    const rows = buildResultRows(this.selectedApi);
    this.stage = "debug";
    this.debugState = { status: "200 OK", time: "74 ms", rows: String(rows.length), cache: this.selectedApi.cache === "No cache" ? "绕过" : "命中", resultRows: rows };
    return `调试完成：74ms，${rows.length} 行`;
  },
  approve() {
    this.selectedApi.review.approved = true;
    this.selectedApi.review.changesRequested = false;
    this.selectedApi.status = "Review";
    return "发布评审已通过";
  },
  requestChanges() {
    this.selectedApi.review.changesRequested = true;
    this.selectedApi.review.approved = false;
    this.selectedApi.status = "Draft";
    return "已要求修改";
  },
  publish() {
    if (!this.selectedApi.review.approved && this.selectedApi.risk === "High") return "高风险 API 需要审批后才能发布";
    this.selectedApi.compareBase = previousSnapshot(this.selectedApi);
    this.selectedApi.status = "Published";
    this.selectedApi.version += 1;
    this.selectedApi.review.publishedAt = new Date().toISOString().slice(0, 16).replace("T", " ");
    this.selectedApi.audit.unshift(makeAuditRow(this.selectedApi, "PUBLISH"));
    this.selectedApi.versionHistory.push(createVersionSnapshot(this.selectedApi));
    return `已发布 v${this.selectedApi.version}`;
  },
  schedule() {
    this.selectedApi.review.scheduled = true;
    this.selectedApi.status = "Review";
    return "已安排今晚发布";
  },
  rollback() {
    const current = createVersionSnapshot(this.selectedApi);
    const target = this.selectedApi.versionHistory?.at(-2) || this.selectedApi.versionHistory?.[0];
    if (target) {
      applySnapshot(this.selectedApi, target);
      this.selectedApi.compareBase = current;
      this.selectedApi.versionHistory.push(createVersionSnapshot(this.selectedApi));
    } else if (this.selectedApi.version > 1) {
      this.selectedApi.version -= 1;
    }
    this.selectedApi.status = "Published";
    this.selectedApi.audit.unshift(makeAuditRow(this.selectedApi, "ROLLBACK"));
    return `已回滚到 v${this.selectedApi.version}`;
  }
};

const statusLabels = { Draft: "草稿", Review: "评审中", Published: "已发布" };
const riskLabels = { Low: "低", Medium: "中", High: "高" };
const validationLabels = { "Not validated": "未验证", Passed: "已通过", Failed: "未通过" };
const permissionLabels = { Allowed: "允许", Denied: "拒绝" };
const sourceLabels = { Path: "路径", Query: "查询", Body: "请求体" };
const filterLabels = { all: "全部", draft: "草稿", review: "评审", published: "已发布" };
const envLabels = { Dev: "开发", Staging: "预发", Production: "生产" };
const cacheLabels = { "No cache": "不缓存", "30 sec": "30 秒", "60 sec": "60 秒", "5 min": "5 分钟" };
const debugStatusLabels = { "Not run": "未运行", Blocked: "已阻止", "200 OK": "200 OK" };

function createVersionSnapshot(api) {
  return {
    version: api.version,
    name: api.name,
    method: api.method,
    operation: api.operation,
    path: api.path,
    source: api.source,
    schema: api.schema,
    security: api.security,
    cache: api.cache,
    risk: api.risk,
    sql: api.sql,
    params: structuredClone(api.params),
    fields: structuredClone(api.fields)
  };
}

function makePreviousSnapshot(api) {
  const snapshot = createVersionSnapshot(api);
  snapshot.version = Math.max(1, api.version - 1);
  snapshot.path = api.path.replace("/balances", "").replace("-adjust", "").replace("monthly-revenue", "revenue");
  snapshot.cache = api.cache === "No cache" ? "30 sec" : "No cache";
  snapshot.fields = api.fields.slice(0, Math.max(1, api.fields.length - 1));
  snapshot.sql = api.sql.split("\n").slice(0, Math.max(1, api.sql.split("\n").length - 2)).join("\n");
  return snapshot;
}

function ensureVersionSnapshots() {
  Store.apis.forEach((api) => {
    if (!api.versionHistory) api.versionHistory = [makePreviousSnapshot(api)];
    if (!api.compareBase) api.compareBase = api.versionHistory[0];
  });
}

function previousSnapshot(api) {
  return api.compareBase || api.versionHistory?.at(-1) || makePreviousSnapshot(api);
}

function applySnapshot(api, snapshot) {
  Object.assign(api, {
    name: snapshot.name,
    method: snapshot.method,
    operation: snapshot.operation,
    path: snapshot.path,
    source: snapshot.source,
    schema: snapshot.schema,
    security: snapshot.security,
    cache: snapshot.cache,
    risk: snapshot.risk,
    version: snapshot.version,
    sql: snapshot.sql,
    params: structuredClone(snapshot.params),
    fields: structuredClone(snapshot.fields)
  });
}

function computeRisk(api) {
  if (api.operation === "DELETE") return "High";
  if (api.operation === "UPDATE") return "High";
  if (api.fields.some((field) => field.permission === "Denied")) return "Medium";
  return "Low";
}

function buildResultRows(api) {
  const visibleFields = api.fields.filter((field) => field.permission === "Allowed").slice(0, 5);
  return [0, 1, 2].map((rowIndex) => {
    const row = {};
    visibleFields.forEach((field) => {
      row[field.name] = sampleValue(field, rowIndex);
    });
    return row;
  });
}

function sampleValue(field, index) {
  const values = {
    UUID: [`a8f3c2b${index}...`, `b7e1d2c${index}...`, `c1d2e3f${index}...`],
    TEXT: ["CHECKING", "SAVINGS", "CREDIT_CARD"],
    NUMERIC: ["1250.75", "5320.10", "-320.45"],
    INTEGER: ["42", "128", "1000"],
    TIMESTAMP: ["2026-05-14T10:15:30Z", "2026-05-14T09:42:11Z", "2026-05-13T16:22:05Z"],
    DATE: ["2026-05-01", "2026-04-01", "2026-03-01"]
  };
  return (values[field.type] || [`${field.name}_${index + 1}`])[index] || `${field.name}_${index + 1}`;
}

function makeAuditRow(api, operation) {
  return {
    batchId: `batch_${Date.now()}`,
    operation,
    actor: api.owner,
    consumer: "DataAPI Studio",
    sqlTemplate: api.sql.split("\n")[0],
    parameterHash: "sha256:f2c8...",
    dataSource: api.source,
    rows: operation === "ROLLBACK" ? "0" : Store.debugState.rows,
    timing: new Date().toLocaleTimeString(),
    riskChecks: "policy checked, trace linked",
    approval: api.review.approved ? "APPROVED" : "N/A",
    trace: Math.random().toString(16).slice(2, 8)
  };
}

const ActionRegistry = {
  messageFor(action) {
    const handlers = {
      save: () => Store.save(),
      validate: () => Store.validate(),
      format: () => "SQL 已格式化",
      "add-param": () => "参数已添加",
      "add-field": () => "回传字段已添加",
      "copy-result": () => "结果已复制",
      download: () => "结果下载已准备",
      "next-debug": () => "已进入调试"
    };
    return (handlers[action] || (() => "操作已完成"))();
  }
};

window.DataAPIStudioArchitecture = Object.freeze({ Store, ActionRegistry });

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove("show"), 2200);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[char]);
}

function highlightSql(sql) {
  return escapeHtml(sql)
    .replace(/\b(SELECT|FROM|LEFT JOIN|JOIN|WHERE|GROUP BY|ORDER BY|UPDATE|DELETE|INSERT|SET|VALUES|AND|AS|ON)\b/g, '<span class="kw">$1</span>')
    .replace(/(:[a-zA-Z0-9_]+)/g, '<span class="param">$1</span>')
    .replace(/'([^']*)'/g, '<span class="str">\'$1\'</span>');
}

function formatSql(sql) {
  return sql
    .replace(/\s+/g, " ")
    .replace(/\bFROM\b/gi, "\nFROM")
    .replace(/\bLEFT JOIN\b/gi, "\nLEFT JOIN")
    .replace(/\bWHERE\b/gi, "\nWHERE")
    .replace(/\bGROUP BY\b/gi, "\nGROUP BY")
    .replace(/\bORDER BY\b/gi, "\nORDER BY")
    .replace(/\bSET\b/gi, "\nSET")
    .replace(/\bVALUES\b/gi, "\nVALUES")
    .trim();
}

function methodClass(method) {
  return method === "GET" ? "get" : "post";
}

function riskClass(risk) {
  if (risk === "High") return "high";
  if (risk === "Low") return "low";
  return "medium";
}

function formatValue(value) {
  if (Array.isArray(value)) return value.map((item) => item.name || JSON.stringify(item)).join(", ") || "无";
  return value || "无";
}

function buildVersionDiff(api) {
  const previous = previousSnapshot(api);
  const current = createVersionSnapshot(api);
  const rows = [
    ["名称", previous.name, current.name],
    ["方法", previous.method, current.method],
    ["操作", previous.operation, current.operation],
    ["路由", previous.path, current.path],
    ["数据源", previous.source, current.source],
    ["安全方式", previous.security, current.security],
    ["缓存", cacheLabels[previous.cache] || previous.cache, cacheLabels[current.cache] || current.cache],
    ["风险", riskLabels[previous.risk] || previous.risk, riskLabels[current.risk] || current.risk],
    ["参数", previous.params, current.params],
    ["回传字段", previous.fields, current.fields]
  ];
  if (previous.sql !== current.sql) rows.push(["SQL", previous.sql, current.sql]);
  return rows.map(([label, before, after]) => {
    const beforeValue = formatValue(before);
    const afterValue = formatValue(after);
    return { label, before: beforeValue, after: afterValue, changed: beforeValue !== afterValue };
  });
}

function renderVersionDiff(api) {
  const previous = previousSnapshot(api);
  const diffRows = buildVersionDiff(api);
  const changedCount = diffRows.filter((row) => row.changed).length;
  return `
    <div class="panel">
      <div class="panel-head">
        <h2>版本差异</h2>
        <span class="tiny">v${previous.version} 对比 v${api.version}，${changedCount} 项变化</span>
      </div>
      <table class="table diff-table"><thead><tr><th>项目</th><th>上一版本</th><th>当前版本</th></tr></thead><tbody>
        ${diffRows.map((row) => `<tr class="${row.changed ? "changed" : ""}"><td>${row.label}</td><td>${escapeHtml(row.before)}</td><td>${escapeHtml(row.after)}</td></tr>`).join("")}
      </tbody></table>
    </div>
  `;
}

function renderApprovalPolicy() {
  return `
    <div class="panel"><div class="panel-head"><h2>审批策略</h2><span class="tiny">默认不需要审批，命中风险规则时才需要</span></div>
      <table class="table"><thead><tr><th>操作</th><th>默认</th><th>提醒</th><th>审批</th></tr></thead><tbody>
        ${["SELECT|无需审批|敏感字段、缺少分页|按规则指定复核人", "INSERT|无需审批|缺少审计键|高风险数据源需要审批", "UPDATE|单行主键写入无需审批|批量 1,000 行以内提醒|超过 1,000 行必须审批", "DELETE|单行主键删除无需审批|批量 1,000 行以内提醒|超过 1,000 行必须审批"].map((row) => `<tr>${row.split("|").map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}
      </tbody></table>
    </div>
  `;
}

function renderRail() {
  const visibleApis = Store.visibleApis();
  return `
    <aside class="left-rail">
      <div class="brand"><div class="brand-mark">D</div><div><strong>DataAPI Studio</strong><span>交互工作台</span></div></div>
      <button class="primary full" id="newApiBtn" type="button">新建 SQL API</button>
      <input id="apiSearch" type="search" placeholder="搜索 API" value="${escapeHtml(Store.query)}" />
      <div class="segmented">
        ${["all", "draft", "review", "published"].map((filter) => `<button class="${Store.filter === filter ? "active" : ""}" data-filter="${filter}" type="button">${filterLabels[filter]}</button>`).join("")}
      </div>
      <div class="rail-section">
        <div class="rail-title">API <span>${visibleApis.length}</span></div>
        ${visibleApis.map((api) => `
          <button class="rail-item ${api.id === Store.selectedId ? "active" : ""}" data-select-api="${api.id}" type="button">
            <span>${api.name}</span><small>${statusLabels[api.status]}</small>
          </button>
        `).join("") || `<div class="empty">没有匹配的 API。</div>`}
      </div>
      <div class="rail-section">
        <div class="rail-title">治理</div>
        <button class="rail-item" data-stage="governance" type="button"><span>策略</span><small>4</small></button>
        <button class="rail-item" data-stage="governance" type="button"><span>字段权限</span><small>${Store.selectedApi.fields.length}</small></button>
        <button class="rail-item" data-stage="governance" type="button"><span>批量审计</span><small>${Store.selectedApi.audit.length}</small></button>
      </div>
      <div class="rail-foot">${Store.dirty ? "有未保存修改" : "所有修改已保存"}<br><span class="${Store.dirty ? "warn" : "check"}">${validationLabels[Store.validation.status]}</span></div>
    </aside>
  `;
}

function renderTopbar(api) {
  return `
    <header class="topbar">
      <div class="context">
        <button class="select-like" type="button">${escapeHtml(api.owner)}</button>
        <span class="crumbs">API / ${escapeHtml(api.name)}</span>
        <span class="status draft">${statusLabels[api.status]}</span>
      </div>
      <div class="actions">
        <select class="env-select" id="envSelect" aria-label="环境">
          ${["Dev", "Staging", "Production"].map((env) => `<option value="${env}" ${Store.env === env ? "selected" : ""}>${envLabels[env]}</option>`).join("")}
        </select>
        <button class="secondary" data-action="save" type="button">保存</button>
        <button class="secondary" data-action="validate" type="button">验证</button>
        <button class="primary" id="nextDebugBtn" type="button">下一步：调试</button>
      </div>
    </header>
  `;
}

function renderWorkflow() {
  const stages = [["author", "编写"], ["debug", "调试"], ["review", "发布评审"], ["governance", "治理"]];
  const activeIndex = stages.findIndex(([stage]) => stage === Store.stage);
  return `
    <nav class="workflow" aria-label="Workflow">
      ${stages.map(([stage, label], index) => `<button class="step ${stage === Store.stage ? "active" : ""} ${index < activeIndex ? "done" : ""}" data-stage="${stage}" type="button">${label}</button>`).join("")}
    </nav>
  `;
}

function renderAuthor(api) {
  return `
    <section class="canvas">
      <div class="api-title">
        <div>
          <input class="title-input" id="apiName" aria-label="API 名称" value="${escapeHtml(api.name)}" />
          <div class="route-row">
            <select id="methodSelect" aria-label="HTTP 方法">${["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => `<option ${api.method === method ? "selected" : ""}>${method}</option>`).join("")}</select>
            <select id="operationSelect" aria-label="SQL 操作">${["SELECT", "INSERT", "UPDATE", "DELETE"].map((operation) => `<option ${api.operation === operation ? "selected" : ""}>${operation}</option>`).join("")}</select>
            <input id="apiPath" aria-label="路由" value="${escapeHtml(api.path)}" />
            <button class="icon-button" id="duplicateApiBtn" type="button">+</button>
          </div>
        </div>
        <span class="status ok">可交互</span>
      </div>

      <div class="config-grid">
        <label class="field"><span>数据源</span><select id="sourceSelect">${["PostgreSQL Payments", "ClickHouse Analytics", "SQL Server ERP", "MySQL Customer Mart"].map((source) => `<option ${api.source === source ? "selected" : ""}>${source}</option>`).join("")}</select></label>
        <label class="field"><span>Schema</span><select id="schemaSelect">${["public", "sales", "dbo", "mart"].map((schema) => `<option ${api.schema === schema ? "selected" : ""}>${schema}</option>`).join("")}</select></label>
        <label class="field"><span>安全方式</span><select id="securitySelect">${["OAuth 2.0", "Service token", "mTLS"].map((security) => `<option ${api.security === security ? "selected" : ""}>${security}</option>`).join("")}</select></label>
        <label class="field"><span>缓存</span><select id="cacheSelect">${["No cache", "30 sec", "60 sec", "5 min"].map((cache) => `<option value="${cache}" ${api.cache === cache ? "selected" : ""}>${cacheLabels[cache]}</option>`).join("")}</select></label>
      </div>

      <div class="author-grid">
        <div class="panel">
          <div class="panel-head"><h2>SQL 操作</h2><div class="actions"><button class="ghost" id="formatSqlBtn" type="button">格式化 SQL</button><button class="ghost" data-action="validate" type="button">验证 SQL</button></div></div>
          <textarea class="sql-editor" id="sqlEditor" aria-label="SQL 编辑器">${escapeHtml(api.sql)}</textarea>
          <div class="code-preview"><pre class="code">${highlightSql(api.sql)}</pre></div>
          <div class="validation-row">${renderValidation()}</div>
        </div>
        <div class="stack">
          <div class="panel">
            <div class="panel-head"><h2>参数</h2><button class="ghost" id="addParamBtn" type="button">添加</button></div>
            <table class="table editable"><thead><tr><th>名称</th><th>类型</th><th>来源</th><th></th></tr></thead><tbody>
              ${api.params.map((param, index) => `<tr><td><input data-param="${index}" data-field="name" value="${escapeHtml(param.name)}" /></td><td><select data-param="${index}" data-field="type">${["UUID", "TEXT", "INTEGER", "DATE"].map((type) => `<option ${param.type === type ? "selected" : ""}>${type}</option>`).join("")}</select></td><td><select data-param="${index}" data-field="source">${["Path", "Query", "Body"].map((source) => `<option value="${source}" ${param.source === source ? "selected" : ""}>${sourceLabels[source]}</option>`).join("")}</select></td><td><button class="ghost danger-text" data-delete-param="${index}" type="button">删</button></td></tr>`).join("")}
            </tbody></table>
          </div>
          <div class="panel">
            <div class="panel-head"><h2>回传结构</h2><button class="ghost" id="addFieldBtn" type="button">添加</button></div>
            <table class="table editable"><thead><tr><th>字段</th><th>类型</th><th>权限</th><th></th></tr></thead><tbody>
              ${api.fields.map((field, index) => `<tr><td><input data-response-field="${index}" data-field="name" value="${escapeHtml(field.name)}" /></td><td><select data-response-field="${index}" data-field="type">${["UUID", "TEXT", "NUMERIC", "INTEGER", "TIMESTAMP", "DATE"].map((type) => `<option ${field.type === type ? "selected" : ""}>${type}</option>`).join("")}</select></td><td><select data-response-field="${index}" data-field="permission">${["Allowed", "Denied"].map((permission) => `<option value="${permission}" ${field.permission === permission ? "selected" : ""}>${permissionLabels[permission]}</option>`).join("")}</select></td><td><button class="ghost danger-text" data-delete-field="${index}" type="button">删</button></td></tr>`).join("")}
            </tbody></table>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderValidation() {
  if (Store.validation.status === "Not validated") return `<span class="warn">未验证</span><span class="subtle">发布前需要完成验证。</span>`;
  if (Store.validation.status === "Passed") return `<span class="check">验证通过</span><span class="check">策略已检查</span><span class="check">参数已绑定</span>`;
  return `<span class="warn">验证未通过</span>${Store.validation.messages.map((message) => `<span class="warn">${escapeHtml(message)}</span>`).join("")}`;
}

function renderDebugDock() {
  const state = Store.debugState;
  const api = Store.selectedApi;
  const fields = api.fields.filter((field) => field.permission === "Allowed");
  return `
    <section class="debug-dock">
      <div class="request-box">
        <div class="tabs"><button class="tab active" type="button">调试</button></div>
        <label class="field"><span>方法</span><select><option>${api.method}</option></select></label>
        ${api.params.map((param, index) => `<label class="field"><span>${escapeHtml(param.name)}</span><input data-debug-param="${index}" value="${escapeHtml(param.example)}" /></label>`).join("")}
        <button class="primary run-button" id="runDebugBtn" type="button">运行调试</button>
      </div>
      <div class="result-box">
        <div class="result-head">
          <div class="actions"><span>状态 <strong class="check">${debugStatusLabels[state.status] || state.status}</strong></span><span>耗时 <strong>${state.time}</strong></span><span>行数 <strong>${state.rows}</strong></span><span>缓存 <strong>${state.cache}</strong></span></div>
          <div class="actions"><button class="secondary" data-action="copy-result" type="button">复制</button><button class="secondary" data-action="download" type="button">下载</button></div>
        </div>
        <table class="table"><thead><tr>${fields.map((field) => `<th>${escapeHtml(field.name)}</th>`).join("")}</tr></thead><tbody>
          ${(state.resultRows.length ? state.resultRows : buildResultRows(api)).map((row) => `<tr>${fields.map((field) => `<td class="${field.type === "NUMERIC" || field.type === "INTEGER" ? "number" : ""}">${escapeHtml(row[field.name] ?? "")}</td>`).join("")}</tr>`).join("")}
        </tbody></table>
      </div>
    </section>
  `;
}

function renderGovernanceInspector(api) {
  const denied = api.fields.filter((field) => field.permission === "Denied").length;
  return `
    <aside class="right-inspector">
      <div class="inspector-title"><h2>治理</h2><span>风险 <span class="risk ${riskClass(api.risk)}">${riskLabels[api.risk]}</span></span></div>
      <div class="inspector-stack">
        <div class="panel"><div class="panel-head"><h3>SQL 操作</h3></div><div class="panel-body">
          <div class="metric-row"><span>操作</span><strong>${api.operation}</strong></div>
          <div class="metric-row"><span>数据级别</span><strong>${denied ? "机密" : "内部"}</strong></div>
          <div class="metric-row"><span>策略问题</span><strong class="${Store.validation.status === "Failed" ? "warn" : "check"}">${Store.validation.messages.length}</strong></div>
        </div></div>
        <div class="panel"><div class="panel-head"><h3>字段权限</h3><span class="${denied ? "warn" : "check"}">${api.fields.length - denied}/${api.fields.length} 允许</span></div>
          <table class="table"><tbody>${api.fields.map((field, index) => `<tr><td>${escapeHtml(field.name)}</td><td><button class="ghost ${field.permission === "Allowed" ? "check" : "warn"}" data-toggle-permission="${index}" type="button">${permissionLabels[field.permission]}</button></td></tr>`).join("")}</tbody></table>
        </div>
        <div class="panel"><div class="panel-head"><h3>批量审计</h3><span class="check">已启用</span></div><div class="panel-body">
          <div class="metric-row"><span>审计事件</span><strong>所有写操作</strong></div>
          <div class="metric-row"><span>保留周期</span><strong>180 天 / 3 年</strong></div>
          <div class="metric-row"><span>记录数</span><strong>${api.audit.length}</strong></div>
        </div></div>
        <div class="panel"><div class="panel-head"><h3>错误约定</h3></div><div class="panel-body">
          <div class="metric-row"><span>字段拒绝代码</span><strong>SQLAPI_FIELD_DENIED</strong></div>
          <div class="metric-row"><span>Trace ID</span><strong>8f3c2b7a3a214f2d</strong></div>
        </div></div>
      </div>
    </aside>
  `;
}

function renderReview(api) {
  return `
    <section class="canvas">
      <div class="api-title"><h1>发布评审</h1><span class="risk ${riskClass(api.risk)}">${riskLabels[api.risk]}</span></div>
      <div class="author-grid">
        <div class="stack">
          <div class="panel"><div class="panel-head"><h2>变更摘要</h2></div><div class="panel-body">
            <p>路由 ${escapeHtml(api.path)} 使用 ${api.operation}。当前有 ${api.fields.length} 个回传字段、${api.params.length} 个参数、${api.fields.filter((field) => field.permission === "Denied").length} 个拒绝字段。</p>
          </div></div>
          ${renderVersionDiff(api)}
          ${renderApprovalPolicy()}
        </div>
        <div class="stack">
          <div class="panel"><div class="panel-head"><h2>发布控制</h2></div><div class="panel-body stack">
            <div class="metric-row"><span>已审批</span><strong>${api.review.approved ? "是" : "否"}</strong></div>
            <div class="metric-row"><span>要求修改</span><strong>${api.review.changesRequested ? "是" : "否"}</strong></div>
            <div class="metric-row"><span>版本</span><strong>v${api.version}</strong></div>
            <button class="primary" id="approveBtn" type="button">通过审批</button>
            <button class="secondary" id="requestChangesBtn" type="button">要求修改</button>
            <button class="primary" id="publishBtn" type="button">立即发布</button>
            <button class="secondary" id="scheduleBtn" type="button">定时发布</button>
            <button class="danger" id="rollbackBtn" type="button">回滚</button>
          </div></div>
        </div>
      </div>
    </section>
  `;
}

function renderGovernance(api) {
  return `
    <section class="canvas">
      <div class="api-title"><h1>治理</h1><span class="subtle">审批策略、风险规则、字段权限、批量审计</span></div>
      <div class="stack">
        ${renderApprovalPolicy()}
        <div class="panel">
          <div class="panel-head"><h2>批量写入审计</h2><span class="tiny">只记录摘要，不复制完整行</span></div>
          <table class="table"><thead><tr><th>操作</th><th>执行人</th><th>来源</th><th>行数</th><th>追踪</th></tr></thead><tbody>
            ${api.audit.map((row) => `<tr><td>${row.operation === "PUBLISH" ? "发布" : "回滚"}</td><td>${escapeHtml(row.actor)}</td><td>${escapeHtml(row.dataSource)}</td><td>${row.rows}</td><td>${row.trace}</td></tr>`).join("") || `<tr><td colspan="5" class="subtle">暂无审计事件。发布或回滚后会生成记录。</td></tr>`}
          </tbody></table>
        </div>
      </div>
    </section>
  `;
}

function renderStageContent(api) {
  if (Store.stage === "review") return renderReview(api);
  if (Store.stage === "governance") return renderGovernance(api);
  return renderAuthor(api);
}

function render() {
  const api = Store.selectedApi;
  $("#app").innerHTML = `
    <div class="studio-shell">
      ${renderRail()}
      <main class="workspace">
        ${renderTopbar(api)}
        ${renderWorkflow()}
        ${renderStageContent(api)}
        ${renderDebugDock()}
        <footer class="rail-foot">API ID：${api.id} | 版本：${api.version}（${statusLabels[api.status]}）</footer>
      </main>
      ${renderGovernanceInspector(api)}
    </div>
  `;
  bindActions();
}

function bindActions() {
  bindStaticActions();
  bindEditableFields();
}

function bindStaticActions() {
  $("[data-select-api]")?.focus();
  $$("[data-select-api]").forEach((button) => button.addEventListener("click", () => {
    Store.selectApi(button.dataset.selectApi);
    render();
  }));
  $$("[data-filter]").forEach((button) => button.addEventListener("click", () => {
    Store.filter = button.dataset.filter;
    render();
  }));
  $$("[data-stage]").forEach((button) => button.addEventListener("click", () => {
    Store.stage = button.dataset.stage;
    render();
  }));
  $$("[data-action]").forEach((button) => button.addEventListener("click", () => {
    showToast(ActionRegistry.messageFor(button.dataset.action));
    render();
  }));
  $("#newApiBtn")?.addEventListener("click", () => {
    Store.createApi();
    showToast("新建 SQL API 已创建");
    render();
  });
  $("#duplicateApiBtn")?.addEventListener("click", () => {
    Store.createApi();
    showToast("草稿已复制");
    render();
  });
  $("#apiSearch")?.addEventListener("input", (event) => {
    Store.query = event.target.value;
    render();
    $("#apiSearch")?.focus();
  });
  $("#envSelect")?.addEventListener("change", (event) => {
    Store.env = event.target.value;
    showToast(`环境已切换到${envLabels[Store.env]}`);
    render();
  });
  $("#nextDebugBtn")?.addEventListener("click", () => {
    Store.stage = "debug";
    showToast("已进入调试");
    render();
  });
  $("#formatSqlBtn")?.addEventListener("click", () => {
    Store.updateApi({ sql: formatSql(Store.selectedApi.sql) });
    showToast("SQL 已格式化");
    render();
  });
  $("#addParamBtn")?.addEventListener("click", () => {
    Store.selectedApi.params.push({ name: `param${Store.selectedApi.params.length + 1}`, type: "TEXT", source: "Query", example: "value", required: false });
    Store.dirty = true;
    render();
  });
  $("#addFieldBtn")?.addEventListener("click", () => {
    Store.selectedApi.fields.push({ name: `field_${Store.selectedApi.fields.length + 1}`, type: "TEXT", permission: "Allowed" });
    Store.dirty = true;
    render();
  });
  $("#runDebugBtn")?.addEventListener("click", () => {
    showToast(Store.runDebug());
    render();
  });
  $("#approveBtn")?.addEventListener("click", () => { showToast(Store.approve()); render(); });
  $("#requestChangesBtn")?.addEventListener("click", () => { showToast(Store.requestChanges()); render(); });
  $("#publishBtn")?.addEventListener("click", () => { showToast(Store.publish()); render(); });
  $("#scheduleBtn")?.addEventListener("click", () => { showToast(Store.schedule()); render(); });
  $("#rollbackBtn")?.addEventListener("click", () => { showToast(Store.rollback()); render(); });
  $$("[data-delete-param]").forEach((button) => button.addEventListener("click", () => {
    Store.selectedApi.params.splice(Number(button.dataset.deleteParam), 1);
    Store.dirty = true;
    render();
  }));
  $$("[data-delete-field]").forEach((button) => button.addEventListener("click", () => {
    Store.selectedApi.fields.splice(Number(button.dataset.deleteField), 1);
    Store.selectedApi.risk = computeRisk(Store.selectedApi);
    Store.dirty = true;
    render();
  }));
  $$("[data-toggle-permission]").forEach((button) => button.addEventListener("click", () => {
    const field = Store.selectedApi.fields[Number(button.dataset.togglePermission)];
    field.permission = field.permission === "Allowed" ? "Denied" : "Allowed";
    Store.selectedApi.risk = computeRisk(Store.selectedApi);
    Store.dirty = true;
    render();
  }));
}

function bindEditableFields() {
  const api = Store.selectedApi;
  $("#apiName")?.addEventListener("input", (event) => Store.updateApi({ name: event.target.value }));
  $("#methodSelect")?.addEventListener("change", (event) => { Store.updateApi({ method: event.target.value }); render(); });
  $("#operationSelect")?.addEventListener("change", (event) => { Store.updateApi({ operation: event.target.value }); render(); });
  $("#apiPath")?.addEventListener("input", (event) => Store.updateApi({ path: event.target.value }));
  $("#sourceSelect")?.addEventListener("change", (event) => { Store.updateApi({ source: event.target.value }); render(); });
  $("#schemaSelect")?.addEventListener("change", (event) => { Store.updateApi({ schema: event.target.value }); render(); });
  $("#securitySelect")?.addEventListener("change", (event) => { Store.updateApi({ security: event.target.value }); render(); });
  $("#cacheSelect")?.addEventListener("change", (event) => { Store.updateApi({ cache: event.target.value }); render(); });
  $("#sqlEditor")?.addEventListener("input", (event) => {
    Store.updateApi({ sql: event.target.value });
    $(".code-preview .code").innerHTML = highlightSql(event.target.value);
  });
  $$("[data-param]").forEach((input) => input.addEventListener("input", (event) => {
    api.params[Number(input.dataset.param)][input.dataset.field] = event.target.value;
    Store.dirty = true;
  }));
  $$("[data-param]").forEach((input) => input.addEventListener("change", (event) => {
    api.params[Number(input.dataset.param)][input.dataset.field] = event.target.value;
    Store.dirty = true;
    render();
  }));
  $$("[data-response-field]").forEach((input) => input.addEventListener("input", (event) => {
    api.fields[Number(input.dataset.responseField)][input.dataset.field] = event.target.value;
    Store.dirty = true;
  }));
  $$("[data-response-field]").forEach((input) => input.addEventListener("change", (event) => {
    api.fields[Number(input.dataset.responseField)][input.dataset.field] = event.target.value;
    api.risk = computeRisk(api);
    Store.dirty = true;
    render();
  }));
  $$("[data-debug-param]").forEach((input) => input.addEventListener("input", (event) => {
    api.params[Number(input.dataset.debugParam)].example = event.target.value;
  }));
}

ensureVersionSnapshots();
render();
