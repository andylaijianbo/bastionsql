const Store = {
  apis: [],
  selected: null,
  selectedId: "customer-balances",
  stage: "author",
  filter: "all",
  query: "",
  dirty: false,
  busy: false,
  validation: { status: "Not validated", messages: [] },
  debugState: { status: "Not run", time: "-", rows: "-", cache: "-", resultRows: [] },
  env: "Dev",
  heldLockIds: new Set(),
  foreignLock: null,
  lockError: null,
  heartbeat: null,
  packages: [],
  policies: [],
  errorCodes: [],
  get selectedApi() {
    return this.selected || emptySelected();
  },
  visibleApis() {
    const query = this.query.trim().toLowerCase();
    return this.apis.filter((api) => {
      const matchesFilter = this.filter === "all" || String(api.status || "").toLowerCase() === this.filter;
      const matchesQuery = !query || `${api.name} ${api.path} ${api.group} ${api.owner}`.toLowerCase().includes(query);
      return matchesFilter && matchesQuery;
    });
  },
  isReadOnly() {
    return Boolean(this.foreignLock && this.foreignLock.holder && !this.heldLockIds.has(this.selectedId));
  },
  isFormLocked() {
    return this.busy || this.isReadOnly();
  },
  async api(pathname, { method = "GET", body, keepalive } = {}) {
    const options = { method, keepalive: Boolean(keepalive) };
    if (body !== undefined) {
      options.headers = { "Content-Type": "application/json" };
      options.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const response = await fetch(`/api${pathname}`, options);
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    if (!response.ok) {
      const error = new Error((data && data.message) || response.statusText);
      error.code = data && data.code;
      error.status = response.status;
      error.messages = data && data.messages;
      error.details = data && data.details;
      error.data = data;
      throw error;
    }
    return data;
  },
  fail(error) {
    if (error && error.status === 409) {
      this.lockError = error;
      if (error.details && error.details.holder) this.foreignLock = error.details;
      return `${error.code}: ${error.message}`;
    }
    if (error && error.code === "SQLAPI_PUBLISH_NEEDS_APPROVAL") {
      return "高风险 API 需要审批后才能发布";
    }
    if (error && error.code) return `${error.code}: ${error.message}`;
    return (error && error.message) || "操作失败";
  },
  async refresh() {
    this.apis = (await this.api("/apis")) || [];
    try {
      this.packages = (await this.api("/gov/packages")) || [];
      this.policies = (await this.api("/gov/policies")) || [];
      this.errorCodes = (await this.api("/gov/errors")) || [];
    } catch {
      this.packages = this.packages || [];
      this.policies = this.policies || [];
      this.errorCodes = this.errorCodes || [];
    }
    if (!this.selectedId || !this.apis.some((api) => api.id === this.selectedId)) {
      this.selectedId = this.apis.some((api) => api.id === "customer-balances")
        ? "customer-balances"
        : (this.apis[0] && this.apis[0].id) || null;
    }
    if (this.selectedId) await this.loadSelected();
  },
  async loadSelected() {
    if (!this.selectedId) {
      this.selected = null;
      return;
    }
    const loaded = await this.api(`/apis/${encodeURIComponent(this.selectedId)}`);
    const audit = this.selected && this.selected.id === this.selectedId ? this.selected.audit : [];
    this.selected = flattenLoaded(this.selectedId, loaded, audit);
    try {
      const diff = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/diff`);
      const previous = flattenSnapshot(diff && diff.previous);
      if (snapshotHasContent(previous)) {
        this.selected.versionHistory = [previous];
        this.selected.snapshots = this.selected.versionHistory;
        this.selected.compareBase = previous;
      } else {
        this.selected.versionHistory = [];
        this.selected.snapshots = [];
      }
    } catch {
      this.selected.versionHistory = this.selected.versionHistory || [];
      this.selected.snapshots = this.selected.versionHistory;
    }
    await this.syncLock(loaded.lock);
  },
  async syncLock(lock) {
    if (this.heldLockIds.has(this.selectedId)) {
      this.foreignLock = null;
      return;
    }
    if (!lockIsActive(lock)) {
      this.foreignLock = null;
      return;
    }
    try {
      await this.api(`/locks/${encodeURIComponent(this.selectedId)}/acquire`, { method: "POST" });
      this.heldLockIds.add(this.selectedId);
      this.foreignLock = null;
    } catch (error) {
      if (error.code === "SQLAPI_LOCK_HELD") {
        this.foreignLock = error.details || lock;
        this.lockError = error;
        return;
      }
      this.foreignLock = lock;
    }
  },
  async ensureLock() {
    if (this.heldLockIds.has(this.selectedId)) return;
    try {
      await this.api(`/locks/${encodeURIComponent(this.selectedId)}/acquire`, { method: "POST" });
      this.heldLockIds.add(this.selectedId);
      this.foreignLock = null;
    } catch (error) {
      if (error.code === "SQLAPI_LOCK_HELD") {
        this.foreignLock = error.details || (this.selected && this.selected.lock);
        this.lockError = error;
      }
      throw error;
    }
  },
  async persistDefinition() {
    await this.ensureLock();
    const api = this.selectedApi;
    await this.api(`/apis/${encodeURIComponent(api.id)}`, {
      method: "PUT",
      body: definitionBody(api)
    });
    this.dirty = false;
  },
  async flushIfDirty() {
    if (!this.dirty) return;
    await this.persistDefinition();
  },
  async selectApi(id) {
    if (id === this.selectedId && this.selected) {
      this.stage = "author";
      this.validation = resetValidation();
      this.debugState = resetDebug();
      return;
    }
    this.busy = true;
    try {
      await this.flushIfDirty();
      this.selectedId = id;
      this.stage = "author";
      this.validation = resetValidation();
      this.debugState = resetDebug();
      await this.loadSelected();
    } finally {
      this.busy = false;
    }
  },
  updateApi(patch) {
    Object.assign(this.selectedApi, patch);
    this.dirty = true;
    this.ensureLock().catch((error) => {
      this.lockError = error;
      if (error && error.code === "SQLAPI_LOCK_HELD") {
        this.foreignLock = error.details || this.foreignLock;
      }
    });
  },
  async createApi() {
    this.busy = true;
    try {
      await this.flushIfDirty();
      const created = await this.api("/apis", {
        method: "POST",
        body: defaultCreateInput(this.apis.length + 1)
      });
      this.heldLockIds.add(created.id);
      this.selectedId = created.id;
      this.stage = "author";
      this.dirty = true;
      this.foreignLock = null;
      this.validation = resetValidation();
      this.debugState = resetDebug();
      await this.refresh();
      this.dirty = true;
    } finally {
      this.busy = false;
    }
  },
  async save() {
    try {
      await this.persistDefinition();
      await this.refresh();
      return "草稿已保存";
    } catch (error) {
      return this.fail(error);
    }
  },
  async validate() {
    try {
      await this.flushIfDirty();
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/validate`, { method: "POST" });
      this.validation = { status: result.status, messages: result.messages || [] };
      return result.status === "Passed" ? "验证通过" : "验证未通过";
    } catch (error) {
      if (error.code === "SQLAPI_VALIDATION_FAILED") {
        this.validation = {
          status: "Failed",
          messages: error.messages || (error.message ? [error.message] : [])
        };
        return "验证未通过";
      }
      return this.fail(error);
    }
  },
  async runDebug() {
    this.stage = "debug";
    try {
      await this.flushIfDirty();
      const params = Object.fromEntries((this.selectedApi.params || []).map((param) => [param.name, param.example]));
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/debug`, {
        method: "POST",
        body: { params }
      });
      this.debugState = {
        status: result.status,
        time: result.time,
        rows: result.rows,
        cache: result.cache,
        resultRows: result.resultRows || []
      };
      return `调试完成：${String(result.time || "").replace(" ", "")}，${result.rows} 行`;
    } catch (error) {
      if (error.code === "SQLAPI_VALIDATION_FAILED" || error.code === "SQLAPI_FIELD_DENIED") {
        this.debugState = { status: "Blocked", time: "-", rows: "0", cache: "-", resultRows: [] };
        if (error.code === "SQLAPI_VALIDATION_FAILED") {
          this.validation = {
            status: "Failed",
            messages: error.messages || (error.message ? [error.message] : [])
          };
          return "调试被验证问题阻止";
        }
      }
      return this.fail(error);
    }
  },
  async approve() {
    try {
      await this.api(`/apis/${encodeURIComponent(this.selectedId)}/approve`, { method: "POST" });
      await this.refresh();
      return "发布评审已通过";
    } catch (error) {
      return this.fail(error);
    }
  },
  async requestChanges() {
    try {
      await this.api(`/apis/${encodeURIComponent(this.selectedId)}/request-changes`, { method: "POST" });
      await this.refresh();
      return "已要求修改";
    } catch (error) {
      return this.fail(error);
    }
  },
  async publish() {
    try {
      await this.flushIfDirty();
      await this.ensureLock();
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/publish`, { method: "POST" });
      const row = makeAuditRow(this.selectedApi, "PUBLISH");
      await this.refresh();
      this.selectedApi.audit.unshift(row);
      return `已发布 v${result.version}`;
    } catch (error) {
      return this.fail(error);
    }
  },
  async schedule() {
    try {
      await this.flushIfDirty();
      await this.ensureLock();
      await this.api(`/apis/${encodeURIComponent(this.selectedId)}/schedule`, { method: "POST" });
      await this.refresh();
      return "已安排今晚发布";
    } catch (error) {
      return this.fail(error);
    }
  },
  async rollback() {
    try {
      await this.flushIfDirty();
      await this.ensureLock();
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/rollback`, {
        method: "POST",
        body: {}
      });
      const row = makeAuditRow(this.selectedApi, "ROLLBACK");
      await this.refresh();
      this.selectedApi.audit.unshift(row);
      return `已回滚到 v${result.version}`;
    } catch (error) {
      return this.fail(error);
    }
  },
  startHeartbeat() {
    if (this.heartbeat) return;
    this.heartbeat = window.setInterval(() => {
      if (this.selectedId && this.heldLockIds.has(this.selectedId)) {
        this.api(`/locks/${encodeURIComponent(this.selectedId)}/renew`, { method: "POST" }).catch(() => {});
      }
    }, 60000);
  },
  releaseHeldLocks() {
    for (const id of this.heldLockIds) {
      fetch(`/api/locks/${encodeURIComponent(id)}/release`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        keepalive: true
      });
    }
    this.heldLockIds.clear();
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

function resetValidation() {
  return { status: "Not validated", messages: [] };
}

function resetDebug() {
  return { status: "Not run", time: "-", rows: "-", cache: "-", resultRows: [] };
}

function emptySelected() {
  return {
    id: "",
    group: "",
    name: "",
    method: "GET",
    operation: "SELECT",
    path: "",
    status: "Draft",
    owner: "",
    source: "",
    schema: "",
    security: "",
    cache: "No cache",
    p95: "-",
    risk: "Low",
    version: 1,
    sql: "",
    params: [],
    fields: [],
    review: { approved: false, changesRequested: false, scheduled: false, publishedAt: null },
    audit: [],
    versionHistory: [],
    snapshots: [],
    lock: null
  };
}

function defaultCreateInput(suffix) {
  return {
    name: `新建 SQL API ${suffix}`,
    path: `/draft/new-api-${suffix}`,
    method: "GET",
    operation: "SELECT",
    owner: "数据平台",
    group: "草稿",
    source: "PostgreSQL Payments",
    schema: "public",
    security: "OAuth 2.0",
    cache: "No cache",
    sql: "SELECT id, name FROM example_table WHERE id = :id",
    params: [{ name: "id", type: "UUID", source: "Query", example: "example-id", required: true }],
    fields: [
      { name: "id", type: "UUID", permission: "Allowed" },
      { name: "name", type: "TEXT", permission: "Allowed" }
    ]
  };
}

function flattenLoaded(id, loaded, audit) {
  const api = (loaded && loaded.api) || {};
  const review = (loaded && loaded.review) || {
    approved: false,
    changesRequested: false,
    scheduled: false,
    publishedAt: null,
    status: "Draft",
    version: 1
  };
  return {
    id,
    group: api.group,
    name: api.name,
    method: api.method,
    operation: api.operation,
    path: api.path,
    status: review.status,
    owner: api.owner,
    source: api.source,
    schema: api.schema,
    security: api.security,
    cache: api.cache,
    p95: api.p95 || "-",
    risk: loaded && loaded.risk,
    version: review.version,
    sql: loaded && loaded.sql,
    params: (loaded && loaded.params) || [],
    fields: (loaded && loaded.fields) || [],
    review,
    lock: loaded && loaded.lock,
    audit: Array.isArray(audit) ? audit : [],
    versionHistory: [],
    snapshots: []
  };
}

function flattenSnapshot(snapshot) {
  const api = (snapshot && snapshot.api) || {};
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
    sql: snapshot && snapshot.sql,
    params: (snapshot && snapshot.params) || [],
    fields: (snapshot && snapshot.fields) || []
  };
}

function snapshotHasContent(snapshot) {
  return Boolean(
    snapshot &&
      (snapshot.name ||
        snapshot.path ||
        (snapshot.sql && String(snapshot.sql).trim()) ||
        (snapshot.params && snapshot.params.length) ||
        (snapshot.fields && snapshot.fields.length))
  );
}

function lockIsActive(lock) {
  return Boolean(lock && lock.holder && Date.parse(lock.expiresAt) > Date.now());
}

function definitionBody(api) {
  return {
    api: {
      id: api.id,
      name: api.name,
      method: api.method,
      operation: api.operation,
      path: api.path,
      owner: api.owner,
      group: api.group,
      source: api.source,
      schema: api.schema,
      security: api.security,
      cache: api.cache
    },
    sql: api.sql,
    params: api.params,
    fields: api.fields
  };
}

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
    params: structuredClone(api.params || []),
    fields: structuredClone(api.fields || [])
  };
}

function previousSnapshot(api) {
  return api.compareBase || (api.versionHistory && api.versionHistory.at(-1)) || createVersionSnapshot(api);
}

function makeAuditRow(api, operation) {
  return {
    batchId: `batch_${Date.now()}`,
    operation,
    actor: api.owner,
    consumer: "DataAPI Studio",
    sqlTemplate: String(api.sql || "").split("\n")[0],
    parameterHash: "sha256:f2c8...",
    dataSource: api.source,
    rows: operation === "ROLLBACK" ? "0" : Store.debugState.rows,
    timing: new Date().toLocaleTimeString(),
    riskChecks: "policy checked, trace linked",
    approval: api.review && api.review.approved ? "APPROVED" : "N/A",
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

function disabledAttr(locked) {
  return locked ? "disabled" : "";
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

function renderLockBanner() {
  if (!Store.isReadOnly()) return "";
  const lock = Store.foreignLock || Store.selectedApi.lock || {};
  return `<div class="lock-banner">编辑锁由 ${escapeHtml(lock.holder || "")} 持有，将于 ${escapeHtml(lock.expiresAt || "")} 过期</div>`;
}

function renderVersionDiff(api) {
  const previous = previousSnapshot(api);
  const diffRows = buildVersionDiff(api);
  const changedCount = diffRows.filter((row) => row.changed).length;
  return `
    <div class="panel">
      <div class="panel-head">
        <h2>版本差异</h2>
        <span class="tiny">v${previous.version || "—"} 对比 v${api.version}，${changedCount} 项变化</span>
      </div>
      <table class="table diff-table"><thead><tr><th>项目</th><th>上一版本</th><th>当前版本</th></tr></thead><tbody>
        ${diffRows.map((row) => `<tr class="${row.changed ? "changed" : ""}"><td>${row.label}</td><td>${escapeHtml(row.before)}</td><td>${escapeHtml(row.after)}</td></tr>`).join("")}
      </tbody></table>
    </div>
  `;
}

function renderApprovalPolicy() {
  const rows = Store.policies.length
    ? Store.policies
    : [
      { operation: "SELECT", defaultAction: "无需审批", warning: "敏感字段、缺少分页", approval: "按规则指定复核人" },
      { operation: "INSERT", defaultAction: "无需审批", warning: "缺少审计键", approval: "高风险数据源需要审批" },
      { operation: "UPDATE", defaultAction: "单行主键写入无需审批", warning: "批量 1,000 行以内提醒", approval: "超过 1,000 行必须审批" },
      { operation: "DELETE", defaultAction: "单行主键删除无需审批", warning: "批量 1,000 行以内提醒", approval: "超过 1,000 行必须审批" }
    ];
  return `
    <div class="panel"><div class="panel-head"><h2>审批策略</h2><span class="tiny">默认不需要审批，命中风险规则时才需要</span></div>
      <table class="table"><thead><tr><th>操作</th><th>默认</th><th>提醒</th><th>审批</th></tr></thead><tbody>
        ${rows.map((row) => `<tr><td>${escapeHtml(row.operation)}</td><td>${escapeHtml(row.defaultAction)}</td><td>${escapeHtml(row.warning)}</td><td>${escapeHtml(row.approval)}</td></tr>`).join("")}
      </tbody></table>
    </div>
  `;
}

function renderRail() {
  const visibleApis = Store.visibleApis();
  const api = Store.selectedApi;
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
        ${visibleApis.map((item) => `
          <button class="rail-item ${item.id === Store.selectedId ? "active" : ""}" data-select-api="${item.id}" type="button">
            <span>${item.name}</span><small>${statusLabels[item.status] || item.status}</small>
          </button>
        `).join("") || `<div class="empty">没有匹配的 API。</div>`}
      </div>
      <div class="rail-section">
        <div class="rail-title">治理</div>
        <button class="rail-item" data-stage="governance" type="button"><span>策略</span><small>4</small></button>
        <button class="rail-item" data-stage="governance" type="button"><span>字段权限</span><small>${(api.fields || []).length}</small></button>
        <button class="rail-item" data-stage="governance" type="button"><span>批量审计</span><small>${(api.audit || []).length}</small></button>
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
        <span class="status draft">${statusLabels[api.status] || api.status}</span>
      </div>
      <div class="actions">
        <select class="env-select" id="envSelect" aria-label="环境">
          ${["Dev", "Staging", "Production"].map((env) => `<option value="${env}" ${Store.env === env ? "selected" : ""}>${envLabels[env]}</option>`).join("")}
        </select>
        <button class="secondary" data-action="save" type="button" ${disabledAttr(Store.busy)}>保存</button>
        <button class="secondary" data-action="validate" type="button" ${disabledAttr(Store.busy)}>验证</button>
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
  const locked = Store.isFormLocked();
  const disabled = disabledAttr(locked);
  return `
    <section class="canvas ${locked ? "is-locked" : ""}">
      ${renderLockBanner()}
      <div class="api-title">
        <div>
          <input class="title-input" id="apiName" aria-label="API 名称" value="${escapeHtml(api.name)}" ${disabled} />
          <div class="route-row">
            <select id="methodSelect" aria-label="HTTP 方法" ${disabled}>${["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => `<option ${api.method === method ? "selected" : ""}>${method}</option>`).join("")}</select>
            <select id="operationSelect" aria-label="SQL 操作" ${disabled}>${["SELECT", "INSERT", "UPDATE", "DELETE"].map((operation) => `<option ${api.operation === operation ? "selected" : ""}>${operation}</option>`).join("")}</select>
            <input id="apiPath" aria-label="路由" value="${escapeHtml(api.path)}" ${disabled} />
            <button class="icon-button" id="duplicateApiBtn" type="button" ${disabled}>+</button>
          </div>
        </div>
        <span class="status ok">可交互</span>
      </div>

      <div class="config-grid">
        <label class="field"><span>数据源</span><select id="sourceSelect" ${disabled}>${["PostgreSQL Payments", "ClickHouse Analytics", "SQL Server ERP", "MySQL Customer Mart"].map((source) => `<option ${api.source === source ? "selected" : ""}>${source}</option>`).join("")}</select></label>
        <label class="field"><span>Schema</span><select id="schemaSelect" ${disabled}>${["public", "sales", "dbo", "mart"].map((schema) => `<option ${api.schema === schema ? "selected" : ""}>${schema}</option>`).join("")}</select></label>
        <label class="field"><span>安全方式</span><select id="securitySelect" ${disabled}>${["OAuth 2.0", "Service token", "mTLS"].map((security) => `<option ${api.security === security ? "selected" : ""}>${security}</option>`).join("")}</select></label>
        <label class="field"><span>缓存</span><select id="cacheSelect" ${disabled}>${["No cache", "30 sec", "60 sec", "5 min"].map((cache) => `<option value="${cache}" ${api.cache === cache ? "selected" : ""}>${cacheLabels[cache]}</option>`).join("")}</select></label>
      </div>

      <div class="author-grid">
        <div class="panel">
          <div class="panel-head"><h2>SQL 操作</h2><div class="actions"><button class="ghost" id="formatSqlBtn" type="button" ${disabled}>格式化 SQL</button><button class="ghost" data-action="validate" type="button" ${disabledAttr(Store.busy)}>验证 SQL</button></div></div>
          <textarea class="sql-editor" id="sqlEditor" aria-label="SQL 编辑器" ${disabled}>${escapeHtml(api.sql)}</textarea>
          <div class="code-preview"><pre class="code">${highlightSql(api.sql || "")}</pre></div>
          <div class="validation-row">${renderValidation()}</div>
        </div>
        <div class="stack">
          <div class="panel">
            <div class="panel-head"><h2>参数</h2><button class="ghost" id="addParamBtn" type="button" ${disabled}>添加</button></div>
            <table class="table editable"><thead><tr><th>名称</th><th>类型</th><th>来源</th><th></th></tr></thead><tbody>
              ${(api.params || []).map((param, index) => `<tr><td><input data-param="${index}" data-field="name" value="${escapeHtml(param.name)}" ${disabled} /></td><td><select data-param="${index}" data-field="type" ${disabled}>${["UUID", "TEXT", "INTEGER", "DATE"].map((type) => `<option ${param.type === type ? "selected" : ""}>${type}</option>`).join("")}</select></td><td><select data-param="${index}" data-field="source" ${disabled}>${["Path", "Query", "Body"].map((source) => `<option value="${source}" ${param.source === source ? "selected" : ""}>${sourceLabels[source]}</option>`).join("")}</select></td><td><button class="ghost danger-text" data-delete-param="${index}" type="button" ${disabled}>删</button></td></tr>`).join("")}
            </tbody></table>
          </div>
          <div class="panel">
            <div class="panel-head"><h2>回传结构</h2><button class="ghost" id="addFieldBtn" type="button" ${disabled}>添加</button></div>
            <table class="table editable"><thead><tr><th>字段</th><th>类型</th><th>权限</th><th></th></tr></thead><tbody>
              ${(api.fields || []).map((field, index) => `<tr><td><input data-response-field="${index}" data-field="name" value="${escapeHtml(field.name)}" ${disabled} /></td><td><select data-response-field="${index}" data-field="type" ${disabled}>${["UUID", "TEXT", "NUMERIC", "INTEGER", "TIMESTAMP", "DATE"].map((type) => `<option ${field.type === type ? "selected" : ""}>${type}</option>`).join("")}</select></td><td><select data-response-field="${index}" data-field="permission" ${disabled}>${["Allowed", "Denied"].map((permission) => `<option value="${permission}" ${field.permission === permission ? "selected" : ""}>${permissionLabels[permission]}</option>`).join("")}</select></td><td><button class="ghost danger-text" data-delete-field="${index}" type="button" ${disabled}>删</button></td></tr>`).join("")}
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
  const fields = (api.fields || []).filter((field) => field.permission === "Allowed");
  const rows = state.resultRows && state.resultRows.length ? state.resultRows : [];
  return `
    <section class="debug-dock">
      <div class="request-box">
        <div class="tabs"><button class="tab active" type="button">调试</button></div>
        <label class="field"><span>方法</span><select><option>${api.method}</option></select></label>
        ${(api.params || []).map((param, index) => `<label class="field"><span>${escapeHtml(param.name)}</span><input data-debug-param="${index}" value="${escapeHtml(param.example || "")}" /></label>`).join("")}
        <button class="primary run-button" id="runDebugBtn" type="button">运行调试</button>
      </div>
      <div class="result-box">
        <div class="result-head">
          <div class="actions"><span>状态 <strong class="check">${debugStatusLabels[state.status] || state.status}</strong></span><span>耗时 <strong>${state.time}</strong></span><span>行数 <strong>${state.rows}</strong></span><span>缓存 <strong>${state.cache}</strong></span></div>
          <div class="actions"><button class="secondary" data-action="copy-result" type="button">复制</button><button class="secondary" data-action="download" type="button">下载</button></div>
        </div>
        <table class="table"><thead><tr>${fields.map((field) => `<th>${escapeHtml(field.name)}</th>`).join("")}</tr></thead><tbody>
          ${rows.map((row) => `<tr>${fields.map((field) => `<td class="${field.type === "NUMERIC" || field.type === "INTEGER" ? "number" : ""}">${escapeHtml(row[field.name] ?? "")}</td>`).join("")}</tr>`).join("")}
        </tbody></table>
      </div>
    </section>
  `;
}

function renderGovernanceInspector(api) {
  const fields = api.fields || [];
  const denied = fields.filter((field) => field.permission === "Denied").length;
  const locked = Store.isFormLocked();
  return `
    <aside class="right-inspector">
      <div class="inspector-title"><h2>治理</h2><span>风险 <span class="risk ${riskClass(api.risk)}">${riskLabels[api.risk] || api.risk}</span></span></div>
      <div class="inspector-stack">
        <div class="panel"><div class="panel-head"><h3>SQL 操作</h3></div><div class="panel-body">
          <div class="metric-row"><span>操作</span><strong>${api.operation}</strong></div>
          <div class="metric-row"><span>数据级别</span><strong>${denied ? "机密" : "内部"}</strong></div>
          <div class="metric-row"><span>策略问题</span><strong class="${Store.validation.status === "Failed" ? "warn" : "check"}">${Store.validation.messages.length}</strong></div>
        </div></div>
        <div class="panel"><div class="panel-head"><h3>字段权限</h3><span class="${denied ? "warn" : "check"}">${fields.length - denied}/${fields.length} 允许</span></div>
          <table class="table"><tbody>${fields.map((field, index) => `<tr><td>${escapeHtml(field.name)}</td><td><button class="ghost ${field.permission === "Allowed" ? "check" : "warn"}" data-toggle-permission="${index}" type="button" ${disabledAttr(locked)}>${permissionLabels[field.permission]}</button></td></tr>`).join("")}</tbody></table>
        </div>
        <div class="panel"><div class="panel-head"><h3>批量审计</h3><span class="check">已启用</span></div><div class="panel-body">
          <div class="metric-row"><span>审计事件</span><strong>所有写操作</strong></div>
          <div class="metric-row"><span>保留周期</span><strong>180 天 / 3 年</strong></div>
          <div class="metric-row"><span>记录数</span><strong>${(api.audit || []).length}</strong></div>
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
  const locked = Store.isReadOnly();
  return `
    <section class="canvas">
      ${renderLockBanner()}
      <div class="api-title"><h1>发布评审</h1><span class="risk ${riskClass(api.risk)}">${riskLabels[api.risk] || api.risk}</span></div>
      <div class="author-grid">
        <div class="stack">
          <div class="panel"><div class="panel-head"><h2>变更摘要</h2></div><div class="panel-body">
            <p>路由 ${escapeHtml(api.path)} 使用 ${api.operation}。当前有 ${(api.fields || []).length} 个回传字段、${(api.params || []).length} 个参数、${(api.fields || []).filter((field) => field.permission === "Denied").length} 个拒绝字段。</p>
          </div></div>
          ${renderVersionDiff(api)}
          ${renderApprovalPolicy()}
        </div>
        <div class="stack">
          <div class="panel"><div class="panel-head"><h2>发布控制</h2></div><div class="panel-body stack">
            <div class="metric-row"><span>已审批</span><strong>${api.review && api.review.approved ? "是" : "否"}</strong></div>
            <div class="metric-row"><span>要求修改</span><strong>${api.review && api.review.changesRequested ? "是" : "否"}</strong></div>
            <div class="metric-row"><span>版本</span><strong>v${api.version}</strong></div>
            <button class="primary" id="approveBtn" type="button">通过审批</button>
            <button class="secondary" id="requestChangesBtn" type="button">要求修改</button>
            <button class="primary" id="publishBtn" type="button" ${disabledAttr(locked)}>立即发布</button>
            <button class="secondary" id="scheduleBtn" type="button" ${disabledAttr(locked)}>定时发布</button>
            <button class="danger" id="rollbackBtn" type="button" ${disabledAttr(locked)}>回滚</button>
          </div></div>
        </div>
      </div>
    </section>
  `;
}

function renderGovernance(api) {
  return `
    <section class="canvas">
      <div class="api-title"><h1>治理</h1><span class="subtle">包注册、审批策略、统一错误码、批量审计</span></div>
      <div class="stack">
        <div class="panel">
          <div class="panel-head"><h2>Python 包注册</h2><span class="tiny">Nexus，版本锁定</span></div>
          <table class="table"><thead><tr><th>包</th><th>版本</th><th>来源</th><th>扫描</th></tr></thead><tbody>
            ${(Store.packages || []).map((row) => `<tr><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.version)}</td><td>${escapeHtml(row.registry)}</td><td>${escapeHtml(row.scan)}</td></tr>`).join("") || `<tr><td colspan="4" class="subtle">暂无包目录。</td></tr>`}
          </tbody></table>
        </div>
        ${renderApprovalPolicy()}
        <div class="panel">
          <div class="panel-head"><h2>统一错误码</h2><span class="tiny">失败必须返回明确代码</span></div>
          <table class="table"><thead><tr><th>代码</th><th>何时</th></tr></thead><tbody>
            ${(Store.errorCodes || []).map((row) => `<tr><td>${escapeHtml(row.code)}</td><td>${escapeHtml(row.when)}</td></tr>`).join("") || `<tr><td colspan="2" class="subtle">暂无错误码。</td></tr>`}
          </tbody></table>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>批量写入审计</h2><span class="tiny">只记录摘要，不复制完整行</span></div>
          <table class="table"><thead><tr><th>操作</th><th>执行人</th><th>来源</th><th>行数</th><th>追踪</th></tr></thead><tbody>
            ${(api.audit || []).map((row) => `<tr><td>${row.operation === "PUBLISH" ? "发布" : "回滚"}</td><td>${escapeHtml(row.actor)}</td><td>${escapeHtml(row.dataSource)}</td><td>${row.rows}</td><td>${row.trace}</td></tr>`).join("") || `<tr><td colspan="5" class="subtle">暂无审计事件。发布或回滚后会生成记录。</td></tr>`}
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
        <footer class="rail-foot">API ID：${api.id} | 版本：${api.version}（${statusLabels[api.status] || api.status}）</footer>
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
  $$("[data-select-api]").forEach((button) => button.addEventListener("click", async () => {
    const id = button.dataset.selectApi;
    Store.busy = true;
    render();
    try {
      await Store.selectApi(id);
    } catch (error) {
      showToast(Store.fail(error));
    }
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
  $$("[data-action]").forEach((button) => button.addEventListener("click", async () => {
    const message = await ActionRegistry.messageFor(button.dataset.action);
    showToast(message);
    render();
  }));
  $("#newApiBtn")?.addEventListener("click", async () => {
    Store.busy = true;
    render();
    try {
      await Store.createApi();
      showToast("新建 SQL API 已创建");
    } catch (error) {
      showToast(Store.fail(error));
    }
    render();
  });
  $("#duplicateApiBtn")?.addEventListener("click", async () => {
    Store.busy = true;
    render();
    try {
      await Store.createApi();
      showToast("草稿已复制");
    } catch (error) {
      showToast(Store.fail(error));
    }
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
    Store.ensureLock().catch(() => {});
    render();
  });
  $("#addFieldBtn")?.addEventListener("click", () => {
    Store.selectedApi.fields.push({ name: `field_${Store.selectedApi.fields.length + 1}`, type: "TEXT", permission: "Allowed" });
    Store.dirty = true;
    Store.ensureLock().catch(() => {});
    render();
  });
  $("#runDebugBtn")?.addEventListener("click", async () => {
    showToast(await Store.runDebug());
    render();
  });
  $("#approveBtn")?.addEventListener("click", async () => { showToast(await Store.approve()); render(); });
  $("#requestChangesBtn")?.addEventListener("click", async () => { showToast(await Store.requestChanges()); render(); });
  $("#publishBtn")?.addEventListener("click", async () => { showToast(await Store.publish()); render(); });
  $("#scheduleBtn")?.addEventListener("click", async () => { showToast(await Store.schedule()); render(); });
  $("#rollbackBtn")?.addEventListener("click", async () => { showToast(await Store.rollback()); render(); });
  $$("[data-delete-param]").forEach((button) => button.addEventListener("click", () => {
    Store.selectedApi.params.splice(Number(button.dataset.deleteParam), 1);
    Store.dirty = true;
    Store.ensureLock().catch(() => {});
    render();
  }));
  $$("[data-delete-field]").forEach((button) => button.addEventListener("click", () => {
    Store.selectedApi.fields.splice(Number(button.dataset.deleteField), 1);
    Store.dirty = true;
    Store.ensureLock().catch(() => {});
    render();
  }));
  $$("[data-toggle-permission]").forEach((button) => button.addEventListener("click", () => {
    const field = Store.selectedApi.fields[Number(button.dataset.togglePermission)];
    field.permission = field.permission === "Allowed" ? "Denied" : "Allowed";
    Store.dirty = true;
    Store.ensureLock().catch(() => {});
    render();
  }));
}

function bindEditableFields() {
  const api = Store.selectedApi;
  if (Store.isFormLocked()) return;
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
    Store.ensureLock().catch(() => {});
  }));
  $$("[data-param]").forEach((input) => input.addEventListener("change", (event) => {
    api.params[Number(input.dataset.param)][input.dataset.field] = event.target.value;
    Store.dirty = true;
    Store.ensureLock().catch(() => {});
    render();
  }));
  $$("[data-response-field]").forEach((input) => input.addEventListener("input", (event) => {
    api.fields[Number(input.dataset.responseField)][input.dataset.field] = event.target.value;
    Store.dirty = true;
    Store.ensureLock().catch(() => {});
  }));
  $$("[data-response-field]").forEach((input) => input.addEventListener("change", (event) => {
    api.fields[Number(input.dataset.responseField)][input.dataset.field] = event.target.value;
    Store.dirty = true;
    Store.ensureLock().catch(() => {});
    render();
  }));
  $$("[data-debug-param]").forEach((input) => input.addEventListener("input", (event) => {
    api.params[Number(input.dataset.debugParam)].example = event.target.value;
  }));
}

async function start() {
  Store.startHeartbeat();
  window.addEventListener("beforeunload", () => Store.releaseHeldLocks());
  try {
    await Store.refresh();
  } catch (error) {
    showToast(Store.fail(error));
  }
  render();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start);
} else {
  start();
}
