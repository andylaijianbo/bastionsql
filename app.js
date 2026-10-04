/* DataAPI Studio workbench
   IA: 工作台 / API / 治理 (docs/superpowers/specs/2026-08-19-workbench-ia-design.md)
   All rules live in the Studio Kernel; this file only renders and calls /api. */

const Store = {
  apis: [],
  selected: null,
  selectedId: null,
  section: "workbench", // workbench | apis | api | governance | settings
  tab: "overview", // overview | author | debug | review
  settingsTab: "status", // status | accounts | tokens | datasources | consumers | invocations | audit
  authToken: (typeof localStorage !== "undefined" && localStorage.getItem("dataapi_author_token")) || "",
  settingsData: null,
  settingsLoading: false,
  filter: "all",
  query: "",
  dirty: false,
  busy: false,
  validation: { status: "Not validated", messages: [] },
  debugState: { status: "Not run", time: "-", rows: "-", cache: "-", resultRows: [] },
  session: { actor: "", mode: "local", verified: false },
  needsLogin: false,
  settingsForbidden: false,
  settingsError: null,
  recentAudit: [],
  heldLockIds: new Set(),
  foreignLock: null,
  lockError: null,
  heartbeat: null,
  packages: [],
  policies: [],
  errorCodes: [],
  govError: false,
  get selectedApi() {
    return this.selected || emptySelected();
  },
  get actor() {
    return this.session.actor || "";
  },
  visibleApis() {
    const query = this.query.trim().toLowerCase();
    return this.apis.filter((api) => {
      const matchesFilter = this.filter === "all" || String(api.status || "").toLowerCase() === this.filter;
      const matchesQuery = !query || `${api.name} ${api.path} ${api.group} ${api.owner}`.toLowerCase().includes(query);
      return matchesFilter && matchesQuery;
    });
  },
  pendingReview() {
    return this.apis.filter((api) => api.status === "Review");
  },
  myLocks() {
    return this.apis.filter((api) => lockIsActive(api.lock) && api.lock.holder === this.actor);
  },
  isReadOnly() {
    return Boolean(this.foreignLock && this.foreignLock.holder && !this.heldLockIds.has(this.selectedId));
  },
  isFormLocked() {
    return this.busy || this.isReadOnly();
  },
  async manageApi(pathname, { method = "GET", body } = {}) {
    const token = this.authToken || (typeof localStorage !== "undefined" && localStorage.getItem("dataapi_author_token")) || "";
    const options = { method, headers: {} };
    if (token) {
      options.headers["Authorization"] = `Bearer ${token}`;
    }
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const response = await fetch(`/manage${pathname}`, options);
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
      throw error;
    }
    return data;
  },
  async detectMode() {
    let mode = typeof window !== "undefined" ? window.__DATAAPI_MODE__ : null;
    const token = this.authToken || (typeof localStorage !== "undefined" && localStorage.getItem("dataapi_author_token")) || "";

    if (mode === "server") {
      this.session.mode = "server";
      if (!token) {
        this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
        this.needsLogin = true;
        return "server";
      }
      try {
        const res = await fetch("/manage/whoami", {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (res.status === 200) {
          const whoami = await res.json();
          this.session = {
            actor: whoami.id,
            roles: whoami.roles || [],
            team: whoami.team || "default",
            mode: "server",
            verified: true
          };
          this.needsLogin = false;
          return "server";
        }
        if (res.status === 401 || res.status === 403) {
          this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
          this.needsLogin = true;
          return "server";
        }
      } catch {
        // network failure
      }
      this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
      this.needsLogin = true;
      return "server";
    }

    if (mode === "local") {
      try {
        const res = await fetch("/api/session");
        if (res.status === 200) {
          const session = await res.json();
          this.session = {
            ...session,
            mode: "local",
            verified: false
          };
          this.needsLogin = false;
          return "local";
        }
      } catch {
        // fallback
      }
      this.session = { actor: "local-user", mode: "local", verified: false };
      this.needsLogin = false;
      return "local";
    }

    try {
      const res = await fetch("/api/session");
      if (res.status === 200) {
        const session = await res.json();
        this.session = { ...session, mode: "local", verified: false };
        this.needsLogin = false;
        return "local";
      }
    } catch {}

    this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
    this.needsLogin = !token;
    if (token) {
      try {
        const res = await fetch("/manage/whoami", { headers: { Authorization: `Bearer ${token}` } });
        if (res.status === 200) {
          const whoami = await res.json();
          this.session = { actor: whoami.id, roles: whoami.roles || [], team: whoami.team || "default", mode: "server", verified: true };
          this.needsLogin = false;
          return "server";
        }
      } catch {}
    }
    return "server";
  },
  async loadSettingsData() {
    if (this.session.mode === "local") {
      this.settingsData = null;
      return;
    }
    this.settingsLoading = true;
    this.settingsForbidden = false;
    this.settingsError = null;

    const roles = this.session.roles || [];
    const hasAdmin = roles.includes("platform-admin") || roles.includes("api-admin");
    if (!hasAdmin) {
      this.settingsForbidden = true;
      this.settingsLoading = false;
      return;
    }

    try {
      const fetchWithCatch = async (path, defaultVal) => {
        try {
          return await this.manageApi(path);
        } catch (err) {
          if (err.status === 403) return { forbidden: true, error: err.message };
          return defaultVal;
        }
      };

      const [accounts, tokens, datasources, consumers, bindings, invocations, audit, settings] = await Promise.all([
        fetchWithCatch("/accounts", []),
        fetchWithCatch("/tokens", []),
        fetchWithCatch("/datasources", []),
        fetchWithCatch("/consumers", []),
        fetchWithCatch("/bindings", []),
        fetchWithCatch("/invocations", []),
        fetchWithCatch("/audit", []),
        fetchWithCatch("/settings", { limits: {}, storeType: "sqlite" })
      ]);
      this.settingsData = {
        accounts: accounts || [],
        tokens: tokens || [],
        datasources: datasources || [],
        consumers: consumers || [],
        bindings: bindings || [],
        invocations: invocations || [],
        audit: audit || [],
        settings: settings || {}
      };
    } catch (err) {
      if (err.status === 403) {
        this.settingsForbidden = true;
      } else {
        this.settingsError = err.message;
      }
    } finally {
      this.settingsLoading = false;
    }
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
    if (error && error.code === "SQLAPI_PUBLISH_NEEDS_APPROVAL") {
      return "高风险 API 需要审批后才能发布";
    }
    if (error && error.code === "SQLAPI_APPROVAL_STALE") {
      return "审批已失效：修改内容与已审批内容不一致，请重新审批";
    }
    if (error && error.status === 409) {
      this.lockError = error;
      if (error.details && error.details.holder) this.foreignLock = error.details;
      return `${error.code}: ${error.message}`;
    }
    if (error && error.code) return `${error.code}: ${error.message}`;
    return (error && error.message) || "操作失败";
  },
  async refresh() {
    if (this.needsLogin) return;
    if (this.session.mode === "server") {
      try {
        const [apis, audit] = await Promise.all([
          this.manageApi("/apis"),
          this.manageApi("/audit?limit=20").catch(() => [])
        ]);
        this.apis = (apis || []).map((a) => ({
          ...a,
          name: a.name || a.id,
          status: a.status || (a.activeRelease ? "Published" : "Draft"),
          risk: a.risk || "Low",
          operation: a.operation || "SELECT",
          method: a.method || "GET"
        }));
        this.recentAudit = (audit || []).map((ev) => ({
          apiId: ev.targetId,
          name: ev.targetId,
          action: ev.action,
          actor: ev.actorId,
          at: ev.at
        }));
        this.packages = [];
        this.policies = [];
        this.errorCodes = [];
        this.govError = false;
      } catch (err) {
        if (err.status === 401) {
          this.needsLogin = true;
          throw new Error("认证失效，请重新登录");
        }
        throw err;
      }
      if (this.selectedId && !this.apis.some((api) => api.id === this.selectedId)) {
        this.selectedId = null;
        this.selected = null;
        if (this.section === "api") this.section = "apis";
      }
      if (this.selectedId) await this.loadSelected();
      return;
    }

    const [apis, audit, session] = await Promise.all([
      this.api("/apis"),
      this.api("/audit?limit=20").catch(() => []),
      this.api("/session").catch(() => this.session)
    ]);
    this.apis = apis || [];
    this.recentAudit = audit || [];
    this.session = session || this.session;
    try {
      const [packages, policies, errorCodes] = await Promise.all([
        this.api("/gov/packages"),
        this.api("/gov/policies"),
        this.api("/gov/errors")
      ]);
      this.packages = packages || [];
      this.policies = policies || [];
      this.errorCodes = errorCodes || [];
      this.govError = false;
    } catch {
      this.govError = true;
    }
    if (this.selectedId && !this.apis.some((api) => api.id === this.selectedId)) {
      this.selectedId = null;
      this.selected = null;
      if (this.section === "api") this.section = "apis";
    }
    if (this.selectedId) await this.loadSelected();
  },
  async loadSelected() {
    if (!this.selectedId) {
      this.selected = null;
      return;
    }
    if (this.session.mode === "server") {
      const loaded = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}`);
      const def = (loaded.activeRelease && loaded.activeRelease.definition) ||
        (loaded.candidates && loaded.candidates.length && loaded.candidates[loaded.candidates.length - 1].definition) ||
        { api: { id: this.selectedId, name: this.selectedId }, sql: "SELECT 1;", params: [], fields: [] };
      this.selected = {
        id: this.selectedId,
        name: loaded.api?.name || this.selectedId,
        path: def.api?.path || `/${this.selectedId}`,
        method: def.api?.method || "GET",
        operation: def.api?.operation || "SELECT",
        source: def.api?.dataSource || "default",
        sql: def.sql || "",
        params: def.params || [],
        fields: def.fields || [],
        status: loaded.api?.status || (loaded.activeRelease ? "Published" : "Draft"),
        risk: def.risk || "Low",
        owner: loaded.api?.owner || loaded.api?.ownerTeam,
        activeRelease: loaded.activeRelease,
        candidates: loaded.candidates || []
      };
      this.foreignLock = null;
      return;
    }
    const loaded = await this.api(`/apis/${encodeURIComponent(this.selectedId)}`);
    this.selected = flattenLoaded(this.selectedId, loaded);
    try {
      const diff = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/diff`);
      const previous = flattenSnapshot(diff && diff.previous);
      if (snapshotHasContent(previous)) {
        this.selected.versionHistory = [previous];
        this.selected.snapshots = this.selected.versionHistory;
        this.selected.compareBase = previous;
      }
    } catch {
      // Diff is optional for display.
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
    if (lock.holder !== this.actor) {
      this.foreignLock = lock;
      return;
    }
    // Re-adopt a lock this actor already holds from an earlier session.
    try {
      await this.api(`/locks/${encodeURIComponent(this.selectedId)}/acquire`, { method: "POST" });
      this.heldLockIds.add(this.selectedId);
      this.foreignLock = null;
    } catch (error) {
      this.foreignLock = (error && error.details) || lock;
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
  async goSection(section) {
    this.section = section;
    if (section === "settings") {
      await this.loadSettingsData();
    }
    render();
  },
  async openApi(id, tab = "overview") {
    if (id === this.selectedId && this.selected) {
      this.section = "api";
      await this.setTab(tab);
      return;
    }
    this.busy = true;
    try {
      await this.flushIfDirty();
      this.selectedId = id;
      this.section = "api";
      this.tab = tab;
      this.validation = resetValidation();
      this.debugState = resetDebug();
      this.foreignLock = null;
      await this.loadSelected();
    } finally {
      this.busy = false;
    }
  },
  async selectApi(id) {
    return this.openApi(id, "overview");
  },
  async setTab(tab) {
    // Entering Publish Review shows the unsaved diff, so it does not flush.
    if (tab !== "review" && tab !== this.tab) await this.flushIfDirty();
    this.tab = tab;
  },
  updateApi(patch) {
    Object.assign(this.selectedApi, patch);
    this.markDirty();
  },
  markDirty() {
    this.dirty = true;
    this.ensureLock().catch((error) => {
      this.lockError = error;
      if (error && error.code === "SQLAPI_LOCK_HELD") {
        this.foreignLock = error.details || this.foreignLock;
        render();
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
      this.section = "api";
      this.tab = "author";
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
    this.tab = "debug";
    if (this.session.mode === "server") {
      try {
        const params = Object.fromEntries((this.selectedApi.params || []).map((param) => [param.name, param.example]));
        const result = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}/debug`, {
          method: "POST",
          body: { params }
        });
        this.debugState = {
          status: result.status || "200 OK",
          time: `${result.durationMs ?? 0}ms`,
          rows: String(result.rows ?? (result.resultRows || []).length),
          cache: "MISS",
          resultRows: result.resultRows || []
        };
        return `调试完成：${result.durationMs ?? 0}ms，${result.rows} 行`;
      } catch (error) {
        this.debugState = { status: "Blocked", time: "-", rows: "0", cache: "-", resultRows: [] };
        return this.fail(error);
      }
    }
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
      await this.refresh();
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
      await this.refresh();
      return `已回滚到 v${result.version}`;
    } catch (error) {
      return this.fail(error);
    }
  },
  async releaseLock() {
    try {
      await this.flushIfDirty();
      await this.api(`/locks/${encodeURIComponent(this.selectedId)}/release`, { method: "POST" });
      this.heldLockIds.delete(this.selectedId);
      await this.refresh();
      return "编辑锁已释放";
    } catch (error) {
      return this.fail(error);
    }
  },
  async breakLock() {
    try {
      await this.api(`/locks/${encodeURIComponent(this.selectedId)}/break`, { method: "POST" });
      this.foreignLock = null;
      await this.refresh();
      return "编辑锁已强制解除（已审计）";
    } catch (error) {
      return this.fail(error);
    }
  },
  startHeartbeat() {
    if (this.heartbeat) return;
    this.heartbeat = window.setInterval(() => {
      if (this.session.mode !== "local") return;
      for (const id of this.heldLockIds) {
        this.api(`/locks/${encodeURIComponent(id)}/renew`, { method: "POST" }).catch(() => {});
      }
    }, 60000);
  },
  releaseHeldLocks() {
    if (this.session.mode !== "local") return;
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

/* ---------- Labels ---------- */

const statusLabels = { Draft: "草稿", Review: "评审中", Published: "已发布" };
const statusTone = { Draft: "gray", Review: "amber", Published: "green" };
const riskLabels = { Low: "低风险", Medium: "中风险", High: "高风险" };
const riskTone = { Low: "green", Medium: "amber", High: "red" };
const validationLabels = { "Not validated": "未验证", Passed: "验证通过", Failed: "验证未通过" };
const permissionLabels = { Allowed: "允许", Denied: "拒绝" };
const sourceLabels = { Path: "路径", Query: "查询", Body: "请求体" };
const filterLabels = { all: "全部", draft: "草稿", review: "评审", published: "已发布" };
const cacheLabels = { "No cache": "不缓存", "30 sec": "30 秒", "60 sec": "60 秒", "5 min": "5 分钟" };
const debugStatusLabels = { "Not run": "未运行", Blocked: "已阻止", "200 OK": "200 OK" };
const auditLabels = { PUBLISH: "发布", ROLLBACK: "回滚", BREAK: "强制解锁" };
const lockSourceLabels = { web: "Web", cli: "CLI", agent: "Agent" };

const DATA_SOURCES = ["PostgreSQL Payments", "ClickHouse Analytics", "SQL Server ERP", "MySQL Customer Mart"];
const SCHEMAS = ["public", "sales", "dbo", "mart"];
const SECURITY = ["OAuth 2.0", "Service token", "mTLS"];
const CACHES = ["No cache", "30 sec", "60 sec", "5 min"];
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const OPERATIONS = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const PARAM_TYPES = ["UUID", "TEXT", "INTEGER", "NUMERIC", "DATE", "TIMESTAMP"];
const FIELD_TYPES = ["UUID", "TEXT", "NUMERIC", "INTEGER", "TIMESTAMP", "DATE"];

/* ---------- Pure helpers ---------- */

function resetValidation() {
  return { status: "Not validated", messages: [] };
}

function resetDebug() {
  return { status: "Not run", time: "-", rows: "-", cache: "-", resultRows: [] };
}

function emptySelected() {
  return {
    id: "", group: "", name: "", method: "GET", operation: "SELECT", path: "", status: "Draft",
    owner: "", source: "", schema: "", security: "", cache: "No cache", risk: "Low", version: 1,
    sql: "", params: [], fields: [],
    review: { approved: false, changesRequested: false, scheduled: false, publishedAt: null },
    audit: [], versionHistory: [], snapshots: [], lock: null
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

function flattenLoaded(id, loaded) {
  const api = (loaded && loaded.api) || {};
  const review = (loaded && loaded.review) || {
    approved: false, changesRequested: false, scheduled: false, publishedAt: null, status: "Draft", version: 1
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
    risk: loaded && loaded.risk,
    version: review.version,
    sql: (loaded && loaded.sql) || "",
    params: (loaded && loaded.params) || [],
    fields: (loaded && loaded.fields) || [],
    review,
    lock: loaded && loaded.lock,
    audit: Array.isArray(loaded && loaded.audit) ? loaded.audit : [],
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
    risk: riskOf(api),
    sql: api.sql,
    params: structuredClone(api.params || []),
    fields: structuredClone(api.fields || [])
  };
}

function previousSnapshot(api) {
  return api.compareBase || (api.versionHistory && api.versionHistory.at(-1)) || createVersionSnapshot(api);
}

// Mirrors the Kernel's computeRisk so unsaved edits show live risk; the Kernel stays authoritative.
function riskOf(api) {
  if (api.operation === "DELETE" || api.operation === "UPDATE") return "High";
  if ((api.fields || []).some((field) => field.permission === "Denied")) return "Medium";
  return "Low";
}

function riskReasons(api) {
  const reasons = [];
  if (api.operation === "DELETE" || api.operation === "UPDATE") {
    reasons.push({ tone: "red", text: `${api.operation} 是写操作，发布前必须审批` });
  }
  const denied = (api.fields || []).filter((field) => field.permission === "Denied").length;
  if (denied) reasons.push({ tone: "amber", text: `包含 ${denied} 个拒绝字段，请求时会返回 SQLAPI_FIELD_DENIED` });
  if (!reasons.length) reasons.push({ tone: "green", text: "只读查询，按默认策略无需审批" });
  return reasons;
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

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[char]);
}

const SQL_KEYWORDS = "SELECT|FROM|WHERE|AND|OR|NOT|IN|IS|NULL|AS|ON|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|UPDATE|SET|DELETE|INSERT|INTO|VALUES|WITH|UNION|ALL|DISTINCT|CASE|WHEN|THEN|ELSE|END|ASC|DESC|BETWEEN|LIKE|EXISTS|RETURNING|COALESCE|SUM|COUNT|MAX|MIN|AVG";
const SQL_TOKEN = new RegExp(`(--[^\\n]*)|('(?:[^']|'')*')|((?<!:):[A-Za-z_][A-Za-z0-9_]*)|\\b(${SQL_KEYWORDS})\\b`, "gi");

function highlightSql(sql) {
  const text = String(sql || "");
  let out = "";
  let last = 0;
  for (const match of text.matchAll(SQL_TOKEN)) {
    out += escapeHtml(text.slice(last, match.index));
    const [token, comment, str, param] = match;
    const cls = comment ? "cmt" : str ? "str" : param ? "param" : "kw";
    out += `<span class="${cls}">${escapeHtml(token)}</span>`;
    last = match.index + token.length;
  }
  out += escapeHtml(text.slice(last));
  return `${out}\n`;
}

function gutterFor(sql) {
  const lines = String(sql || "").split("\n").length;
  return Array.from({ length: lines }, (_, index) => index + 1).join("\n");
}

function formatSql(sql) {
  return String(sql || "")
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

function pad(n) {
  return String(n).padStart(2, "0");
}

function fmtAt(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtExpiry(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!(ms > 0)) return "已过期";
  const minutes = Math.max(1, Math.round(ms / 60000));
  return minutes < 60 ? `${minutes} 分钟后过期` : `${Math.round(minutes / 60)} 小时后过期`;
}

function disabledAttr(locked) {
  return locked ? "disabled" : "";
}

function options(values, current, labels = {}) {
  return values.map((value) => `<option value="${escapeHtml(value)}" ${value === current ? "selected" : ""}>${escapeHtml(labels[value] || value)}</option>`).join("");
}

function methodBadge(method) {
  const m = String(method || "GET").toUpperCase();
  return `<span class="method ${m.toLowerCase()}">${escapeHtml(m)}</span>`;
}

function statusChip(status) {
  return `<span class="chip ${statusTone[status] || "gray"}"><span class="dot"></span>${escapeHtml(statusLabels[status] || status || "—")}</span>`;
}

function riskChip(risk) {
  return `<span class="chip ${riskTone[risk] || "gray"}">${escapeHtml(riskLabels[risk] || risk || "—")}</span>`;
}

const ICONS = {
  home: '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  play: '<path d="m6 3 14 9-14 9z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  review: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="6" r="3"/><path d="M6 9v6M18 9a9 9 0 0 1-9 9"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  rotate: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
  wand: '<path d="m15 4 5 5M4 20 15 9M14 3l1 1M20 9l1 1"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>'
};

function icon(name, cls = "") {
  return `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}

/* ---------- Actions ---------- */

async function copyResult() {
  try {
    await navigator.clipboard.writeText(JSON.stringify(Store.debugState.resultRows || [], null, 2));
    return "结果已复制";
  } catch {
    return "复制失败：浏览器拒绝访问剪贴板";
  }
}

function downloadResult() {
  const blob = new Blob([JSON.stringify(Store.debugState.resultRows || [], null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${Store.selectedId || "result"}-debug.json`;
  link.click();
  URL.revokeObjectURL(link.href);
  return "结果下载已准备";
}

const ActionRegistry = {
  messageFor(action) {
    const handlers = {
      save: () => Store.save(),
      validate: () => Store.validate(),
      format: () => "SQL 已格式化",
      "copy-result": () => copyResult(),
      download: () => downloadResult(),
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
  showToast.timer = window.setTimeout(() => toast.classList.remove("show"), 2600);
}

/* ---------- Top bar ---------- */

function renderTopbar() {
  const pending = Store.pendingReview().length;
  const nav = [
    ["workbench", "工作台", "home", pending ? `<span class="nav-count">${pending}</span>` : ""],
    ["apis", "API", "list", ""],
    ["governance", "治理", "shield", ""],
    ["settings", "设置", "wand", ""]
  ];
  const activeTop = Store.section === "api" ? "apis" : Store.section;
  const actor = Store.actor || "—";
  const isServer = Store.session.mode === "server";
  return `
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h9"/></svg></span>
        <span class="brand-name">DataAPI Studio</span>
      </div>
      <nav class="nav" aria-label="主导航">
        ${nav.map(([key, label, ico, extra]) => `<button class="nav-item ${activeTop === key ? "active" : ""}" data-section="${key}" type="button">${icon(ico, "sm")}<span>${label}</span>${extra}</button>`).join("")}
      </nav>
      <div class="topbar-right">
        <span class="mode-badge ${isServer && !Store.needsLogin ? "green" : ""}" title="${isServer ? "Studio Server 模式：严格身份鉴权与团队隔离" : "本地 Workspace 模式：审批、发布和调试结果不构成可信记录（ADR-0018 / ADR-0024）"}"><span class="dot"></span>${isServer && !Store.needsLogin ? "服务器 · 已验证" : "本地 · 未验证"}</span>
        <span class="actor-chip" title="当前操作者"><span class="avatar">${escapeHtml(actor.slice(0, 2))}</span><span>${escapeHtml(actor)}</span></span>
        ${isServer && !Store.needsLogin ? `<button class="btn ghost sm" id="logoutBtn" type="button" style="margin-left:8px;" title="退出登录">退出</button>` : ""}
      </div>
    </header>
  `;
}

/* ---------- Workbench ---------- */

function renderWorkbench() {
  const apis = Store.apis;
  const count = (status) => apis.filter((api) => api.status === status).length;
  const pending = Store.pendingReview();
  const locks = Store.myLocks();
  const audit = Store.recentAudit;
  const kpis = [
    ["SQL API", apis.length],
    ["草稿", count("Draft")],
    ["评审中", count("Review")],
    ["已发布", count("Published")],
    ["高风险", apis.filter((api) => api.risk === "High").length]
  ];
  return `
    <div class="page"><div class="page-inner">
      <div class="page-head">
        <div>
          <h1>工作台</h1>
          <p>${escapeHtml(Store.actor || "当前操作者")}，这里是需要你处理的评审、持有的编辑锁和最近的发布记录。</p>
        </div>
        <button class="btn" data-section="apis" type="button">${icon("list", "sm")}浏览全部 API</button>
      </div>
      <div class="kpis">${kpis.map(([label, value]) => `<div class="kpi"><span>${label}</span><strong>${value}</strong></div>`).join("")}</div>
      <div class="columns">
        <section class="panel">
          <div class="panel-head"><div class="head-left">${icon("review", "sm")}<h2>待我审的</h2></div><span class="chip gray">${pending.length}</span></div>
          ${pending.length ? `<ul class="work-list">${pending.map((api) => `
            <li><button class="work-item" data-open-api="${escapeHtml(api.id)}" data-open-tab="review" type="button">
              <span class="title">${escapeHtml(api.name)}</span>${riskChip(api.risk)}
              <span class="meta">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.operation)}</span>${lockIsActive(api.lock) ? `<span>${icon("lock", "sm")} ${escapeHtml(api.lock.holder)}</span>` : ""}</span>
            </button></li>`).join("")}</ul>` : `<div class="empty">没有待审的 SQL API。</div>`}
        </section>
        <section class="panel">
          <div class="panel-head"><div class="head-left">${icon("lock", "sm")}<h2>我锁着的</h2></div><span class="chip gray">${locks.length}</span></div>
          ${locks.length ? `<ul class="work-list">${locks.map((api) => `
            <li><button class="work-item" data-open-api="${escapeHtml(api.id)}" data-open-tab="overview" type="button">
              <span class="title">${escapeHtml(api.name)}</span><span class="chip blue">${escapeHtml(lockSourceLabels[api.lock.source] || api.lock.source || "—")}</span>
              <span class="meta">${icon("clock", "sm")}<span>${escapeHtml(fmtExpiry(api.lock.expiresAt))}</span></span>
            </button></li>`).join("")}</ul>` : `<div class="empty">你没有持有编辑锁。</div>`}
        </section>
        <section class="panel">
          <div class="panel-head"><div class="head-left">${icon("rotate", "sm")}<h2>最近发布/回滚</h2></div><span class="chip gray">${audit.length}</span></div>
          ${audit.length ? `<ul class="work-list">${audit.map((row) => `
            <li><button class="work-item" data-open-api="${escapeHtml(row.apiId)}" data-open-tab="${row.action === "BREAK" ? "overview" : "review"}" type="button">
              <span class="title">${escapeHtml(row.name || row.apiId)}</span><span class="chip ${row.action === "PUBLISH" ? "green" : row.action === "ROLLBACK" ? "amber" : "red"}">${escapeHtml(auditLabels[row.action] || row.action)}${row.version != null ? ` v${escapeHtml(row.version)}` : ""}</span>
              <span class="meta"><span>${escapeHtml(row.actor || "—")}</span>${row.at ? `<span class="subtle">${escapeHtml(fmtAt(row.at))}</span>` : ""}</span>
            </button></li>`).join("")}</ul>` : `<div class="empty">还没有发布记录。</div>`}
        </section>
      </div>
    </div></div>
  `;
}

/* ---------- API catalog ---------- */

function renderRail() {
  const visible = Store.visibleApis();
  return `
    <aside class="rail">
      <div class="rail-head">
        <div class="rail-title"><h2>SQL API</h2><span class="tiny">${visible.length} / ${Store.apis.length}</span></div>
        <button class="btn primary block" id="newApiBtn" type="button" ${disabledAttr(Store.busy)}>${icon("plus", "sm")}新建 SQL API</button>
        <label class="search">${icon("search", "sm")}<input id="apiSearch" type="search" placeholder="搜索名称、路由、负责人" aria-label="搜索 API" value="${escapeHtml(Store.query)}" /></label>
        <div class="segmented" role="tablist" aria-label="状态筛选">
          ${Object.keys(filterLabels).map((filter) => `<button class="${Store.filter === filter ? "active" : ""}" data-filter="${filter}" type="button">${filterLabels[filter]}</button>`).join("")}
        </div>
      </div>
      <div class="rail-list">
        ${visible.map((item) => `
          <button class="rail-item ${item.id === Store.selectedId && Store.section === "api" ? "active" : ""}" data-open-api="${escapeHtml(item.id)}" type="button">
            <span class="rail-name">${escapeHtml(item.name)}</span>
            <span class="status-dot ${escapeHtml(item.status)}" title="${escapeHtml(statusLabels[item.status] || item.status)}"></span>
            <span class="rail-path">${methodBadge(item.method)}<span>${escapeHtml(item.path)}</span></span>
          </button>`).join("") || `<div class="empty">没有匹配的 API。</div>`}
      </div>
      <div class="rail-foot">${Store.dirty ? `<span class="warn">有未保存修改</span>` : "所有修改已保存"}</div>
    </aside>
  `;
}

function renderCatalog() {
  const visible = Store.visibleApis();
  return `
    <div class="main"><div class="main-scroll"><div class="page-inner">
      <div class="page-head">
        <div><h1>API 目录</h1><p>按状态、风险和编辑锁查看 Workspace 中的全部 SQL API。点击一行进入概览。</p></div>
      </div>
      <section class="panel">
        ${visible.length ? `
        <table class="table clickable">
          <thead><tr><th>名称</th><th>路由</th><th>操作</th><th>状态</th><th>风险</th><th>负责人</th><th>编辑锁</th><th class="number">版本</th></tr></thead>
          <tbody>
            ${visible.map((api) => `
              <tr data-open-row="${escapeHtml(api.id)}" tabindex="0">
                <td><strong>${escapeHtml(api.name)}</strong><div class="tiny mono">${escapeHtml(api.id)}</div></td>
                <td><div class="row">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.path)}</span></div></td>
                <td class="mono">${escapeHtml(api.operation)}</td>
                <td>${statusChip(api.status)}</td>
                <td>${riskChip(api.risk)}</td>
                <td>${escapeHtml(api.owner || "—")}</td>
                <td>${lockIsActive(api.lock) ? `<span class="row muted">${icon("lock", "sm")}${escapeHtml(api.lock.holder)}</span>` : `<span class="subtle">—</span>`}</td>
                <td class="number">v${escapeHtml(api.version ?? "—")}</td>
              </tr>`).join("")}
          </tbody>
        </table>` : `<div class="empty">没有匹配的 API。</div>`}
      </section>
    </div></div></div>
  `;
}

/* ---------- API detail ---------- */

function lockSummary(api) {
  if (Store.heldLockIds.has(api.id)) return { state: "mine", holder: Store.actor, text: "你持有编辑锁" };
  const lock = Store.foreignLock || (lockIsActive(api.lock) ? api.lock : null);
  if (lock && lock.holder) return { state: "foreign", holder: lock.holder, expiresAt: lock.expiresAt, source: lock.source, text: `${lock.holder} 持有编辑锁` };
  return { state: "free", text: "无人持有编辑锁" };
}

function renderApiHeader(api) {
  const tabs = [["overview", "概览"], ["author", "编写"], ["debug", "调试"], ["review", "发布评审"]];
  const lock = lockSummary(api);
  return `
    <div class="api-header">
      <div class="crumbs"><button data-section="apis" type="button">API 目录</button>${icon("chevron", "sm")}<span>${escapeHtml(api.group || "未分组")}</span></div>
      <div class="api-title-row">
        <h1>${escapeHtml(api.name || "未命名 API")}</h1>
        ${statusChip(api.status)}
        ${riskChip(riskOf(api))}
        <span class="spacer"></span>
        <span class="chip ${lock.state === "mine" ? "blue" : lock.state === "foreign" ? "amber" : "gray"}">${icon(lock.state === "free" ? "unlock" : "lock", "sm")}${escapeHtml(lock.text)}</span>
      </div>
      <div class="api-route">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.path)}</span><span class="subtle">·</span><span>v${escapeHtml(api.version)}</span><span class="subtle">·</span><span>${escapeHtml(api.source || "—")}</span></div>
      <nav class="api-tabs" aria-label="API 视图">
        ${tabs.map(([key, label]) => `<button class="api-tab ${Store.tab === key ? "active" : ""}" data-tab="${key}" type="button">${label}${key === "author" && Store.dirty ? `<span class="tab-dot" title="有未保存修改" aria-hidden="true"></span>` : ""}</button>`).join("")}
      </nav>
    </div>
  `;
}

function renderLockBanner() {
  if (!Store.isReadOnly()) return "";
  const lock = Store.foreignLock || Store.selectedApi.lock || {};
  return `<div class="lock-banner">${icon("lock", "sm")}编辑锁由 ${escapeHtml(lock.holder || "")} 持有，将于 ${escapeHtml(lock.expiresAt || "")} 过期。表单只读；保存会返回 SQLAPI_LOCK_HELD。</div>`;
}

function renderOverview(api) {
  const lock = lockSummary(api);
  const audit = [...(api.audit || [])].reverse();
  const facts = [
    ["方法", api.method], ["操作", api.operation], ["状态", statusLabels[api.status] || api.status], ["版本", `v${api.version}`],
    ["负责人", api.owner], ["数据源", api.source], ["Schema", api.schema], ["安全方式", api.security],
    ["缓存", cacheLabels[api.cache] || api.cache], ["参数", `${(api.params || []).length} 个`], ["回传字段", `${(api.fields || []).length} 个`], ["风险", riskLabels[riskOf(api)]]
  ];
  return `
    <div class="tab-content">
      <div class="overview-grid">
        <div class="stack">
          <section class="panel">
            <div class="panel-head"><h2>定义</h2><span class="mono tiny">${escapeHtml(api.id)}</span></div>
            <div class="facts">${facts.map(([label, value]) => `<div class="fact"><span>${label}</span><strong title="${escapeHtml(value || "—")}">${escapeHtml(value || "—")}</strong></div>`).join("")}</div>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>SQL</h2><span class="tiny">${escapeHtml(api.operation)}</span></div>
            <div class="sql-editor-wrap"><div class="sql-gutter">${gutterFor(api.sql)}</div><pre class="sql-highlight" style="position:static">${highlightSql(api.sql)}</pre></div>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>最近事件</h2><span class="tiny">来自 .state/audit.jsonl</span></div>
            ${audit.length ? `<ul class="timeline">${audit.slice(0, 8).map((row) => `
              <li><span class="tl-dot ${escapeHtml(row.action)}">${icon(row.action === "PUBLISH" ? "check" : row.action === "ROLLBACK" ? "rotate" : "x")}</span>
                <div><strong>${escapeHtml(auditLabels[row.action] || row.action)}${row.version != null ? ` v${escapeHtml(row.version)}` : ""}</strong><div class="tiny">${escapeHtml(row.actor || "—")}</div></div>
                <span class="tiny">${escapeHtml(fmtAt(row.at))}</span></li>`).join("")}</ul>` : `<div class="empty">还没有发布、回滚或解锁事件。</div>`}
          </section>
        </div>
        <div class="stack">
          <section class="panel">
            <div class="panel-head"><h2>下一步</h2></div>
            <div class="panel-body release-actions">
              <button class="btn primary block" data-tab="author" type="button">${icon("wand", "sm")}去编写</button>
              <div class="pair">
                <button class="btn block" data-tab="debug" type="button">${icon("play", "sm")}去调试</button>
                <button class="btn block" data-tab="review" type="button">${icon("review", "sm")}去发布评审</button>
              </div>
            </div>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>编辑锁</h2>${icon(lock.state === "free" ? "unlock" : "lock", "sm")}</div>
            <div class="panel-body">
              <div class="kv">
                <div class="kv-row"><span>持有人</span><strong>${escapeHtml(lock.holder || "无")}</strong></div>
                ${lock.expiresAt ? `<div class="kv-row"><span>到期</span><strong>${escapeHtml(fmtExpiry(lock.expiresAt))}</strong></div>` : ""}
                ${lock.source ? `<div class="kv-row"><span>来源</span><strong>${escapeHtml(lockSourceLabels[lock.source] || lock.source)}</strong></div>` : ""}
              </div>
            </div>
            ${lock.state === "mine" ? `<div class="panel-foot"><button class="btn block" id="releaseLockBtn" type="button">${icon("unlock", "sm")}释放锁</button></div>` : ""}
            ${lock.state === "foreign" ? `<div class="panel-foot"><button class="btn ghost sm danger-text" id="breakLockBtn" type="button">强制解除锁（会写入审计）</button></div>` : ""}
          </section>
          <section class="panel">
            <div class="panel-head"><h2>风险</h2>${riskChip(riskOf(api))}</div>
            <div class="panel-body"><ul class="reason-list">${riskReasons(api).map((reason) => `<li class="${reason.tone === "green" ? "check" : reason.tone === "red" ? "danger-text" : "warn"}">${icon(reason.tone === "green" ? "check" : "alert", "sm")}<span class="muted">${escapeHtml(reason.text)}</span></li>`).join("")}</ul></div>
          </section>
        </div>
      </div>
    </div>
  `;
}

function renderValidation() {
  if (Store.validation.status === "Not validated") return `<span class="item warn">${icon("info", "sm")}未验证</span><span class="subtle">发布前需要完成验证。</span>`;
  if (Store.validation.status === "Passed") return `<span class="item check">${icon("check", "sm")}验证通过</span><span class="item check">${icon("check", "sm")}参数已绑定</span>`;
  return `<span class="item danger-text">${icon("alert", "sm")}验证未通过</span>${Store.validation.messages.map((message) => `<span class="warn">${escapeHtml(message)}</span>`).join("")}`;
}

function renderAuthor(api) {
  const locked = Store.isFormLocked();
  const disabled = disabledAttr(locked);
  return `
    <div class="tab-content ${locked ? "is-locked" : ""}">
      ${renderLockBanner()}
      <div class="toolbar">
        <span class="state">${Store.dirty ? `<span class="warn">${icon("info", "sm")}</span>有未保存修改` : `${icon("check", "sm")}草稿与磁盘一致`}</span>
        <span class="spacer"></span>
        <button class="btn" id="formatSqlBtn" type="button" ${disabled}>${icon("wand", "sm")}格式化 SQL</button>
        <button class="btn" data-action="validate" type="button" ${disabledAttr(Store.busy)}>${icon("check", "sm")}验证</button>
        <button class="btn primary" data-action="save" type="button" ${disabledAttr(Store.busy)}>${icon("save", "sm")}保存</button>
      </div>

      <section class="panel">
        <div class="panel-head"><h2>基本信息</h2><span class="tiny">写入 api.yaml</span></div>
        <div class="panel-body stack">
          <div class="basics">
            <label class="field"><span>名称</span><input id="apiName" aria-label="API 名称" value="${escapeHtml(api.name)}" ${disabled} /></label>
            <label class="field"><span>方法</span><select id="methodSelect" aria-label="HTTP 方法" ${disabled}>${options(METHODS, api.method)}</select></label>
            <label class="field"><span>操作</span><select id="operationSelect" aria-label="SQL 操作" ${disabled}>${options(OPERATIONS, api.operation)}</select></label>
            <label class="field"><span>路由</span><input id="apiPath" class="mono" aria-label="路由" value="${escapeHtml(api.path)}" ${disabled} /></label>
          </div>
          <div class="config-grid">
            <label class="field"><span>数据源</span><select id="sourceSelect" ${disabled}>${options(DATA_SOURCES, api.source)}</select></label>
            <label class="field"><span>Schema</span><select id="schemaSelect" ${disabled}>${options(SCHEMAS, api.schema)}</select></label>
            <label class="field"><span>安全方式</span><select id="securitySelect" ${disabled}>${options(SECURITY, api.security)}</select></label>
            <label class="field"><span>缓存</span><select id="cacheSelect" ${disabled}>${options(CACHES, api.cache, cacheLabels)}</select></label>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>SQL</h2><span class="tiny">query.sql · 参数使用 :name 绑定</span></div>
        <div class="sql-editor-wrap">
          <div class="sql-gutter" id="sqlGutter">${gutterFor(api.sql)}</div>
          <div class="sql-area">
            <pre class="sql-highlight" id="sqlHighlight" aria-hidden="true">${highlightSql(api.sql)}</pre>
            <textarea class="sql-editor" id="sqlEditor" aria-label="SQL 编辑器" spellcheck="false" ${disabled}>${escapeHtml(api.sql)}</textarea>
          </div>
        </div>
        <div class="validation-row">${renderValidation()}</div>
      </section>

      <section class="panel">
        <div class="panel-head"><div class="head-left"><h2>参数</h2><span class="chip gray">${(api.params || []).length}</span></div><button class="btn sm" id="addParamBtn" type="button" ${disabled}>${icon("plus", "sm")}添加</button></div>
        <table class="table editable"><thead><tr><th>名称</th><th>类型</th><th>来源</th><th>示例值</th><th></th></tr></thead><tbody>
          ${(api.params || []).map((param, index) => `<tr>
            <td><input class="mono" data-param="${index}" data-field="name" aria-label="参数名" value="${escapeHtml(param.name)}" ${disabled} /></td>
            <td><select data-param="${index}" data-field="type" aria-label="参数类型" ${disabled}>${options(PARAM_TYPES, param.type)}</select></td>
            <td><select data-param="${index}" data-field="source" aria-label="参数来源" ${disabled}>${options(["Path", "Query", "Body"], param.source, sourceLabels)}</select></td>
            <td><input data-param="${index}" data-field="example" aria-label="示例值" value="${escapeHtml(param.example ?? "")}" ${disabled} /></td>
            <td><button class="btn ghost icon-only danger-text" data-delete-param="${index}" type="button" aria-label="删除参数" ${disabled}>${icon("trash", "sm")}</button></td>
          </tr>`).join("") || `<tr><td colspan="5" class="empty">没有参数。</td></tr>`}
        </tbody></table>
      </section>

      <section class="panel">
        <div class="panel-head"><div class="head-left"><h2>回传字段</h2><span class="chip gray">${(api.fields || []).length}</span></div><button class="btn sm" id="addFieldBtn" type="button" ${disabled}>${icon("plus", "sm")}添加</button></div>
        <table class="table editable"><thead><tr><th>字段</th><th>类型</th><th>权限</th><th></th></tr></thead><tbody>
          ${(api.fields || []).map((field, index) => `<tr>
            <td><input class="mono" data-response-field="${index}" data-field="name" aria-label="字段名" value="${escapeHtml(field.name)}" ${disabled} /></td>
            <td><select data-response-field="${index}" data-field="type" aria-label="字段类型" ${disabled}>${options(FIELD_TYPES, field.type)}</select></td>
            <td><select data-response-field="${index}" data-field="permission" aria-label="字段权限" ${disabled}>${options(["Allowed", "Denied"], field.permission, permissionLabels)}</select></td>
            <td><button class="btn ghost icon-only danger-text" data-delete-field="${index}" type="button" aria-label="删除字段" ${disabled}>${icon("trash", "sm")}</button></td>
          </tr>`).join("") || `<tr><td colspan="4" class="empty">没有回传字段。</td></tr>`}
        </tbody></table>
      </section>
    </div>
  `;
}

function renderInspector(api) {
  const fields = api.fields || [];
  const allowed = fields.filter((field) => field.permission === "Allowed").length;
  const locked = Store.isFormLocked();
  const lock = lockSummary(api);
  return `
    <aside class="inspector" aria-label="治理检查">
      <div class="insp-section">
        <div class="insp-head"><h3>风险</h3>${riskChip(riskOf(api))}</div>
        <ul class="reason-list">${riskReasons(api).map((reason) => `<li class="${reason.tone === "green" ? "check" : reason.tone === "red" ? "danger-text" : "warn"}">${icon(reason.tone === "green" ? "check" : "alert", "sm")}<span class="muted">${escapeHtml(reason.text)}</span></li>`).join("")}</ul>
      </div>
      <div class="insp-section">
        <div class="insp-head"><h3>字段权限</h3><span class="${allowed < fields.length ? "warn" : "check"}">${allowed}/${fields.length} 允许</span></div>
        <div class="perm-list">
          ${fields.map((field, index) => `<div class="perm-row"><span class="mono">${escapeHtml(field.name)}</span><button class="perm-toggle ${escapeHtml(field.permission)}" data-toggle-permission="${index}" type="button" ${disabledAttr(locked)}>${permissionLabels[field.permission] || field.permission}</button></div>`).join("") || `<div class="empty">没有字段。</div>`}
        </div>
      </div>
      <div class="insp-section">
        <div class="insp-head"><h3>验证</h3><span class="${Store.validation.status === "Passed" ? "check" : "warn"}">${validationLabels[Store.validation.status]}</span></div>
        ${Store.validation.messages.length ? `<ul class="reason-list">${Store.validation.messages.map((message) => `<li class="warn">${icon("alert", "sm")}<span class="muted">${escapeHtml(message)}</span></li>`).join("")}</ul>` : ""}
      </div>
      <div class="insp-section">
        <div class="insp-head"><h3>编辑锁</h3></div>
        <div class="row muted">${icon(lock.state === "free" ? "unlock" : "lock", "sm")}<span>${escapeHtml(lock.text)}</span></div>
      </div>
    </aside>
  `;
}

function renderDebug(api) {
  const state = Store.debugState;
  const fields = (api.fields || []).filter((field) => field.permission === "Allowed");
  const rows = state.resultRows || [];
  const statusClass = state.status === "200 OK" ? "check" : state.status === "Blocked" ? "danger-text" : "subtle";
  return `
    <div class="tab-content">
      <div class="notice">${icon("info", "sm")}<div><strong>示例数据</strong>：本地调试不连接数据源，只验证定义并按字段类型生成样例行。真实执行将在服务端调试上线后提供（ADR-0024）。</div></div>
      <div class="debug-grid">
        <section class="panel">
          <div class="panel-head"><h2>请求</h2>${methodBadge(api.method)}</div>
          <div class="panel-body stack">
            <div class="mono tiny" style="word-break:break-all">${escapeHtml(api.path)}</div>
            ${(api.params || []).map((param, index) => `<label class="field"><span>${escapeHtml(param.name)} <span class="subtle">${escapeHtml(param.type || "")} · ${escapeHtml(sourceLabels[param.source] || param.source || "")}</span></span><input class="mono" data-debug-param="${index}" value="${escapeHtml(param.example || "")}" /></label>`).join("") || `<div class="tiny">此 API 没有参数。</div>`}
            <button class="btn primary block" id="runDebugBtn" type="button">${icon("play", "sm")}运行调试</button>
          </div>
        </section>
        <section class="panel debug-result">
          <div class="panel-head"><h2>结果</h2>
            <div class="row">
              <button class="btn sm" data-action="copy-result" type="button" ${rows.length ? "" : "disabled"}>${icon("copy", "sm")}复制</button>
              <button class="btn sm" data-action="download" type="button" ${rows.length ? "" : "disabled"}>${icon("download", "sm")}下载</button>
            </div>
          </div>
          <div class="stats">
            <div class="stat"><span>状态</span><strong class="${statusClass}">${escapeHtml(debugStatusLabels[state.status] || state.status)}</strong></div>
            <div class="stat"><span>耗时</span><strong>${escapeHtml(state.time)}</strong></div>
            <div class="stat"><span>行数</span><strong>${escapeHtml(state.rows)}</strong></div>
            <div class="stat"><span>缓存</span><strong>${escapeHtml(state.cache)}</strong></div>
          </div>
          ${rows.length ? `<div class="result-scroll"><table class="table compact"><thead><tr>${fields.map((field) => `<th class="${field.type === "NUMERIC" || field.type === "INTEGER" ? "number" : ""}">${escapeHtml(field.name)}</th>`).join("")}</tr></thead><tbody>
            ${rows.map((row) => `<tr>${fields.map((field) => `<td class="${field.type === "NUMERIC" || field.type === "INTEGER" ? "number" : ""}">${escapeHtml(row[field.name] ?? "")}</td>`).join("")}</tr>`).join("")}
          </tbody></table></div>` : `<div class="empty">${state.status === "Blocked" ? "调试被阻止，请先修复验证问题。" : "填写参数后运行调试，结果会显示在这里。"}</div>`}
        </section>
      </div>
    </div>
  `;
}

function renderApprovalPolicy() {
  const rows = Store.policies || [];
  return `
    <section class="panel">
      <div class="panel-head"><div class="head-left"><h2>审批策略</h2><span class="chip amber">参考 · 本版本未执行</span></div><span class="tiny">默认不需要审批，命中风险规则时才需要</span></div>
      ${rows.length ? `<table class="table"><thead><tr><th>操作</th><th>默认</th><th>提醒</th><th>审批</th></tr></thead><tbody>
        ${rows.map((row) => `<tr><td class="mono">${escapeHtml(row.operation)}</td><td>${escapeHtml(row.defaultAction)}</td><td>${escapeHtml(row.warning)}</td><td>${escapeHtml(row.approval)}</td></tr>`).join("")}
      </tbody></table>` : `<div class="empty">${Store.govError ? "目录暂不可用。" : "暂无策略。"}</div>`}
    </section>
  `;
}

function renderReview(api) {
  const locked = Store.isReadOnly();
  const previous = previousSnapshot(api);
  const diffRows = buildVersionDiff(api);
  const changed = diffRows.filter((row) => row.changed).length;
  const review = api.review || {};
  const risk = riskOf(api);
  const needsApproval = risk === "High";
  return `
    <div class="tab-content">
      ${renderLockBanner()}
      <div class="review-grid">
        <div class="stack">
          <section class="panel">
            <div class="panel-head"><h2>变更摘要</h2>${riskChip(risk)}</div>
            <div class="panel-body"><p class="muted">路由 <span class="mono">${escapeHtml(api.path)}</span> 使用 <span class="mono">${escapeHtml(api.operation)}</span>。当前有 ${(api.fields || []).length} 个回传字段、${(api.params || []).length} 个参数、${(api.fields || []).filter((field) => field.permission === "Denied").length} 个拒绝字段。${needsApproval ? "该 API 为高风险，发布前需要审批。" : "按默认策略无需审批即可发布。"}</p></div>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>版本差异</h2><span class="tiny">v${escapeHtml(previous.version || "—")} → 当前草稿 · ${changed} 项变化</span></div>
            <table class="table diff-table"><thead><tr><th>项目</th><th>上一版本</th><th>当前草稿</th></tr></thead><tbody>
              ${diffRows.map((row) => `<tr class="${row.changed ? "changed" : ""}"><td>${row.label}</td><td>${escapeHtml(row.before)}</td><td>${escapeHtml(row.after)}</td></tr>`).join("")}
            </tbody></table>
          </section>
          ${renderApprovalPolicy()}
        </div>
        <div class="stack sticky">
          <section class="panel">
            <div class="panel-head"><h2>发布控制</h2>${statusChip(api.status)}</div>
            <div class="panel-body">
              <div class="kv">
                <div class="kv-row"><span>已审批</span><strong class="${review.approved ? "check" : ""}">${review.approved ? "是" : "否"}</strong></div>
                <div class="kv-row"><span>要求修改</span><strong class="${review.changesRequested ? "warn" : ""}">${review.changesRequested ? "是" : "否"}</strong></div>
                <div class="kv-row"><span>定时发布</span><strong>${review.scheduled ? "已安排" : "否"}</strong></div>
                <div class="kv-row"><span>版本</span><strong>v${escapeHtml(api.version)}</strong></div>
              </div>
            </div>
            <div class="panel-foot release-actions">
              <div class="pair">
                <button class="btn" id="approveBtn" type="button">${icon("check", "sm")}通过审批</button>
                <button class="btn" id="requestChangesBtn" type="button">要求修改</button>
              </div>
              <button class="btn primary block" id="publishBtn" type="button" ${disabledAttr(locked)}>立即发布</button>
              <div class="pair">
                <button class="btn" id="scheduleBtn" type="button" ${disabledAttr(locked)}>${icon("calendar", "sm")}定时发布</button>
                <button class="btn danger" id="rollbackBtn" type="button" ${disabledAttr(locked)}>${icon("rotate", "sm")}回滚</button>
              </div>
            </div>
          </section>
          <div class="notice">${icon("alert", "sm")}<div>本地模式下审批只是一个标记，未绑定内容哈希与审批人身份。服务端模式将改为审批记录（ADR-0019）。</div></div>
        </div>
      </div>
    </div>
  `;
}

function renderStatusbar(api) {
  return `
    <footer class="statusbar">
      <span class="mono">API ID：${escapeHtml(api.id)}</span><span class="sep"></span>
      <span>版本：v${escapeHtml(api.version)}（${escapeHtml(statusLabels[api.status] || api.status)}）</span><span class="sep"></span>
      <span class="${Store.dirty ? "warn" : ""}">${Store.dirty ? "有未保存修改" : "所有修改已保存"}</span><span class="sep"></span>
      <span class="${Store.validation.status === "Passed" ? "check" : Store.validation.status === "Failed" ? "danger-text" : ""}">${validationLabels[Store.validation.status]}</span>
      <span class="spacer"></span>
      <span>操作者 ${escapeHtml(Store.actor)}</span>
    </footer>
  `;
}

function renderApiDetail() {
  const api = Store.selectedApi;
  if (!Store.selected) {
    return `<div class="main"><div class="empty">正在加载…</div></div>`;
  }
  const withInspector = Store.tab === "author" || Store.tab === "debug";
  const content = Store.tab === "author" ? renderAuthor(api)
    : Store.tab === "debug" ? renderDebug(api)
    : Store.tab === "review" ? renderReview(api)
    : renderOverview(api);
  return `
    <div class="main">
      ${renderApiHeader(api)}
      <div class="main-scroll">
        <div class="tab-body ${withInspector ? "with-inspector" : ""}">
          ${content}
          ${withInspector ? renderInspector(api) : ""}
        </div>
      </div>
      ${renderStatusbar(api)}
    </div>
  `;
}

/* ---------- Governance ---------- */

function renderGovernance() {
  const unavailable = `<div class="empty">目录暂不可用。</div>`;
  return `
    <div class="page"><div class="page-inner">
      <div class="page-head"><div><h1>治理</h1><p>平台级目录：错误码、审批策略、Python 包。与 <span class="mono">dataapi gov</span> 命令读取同一份数据，只读。</p></div></div>
      <div class="notice">${icon("info", "sm")}<div>标为 <strong>“参考 · 本版本未执行”</strong> 的目录描述目标策略，当前版本不会由平台强制执行。只有标为 <strong>“已执行”</strong> 的条目由 Studio Kernel 实际返回（ADR-0024）。</div></div>
      <div class="gov-grid">
        <section class="panel wide">
          <div class="panel-head"><div class="head-left"><h2>统一错误码</h2><span class="chip green">${icon("check", "sm")}已执行</span></div><span class="tiny">失败必须返回明确代码与 traceId</span></div>
          ${Store.govError ? unavailable : `<table class="table"><thead><tr><th>代码</th><th>何时</th></tr></thead><tbody>
            ${(Store.errorCodes || []).map((row) => `<tr><td class="mono">${escapeHtml(row.code)}</td><td class="muted">${escapeHtml(row.when)}</td></tr>`).join("") || `<tr><td colspan="2" class="empty">暂无错误码。</td></tr>`}
          </tbody></table>`}
        </section>
        <div class="wide">${renderApprovalPolicy()}</div>
        <section class="panel wide">
          <div class="panel-head"><div class="head-left"><h2>Python 包注册</h2><span class="chip amber">参考 · 本版本未执行</span></div><span class="tiny">Nexus 内部源 · 版本锁定 · 扫描结果为示例</span></div>
          ${Store.govError ? unavailable : `<table class="table"><thead><tr><th>包</th><th>版本</th><th>来源</th><th>锁定</th><th>扫描</th></tr></thead><tbody>
            ${(Store.packages || []).map((row) => `<tr><td class="mono">${escapeHtml(row.name)}</td><td class="mono">${escapeHtml(row.version)}</td><td>${escapeHtml(row.registry)}</td><td>${escapeHtml(row.lock)}</td><td class="muted">${escapeHtml(row.scan)}</td></tr>`).join("") || `<tr><td colspan="5" class="empty">暂无包目录。</td></tr>`}
          </tbody></table>`}
        </section>
      </div>
    </div></div>
  `;
}

/* ---------- Settings ---------- */

function renderSettings() {
  if (Store.session.mode === "local") {
    return `
      <div class="page"><div class="page-inner">
        <div class="page-head">
          <div>
            <h1>本地工作区设置</h1>
            <p>当前运行在本地单机开发模式 (Local Workspace)。</p>
          </div>
        </div>
        <div class="panel" style="padding:24px;">
          <h3>本地单机开发模式</h3>
          <p class="muted" style="margin: 12px 0 20px;">本地模式下，定义保存在工作区目录中。系统账号、Author Token 凭据管理、数据源和平台集中审计等企业治理功能由 Studio Server 托管。</p>
          <div style="background:var(--bg-subtle, #f8fafc);border:1px solid var(--border);border-radius:var(--radius);padding:16px;">
            <strong>连接到 Studio Server</strong>
            <p class="tiny muted" style="margin: 6px 0 12px;">如需使用企业治理与集中管理功能，请启动 Studio Server 后直接访问服务器地址（例如 http://127.0.0.1:4174）。</p>
          </div>
        </div>
      </div></div>
    `;
  }

  if (Store.settingsForbidden) {
    return `
      <div class="page"><div class="page-inner">
        <div class="page-head">
          <div>
            <h1>系统设置与运维</h1>
            <p>管理账号角色、Author Token 凭据、数据源连接与平台审计日志。</p>
          </div>
        </div>
        <div class="panel" style="padding: 40px; text-align: center;">
          <div style="color: var(--red, #ef4444); margin-bottom: 12px;">
            ${icon("alert", "lg")}
          </div>
          <h2 style="color: var(--red, #ef4444);">无权限访问平台设置 (403 Forbidden)</h2>
          <p class="muted" style="margin-top: 8px;">系统设置仅对 platform-admin 与 api-admin 开放。当前账号角色 [${(Store.session.roles || []).join(", ") || "无角色"}] 无法查看或修改平台运维配置。</p>
        </div>
      </div></div>
    `;
  }

  const token = Store.authToken || "";
  const tab = Store.settingsTab || "status";
  const data = Store.settingsData || {};

  const subTabs = [
    ["status", "系统状态与限制", "info"],
    ["accounts", "账号与权限", "shield"],
    ["tokens", "Token 凭据", "lock"],
    ["datasources", "数据源管理", "rotate"],
    ["consumers", "消费端与授权", "review"],
    ["invocations", "调用记录", "list"],
    ["audit", "管理审计日志", "calendar"]
  ];

  let tabContent = "";
  if (tab === "status") {
    const limits = data.settings?.limits || {};
    tabContent = `
      <section class="panel wide">
        <div class="panel-head"><div class="head-left"><h2>系统运行状态与生效限制</h2><span class="chip green">强制执行</span></div><span class="tiny">ADR-0024：只展示服务器真正强制的生效值</span></div>
        <table class="table">
          <thead><tr><th>配置项</th><th>生效值</th><th>说明</th></tr></thead>
          <tbody>
            <tr><td class="mono">运行环境</td><td><span class="chip blue">${escapeHtml(data.settings?.environment || "prod")}</span></td><td>生产受控环境</td></tr>
            <tr><td class="mono">持久化存储</td><td><span class="chip green">${escapeHtml(data.settings?.storeType || "sqlite")}</span></td><td>SQLite 嵌入式存储 (ADR-0025)</td></tr>
            <tr><td class="mono">配置来源</td><td class="mono">${escapeHtml(data.settings?.configSource || "default")}</td><td>生效配置来源</td></tr>
            <tr><td class="mono">默认最大行数 (maxRows)</td><td class="mono">${limits.defaultMaxRows ?? 100} 行</td><td>服务端单次查询默认上限</td></tr>
            <tr><td class="mono">最大行数上限 (maxMaxRows)</td><td class="mono">${limits.maxMaxRows ?? 1000} 行</td><td>硬上限限制</td></tr>
            <tr><td class="mono">默认超时时间 (timeoutMs)</td><td class="mono">${limits.defaultTimeoutMs ?? 3000} ms</td><td>语句执行超时限制</td></tr>
            <tr><td class="mono">最大超时上限 (maxTimeoutMs)</td><td class="mono">${limits.maxTimeoutMs ?? 5000} ms</td><td>服务端硬限</td></tr>
            <tr><td class="mono">默认限流 (rateLimitPerMin)</td><td class="mono">${limits.defaultRateLimitPerMin ?? 100} req/min</td><td>每个 Binding 默认配额</td></tr>
            <tr><td class="mono">Token 默认有效期</td><td class="mono">${limits.tokenTtlDays ?? 30} 天</td><td>签发默认过期窗口</td></tr>
          </tbody>
        </table>
      </section>
    `;
  } else if (tab === "accounts") {
    if (data.accounts?.forbidden) {
      tabContent = `<section class="panel wide"><div class="empty danger-text">无权限查看账号列表 (403 Forbidden: 需要 platform-admin 权限)</div></section>`;
    } else {
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      tabContent = `
        <section class="panel wide">
          <div class="panel-head"><div class="head-left"><h2>账号与团队角色</h2><span class="chip gray">${accounts.length} 个账号</span></div><span class="tiny">S3：平台管理员管理账号及角色绑定</span></div>
          <table class="table">
            <thead><tr><th>账号 ID</th><th>名称</th><th>角色</th><th>所属团队</th><th>状态</th></tr></thead>
            <tbody>
              ${accounts.length ? accounts.map((a) => `
                <tr>
                  <td class="mono"><strong>${escapeHtml(a.id)}</strong></td>
                  <td>${escapeHtml(a.name || a.id)}</td>
                  <td>${(a.roles || []).map((r) => `<span class="chip blue">${escapeHtml(r)}</span>`).join(" ")}</td>
                  <td><span class="chip gray">${escapeHtml(a.team || "default")}</span></td>
                  <td><span class="chip ${a.status === "disabled" ? "red" : "green"}">${escapeHtml(a.status || "active")}</span></td>
                </tr>
              `).join("") : `<tr><td colspan="5" class="empty">暂无账号或未通过 platform-admin 凭据查询。</td></tr>`}
            </tbody>
          </table>
        </section>
      `;
    }
  } else if (tab === "tokens") {
    if (data.tokens?.forbidden) {
      tabContent = `<section class="panel wide"><div class="empty danger-text">无权限查看 Token 列表 (403 Forbidden)</div></section>`;
    } else {
      const tokens = Array.isArray(data.tokens) ? data.tokens : [];
      tabContent = `
        <section class="panel wide">
          <div class="panel-head"><div class="head-left"><h2>Author Token 凭据管理</h2><span class="chip gray">${tokens.length} 个</span></div><span class="tiny">S4：前缀展示、过期控制与吊销状态</span></div>
          <table class="table">
            <thead><tr><th>ID</th><th>所属账号</th><th>Token 前缀</th><th>角色</th><th>最后使用</th><th>有效期至</th><th>状态</th></tr></thead>
            <tbody>
              ${tokens.length ? tokens.map((t) => `
                <tr>
                  <td class="mono">${escapeHtml(t.id || "—")}</td>
                  <td class="mono"><strong>${escapeHtml(t.accountId)}</strong></td>
                  <td class="mono">${escapeHtml(t.tokenPrefix || "dpat_****")}...</td>
                  <td>${(t.roles || []).map((r) => `<span class="chip blue">${escapeHtml(r)}</span>`).join(" ")}</td>
                  <td class="muted">${escapeHtml(t.lastUsedAt ? fmtAt(t.lastUsedAt) : "未使用")}</td>
                  <td class="muted">${escapeHtml(t.expiresAt ? fmtAt(t.expiresAt) : "永久")}</td>
                  <td><span class="chip ${t.revokedAt ? "red" : "green"}">${t.revokedAt ? "已吊销" : "有效"}</span></td>
                </tr>
              `).join("") : `<tr><td colspan="7" class="empty">暂无 Token 凭据记录。</td></tr>`}
            </tbody>
          </table>
        </section>
      `;
    }
  } else if (tab === "datasources") {
    if (data.datasources?.forbidden) {
      tabContent = `<section class="panel wide"><div class="empty danger-text">无权限查看数据源 (403 Forbidden: 需要 platform-admin 权限)</div></section>`;
    } else {
      const dss = Array.isArray(data.datasources) ? data.datasources : [];
      tabContent = `
        <section class="panel wide">
          <div class="panel-head"><div class="head-left"><h2>数据源连接与状态</h2><span class="chip gray">${dss.length} 个</span></div><span class="tiny">S5：只读副本注册、测试与连接状态</span></div>
          <table class="table">
            <thead><tr><th>数据源 ID</th><th>名称</th><th>方言</th><th>状态</th><th>注册时间</th></tr></thead>
            <tbody>
              ${dss.length ? dss.map((ds) => `
                <tr>
                  <td class="mono"><strong>${escapeHtml(ds.id)}</strong></td>
                  <td>${escapeHtml(ds.name || ds.id)}</td>
                  <td class="mono">${escapeHtml(ds.dialect)}</td>
                  <td><span class="chip ${ds.status === "connected" ? "green" : "red"}"><span class="dot"></span>${escapeHtml(ds.status)}</span></td>
                  <td class="muted">${escapeHtml(ds.createdAt ? fmtAt(ds.createdAt) : "—")}</td>
                </tr>
              `).join("") : `<tr><td colspan="5" class="empty">暂无已注册数据源。</td></tr>`}
            </tbody>
          </table>
        </section>
      `;
    }
  } else if (tab === "consumers") {
    const consumers = Array.isArray(data.consumers) ? data.consumers : [];
    const bindings = Array.isArray(data.bindings) ? data.bindings : [];
    tabContent = `
      <section class="panel wide">
        <div class="panel-head"><div class="head-left"><h2>消费端与 Access Bindings 授权</h2><span class="chip gray">${consumers.length} 消费端 / ${bindings.length} 绑定</span></div><span class="tiny">最小权限字段投影与配额</span></div>
        <table class="table">
          <thead><tr><th>消费端</th><th>类型/团队</th><th>绑定 API</th><th>允许字段 (Allowed Fields)</th><th>限流配额</th><th>状态</th></tr></thead>
          <tbody>
            ${bindings.length ? bindings.map((b) => {
              const c = consumers.find((cons) => cons.id === b.consumerId) || {};
              return `
                <tr>
                  <td><strong>${escapeHtml(c.name || b.consumerId)}</strong><br/><span class="mono text-3 text-xs">${escapeHtml(b.consumerId)}</span></td>
                  <td><span class="chip gray">${escapeHtml(c.kind || "system")}</span> <span class="muted">${escapeHtml(c.team || "—")}</span></td>
                  <td class="mono"><strong>${escapeHtml(b.apiId)}</strong></td>
                  <td>${(b.allowedFields || []).map((f) => `<span class="chip green">${escapeHtml(f)}</span>`).join(" ") || "全部"}</td>
                  <td class="mono">${b.rateLimitPerMin || 100} req/min</td>
                  <td><span class="chip ${b.revokedAt ? "red" : "green"}">${b.revokedAt ? "已撤销" : "有效"}</span></td>
                </tr>
              `;
            }).join("") : `<tr><td colspan="6" class="empty">暂无 Access Binding 授权记录。</td></tr>`}
          </tbody>
        </table>
      </section>
    `;
  } else if (tab === "invocations") {
    const invs = Array.isArray(data.invocations) ? data.invocations : [];
    tabContent = `
      <section class="panel wide">
        <div class="panel-head"><div class="head-left"><h2>消费调用审计记录</h2><span class="chip gray">${invs.length} 条</span></div><span class="tiny">参数 HMAC 脱敏 (ADR-0023) 与结果审计</span></div>
        <table class="table">
          <thead><tr><th>时间</th><th>API</th><th>渠道</th><th>参数 Hash (HMAC)</th><th>回传字段</th><th>行数</th><th>耗时</th><th>结果</th></tr></thead>
          <tbody>
            ${invs.length ? invs.slice(0, 50).map((i) => `
              <tr>
                <td class="muted">${escapeHtml(fmtAt(i.at))}</td>
                <td class="mono"><strong>${escapeHtml(i.apiId || "—")}</strong></td>
                <td><span class="chip blue">${escapeHtml(i.channel || "http")}</span></td>
                <td class="mono text-xs" title="${escapeHtml(i.paramHash)}">${escapeHtml(String(i.paramHash || "none").slice(0, 20))}...</td>
                <td class="mono text-xs">${(i.fieldsReturned || []).join(", ") || "—"}</td>
                <td class="mono">${i.rowCount ?? 0} 行</td>
                <td class="mono">${i.durationMs ?? 0} ms</td>
                <td><span class="chip ${i.outcome === "OK" ? "green" : "red"}">${escapeHtml(i.outcome)}</span></td>
              </tr>
            `).join("") : `<tr><td colspan="8" class="empty">暂无消费调用记录。</td></tr>`}
          </tbody>
        </table>
      </section>
    `;
  } else if (tab === "audit") {
    const auditEvents = Array.isArray(data.audit) ? data.audit : [];
    tabContent = `
      <section class="panel wide">
        <div class="panel-head"><div class="head-left"><h2>管理操作审计流水 (Audit Events)</h2><span class="chip gray">${auditEvents.length} 条</span></div><span class="tiny">S8：凭据签发、数据源变更、审批与发布记录</span></div>
        <table class="table">
          <thead><tr><th>时间</th><th>操作者 (Actor)</th><th>动作</th><th>目标</th><th>摘要</th></tr></thead>
          <tbody>
            ${auditEvents.length ? auditEvents.slice(0, 50).map((aud) => `
              <tr>
                <td class="muted">${escapeHtml(fmtAt(aud.at))}</td>
                <td><strong>${escapeHtml(aud.actorId || "unknown")}</strong></td>
                <td><span class="chip blue">${escapeHtml(aud.action)}</span></td>
                <td class="mono">${escapeHtml(aud.targetType || "—")}:${escapeHtml(aud.targetId || "—")}</td>
                <td>${escapeHtml(aud.summary || "—")}</td>
              </tr>
            `).join("") : `<tr><td colspan="5" class="empty">暂无管理操作审计流水。</td></tr>`}
          </tbody>
        </table>
      </section>
    `;
  }

  return `
    <div class="page"><div class="page-inner">
      <div class="page-head">
        <div>
          <h1>系统设置与运维</h1>
          <p>管理账号角色、Author Token 凭据、数据源连接、Access Bindings 以及平台审计日志。</p>
        </div>
      </div>

      <div class="panel" style="margin-bottom: 20px; padding: 14px 18px; display: flex; align-items: center; justify-content: space-between; gap: 16px;">
        <div style="display: flex; align-items: center; gap: 12px;">
          ${icon("lock", "sm")}
          <div>
            <strong>Author Token 凭据状态</strong>：
            ${token ? `<span class="mono text-xs">${escapeHtml(token.slice(0, 10))}... (已配置)</span>` : `<span class="text-3">未配置 Author Token（以受限身份访问）</span>`}
          </div>
        </div>
        <div style="display: flex; gap: 8px;">
          <input type="password" id="authTokenInput" placeholder="输入 dpat_..." value="${escapeHtml(token)}" style="width: 240px; height: 32px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius); font-family: var(--mono); font-size: 12px;" />
          <button class="btn primary sm" id="saveTokenBtn" type="button">保存凭据</button>
          ${token ? `<button class="btn danger sm" id="clearTokenBtn" type="button">清除</button>` : ""}
        </div>
      </div>

      <div class="api-tabs" style="margin-bottom: 20px; border-bottom: 1px solid var(--border); display: flex; gap: 8px;">
        ${subTabs.map(([key, label, ico]) => `
          <button class="api-tab ${tab === key ? "active" : ""}" data-settings-tab="${key}" type="button">
            ${icon(ico, "sm")}<span>${label}</span>
          </button>
        `).join("")}
      </div>

      <div class="gov-grid">
        ${tabContent}
      </div>
    </div></div>
  `;
}

function renderLoginCard() {
  return `
    <div class="page" style="display:flex;align-items:center;justify-content:center;min-height:80vh;">
      <div class="panel" style="max-width:440px;width:100%;padding:32px;">
        <div style="text-align:center;margin-bottom:24px;">
          <div style="width:48px;height:48px;border-radius:12px;background:var(--blue, #2563eb);color:#fff;display:inline-flex;align-items:center;justify-content:center;margin:0 auto 12px auto;">
            ${icon("lock", "lg")}
          </div>
          <h2>DataAPI Studio Server 登录</h2>
          <p class="muted" style="margin-top:8px;">请输入 Author Token (以 dpat_ 开头) 访问平台服务</p>
        </div>
        <form id="loginForm" style="display:flex;flex-direction:column;gap:16px;">
          <label class="field">
            <span>Author Token</span>
            <input type="password" id="loginTokenInput" placeholder="dpat_..." class="mono" required autofocus style="width:100%;height:38px;padding:0 12px;border:1px solid var(--border);border-radius:var(--radius);font-family:var(--mono);" />
          </label>
          <button class="btn primary" type="submit" style="width:100%;height:38px;">登录工作台</button>
        </form>
      </div>
    </div>
  `;
}

/* ---------- Root render ---------- */

function renderBody() {
  if (Store.needsLogin) return renderLoginCard();
  if (Store.section === "workbench") return renderWorkbench();
  if (Store.section === "governance") return renderGovernance();
  if (Store.section === "settings") return renderSettings();
  return `<div class="split">${renderRail()}${Store.section === "api" ? renderApiDetail() : renderCatalog()}</div>`;
}

function render() {
  const scroll = $(".main-scroll")?.scrollTop ?? $(".page")?.scrollTop ?? 0;
  const sameView = render.lastView === `${Store.section}:${Store.selectedId}:${Store.tab}`;
  $("#app").innerHTML = `<div class="app">${renderTopbar()}<div class="body">${renderBody()}</div></div>`;
  render.lastView = `${Store.section}:${Store.selectedId}:${Store.tab}`;
  if (sameView) {
    const scroller = $(".main-scroll") || $(".page");
    if (scroller) scroller.scrollTop = scroll;
  }
  autosizeSql();
  bindActions();
}

function autosizeSql() {
  const editor = $("#sqlEditor");
  if (!editor) return;
  editor.style.height = "auto";
  editor.style.height = `${Math.max(240, editor.scrollHeight)}px`;
}

async function run(task) {
  try {
    const message = await task();
    if (message) showToast(message);
  } catch (error) {
    showToast(Store.fail(error));
  }
  render();
}

function bindActions() {
  bindLoginActions();
  bindNavigation();
  bindApiActions();
  bindEditableFields();
  bindSettingsActions();
}

function bindLoginActions() {
  $("#loginForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    run(async () => {
      const val = ($("#loginTokenInput")?.value || "").trim();
      if (!val) return;
      Store.authToken = val;
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("dataapi_author_token", val);
      }
      await Store.detectMode();
      if (Store.needsLogin) {
        throw new Error("Author Token 无效或已被吊销 (401 Unauthorized)");
      }
      await Store.refresh();
      return "登录成功";
    });
  });
  $("#logoutBtn")?.addEventListener("click", () => run(async () => {
    Store.authToken = "";
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("dataapi_author_token");
    }
    Store.needsLogin = true;
    Store.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
    return "已退出登录";
  }));
}

function bindSettingsActions() {
  $$("[data-settings-tab]").forEach((button) => button.addEventListener("click", () => {
    Store.settingsTab = button.dataset.settingsTab;
    render();
  }));
  $("#saveTokenBtn")?.addEventListener("click", () => run(async () => {
    const input = $("#authTokenInput");
    const token = (input ? input.value : "").trim();
    Store.authToken = token;
    if (typeof localStorage !== "undefined") {
      if (token) localStorage.setItem("dataapi_author_token", token);
      else localStorage.removeItem("dataapi_author_token");
    }
    await Store.loadSettingsData();
    return "Author Token 已保存并重新加载设置";
  }));
  $("#clearTokenBtn")?.addEventListener("click", () => run(async () => {
    Store.authToken = "";
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("dataapi_author_token");
    }
    const input = $("#authTokenInput");
    if (input) input.value = "";
    await Store.loadSettingsData();
    return "Author Token 已清除";
  }));
}

function bindNavigation() {
  $$("[data-section]").forEach((button) => button.addEventListener("click", () => run(async () => {
    await Store.flushIfDirty();
    Store.goSection(button.dataset.section);
  })));
  $$("[data-open-api]").forEach((button) => button.addEventListener("click", () => {
    Store.busy = true;
    run(async () => {
      try {
        await Store.openApi(button.dataset.openApi, button.dataset.openTab || "overview");
      } finally {
        Store.busy = false;
      }
    });
  }));
  $$("[data-open-row]").forEach((row) => {
    const open = () => run(() => Store.openApi(row.dataset.openRow, "overview"));
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter") open();
    });
  });
  $$("[data-tab]").forEach((button) => button.addEventListener("click", () => run(async () => {
    await Store.setTab(button.dataset.tab);
  })));
  $$("[data-filter]").forEach((button) => button.addEventListener("click", () => {
    Store.filter = button.dataset.filter;
    render();
  }));
  $("#apiSearch")?.addEventListener("input", (event) => {
    Store.query = event.target.value;
    render();
    const input = $("#apiSearch");
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });
  $("#newApiBtn")?.addEventListener("click", () => run(async () => {
    await Store.createApi();
    return "新建 SQL API 已创建";
  }));
}

function bindApiActions() {
  $$("[data-action]").forEach((button) => button.addEventListener("click", () => run(() => ActionRegistry.messageFor(button.dataset.action))));
  $("#formatSqlBtn")?.addEventListener("click", () => {
    Store.updateApi({ sql: formatSql(Store.selectedApi.sql) });
    showToast(ActionRegistry.messageFor("format"));
    render();
  });
  $("#addParamBtn")?.addEventListener("click", () => {
    Store.selectedApi.params.push({ name: `param${Store.selectedApi.params.length + 1}`, type: "TEXT", source: "Query", example: "value", required: false });
    Store.markDirty();
    render();
  });
  $("#addFieldBtn")?.addEventListener("click", () => {
    Store.selectedApi.fields.push({ name: `field_${Store.selectedApi.fields.length + 1}`, type: "TEXT", permission: "Allowed" });
    Store.markDirty();
    render();
  });
  $$("[data-delete-param]").forEach((button) => button.addEventListener("click", () => {
    Store.selectedApi.params.splice(Number(button.dataset.deleteParam), 1);
    Store.markDirty();
    render();
  }));
  $$("[data-delete-field]").forEach((button) => button.addEventListener("click", () => {
    Store.selectedApi.fields.splice(Number(button.dataset.deleteField), 1);
    Store.markDirty();
    render();
  }));
  $$("[data-toggle-permission]").forEach((button) => button.addEventListener("click", () => {
    const field = Store.selectedApi.fields[Number(button.dataset.togglePermission)];
    field.permission = field.permission === "Allowed" ? "Denied" : "Allowed";
    Store.markDirty();
    render();
  }));
  $("#runDebugBtn")?.addEventListener("click", () => run(() => Store.runDebug()));
  $("#approveBtn")?.addEventListener("click", () => run(() => Store.approve()));
  $("#requestChangesBtn")?.addEventListener("click", () => run(() => Store.requestChanges()));
  $("#publishBtn")?.addEventListener("click", () => run(() => Store.publish()));
  $("#scheduleBtn")?.addEventListener("click", () => run(() => Store.schedule()));
  $("#rollbackBtn")?.addEventListener("click", () => run(() => Store.rollback()));
  $("#releaseLockBtn")?.addEventListener("click", () => run(() => Store.releaseLock()));
  $("#breakLockBtn")?.addEventListener("click", () => {
    if (!window.confirm("强制解除他人的编辑锁会写入审计记录。确定继续？")) return;
    run(() => Store.breakLock());
  });
}

function bindEditableFields() {
  const api = Store.selectedApi;
  $$("[data-debug-param]").forEach((input) => input.addEventListener("input", (event) => {
    api.params[Number(input.dataset.debugParam)].example = event.target.value;
  }));
  if (Store.isFormLocked()) return;
  $("#apiName")?.addEventListener("input", (event) => Store.updateApi({ name: event.target.value }));
  $("#apiPath")?.addEventListener("input", (event) => Store.updateApi({ path: event.target.value }));
  [["#methodSelect", "method"], ["#operationSelect", "operation"], ["#sourceSelect", "source"], ["#schemaSelect", "schema"], ["#securitySelect", "security"], ["#cacheSelect", "cache"]]
    .forEach(([selector, key]) => $(selector)?.addEventListener("change", (event) => {
      Store.updateApi({ [key]: event.target.value });
      render();
    }));
  $("#sqlEditor")?.addEventListener("input", (event) => {
    Store.updateApi({ sql: event.target.value });
    $("#sqlHighlight").innerHTML = highlightSql(event.target.value);
    $("#sqlGutter").textContent = gutterFor(event.target.value);
    autosizeSql();
  });
  $("#sqlEditor")?.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    event.target.setRangeText("  ", event.target.selectionStart, event.target.selectionEnd, "end");
    event.target.dispatchEvent(new Event("input"));
  });
  $$("[data-param]").forEach((input) => {
    input.addEventListener("input", (event) => {
      api.params[Number(input.dataset.param)][input.dataset.field] = event.target.value;
      Store.markDirty();
    });
    if (input.tagName === "SELECT") input.addEventListener("change", () => render());
  });
  $$("[data-response-field]").forEach((input) => {
    input.addEventListener("input", (event) => {
      api.fields[Number(input.dataset.responseField)][input.dataset.field] = event.target.value;
      Store.markDirty();
    });
    if (input.tagName === "SELECT") input.addEventListener("change", () => render());
  });
  document.onkeydown = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && Store.section === "api") {
      event.preventDefault();
      run(() => Store.save());
    }
  };
}

async function start() {
  $("#app").innerHTML = `<div class="boot">正在加载 DataAPI Studio…</div>`;
  Store.startHeartbeat();
  window.addEventListener("beforeunload", () => Store.releaseHeldLocks());
  try {
    await Store.detectMode();
    if (!Store.needsLogin) {
      await Store.refresh();
    }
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
