/* DataAPI Studio workbench
   IA: 工作台 / API / 治理 / 设置
   All rules live in the Studio Kernel; this file renders views and talks to /api & /manage. */

function csrfFromCookie() {
  if (typeof document === "undefined") return "";
  const entry = String(document.cookie || "")
    .split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith("dataapi_session_csrf="));
  return entry ? decodeURIComponent(entry.slice("dataapi_session_csrf=".length)) : "";
}

function storedToken() {
  return (typeof localStorage !== "undefined" && localStorage.getItem("dataapi_author_token")) || "";
}

function persistToken(token) {
  if (typeof localStorage === "undefined") return;
  if (token) localStorage.setItem("dataapi_author_token", token);
  else localStorage.removeItem("dataapi_author_token");
}

async function fetchJson(url, { method = "GET", headers = {}, body, credentials, keepalive, fallbackError } = {}) {
  const opts = { method, headers: { ...headers } };
  if (credentials) opts.credentials = credentials;
  if (keepalive) opts.keepalive = true;
  if (body !== undefined) {
    if (!opts.headers["Content-Type"]) opts.headers["Content-Type"] = "application/json";
    opts.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(url, opts);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  if (!response.ok) {
    const error = new Error((data && data.message) || (fallbackError ? fallbackError(response.status) : response.statusText));
    error.code = data && data.code;
    error.status = response.status;
    error.messages = data && data.messages;
    error.details = data && data.details;
    error.data = data;
    throw error;
  }
  return data;
}

const SETTINGS_RESOURCE_PATHS = {
  accounts: "/accounts",
  tokens: "/tokens",
  datasources: "/datasources",
  consumers: "/consumers",
  bindings: "/bindings",
  invocations: "/invocations",
  invocationsSummary: "/invocations/summary",
  audit: "/audit",
  settings: "/settings"
};

function toReadResultState(error) {
  const status = error && error.status ? error.status : 0;
  return { state: status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "error", status, message: error.message };
}

const Store = {
  apis: [],
  selected: null,
  selectedId: null,
  section: "workbench",
  tab: "overview",
  settingsTab: "status",
  authToken: storedToken(),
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
  csrfToken: "",
  loginProviders: [],
  loginError: null,
  loginBusy: false,
  deviceCode: "",
  deviceStatus: null,
  environment: "prod",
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
  candidates: [],
  debugView: "table",
  debugSnippetTab: "curl",
  diffOnlyChanged: false,
  govSearch: "",
  cmdOpen: false,
  cmdQuery: "",
  cmdIndex: 0,
  sessionGeneration: 0,
  compatibilityAck: false,
  compatibilityAckNote: "",
  emergencyRevocation: false,
  emergencyRevocationReason: "",
  acceptanceReport: null,
  acceptanceBusy: false,
  writeTicketMaxRows: "50",
  writeTicketReason: "",
  writeTicketBusy: false,
  authoringDatasources: [],
  schemaState: { loading: false, dataSourceId: "", tables: [], error: "" },
  lastIssuedCredential: null,
  dsForm: { id: "", name: "", dialect: "postgresql", environment: "prod", host: "127.0.0.1", port: "5432", database: "", user: "", password: "" },
  consumerForm: { name: "", kind: "agent", team: "" },
  bindingForm: { consumerId: "", apiId: "", environment: "prod", allowedFields: "", rateLimitPerMin: "120" },
  playground: { credential: "", delegatedToken: "", cursor: "", busy: false, channel: "", status: "", traceparent: "", nextCursor: null, body: null, error: "" },
  readState: { apis: null, candidates: null, audit: null },

  get selectedApi() {
    return this.selected || emptySelected();
  },
  get actor() {
    return this.session.actor || "";
  },
  visibleApis() {
    const query = this.query.trim().toLowerCase();
    const awaitingSet = new Set(this.pendingReview().map((p) => p.id));
    return this.apis.filter((api) => {
      let matchesFilter = true;
      if (this.filter === "published") matchesFilter = Boolean(api.hasActiveRelease || api.activeReleaseNo > 0 || api.status === "Published");
      else if (this.filter === "review") matchesFilter = api.status === "Review" || awaitingSet.has(api.id);
      else if (this.filter === "draft") matchesFilter = api.status === "Draft" && !api.hasActiveRelease && !(api.activeReleaseNo > 0);
      else if (this.filter === "high") matchesFilter = api.risk === "High";
      else if (this.filter !== "all") matchesFilter = String(api.status || "").toLowerCase() === this.filter;
      const matchesQuery = !query || `${api.name} ${api.id || ""} ${api.path} ${api.group} ${api.owner || ""}`.toLowerCase().includes(query);
      return matchesFilter && matchesQuery;
    });
  },
  pendingReview() {
    if (this.session.mode !== "server") return this.apis.filter((api) => api.status === "Review");
    const awaiting = new Set((this.candidates || []).filter((c) => c.state === "AwaitingApproval").map((c) => c.apiId));
    const fromCandidates = this.apis.filter((api) => awaiting.has(api.id));
    return fromCandidates.length ? fromCandidates : this.apis.filter((api) => api.status === "Review");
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
  serverRoles() {
    return Array.isArray(this.session.roles) ? this.session.roles : [];
  },
  hasAnyRole(list) {
    const roles = this.serverRoles();
    return list.some((role) => roles.includes(role));
  },
  canDebug() {
    return this.session.mode !== "server" || this.hasAnyRole(["developer-owner", "api-admin", "platform-admin"]);
  },
  canPublish() {
    return this.session.mode !== "server" || this.hasAnyRole(["developer-owner", "api-admin", "platform-admin"]);
  },
  canReview() {
    return this.session.mode !== "server" || this.hasAnyRole(["reviewer", "api-admin", "platform-admin"]);
  },
  canAuthor() {
    return this.session.mode !== "server" || this.hasAnyRole(["developer-owner", "platform-admin"]);
  },
  canEmergencyOverride() {
    return this.session.mode === "server" && this.hasAnyRole(["api-admin", "platform-admin"]);
  },
  isAuditorOnly() {
    if (this.session.mode !== "server" || this.hasAnyRole(["platform-admin", "api-admin"])) return false;
    return this.hasAnyRole(["auditor"]);
  },
  settingsResource(key) {
    return (this.settingsData && this.settingsData[key]) || null;
  },
  settingsValue(key) {
    const resource = this.settingsResource(key);
    return resource && resource.state === "ok" ? resource.data : null;
  },
  newSession() {
    this.sessionGeneration += 1;
    Object.assign(this, {
      apis: [],
      candidates: [],
      recentAudit: [],
      selected: null,
      selectedId: null,
      heldLockIds: new Set(),
      foreignLock: null,
      lockError: null,
      settingsData: null,
      environment: "prod",
      settingsForbidden: false,
      settingsLoading: false,
      compatibilityAck: false,
      compatibilityAckNote: "",
      emergencyRevocation: false,
      emergencyRevocationReason: "",
      acceptanceReport: null,
      acceptanceBusy: false,
      readState: { apis: null, candidates: null, audit: null }
    });
    return this.sessionGeneration;
  },
  isCurrentSession(generation) {
    return generation === this.sessionGeneration;
  },
  async manageApi(pathname, { method = "GET", body } = {}) {
    const token = this.authToken || storedToken();
    const headers = {};
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    } else {
      const csrf = this.csrfToken || csrfFromCookie();
      if (csrf && method !== "GET") headers["X-CSRF-Token"] = csrf;
    }
    return fetchJson(`/manage${pathname}`, { method, headers, body, credentials: "same-origin" });
  },
  async readManageState(path) {
    try {
      return { state: "ok", status: 200, data: await this.manageApi(path) };
    } catch (error) {
      return toReadResultState(error);
    }
  },
  async api(pathname, { method = "GET", body, keepalive } = {}) {
    return fetchJson(`/api${pathname}`, { method, body, keepalive });
  },
  async detectMode() {
    const generation = this.sessionGeneration;
    const isCurrent = () => this.isCurrentSession(generation);
    const mode = typeof window !== "undefined" ? window.__DATAAPI_MODE__ : null;
    const token = this.authToken || storedToken();
    const resolveServer = async (defaultNeedsLogin) => {
      this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
      this.needsLogin = defaultNeedsLogin;
      if (!token) {
        if (mode === "server" && (await this.tryCookieSession(isCurrent))) return "server";
        return "server";
      }
      try {
        const res = await fetch("/manage/whoami", { headers: { Authorization: `Bearer ${token}` } });
        if (!isCurrent()) return this.session.mode;
        if (res.status === 200) {
          const whoami = await res.json();
          this.session = { actor: whoami.id, roles: whoami.roles || [], team: whoami.team || "default", mode: "server", verified: true };
          this.needsLogin = false;
          return "server";
        }
        if (res.status === 401 || res.status === 403) {
          this.needsLogin = true;
          return "server";
        }
      } catch {}
      if (!isCurrent()) return this.session.mode;
      if (mode === "server") this.needsLogin = true;
      return "server";
    };

    if (mode === "server") return resolveServer(true);

    try {
      const res = await fetch("/api/session");
      if (!isCurrent()) return this.session.mode;
      if (res.status === 200) {
        this.session = { ...(await res.json()), mode: "local", verified: false };
        this.needsLogin = false;
        return "local";
      }
    } catch {}
    if (!isCurrent()) return this.session.mode;
    if (mode === "local") {
      this.session = { actor: "local-user", mode: "local", verified: false };
      this.needsLogin = false;
      return "local";
    }
    return resolveServer(!token);
  },
  async tryCookieSession(isCurrent = () => true) {
    try {
      const res = await fetch("/manage/auth/session", { credentials: "same-origin" });
      if (!isCurrent() || res.status !== 200) return false;
      const data = await res.json();
      this.session = { actor: data.id, roles: data.roles || [], team: data.team || "default", mode: "server", verified: true };
      this.csrfToken = csrfFromCookie();
      if (Array.isArray(data.providers)) this.loginProviders = data.providers;
      this.needsLogin = false;
      return true;
    } catch {
      return false;
    }
  },
  async loadProviders() {
    try {
      const res = await fetch("/auth/providers", { credentials: "same-origin" });
      if (!res.ok) return this.loginProviders;
      const data = await res.json();
      this.loginProviders = Array.isArray(data.providers) ? data.providers : [];
    } catch {
      this.loginProviders = this.loginProviders || [];
    }
    return this.loginProviders;
  },
  async sessionLogin(providerId, payload) {
    const data = await fetchJson(`/auth/login/${encodeURIComponent(providerId)}`, {
      method: "POST",
      credentials: "same-origin",
      body: payload,
      fallbackError: (status) => `登录失败 (${status})`
    });
    this.csrfToken = (data && data.csrfToken) || csrfFromCookie();
    return data;
  },
  async authPost(pathname, body) {
    const csrf = this.csrfToken || csrfFromCookie();
    return fetchJson(pathname, {
      method: "POST",
      headers: csrf ? { "X-CSRF-Token": csrf } : {},
      credentials: "same-origin",
      body: body || {}
    });
  },
  async deviceApprove(userCode) {
    return this.authPost("/auth/device/approve", { userCode });
  },
  async authorizationStart(providerId) {
    const res = await fetch(`/auth/login/${encodeURIComponent(providerId)}/start`, { credentials: "same-origin" });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.authorizeUrl) {
      throw new Error((data && data.message) || `无法开始 ${providerId} 授权登录`);
    }
    return data.authorizeUrl;
  },
  eventStreamAbort: null,
  eventStreamRefreshTimer: null,
  connectEventStream() {
    if (this.session.mode !== "server" || this.needsLogin || typeof fetch !== "function" || typeof AbortController !== "function") return;
    if (this.eventStreamAbort) return;
    const ctrl = new AbortController();
    this.eventStreamAbort = ctrl;
    const generation = this.sessionGeneration;
    const headers = this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {};
    (async () => {
      try {
        const res = await fetch("/manage/events", { headers, credentials: "same-origin", signal: ctrl.signal });
        if (!res.ok || !res.body || typeof res.body.getReader !== "function") return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (!ctrl.signal.aborted && this.isCurrentSession(generation)) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let sepIdx;
          while ((sepIdx = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, sepIdx);
            buf = buf.slice(sepIdx + 2);
            if (/^event:\s*domain$/m.test(frame)) {
              if (this.eventStreamRefreshTimer) clearTimeout(this.eventStreamRefreshTimer);
              this.eventStreamRefreshTimer = setTimeout(() => {
                this.eventStreamRefreshTimer = null;
                if (!this.isCurrentSession(generation) || this.needsLogin) return;
                const activeTag = typeof document !== "undefined" && document.activeElement ? document.activeElement.tagName : "";
                const typing = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";
                if (this.dirty || typing || this.section === "settings") {
                  if (this.dirty) showToast("检测到远端变更，保存或刷新后可查看最新状态");
                } else {
                  this.refresh().then(() => render()).catch(() => {});
                }
              }, 300);
            }
          }
        }
      } catch {
        // Silent teardown on logout/navigation/abort
      } finally {
        if (this.eventStreamAbort === ctrl) this.eventStreamAbort = null;
      }
    })();
  },
  disconnectEventStream() {
    if (this.eventStreamRefreshTimer) {
      clearTimeout(this.eventStreamRefreshTimer);
      this.eventStreamRefreshTimer = null;
    }
    if (this.eventStreamAbort) {
      try { this.eventStreamAbort.abort(); } catch {}
      this.eventStreamAbort = null;
    }
  },
  async sessionLogout() {
    const csrf = this.csrfToken || csrfFromCookie();
    await fetch("/manage/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: csrf ? { "X-CSRF-Token": csrf } : {}
    }).catch(() => {});
    this.csrfToken = "";
  },
  async loadSettingsData() {
    if (this.session.mode !== "server") {
      this.settingsData = null;
      this.settingsLoading = false;
      return;
    }
    this.settingsForbidden = false;
    this.settingsError = null;
    if (!this.hasAnyRole(["platform-admin", "api-admin", "auditor"])) {
      this.settingsForbidden = true;
      this.settingsData = null;
      this.settingsLoading = false;
      return;
    }
    const generation = this.sessionGeneration;
    this.settingsData = null;
    this.settingsLoading = true;
    const entries = await Promise.all(
      Object.entries(SETTINGS_RESOURCE_PATHS).map(async ([key, path]) => [key, await this.readManageState(path)])
    );
    if (!this.isCurrentSession(generation)) return;
    this.settingsData = Object.fromEntries(entries);
    this.settingsLoading = false;
  },
  async reloadSettingsResources(keys) {
    if (this.session.mode !== "server" || this.settingsForbidden) return;
    const generation = this.sessionGeneration;
    const requested = (Array.isArray(keys) ? keys : [keys])
      .map((key) => (key === "status" ? "settings" : key))
      .filter((key) => SETTINGS_RESOURCE_PATHS[key]);
    const entries = await Promise.all(
      requested.map(async (key) => [key, await this.readManageState(SETTINGS_RESOURCE_PATHS[key])])
    );
    if (!this.isCurrentSession(generation)) return;
    this.settingsData = { ...(this.settingsData || {}), ...Object.fromEntries(entries) };
  },
  async reloadSettingsResource(tabKey) {
    return this.reloadSettingsResources(tabKey === "consumers" ? ["consumers", "bindings"] : [tabKey]);
  },
  fail(error) {
    if (error && error.code === "SQLAPI_PUBLISH_NEEDS_APPROVAL") return "高风险 API 需要审批后才能发布";
    if (error && error.code === "SQLAPI_APPROVAL_STALE") return "审批已失效：修改内容与已审批内容不一致，请重新审批";
    if (error && error.code === "SQLAPI_COMPATIBILITY_MIGRATION_REQUIRED") return "破坏性变更需要确认调用方迁移后再发布";
    if (error && error.code === "SQLAPI_COMPATIBILITY_PARALLEL_VERSION_REQUIRED") return "不兼容变更影响多方或契约类型，请并行发布新版本";
    if (error && error.code === "SQLAPI_ACCEPTANCE_FAILED") return "必须先运行并通过当前版本的 HTTP + MCP 验收示例";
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
    const generation = this.sessionGeneration;
    if (this.session.mode === "server") {
      const [apisRead, candidatesRead, auditRead] = await Promise.all([
        this.readManageState("/apis"),
        this.readManageState("/candidates"),
        this.readManageState("/audit")
      ]);
      if (!this.isCurrentSession(generation)) return;
      this.readState = { apis: apisRead, candidates: candidatesRead, audit: auditRead };
      this.apis = apisRead.state === "ok"
        ? (apisRead.data || []).map((a) => ({
            ...a,
            name: a.name || a.id,
            status: a.status || (a.hasActiveRelease || a.activeRelease ? "Published" : "Draft"),
            risk: a.risk || "Low",
            operation: a.operation || "SELECT",
            method: a.method || "GET",
            version: a.version ?? a.activeReleaseNo ?? 0,
            owner: a.owner || a.ownerTeam || ""
          }))
        : [];
      this.candidates = candidatesRead.state === "ok"
        ? (candidatesRead.data || []).map((c) => ({ id: c.id, apiId: c.apiId, state: c.state, definitionHash: c.definitionHash, proposedBy: c.proposedBy }))
        : [];
      this.recentAudit = auditRead.state === "ok"
        ? (auditRead.data || []).map((ev) => ({
            apiId: ev.targetType === "api" ? ev.targetId : ev.apiId || "",
            targetType: ev.targetType || "",
            targetId: ev.targetId || "",
            name: ev.targetId || ev.summary || ev.action,
            summary: ev.summary || "",
            action: ev.action,
            actor: ev.actorId,
            at: ev.at
          }))
        : [];
      Object.assign(this, { packages: [], policies: [], errorCodes: [], govError: false });
      if (apisRead.state === "unauthorized" || candidatesRead.state === "unauthorized" || auditRead.state === "unauthorized") {
        throw new Error("认证失效，请重新登录");
      }
      if (this.selectedId && !this.selected?.isNewDraft && !this.apis.some((api) => api.id === this.selectedId)) {
        this.selectedId = null;
        this.selected = null;
        if (this.section === "api") this.section = "apis";
      }
      if (this.canAuthor()) {
        const dsRes = await this.readManageState("/authoring/datasources");
        if (this.isCurrentSession(generation) && dsRes.state === "ok" && Array.isArray(dsRes.data)) {
          this.authoringDatasources = dsRes.data;
        }
      }
      if (this.selectedId && !this.selected?.isNewDraft) await this.loadSelected();
      return;
    }

    const [apis, audit, session] = await Promise.all([
      this.api("/apis"),
      this.api("/audit?limit=20").catch(() => []),
      this.api("/session").catch(() => this.session)
    ]);
    if (!this.isCurrentSession(generation)) return;
    this.apis = apis || [];
    this.recentAudit = audit || [];
    this.session = session || this.session;
    try {
      const [packages, policies, errorCodes] = await Promise.all([
        this.api("/gov/packages"),
        this.api("/gov/policies"),
        this.api("/gov/errors")
      ]);
      Object.assign(this, { packages: packages || [], policies: policies || [], errorCodes: errorCodes || [], govError: false });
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
    const generation = this.sessionGeneration;
    if (this.session.mode === "server") {
      const loaded = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}`);
      if (!this.isCurrentSession(generation)) return;
      const candidates = loaded.candidates || [];
      const openCandidate = [...candidates].reverse().find((c) => ["Proposed", "Ready", "AwaitingApproval", "ChangesRequested"].includes(c.state)) || null;
      const def =
        (openCandidate && openCandidate.definition) ||
        (loaded.activeRelease && loaded.activeRelease.definition) ||
        (candidates.length && candidates[candidates.length - 1].definition) ||
        { api: { id: this.selectedId, name: this.selectedId }, sql: "SELECT 1;", params: [], fields: [] };
      let approvalsRead = { state: "ok", status: 200, data: [] };
      let impactRead = { state: "ok", status: 200, data: null };
      let candidateState = openCandidate ? openCandidate.state : null;
      let latestCandidate = openCandidate;
      if (openCandidate) {
        const [detailRes, impactRes] = await Promise.all([
          this.readManageState(`/candidates/${encodeURIComponent(openCandidate.id)}`),
          this.readManageState(`/candidates/${encodeURIComponent(openCandidate.id)}/impact`)
        ]);
        if (!this.isCurrentSession(generation)) return;
        approvalsRead = detailRes.state === "ok"
          ? { state: "ok", status: 200, data: (detailRes.data && detailRes.data.approvals) || [] }
          : detailRes;
        if (detailRes.state === "ok" && detailRes.data && detailRes.data.candidate) {
          latestCandidate = detailRes.data.candidate;
          if (latestCandidate.state) candidateState = latestCandidate.state;
        }
        impactRead = impactRes;
      }
      const approvals = approvalsRead.state === "ok" ? approvalsRead.data : [];
      this.acceptanceReport = (latestCandidate && latestCandidate.acceptanceReport) || null;
      const isWriteTarget = isWriteApi({ kind: def.api?.kind || (def.api?.upstream ? "http-upstream" : "sql-read"), operation: def.api?.operation || "SELECT" });
      let writeTicketsRead = null;
      let writeTickets = [];
      if (isWriteTarget) {
        writeTicketsRead = await this.readManageState(`/apis/${encodeURIComponent(this.selectedId)}/write-tickets`);
        if (!this.isCurrentSession(generation)) return;
        writeTickets = writeTicketsRead.state === "ok" && Array.isArray(writeTicketsRead.data?.tickets) ? writeTicketsRead.data.tickets : [];
      }
      this.selected = {
        id: this.selectedId,
        name: loaded.api?.name || this.selectedId,
        description: def.api?.description || loaded.api?.description || "",
        path: def.api?.path || `/${this.selectedId}`,
        method: def.api?.method || "GET",
        operation: def.api?.operation || "SELECT",
        source: def.api?.dataSource || "default",
        kind: def.api?.kind || (def.api?.upstream ? "http-upstream" : "sql-read"),
        toolset: def.api?.toolset || "",
        upstream: def.api?.upstream ? { method: def.api.upstream.method || "GET", url: def.api.upstream.url || "" } : { method: "GET", url: "" },
        python: def.api?.python || def.python || "",
        limits: def.api?.limits ? { ...def.api.limits } : {},
        pagination: def.api?.pagination ? structuredClone(def.api.pagination) : null,
        agentic: normalizeAgenticState(def.api?.agentic),
        sql: def.sql || "",
        params: def.params || [],
        fields: def.fields || [],
        acceptanceCases: Array.isArray(loaded.api?.acceptanceCases) ? structuredClone(loaded.api.acceptanceCases) : [],
        writeTickets,
        writeTicketsRead,
        status: loaded.api?.status || (loaded.activeRelease ? "Published" : "Draft"),
        version: loaded.activeRelease?.releaseNo ?? loaded.api?.activeReleaseNo ?? 0,
        risk: def.risk || "Low",
        owner: loaded.api?.owner || loaded.api?.ownerTeam,
        activeRelease: loaded.activeRelease,
        candidates,
        openCandidate: latestCandidate,
        review: {
          approved: approvalsRead.state === "ok" ? approvals.some((a) => a.decision === "approve") : null,
          changesRequested: approvalsRead.state === "ok" ? approvals.some((a) => a.decision === "request-changes") : null,
          scheduled: false,
          candidateState,
          approvals,
          approvalsRead,
          impact: impactRead
        }
      };
      const baseReleases = Array.isArray(loaded.baseReleases) ? loaded.baseReleases : [];
      const baseRelease = openCandidate && openCandidate.baseReleaseNo
        ? baseReleases.find((r) => String(r.releaseNo) === String(openCandidate.baseReleaseNo)) || null
        : null;
      const compareBase = baseRelease ? releaseSnapshot(baseRelease) : null;
      if (compareBase && snapshotHasContent(compareBase)) {
        this.selected.compareBase = compareBase;
        this.selected.versionHistory = [compareBase];
        this.selected.snapshots = this.selected.versionHistory;
      }
      this.foreignLock = null;
      return;
    }
    const loaded = await this.api(`/apis/${encodeURIComponent(this.selectedId)}`);
    if (!this.isCurrentSession(generation)) return;
    this.selected = flattenLoaded(this.selectedId, loaded);
    try {
      const diff = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/diff`);
      const previous = flattenSnapshot(diff && diff.previous);
      if (snapshotHasContent(previous)) {
        this.selected.versionHistory = [previous];
        this.selected.snapshots = this.selected.versionHistory;
        this.selected.compareBase = previous;
      }
    } catch {}
    await this.syncLock(loaded.lock);
  },
  async syncLock(lock) {
    if (this.session.mode === "server") {
      this.foreignLock = null;
      return;
    }
    if (this.heldLockIds.has(this.selectedId) || !lockIsActive(lock)) {
      this.foreignLock = null;
      return;
    }
    if (lock.holder !== this.actor) {
      this.foreignLock = lock;
      return;
    }
    try {
      await this.api(`/locks/${encodeURIComponent(this.selectedId)}/acquire`, { method: "POST" });
      this.heldLockIds.add(this.selectedId);
      this.foreignLock = null;
    } catch (error) {
      this.foreignLock = (error && error.details) || lock;
    }
  },
  async ensureLock() {
    if (this.session.mode === "server") return;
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
    if (this.session.mode === "server") return;
    await this.ensureLock();
    const api = this.selectedApi;
    await this.api(`/apis/${encodeURIComponent(api.id)}`, { method: "PUT", body: definitionBody(api) });
    this.dirty = false;
  },
  async flushIfDirty() {
    if (this.session.mode === "server") return;
    if (this.dirty) await this.persistDefinition();
  },
  async goSection(section) {
    this.section = section;
    if (section === "settings") await this.loadSettingsData();
    else if (section === "workbench") await this.refresh();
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
      Object.assign(this, {
        selectedId: id,
        section: "api",
        tab,
        validation: resetValidation(),
        debugState: resetDebug(),
        compatibilityAck: false,
        compatibilityAckNote: "",
        emergencyRevocation: false,
        emergencyRevocationReason: "",
        acceptanceReport: null,
        writeTicketMaxRows: "50",
        writeTicketReason: "",
        writeTicketBusy: false,
        schemaState: { loading: false, dataSourceId: "", tables: [], error: "" },
        playground: { ...this.playground, cursor: "", nextCursor: null, body: null, error: "", status: "", traceparent: "", channel: "" },
        foreignLock: null
      });
      await this.loadSelected();
    } finally {
      this.busy = false;
    }
  },
  async selectApi(id) {
    return this.openApi(id, "overview");
  },
  async setTab(tab) {
    if (tab !== "review" && tab !== this.tab) await this.flushIfDirty();
    this.tab = tab;
  },
  updateApi(patch) {
    Object.assign(this.selectedApi, patch);
    this.markDirty();
  },
  markDirty() {
    this.dirty = true;
    if (this.session.mode !== "local") return;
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
      if (this.session.mode === "server") {
        if (!this.canAuthor()) return "当前角色无编写权限";
        const suffix = this.apis.length + 1;
        const draftId = `new-api-${suffix}`;
        const defaultDs = (this.authoringDatasources && this.authoringDatasources[0]?.id) || "default";
        this.selected = {
          ...emptySelected(),
          isNewDraft: true,
          id: draftId,
          name: `新建 SQL API ${suffix}`,
          path: `/v1/new-api-${suffix}`,
          source: defaultDs,
          owner: this.actor || "author",
          sql: "",
          params: [],
          fields: []
        };
        Object.assign(this, {
          selectedId: draftId,
          section: "api",
          tab: "author",
          foreignLock: null,
          validation: resetValidation(),
          debugState: resetDebug(),
          schemaState: { loading: false, dataSourceId: "", tables: [], error: "" },
          dirty: true
        });
        return "已新建服务端草稿，编写完成后点击提交候选版本";
      }
      await this.flushIfDirty();
      const created = await this.api("/apis", { method: "POST", body: defaultCreateInput(this.apis.length + 1) });
      this.heldLockIds.add(created.id);
      Object.assign(this, {
        selectedId: created.id,
        section: "api",
        tab: "author",
        foreignLock: null,
        validation: resetValidation(),
        debugState: resetDebug()
      });
      await this.refresh();
      this.dirty = true;
    } finally {
      this.busy = false;
    }
  },
  async save() {
    try {
      if (!this.canAuthor()) return "当前角色无编写权限";
      if (this.session.mode === "server") {
        const api = this.selectedApi;
        const cleanId = String(api.id || "").trim();
        if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(cleanId)) {
          return "API ID 需满足小写字母/数字开头，3-64 位且仅含 a-z、0-9、-";
        }
        const def = buildServerDefinition({ ...api, id: cleanId });
        const result = await this.manageApi(`/apis/${encodeURIComponent(cleanId)}/candidates`, {
          method: "POST",
          body: { definition: def }
        });
        this.dirty = false;
        this.selectedId = cleanId;
        if (this.selected) this.selected.isNewDraft = false;
        await this.refresh();
        return `已提交候选版本 ${result?.candidate?.id || ""}`.trim();
      }
      await this.persistDefinition();
      await this.refresh();
      return "草稿已保存";
    } catch (error) {
      return this.fail(error);
    }
  },
  async validate() {
    try {
      if (!this.canAuthor()) return "当前角色无编写权限";
      if (this.session.mode === "server") {
        const result = await this.manageApi("/validate", {
          method: "POST",
          body: { definition: buildServerDefinition(this.selectedApi) }
        });
        this.validation = { status: result.status || (result.valid ? "Passed" : "Failed"), messages: result.messages || [] };
        return this.validation.status === "Passed" ? "验证通过" : "验证未通过";
      }
      await this.flushIfDirty();
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/validate`, { method: "POST" });
      this.validation = { status: result.status, messages: result.messages || [] };
      return result.status === "Passed" ? "验证通过" : "验证未通过";
    } catch (error) {
      if (error.code === "SQLAPI_VALIDATION_FAILED") {
        this.validation = { status: "Failed", messages: error.messages || (error.message ? [error.message] : []) };
        return "验证未通过";
      }
      return this.fail(error);
    }
  },
  async inferFromSql() {
    const api = this.selectedApi;
    if (!api) return "请先选择或新建 API";
    let placeholders = [];
    let outputColumns = [];
    if (this.session.mode === "server") {
      try {
        const res = await this.manageApi("/validate", {
          method: "POST",
          body: { definition: buildServerDefinition(api) }
        });
        placeholders = Array.isArray(res?.inferred?.placeholders) ? res.inferred.placeholders : [];
        outputColumns = Array.isArray(res?.inferred?.outputColumns) ? res.inferred.outputColumns : [];
      } catch {
        const fallback = inferSqlContractClient(api.sql);
        placeholders = fallback.placeholders;
        outputColumns = fallback.outputColumns;
      }
    } else {
      const localRes = inferSqlContractClient(api.sql);
      placeholders = localRes.placeholders;
      outputColumns = localRes.outputColumns;
    }
    const existingParams = new Set((api.params || []).map((p) => p.name));
    const existingFields = new Set((api.fields || []).map((f) => f.name));
    let addedParams = 0;
    let addedFields = 0;
    if (!Array.isArray(api.params)) api.params = [];
    if (!Array.isArray(api.fields)) api.fields = [];
    const defaultSrc = String(api.method || "GET").toUpperCase() === "GET" ? "Query" : "Body";
    for (const p of placeholders) {
      if (!existingParams.has(p)) {
        api.params.push({ name: p, type: "TEXT", source: defaultSrc, example: "", required: true });
        existingParams.add(p);
        addedParams += 1;
      }
    }
    for (const col of outputColumns) {
      if (!existingFields.has(col)) {
        api.fields.push({ name: col, type: "TEXT", permission: "Allowed" });
        existingFields.add(col);
        addedFields += 1;
      }
    }
    if (addedParams > 0 || addedFields > 0) this.markDirty();
    return `已同步提取 ${addedParams} 个参数、${addedFields} 个回传字段`;
  },
  async loadSchema(dsId = null) {
    if (this.session.mode !== "server") return "仅服务端模式支持探查表结构";
    const targetDs = String(dsId || this.selectedApi.source || "").trim();
    if (!targetDs) return "请先选择数据源";
    this.schemaState = { loading: true, dataSourceId: targetDs, tables: [], error: "" };
    render();
    try {
      const res = await this.manageApi(`/datasources/${encodeURIComponent(targetDs)}/schema`);
      this.schemaState = { loading: false, dataSourceId: targetDs, tables: Array.isArray(res?.tables) ? res.tables : [], error: "" };
      return `已加载 ${this.schemaState.tables.length} 张表结构`;
    } catch (error) {
      this.schemaState = { loading: false, dataSourceId: targetDs, tables: [], error: error.message || "加载失败" };
      return this.fail(error);
    }
  },
  async runDebug() {
    this.tab = "debug";
    if (!this.canDebug()) return "当前角色无调试权限";
    const generation = this.sessionGeneration;
    const params = Object.fromEntries((this.selectedApi.params || []).map((p) => [p.name, p.example]));
    if (this.session.mode === "server") {
      try {
        const result = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}/debug`, { method: "POST", body: { params } });
        if (!this.isCurrentSession(generation)) return "会话已切换，调试结果已丢弃";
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
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/debug`, { method: "POST", body: { params } });
      this.debugState = { status: result.status, time: result.time, rows: result.rows, cache: result.cache, resultRows: result.resultRows || [] };
      return `调试完成：${String(result.time || "").replace(" ", "")}，${result.rows} 行`;
    } catch (error) {
      if (error.code === "SQLAPI_VALIDATION_FAILED" || error.code === "SQLAPI_FIELD_DENIED") {
        this.debugState = { status: "Blocked", time: "-", rows: "0", cache: "-", resultRows: [] };
        if (error.code === "SQLAPI_VALIDATION_FAILED") {
          this.validation = { status: "Failed", messages: error.messages || (error.message ? [error.message] : []) };
          return "调试被验证问题阻止";
        }
      }
      return this.fail(error);
    }
  },
  async candidateAction(action, decision, emptyMsg, okMsg) {
    try {
      if (this.session.mode === "server") {
        if (!this.canReview()) return "当前角色无审批权限";
        const candidate = this.selected && this.selected.openCandidate;
        if (!candidate) return emptyMsg;
        await this.manageApi(`/candidates/${encodeURIComponent(candidate.id)}/${action}`, { method: "POST", body: { decision } });
      } else {
        await this.api(`/apis/${encodeURIComponent(this.selectedId)}/${action}`, { method: "POST" });
      }
      await this.refresh();
      return okMsg;
    } catch (error) {
      return this.fail(error);
    }
  },
  approve() {
    return this.candidateAction("approve", "approve", "没有待审的候选版本", "发布评审已通过");
  },
  requestChanges() {
    return this.candidateAction("request-changes", "request-changes", "没有待审的候选版本", "已要求修改");
  },
  async publish() {
    try {
      if (this.session.mode === "server") {
        if (!this.canPublish()) return "当前角色无发布权限";
        const candidate = this.selected && this.selected.openCandidate;
        if (!candidate) return "没有可发布的候选版本";
        const payload = { environment: this.environment || "prod" };
        if (this.compatibilityAck) {
          payload.compatibilityAck = { acknowledged: true, note: (this.compatibilityAckNote || "").trim() || null };
        }
        if (this.emergencyRevocation) {
          payload.emergencyRevocation = { enabled: true, reason: (this.emergencyRevocationReason || "").trim() };
        }
        const result = await this.manageApi(`/candidates/${encodeURIComponent(candidate.id)}/activate`, {
          method: "POST",
          body: payload
        });
        this.compatibilityAck = false;
        this.compatibilityAckNote = "";
        this.emergencyRevocation = false;
        this.emergencyRevocationReason = "";
        await this.refresh();
        const relNo =
          result &&
          ((result.release && (result.release.releaseNo ?? result.release.version)) ??
            result.releaseNo ??
            result.version);
        return relNo !== undefined ? `已发布 v${relNo}` : "已发布";
      }
      await this.flushIfDirty();
      await this.ensureLock();
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/publish`, { method: "POST" });
      await this.refresh();
      return `已发布 v${result.version}`;
    } catch (error) {
      return this.fail(error);
    }
  },
  async saveAcceptanceCases() {
    if (this.session.mode !== "server" || !this.selectedId) return "仅服务端模式支持保存验收示例";
    const cases = Array.isArray(this.selectedApi.acceptanceCases) ? this.selectedApi.acceptanceCases : [];
    await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}/acceptance-cases`, {
      method: "PUT",
      body: { cases }
    });
    await this.loadSelected();
    return `已保存 ${cases.length} 组验收示例`;
  },
  async runAcceptance(candidateId = null) {
    if (this.session.mode !== "server" || !this.selectedId) return "仅服务端模式支持运行验收示例";
    this.acceptanceBusy = true;
    render();
    try {
      const targetCand = candidateId || (this.selected && this.selected.openCandidate && this.selected.openCandidate.id) || null;
      const endpoint = targetCand
        ? `/candidates/${encodeURIComponent(targetCand)}/acceptance-run`
        : `/apis/${encodeURIComponent(this.selectedId)}/acceptance-run`;
      const report = await this.manageApi(endpoint, {
        method: "POST",
        body: { environment: this.environment || "prod" }
      });
      this.acceptanceReport = report;
      await this.loadSelected();
      return report.passed
        ? `验收通过：${report.passedCases}/${report.totalCases}（HTTP + MCP）`
        : `验收未通过：${report.failedCases}/${report.totalCases} 项失败`;
    } finally {
      this.acceptanceBusy = false;
    }
  },
  async issueWriteTicket() {
    if (this.session.mode !== "server" || !this.selectedId) return "仅服务端模式支持签发批量写入审批单";
    if (!this.canReview()) return "当前角色无审批权限";
    const maxEstimatedRows = Math.floor(Number(this.writeTicketMaxRows));
    if (!Number.isInteger(maxEstimatedRows) || maxEstimatedRows < 1) {
      return "最大预估影响行数必须是大于 0 的整数";
    }
    const reason = String(this.writeTicketReason || "").trim();
    if (reason.length < 8) {
      return "审批理由至少需要 8 个字符";
    }
    this.writeTicketBusy = true;
    render();
    try {
      const ticket = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}/write-tickets`, {
        method: "POST",
        body: { environment: this.environment || "prod", maxEstimatedRows, reason }
      });
      this.writeTicketReason = "";
      await this.loadSelected();
      return `已签发审批单 ${ticket.ticketId}`;
    } finally {
      this.writeTicketBusy = false;
    }
  },
  async revokeWriteTicket(ticketId) {
    if (this.session.mode !== "server" || !ticketId) return "仅服务端模式支持撤销审批单";
    if (!this.canReview()) return "当前角色无审批权限";
    this.writeTicketBusy = true;
    render();
    try {
      await this.manageApi(`/write-tickets/${encodeURIComponent(ticketId)}/revoke`, {
        method: "POST",
        body: { reason: "Revoked via Workbench UI" }
      });
      await this.loadSelected();
      return `已撤销审批单 ${ticketId}`;
    } finally {
      this.writeTicketBusy = false;
    }
  },
  async createDatasource() {
    const f = this.dsForm || {};
    const readVal = (sel, fallback) => {
      const el = typeof document !== "undefined" ? document.querySelector(sel) : null;
      return el ? el.value : fallback;
    };
    const id = String(readVal("#dsIdInput", f.id) || "").trim();
    const name = String(readVal("#dsNameInput", f.name) || id).trim();
    const dialect = String(readVal("#dsDialectSelect", f.dialect) || "postgresql").trim();
    const environment = String(readVal("#dsEnvSelect", f.environment) || "prod").trim();
    const host = String(readVal("#dsHostInput", f.host) || "127.0.0.1").trim();
    const port = Number(readVal("#dsPortInput", f.port)) || (dialect === "mysql" ? 3306 : 5432);
    const database = String(readVal("#dsDbInput", f.database) || "app").trim();
    const user = String(readVal("#dsUserInput", f.user) || "readonly").trim();
    const password = String(readVal("#dsPassInput", f.password) || "");
    if (!id) return "数据源 ID 必填";
    const connection = {
      host,
      port,
      database,
      user,
      ...(password ? { password } : {})
    };
    await this.manageApi("/datasources", {
      method: "POST",
      body: { id, name, dialect, environment, connection }
    });
    this.dsForm = { id: "", name: "", dialect, environment, host: "127.0.0.1", port: "5432", database: "", user: "", password: "" };
    await this.reloadSettingsResources(["datasources"]);
    return `已注册数据源 ${id}`;
  },
  async testDatasource(id) {
    const res = await this.manageApi(`/datasources/${encodeURIComponent(id)}/test`, { method: "POST", body: {} });
    await this.reloadSettingsResources(["datasources"]);
    return res?.ok ? `数据源 ${id} 连接测试通过` : `数据源 ${id} 连接失败：${res?.error || "未知错误"}`;
  },
  async deleteDatasource(id) {
    await this.manageApi(`/datasources/${encodeURIComponent(id)}`, { method: "DELETE" });
    await this.reloadSettingsResources(["datasources"]);
    return `已删除数据源 ${id}`;
  },
  async createConsumer() {
    const f = this.consumerForm || {};
    const readVal = (sel, fallback) => {
      const el = typeof document !== "undefined" ? document.querySelector(sel) : null;
      return el ? el.value : fallback;
    };
    const name = String(readVal("#consumerNameInput", f.name) || "").trim();
    const kind = String(readVal("#consumerKindSelect", f.kind) || "agent").trim();
    const team = String(readVal("#consumerTeamInput", f.team) || "default").trim();
    if (!name) return "消费端名称必填";
    const created = await this.manageApi("/consumers", {
      method: "POST",
      body: { name, kind, team }
    });
    this.consumerForm = { name: "", kind, team };
    this.bindingForm = { ...this.bindingForm, consumerId: created.id || this.bindingForm.consumerId };
    await this.reloadSettingsResources(["consumers", "bindings"]);
    return `已创建消费端 ${created.id || name}`;
  },
  async issueConsumerCred(consumerId) {
    const res = await this.manageApi(`/consumers/${encodeURIComponent(consumerId)}/credentials`, { method: "POST", body: { name: "workbench-key" } });
    this.lastIssuedCredential = { consumerId, rawSecret: res.rawSecret, prefix: res.prefix || String(res.rawSecret || "").slice(0, 12) };
    return `已为 ${consumerId} 签发新凭据（仅展示本次）`;
  },
  async revokeConsumer(consumerId) {
    await this.manageApi(`/consumers/${encodeURIComponent(consumerId)}/revoke`, { method: "POST", body: {} });
    await this.reloadSettingsResources(["consumers", "bindings"]);
    return `已吊销消费端 ${consumerId}`;
  },
  async createBinding() {
    const f = this.bindingForm || {};
    const readVal = (sel, fallback) => {
      const el = typeof document !== "undefined" ? document.querySelector(sel) : null;
      return el ? el.value : fallback;
    };
    const consumerId = String(readVal("#bindingConsumerSelect", f.consumerId) || "").trim();
    const apiId = String(readVal("#bindingApiSelect", f.apiId) || "").trim();
    const environment = String(readVal("#bindingEnvSelect", f.environment) || "prod").trim();
    const rawFields = String(readVal("#bindingFieldsInput", f.allowedFields) || "");
    const rawRate = readVal("#bindingRateInput", f.rateLimitPerMin);
    if (!consumerId || !apiId) return "请选择消费端和目标 API";
    const allowedFields = rawFields.split(",").map((s) => s.trim()).filter(Boolean);
    const rateLimitPerMin = Math.max(1, Math.floor(Number(rawRate) || 120));
    await this.manageApi("/bindings", {
      method: "POST",
      body: { consumerId, apiId, environment, allowedFields, rateLimitPerMin }
    });
    this.bindingForm = { ...this.bindingForm, allowedFields: "" };
    await this.reloadSettingsResources(["consumers", "bindings"]);
    return `已授权绑定 ${consumerId} -> ${apiId}`;
  },
  async revokeBinding(bindingId) {
    await this.manageApi(`/bindings/${encodeURIComponent(bindingId)}/revoke`, { method: "POST", body: {} });
    await this.reloadSettingsResources(["consumers", "bindings"]);
    return `已撤销授权绑定 ${bindingId}`;
  },
  async runPlaygroundHttp(cursorOverride = null) {
    const api = this.selectedApi;
    const credEl = typeof document !== "undefined" ? document.querySelector("#playgroundCredInput") : null;
    const delEl = typeof document !== "undefined" ? document.querySelector("#playgroundDelegatedInput") : null;
    const cred = String(credEl ? credEl.value : (this.playground.credential || "")).trim();
    const delegatedToken = String(delEl ? delEl.value : (this.playground.delegatedToken || "")).trim();
    this.playground.credential = cred;
    this.playground.delegatedToken = delegatedToken;
    if (!cred) return "请先输入消费端凭据 (dapi_...)";
    this.playground = { ...this.playground, busy: true, error: "" };
    render();
    try {
      const method = String(api.method || "GET").toUpperCase();
      let pathTemplate = String(api.path || "/v1/example");
      const queryParams = new URLSearchParams();
      const bodyObj = {};
      for (const p of Array.isArray(api.params) ? api.params : []) {
        const name = String(p.name || "").trim();
        if (!name) continue;
        const val = p.example ?? "";
        const src = String(p.source || "Query").toLowerCase();
        if (src === "path") pathTemplate = pathTemplate.replace(`{${name}}`, encodeURIComponent(String(val)));
        else if (src === "body" && method !== "GET") bodyObj[name] = val;
        else if (val !== "") queryParams.set(name, String(val));
      }
      if (cursorOverride) queryParams.set("cursor", cursorOverride);
      const qs = queryParams.toString();
      const target = `/svc${pathTemplate.startsWith("/") ? pathTemplate : `/${pathTemplate}`}${qs ? `?${qs}` : ""}`;
      const headers = { Authorization: `Bearer ${cred}` };
      if (this.playground.delegatedToken) headers["X-Delegated-User-Token"] = this.playground.delegatedToken.trim();
      const init = { method, headers };
      if (method !== "GET") {
        headers["Content-Type"] = "application/json";
        if (api.kind === "sql-write" && !bodyObj.idempotencyKey) {
          bodyObj.idempotencyKey = `ui-${Date.now()}`;
        }
        init.body = JSON.stringify(bodyObj);
      }
      const res = await fetch(target, init);
      const data = await res.json().catch(() => null);
      this.playground = {
        ...this.playground,
        busy: false,
        channel: "HTTP /svc/*",
        status: `${res.status} ${res.ok ? "OK" : "ERROR"}`,
        traceparent: res.headers.get("traceparent") || "",
        nextCursor: data?.meta?.nextCursor || null,
        body: data,
        error: res.ok ? "" : (data?.message || `HTTP ${res.status}`)
      };
      return res.ok ? `演练成功 (${res.status})` : `演练返回 ${res.status}`;
    } catch (error) {
      this.playground = { ...this.playground, busy: false, error: error.message || "请求失败" };
      return this.playground.error;
    }
  },
  async runPlaygroundMcp() {
    const api = this.selectedApi;
    const credEl = typeof document !== "undefined" ? document.querySelector("#playgroundCredInput") : null;
    const delEl = typeof document !== "undefined" ? document.querySelector("#playgroundDelegatedInput") : null;
    const cred = String(credEl ? credEl.value : (this.playground.credential || "")).trim();
    const delegatedToken = String(delEl ? delEl.value : (this.playground.delegatedToken || "")).trim();
    this.playground.credential = cred;
    this.playground.delegatedToken = delegatedToken;
    if (!cred) return "请先输入消费端凭据 (dapi_...)";
    this.playground = { ...this.playground, busy: true, error: "" };
    render();
    try {
      const toolName = String(api.id || "").replace(/-/g, "_");
      const params = Object.fromEntries((api.params || []).map((p) => [p.name, p.example ?? ""]));
      const headers = {
        Authorization: `Bearer ${cred}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28"
      };
      if (this.playground.delegatedToken) headers["X-Delegated-User-Token"] = this.playground.delegatedToken.trim();
      const res = await fetch("/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: { name: "dataapi_invoke_api", arguments: { toolName, params }, _meta: { protocolVersion: "2026-07-28" } }
        })
      });
      const data = await res.json().catch(() => null);
      const isErr = Boolean(!res.ok || data?.error || data?.result?.isError);
      this.playground = {
        ...this.playground,
        busy: false,
        channel: "MCP /mcp (2026-07-28)",
        status: `${res.status} ${isErr ? "ERROR" : "OK"}`,
        traceparent: res.headers.get("traceparent") || "",
        nextCursor: null,
        body: data,
        error: isErr ? (data?.error?.message || "MCP 调用失败") : ""
      };
      return isErr ? `MCP 返回错误 (${res.status})` : "MCP 工具调用成功";
    } catch (error) {
      this.playground = { ...this.playground, busy: false, error: error.message || "MCP 请求失败" };
      return this.playground.error;
    }
  },
  async schedule() {
    try {
      if (this.session.mode === "server") return "服务端模式暂未提供定时发布（未实现）";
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
      const wasWrite = isWriteApi(this.selectedApi);
      const writeSuffix = wasWrite ? "（提示：此前修改的业务数据需单独补偿处理）" : "";
      if (this.session.mode === "server") {
        if (!this.canPublish()) return "当前角色无发布权限";
        const result = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}/rollback`, {
          method: "POST",
          body: { environment: this.environment || "prod" }
        });
        await this.refresh();
        return result && result.version !== undefined ? `已回滚到 v${result.version}${writeSuffix}` : `已回滚${writeSuffix}`;
      }
      await this.flushIfDirty();
      await this.ensureLock();
      const result = await this.api(`/apis/${encodeURIComponent(this.selectedId)}/rollback`, { method: "POST", body: {} });
      await this.refresh();
      return `已回滚到 v${result.version}${writeSuffix}`;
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

/* ---------- Labels & Config ---------- */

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
const auditLabels = {
  PUBLISH: "发布",
  ROLLBACK: "回滚",
  BREAK: "强制解锁",
  "candidate.propose": "提交候选",
  "candidate.approve": "审批通过",
  "candidate.request_changes": "退回修改",
  "candidate.activate": "上线发布",
  "release.rollback": "版本回滚",
  "api.create": "新建 API",
  "write.ticket.issue": "签发写入审批单",
  "write.ticket.revoke": "撤销写入审批单",
  "datasource.create": "注册数据源",
  "datasource.delete": "删除数据源",
  "consumer.create": "新建消费端",
  "consumer.revoke": "吊销消费端",
  "binding.create": "新增授权绑定",
  "binding.revoke": "撤销授权绑定",
  "credential.issue": "签发消费凭据",
  "token.issue": "签发令牌",
  "token.revoke": "吊销令牌"
};
const lockSourceLabels = { web: "Web", cli: "CLI", agent: "Agent" };
const DATA_SOURCES = ["PostgreSQL Payments", "ClickHouse Analytics", "SQL Server ERP", "MySQL Customer Mart"];
const SCHEMAS = ["public", "sales", "dbo", "mart"];
const SECURITY = ["OAuth 2.0", "Service token", "mTLS"];
const CACHES = ["No cache", "30 sec", "60 sec", "5 min"];
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const OPERATIONS = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const PARAM_TYPES = ["UUID", "TEXT", "INTEGER", "NUMERIC", "DATE", "TIMESTAMP"];
const FIELD_TYPES = ["UUID", "TEXT", "NUMERIC", "INTEGER", "TIMESTAMP", "DATE"];
const CAPABILITY_KINDS = ["sql-read", "sql-write", "http-upstream", "python-transform"];
const kindLabels = {
  "sql-read": "只读 SQL 查询 (sql-read)",
  "sql-write": "受控 SQL 写入 (sql-write)",
  "http-upstream": "受控 HTTP 上游 (http-upstream)",
  "python-transform": "受控 Python 转换 (python-transform)"
};
const UPSTREAM_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/* ---------- Pure helpers ---------- */

const resetValidation = () => ({ status: "Not validated", messages: [] });
const resetDebug = () => ({ status: "Not run", time: "-", rows: "-", cache: "-", resultRows: [] });

const formatKeysetOrderBy = (orderBy) =>
  Array.isArray(orderBy)
    ? orderBy
        .filter((item) => item && item.column)
        .map((item) => `${item.column}:${String(item.direction || "ASC").toUpperCase() === "DESC" ? "DESC" : "ASC"}`)
        .join(", ")
    : "";

const parseKeysetOrderBy = (text) =>
  String(text || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [colRaw, dirRaw] = part.split(":").map((s) => s.trim());
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(colRaw || "")) return null;
      return { column: colRaw, direction: String(dirRaw || "ASC").toUpperCase() === "DESC" ? "DESC" : "ASC" };
    })
    .filter(Boolean);

function normalizeAgenticState(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const rowScope = obj.rowScope && typeof obj.rowScope === "object" ? obj.rowScope : {};
  return {
    oboEnabled: obj.oboEnabled !== false,
    oboRequired: Boolean(obj.oboRequired),
    rowScope: {
      departmentColumn: typeof rowScope.departmentColumn === "string" ? rowScope.departmentColumn : "",
      regionColumn: typeof rowScope.regionColumn === "string" ? rowScope.regionColumn : ""
    }
  };
}

function emptySelected() {
  return {
    id: "", group: "", name: "", method: "GET", operation: "SELECT", path: "", status: "Draft",
    owner: "", source: "", schema: "", security: "", cache: "No cache", risk: "Low", version: 1,
    kind: "sql-read", toolset: "", upstream: { method: "GET", url: "" }, python: "", limits: {},
    pagination: null, agentic: normalizeAgenticState(null),
    sql: "", params: [], fields: [], acceptanceCases: [], writeTickets: [], writeTicketsRead: null,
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
    fields: [{ name: "id", type: "UUID", permission: "Allowed" }, { name: "name", type: "TEXT", permission: "Allowed" }]
  };
}

function flattenSnapshot(snapshot) {
  const api = (snapshot && snapshot.api) || {};
  return {
    version: api.version, name: api.name, method: api.method, operation: api.operation, path: api.path,
    source: api.source, schema: api.schema, security: api.security, cache: api.cache, risk: api.risk,
    sql: snapshot && snapshot.sql, params: (snapshot && snapshot.params) || [], fields: (snapshot && snapshot.fields) || []
  };
}

function flattenLoaded(id, loaded) {
  const api = (loaded && loaded.api) || {};
  const review = (loaded && loaded.review) || { approved: false, changesRequested: false, scheduled: false, publishedAt: null, status: "Draft", version: 1 };
  return {
    ...flattenSnapshot({ ...loaded, api: { ...api, version: review.version, risk: loaded && loaded.risk } }),
    id, group: api.group, owner: api.owner, status: review.status,
    kind: api.kind || (api.upstream ? "http-upstream" : "sql-read"),
    toolset: api.toolset || "",
    upstream: api.upstream ? { method: api.upstream.method || "GET", url: api.upstream.url || "" } : { method: "GET", url: "" },
    python: api.python || loaded?.python || "",
    limits: api.limits ? { ...api.limits } : {},
    pagination: api.pagination ? structuredClone(api.pagination) : null,
    agentic: normalizeAgenticState(api.agentic),
    writeTickets: [],
    writeTicketsRead: null,
    sql: (loaded && loaded.sql) || "",
    review,
    lock: loaded && loaded.lock,
    audit: Array.isArray(loaded && loaded.audit) ? loaded.audit : [],
    versionHistory: [],
    snapshots: []
  };
}

function snapshotHasContent(s) {
  return Boolean(s && (s.name || s.path || (s.sql && String(s.sql).trim()) || (s.params && s.params.length) || (s.fields && s.fields.length)));
}

function lockIsActive(lock) {
  return Boolean(lock && lock.holder && Date.parse(lock.expiresAt) > Date.now());
}

function definitionBody(api) {
  const apiMeta = {
    id: api.id, name: api.name, method: api.method, operation: api.operation, path: api.path,
    owner: api.owner, group: api.group, source: api.source, schema: api.schema, security: api.security, cache: api.cache
  };
  if (api.kind) apiMeta.kind = api.kind;
  if (api.toolset) apiMeta.toolset = api.toolset;
  if (api.kind === "http-upstream" || (api.upstream && api.upstream.url)) {
    apiMeta.upstream = { method: (api.upstream && api.upstream.method) || "GET", url: (api.upstream && api.upstream.url) || "" };
  }
  if (api.kind === "python-transform" || api.python) apiMeta.python = api.python || "";
  if (api.limits && (api.limits.maxResponseBytes || api.limits.batchThreshold)) apiMeta.limits = { ...api.limits };
  if (api.pagination && api.pagination.mode === "keyset") {
    const orderBy = Array.isArray(api.pagination.orderBy) && api.pagination.orderBy.length
      ? api.pagination.orderBy.map((item) => ({ column: item.column, direction: item.direction === "DESC" ? "DESC" : "ASC" }))
      : parseKeysetOrderBy(api.pagination._orderByText);
    if (orderBy.length) {
      const pag = { mode: "keyset", orderBy };
      if (api.pagination.defaultPageSize >= 1) pag.defaultPageSize = Math.floor(Number(api.pagination.defaultPageSize));
      if (api.pagination.maxPageSize >= 1) pag.maxPageSize = Math.floor(Number(api.pagination.maxPageSize));
      apiMeta.pagination = pag;
    }
  }
  if (api.agentic) {
    const agenticOut = {};
    if (api.agentic.oboEnabled !== undefined) agenticOut.oboEnabled = Boolean(api.agentic.oboEnabled);
    if (api.agentic.oboRequired) agenticOut.oboRequired = true;
    const deptCol = String(api.agentic.rowScope?.departmentColumn || "").trim();
    const regionCol = String(api.agentic.rowScope?.regionColumn || "").trim();
    if (deptCol || regionCol) {
      agenticOut.rowScope = {};
      if (deptCol) agenticOut.rowScope.departmentColumn = deptCol;
      if (regionCol) agenticOut.rowScope.regionColumn = regionCol;
    }
    if (Object.keys(agenticOut).length) apiMeta.agentic = agenticOut;
  }
  return { api: apiMeta, sql: api.sql, params: api.params, fields: api.fields };
}

function buildServerDefinition(api) {
  const base = definitionBody(api);
  const { id: _id, source, limits: rawLimits, ...restApi } = base.api || {};
  const mergedLimits = {
    timeoutMs: Number(rawLimits?.timeoutMs) > 0 ? Number(rawLimits.timeoutMs) : 3000,
    maxRows: Number(rawLimits?.maxRows) > 0 ? Number(rawLimits.maxRows) : 100,
    ...(rawLimits || {})
  };
  return {
    api: {
      ...restApi,
      id: api.id,
      description: String(api.description || api.name || api.id || "Governed API").trim(),
      dataSource: source || api.source || "default",
      limits: mergedLimits
    },
    sql: base.sql || "",
    params: Array.isArray(base.params) ? base.params : [],
    fields: Array.isArray(base.fields) ? base.fields : []
  };
}

function inferSqlContractClient(sql) {
  const src = String(sql || "");
  const clean = src.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''");
  const placeholders = [];
  const pSeen = new Set();
  for (const m of clean.matchAll(/(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (!pSeen.has(m[1])) { pSeen.add(m[1]); placeholders.push(m[1]); }
  }
  const outputColumns = [];
  const fSeen = new Set();
  const selMatch = /^\s*(?:SELECT)\s+([\s\S]+?)\bFROM\b/i.exec(clean);
  if (selMatch && !/^\s*\*\s*$/.test(selMatch[1])) {
    for (const part of selMatch[1].split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed === "*" || trimmed.endsWith(".*")) continue;
      const asMatch = /\bAS\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*$/i.exec(trimmed);
      const colMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(trimmed);
      const col = (asMatch && asMatch[1]) || (colMatch && colMatch[1]) || "";
      if (col && !fSeen.has(col)) { fSeen.add(col); outputColumns.push(col); }
    }
  }
  return { placeholders, outputColumns };
}

function computeLiveSqlHints(api) {
  const sql = String(api?.sql || "");
  const clean = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''");
  const hints = [];
  if (/\bSELECT\s+\*/i.test(clean)) hints.push("避免使用 SELECT *，生产消费要求显式列出字段");
  if (/;[\s\S]*\S/.test(clean)) hints.push("仅允许单条 SQL 语句");
  if (/\bFOR\s+(UPDATE|SHARE)\b/i.test(clean)) hints.push("只读服务禁止使用 FOR UPDATE / FOR SHARE");
  const declared = new Set((api?.params || []).map((p) => p?.name).filter(Boolean));
  const used = [...clean.matchAll(/(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
  const missing = [...new Set(used.filter((n) => !declared.has(n)))];
  if (missing.length) hints.push(`未声明参数: ${missing.map((n) => `:${n}`).join(", ")}`);
  return hints;
}

function createVersionSnapshot(api) {
  return {
    ...flattenSnapshot({ api: { ...api, risk: riskOf(api) }, sql: api.sql, params: structuredClone(api.params || []), fields: structuredClone(api.fields || []) })
  };
}

function releaseSnapshot(release) {
  const definition = (release && release.definition) || {};
  const api = { ...(definition.api || {}), version: release.releaseNo };
  if (api.source === undefined && api.dataSource !== undefined) api.source = api.dataSource;
  return { ...flattenSnapshot({ ...definition, api }), releaseNo: release.releaseNo, definitionHash: release.definitionHash || null };
}

function previousSnapshot(api) {
  return api.compareBase || (api.versionHistory && api.versionHistory.at(-1)) || createVersionSnapshot(api);
}

function diffBaseLabel(api, previous, changed) {
  if (!api.compareBase) return "无对比基线：未取得上一版本";
  const hash = api.compareBase.definitionHash ? ` · ${escapeHtml(String(api.compareBase.definitionHash).slice(0, 12))}…` : "";
  return `v${escapeHtml(String(previous.version ?? "—"))}${hash} → 当前草稿 · ${changed} 项变化`;
}

function riskOf(api) {
  if (api.operation === "DELETE" || api.operation === "UPDATE") return "High";
  return (api.fields || []).some((f) => f.permission === "Denied") ? "Medium" : "Low";
}

function riskReasons(api) {
  const reasons = [];
  if (api.operation === "DELETE" || api.operation === "UPDATE") reasons.push({ tone: "red", text: `${api.operation} 是写操作，发布前必须审批` });
  const denied = (api.fields || []).filter((f) => f.permission === "Denied").length;
  if (denied) reasons.push({ tone: "amber", text: `包含 ${denied} 个拒绝字段，请求时会返回 SQLAPI_FIELD_DENIED` });
  if (!reasons.length) reasons.push({ tone: "green", text: "只读查询，按默认策略无需审批" });
  return reasons;
}

function formatValue(v) {
  return Array.isArray(v) ? v.map((i) => i.name || JSON.stringify(i)).join(", ") || "无" : v || "无";
}

function buildVersionDiff(api) {
  const prev = previousSnapshot(api);
  const curr = createVersionSnapshot(api);
  const rows = [
    ["名称", prev.name, curr.name],
    ["方法", prev.method, curr.method],
    ["操作", prev.operation, curr.operation],
    ["路由", prev.path, curr.path],
    ["数据源", prev.source, curr.source],
    ["安全方式", prev.security, curr.security],
    ["缓存", cacheLabels[prev.cache] || prev.cache, cacheLabels[curr.cache] || curr.cache],
    ["参数", prev.params, curr.params],
    ["回传字段", prev.fields, curr.fields]
  ];
  if (prev.sql !== curr.sql) rows.push(["SQL", prev.sql, curr.sql]);
  return rows.map(([label, b, a]) => {
    const before = formatValue(b);
    const after = formatValue(a);
    return { label, before, after, changed: before !== after };
  });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[c]);
}

const SQL_KEYWORDS = "SELECT|FROM|WHERE|AND|OR|NOT|IN|IS|NULL|AS|ON|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|UPDATE|SET|DELETE|INSERT|INTO|VALUES|WITH|UNION|ALL|DISTINCT|CASE|WHEN|THEN|ELSE|END|ASC|DESC|BETWEEN|LIKE|EXISTS|RETURNING|COALESCE|SUM|COUNT|MAX|MIN|AVG";
const SQL_TOKEN = new RegExp(`(--[^\\n]*)|('(?:[^']|'')*')|((?<!:):[A-Za-z_][A-Za-z0-9_]*)|\\b(${SQL_KEYWORDS})\\b`, "gi");

function highlightSql(sql) {
  const text = String(sql || "");
  let out = "";
  let last = 0;
  for (const m of text.matchAll(SQL_TOKEN)) {
    out += escapeHtml(text.slice(last, m.index));
    const [token, cmt, str, param] = m;
    out += `<span class="${cmt ? "cmt" : str ? "str" : param ? "param" : "kw"}">${escapeHtml(token)}</span>`;
    last = m.index + token.length;
  }
  return `${out + escapeHtml(text.slice(last))}\n`;
}

const gutterFor = (sql) => Array.from({ length: String(sql || "").split("\n").length }, (_, i) => i + 1).join("\n");
const formatSql = (sql) =>
  String(sql || "")
    .replace(/\s+/g, " ")
    .replace(/\b(FROM|LEFT JOIN|WHERE|GROUP BY|ORDER BY|SET|VALUES)\b/gi, (m) => `\n${m.toUpperCase()}`)
    .trim();

const pad = (n) => String(n).padStart(2, "0");
function fmtAt(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtExpiry(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!(ms > 0)) return "已过期";
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m} 分钟后过期` : `${Math.round(m / 60)} 小时后过期`;
}
const disabledAttr = (locked) => (locked ? "disabled" : "");
const options = (vals, cur, labels = {}) =>
  vals.map((v) => `<option value="${escapeHtml(v)}" ${v === cur ? "selected" : ""}>${escapeHtml(labels[v] || v)}</option>`).join("");
const methodBadge = (m) => `<span class="method ${String(m || "GET").toLowerCase()}">${escapeHtml(String(m || "GET").toUpperCase())}</span>`;
const statusChip = (s) => `<span class="chip ${statusTone[s] || "gray"}"><span class="dot"></span>${escapeHtml(statusLabels[s] || s || "—")}</span>`;
const riskChip = (r) => `<span class="chip ${riskTone[r] || "gray"}">${escapeHtml(riskLabels[r] || r || "—")}</span>`;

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
const icon = (name, cls = "") => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;

/* ---------- UI Primitives ---------- */

function panel(titleHtml, bodyHtml, { wide = false, headRight = "", foot = "", chips = "", attrs = "", headExtra = "", bodyPad = false } = {}) {
  const cls = wide ? "panel wide" : "panel";
  const head = headExtra || `<div class="head-left"><h2>${titleHtml}</h2>${chips}</div>${headRight}`;
  return `<section class="${cls}"${attrs ? ` ${attrs}` : ""}><div class="panel-head">${head}</div>${bodyPad ? `<div class="panel-body">${bodyHtml}</div>` : bodyHtml}${foot}</section>`;
}

function kvList(rows) {
  return `<div class="kv">${rows
    .map(([k, v, cls]) => `<div class="kv-row"><span>${k}</span><strong${cls ? ` class="${cls}"` : ""}>${v}</strong></div>`)
    .join("")}</div>`;
}

function tableView(cols, rowsHtml, emptyText, cls = "") {
  const ths = cols.map((c) => (typeof c === "string" ? `<th>${c}</th>` : `<th class="${c.cls || ""}">${c.label}</th>`)).join("");
  const body = rowsHtml || `<tr><td colspan="${cols.length}" class="empty">${emptyText}</td></tr>`;
  return `<table class="table${cls ? ` ${cls}` : ""}"><thead><tr>${ths}</tr></thead><tbody>${body}</tbody></table>`;
}

function noticeBox(tone, ic, html, attrs = "") {
  return `<div class="notice${tone ? ` ${tone}` : ""}"${attrs ? ` ${attrs}` : ""}>${icon(ic, "sm")}<div>${html}</div></div>`;
}

const fieldWrap = (label, ctrl, extra = "") => `<label class="field"${extra ? ` ${extra}` : ""}><span>${label}</span>${ctrl}</label>`;
const selectHtml = (id, label, items, cur, labels, disabled, ariaLabel = label) =>
  fieldWrap(label, `<select id="${id}" aria-label="${escapeHtml(ariaLabel)}" ${disabled}>${options(items, cur, labels)}</select>`);

function readFailedLabel(state, prefix = "读取失败") {
  if (state && state.state === "unauthorized") return "401 未认证：登录已失效";
  if (state && state.state === "forbidden") return "403 无权限";
  return `${prefix}${state && state.status ? ` (HTTP ${state.status})` : "：网络错误"}`;
}

/* ---------- Actions ---------- */

async function copyText(text, okMessage = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(String(text || ""));
    return okMessage;
  } catch {
    return "复制失败：浏览器拒绝访问剪贴板";
  }
}

const copyResult = () => copyText(JSON.stringify(Store.debugState.resultRows || [], null, 2), "结果已复制");

function buildDebugCurl(api) {
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "http://127.0.0.1:4174";
  const method = String(api.method || "GET").toUpperCase();
  let pathTemplate = String(api.path || "/v1/example");
  const queryParts = [];
  const bodyObj = {};
  for (const p of Array.isArray(api.params) ? api.params : []) {
    const name = String(p.name || "").trim();
    if (!name) continue;
    const val = p.example !== undefined && p.example !== "" ? String(p.example) : `<${name}>`;
    const src = String(p.source || "Query").toLowerCase();
    if (src === "path") pathTemplate = pathTemplate.replace(`{${name}}`, encodeURIComponent(val));
    else if (src === "body" && method !== "GET") bodyObj[name] = p.example ?? val;
    else queryParts.push(`${encodeURIComponent(name)}=${encodeURIComponent(val)}`);
  }
  const qs = queryParts.length ? `?${queryParts.join("&")}` : "";
  const url = `${origin}/svc${pathTemplate.startsWith("/") ? pathTemplate : `/${pathTemplate}`}${qs}`;
  if (method === "GET") return `curl -H "Authorization: Bearer <consumerSecret>" \\\n  "${url}"`;
  return `curl -X ${method} -H "Authorization: Bearer <consumerSecret>" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(bodyObj, null, 2)}' \\\n  "${url}"`;
}

function buildDebugMcpSnippet(api) {
  const toolName = String(api.id || "example_api").replace(/-/g, "_");
  const args = {};
  for (const p of Array.isArray(api.params) ? api.params : []) {
    const name = String(p.name || "").trim();
    if (name) args[name] = p.example !== undefined && p.example !== "" ? p.example : `<${name}>`;
  }
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dataapi_invoke_api", arguments: { toolName, params: args } } }, null, 2);
}

function renderErrorCodeRows(queryText = Store.govSearch) {
  const needle = String(queryText || "").trim().toLowerCase();
  const rows = (Store.errorCodes || []).filter((r) => !needle || `${r.code} ${r.when}`.toLowerCase().includes(needle));
  return rows.length
    ? rows.map((r) => `<tr><td class="mono">${escapeHtml(r.code)}</td><td class="muted">${escapeHtml(r.when)}</td></tr>`).join("")
    : `<tr><td colspan="2" class="empty">没有匹配的错误码。</td></tr>`;
}

function buildCommandItems(queryText = Store.cmdQuery) {
  const needle = String(queryText || "").trim().toLowerCase();
  const items = [
    { kind: "page", section: "workbench", title: "前往工作台", meta: "首页概览与待办" },
    { kind: "page", section: "apis", title: "浏览 API 目录", meta: "全部 SQL & Agentic API" },
    { kind: "page", section: "governance", title: "查看治理目录", meta: "错误码、策略与白名单" },
    { kind: "page", section: "settings", title: "系统设置与运维", meta: "环境状态、数据源与审计" },
    { kind: "new-api", title: "新建 SQL API", meta: "创建草稿并打开编辑器" },
    ...(Store.apis || []).map((api) => ({
      kind: "api", apiId: api.id, title: api.name || api.id, meta: `${api.method || "GET"} ${api.path || ""} · ${api.kind || "sql-read"}`
    }))
  ];
  return items.filter((item) => !needle || `${item.title} ${item.meta} ${item.apiId || ""}`.toLowerCase().includes(needle)).slice(0, 14);
}

function renderCommandResults(items) {
  if (!items.length) return `<div class="empty">没有匹配的页面或 API。</div>`;
  const activeIdx = Math.min(Math.max(0, Store.cmdIndex), items.length - 1);
  return items
    .map((item, idx) => `<button class="cmd-item ${idx === activeIdx ? "active" : ""}" data-cmd-index="${idx}" type="button"><span><strong>${escapeHtml(item.title)}</strong></span><span class="cmd-meta mono">${escapeHtml(item.meta)}</span></button>`)
    .join("");
}

function renderCommandPalette() {
  if (!Store.cmdOpen) return "";
  const items = buildCommandItems(Store.cmdQuery);
  return `<div class="cmd-backdrop" id="cmdBackdrop" role="dialog" aria-modal="true" aria-label="快速命令面板"><div class="cmd-dialog">
    <div class="cmd-input-row">${icon("search", "sm")}<input id="cmdInput" type="search" placeholder="搜索 API 名称 / 路由 / 页面或输入新建…" value="${escapeHtml(Store.cmdQuery)}" autocomplete="off" /><span class="cmd-kbd">ESC</span></div>
    <div class="cmd-list" id="cmdResults">${renderCommandResults(items)}</div>
    <div class="cmd-foot"><span>↑↓ 选择 · Enter 确认跳转</span><span>Ctrl+S 保存当前编写草稿</span></div>
  </div></div>`;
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

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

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
  const isServer = Store.session.mode === "server";
  const showAdminShortcuts = isServer && !Store.needsLogin && Store.hasAnyRole(["platform-admin", "api-admin"]);
  const activeTop = Store.section === "api" ? "apis" : Store.section;
  const settingsShortcutActive = Store.section === "settings" && (Store.settingsTab === "datasources" || Store.settingsTab === "consumers");
  const nav = isServer
    ? [
        { k: "workbench", label: "工作台", ico: "home", extra: pending ? `<span class="nav-count">${pending}</span>` : "", active: activeTop === "workbench", attr: `data-section="workbench"` },
        { k: "apis", label: "API", ico: "list", extra: "", active: activeTop === "apis", attr: `data-section="apis"` },
        ...(showAdminShortcuts
          ? [
              { k: "datasources", label: "数据源", ico: "rotate", extra: "", active: Store.section === "settings" && Store.settingsTab === "datasources", attr: `data-nav-settings-tab="datasources"` },
              { k: "consumers", label: "消费端", ico: "shield", extra: "", active: Store.section === "settings" && Store.settingsTab === "consumers", attr: `data-nav-settings-tab="consumers"` }
            ]
          : []),
        { k: "settings", label: "设置", ico: "wand", extra: "", active: activeTop === "settings" && !settingsShortcutActive, attr: `data-section="settings"` }
      ]
    : [
        { k: "workbench", label: "工作台", ico: "home", extra: pending ? `<span class="nav-count">${pending}</span>` : "", active: activeTop === "workbench", attr: `data-section="workbench"` },
        { k: "apis", label: "API", ico: "list", extra: "", active: activeTop === "apis", attr: `data-section="apis"` },
        { k: "governance", label: "治理", ico: "shield", extra: "", active: activeTop === "governance", attr: `data-section="governance"` },
        { k: "settings", label: "设置", ico: "wand", extra: "", active: activeTop === "settings", attr: `data-section="settings"` }
      ];
  const actor = Store.actor || "—";
  const badge = !isServer
    ? { cls: "", text: "本地 · 未验证", title: "本地 Workspace 模式：定义直接保存在当前目录，未启用服务端集中鉴权" }
    : Store.needsLogin
      ? { cls: "amber", text: "服务器 · 未登录", title: "Studio Server 模式：需要有效凭据才能访问" }
      : { cls: "green", text: "服务器 · 已验证", title: "已连接 Studio Server 控制面：严格身份鉴权与团队隔离" };
  return `<header class="topbar">
    <div class="brand"><span class="brand-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h9"/></svg></span><span class="brand-name">DataAPI Studio</span><span class="brand-pill">Agentic</span></div>
    <nav class="nav" aria-label="主导航">${nav.map((item) => `<button class="nav-item ${item.active ? "active" : ""}" ${item.attr} type="button">${icon(item.ico, "sm")}<span>${item.label}</span>${item.extra}</button>`).join("")}</nav>
    <div class="topbar-right">
      <button class="cmd-trigger" id="openCmdBtn" type="button" title="搜索与快速跳转 (Ctrl+K)">${icon("search", "sm")}<span>搜索 / 跳转</span><span class="cmd-kbd">Ctrl K</span></button>
      <span class="mode-badge ${badge.cls}" title="${badge.title}"><span class="dot"></span>${badge.text}</span>
      <span class="actor-chip" title="当前操作者"><span class="avatar">${escapeHtml(actor.slice(0, 2))}</span><span>${escapeHtml(actor)}</span></span>
      ${isServer && !Store.needsLogin ? `<button class="btn ghost sm" id="logoutBtn" type="button" title="退出登录">退出</button>` : ""}
    </div>
  </header>`;
}

/* ---------- Workbench & Summary ---------- */

const readFailed = (state) => Boolean(state && state.state !== "ok");

function readFailurePanel(state, key, retryAttr = "data-workbench-retry") {
  if (!readFailed(state)) return "";
  const extra = retryAttr === "data-settings-retry" ? ` data-settings-retry-keys="${escapeHtml(key)}"` : `${retryAttr}="${escapeHtml(key)}"`;
  const btnAttr = retryAttr === "data-settings-retry" ? `data-settings-retry${extra}` : `${retryAttr}="${escapeHtml(key)}"`;
  return `<div class="empty" data-workbench-state="${escapeHtml((state && state.state) || "error")}">
    <div class="danger-text">${escapeHtml(readFailedLabel(state, "读取失败"))}</div>
    <div class="tiny muted" style="margin:6px 0 10px;">该区段没有读取成功，界面不把它显示为空结果。</div>
    <button class="btn sm" type="button" ${btnAttr}>重新加载</button>
  </div>`;
}

function renderInvocationSummary(state) {
  if (!state || state.state !== "ok") {
    return panel("调用统计", readFailurePanel(state || { state: "error" }, "invocationsSummary", "data-settings-retry"), {
      wide: true,
      headRight: `<span class="tiny">按 API / 消费者 / 结果聚合</span>`,
      attrs: `data-workbench-state="${escapeHtml((state && state.state) || "error")}"`
    });
  }
  const summary = state.data || {};
  const totals = summary.totals || { calls: 0, failures: 0 };
  const byApi = Array.isArray(summary.byApi) ? summary.byApi : [];
  const byConsumer = Array.isArray(summary.byConsumer) ? summary.byConsumer : [];
  const byOutcome = Array.isArray(summary.byOutcome) ? summary.byOutcome : [];
  const omitted = summary.omitted || {};
  const win = summary.window || {};
  const rate = totals.calls > 0 ? `${((totals.failures / totals.calls) * 100).toFixed(1)}%` : "—";
  const windowNote = win.days ? `最近 ${win.days} 天（${escapeHtml(fmtAt(win.since))} 起）` : "窗口未提供";
  const scanNote = `已读取 ${summary.scanned ?? 0} 条${summary.truncated ? `：窗口内记录超过 ${summary.maxRows} 条，只统计了最新 ${summary.maxRows} 条` : ""}`;
  const more = (cnt, name) => (cnt ? `<tr><td colspan="4" class="empty">另有 ${cnt} 个${name}未显示</td></tr>` : "");

  const outcomeHtml = byOutcome.length
    ? byOutcome.map((e) => `<span class="chip ${e.outcome === "OK" ? "green" : "red"}">${escapeHtml(e.outcome)} · ${e.calls}</span>`).join(" ")
    : '<span class="muted">窗口内没有记录</span>';

  const body = `
    ${kvList([
      ["调用次数", String(totals.calls ?? 0), "mono"],
      ["失败次数", String(totals.failures ?? 0), `mono ${totals.failures ? "warn" : ""}`],
      ["失败率", escapeHtml(rate), "mono"],
      ["结果分布", outcomeHtml]
    ])}
    ${tableView(
      ["API", "调用", "失败", "失败率"],
      (byApi.length ? byApi.slice(0, 10).map((e) => `<tr><td class="mono"><strong>${escapeHtml(e.apiId)}</strong></td><td class="mono">${e.calls}</td><td class="mono">${e.failures}</td><td class="mono">${e.calls > 0 ? `${((e.failures / e.calls) * 100).toFixed(1)}%` : "—"}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">窗口内没有消费调用记录。</td></tr>`) + more(omitted.apis, "API "),
      "",
      `" style="margin-top:10px;`
    ).replace(`" style="margin-top:10px;"`, `" style="margin-top:10px;"`)}
    ${tableView(
      ["消费者", "类型", "调用", "失败"],
      (byConsumer.length ? byConsumer.slice(0, 10).map((e) => `<tr><td class="mono"><strong>${escapeHtml(e.consumerId)}</strong></td><td><span class="chip gray">${escapeHtml(e.kind || "未提供")}</span></td><td class="mono">${e.calls}</td><td class="mono">${e.failures}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">窗口内没有消费调用记录。</td></tr>`) + more(omitted.consumers, "消费者 "),
      ""
    )}`;
  return panel("调用统计", body, {
    wide: true,
    bodyPad: true,
    chips: `<span class="chip gray">${escapeHtml(windowNote)}</span>`,
    headRight: `<span class="tiny">${escapeHtml(scanNote)}</span>`
  });
}

const ENDPOINT_CARDS = [
  ["/svc/*", "green", "HTTP 数据面", "受最小字段交集、OBO 委派与响应预算护栏保护的消费侧路由。"],
  ["/svc/_openapi", "blue", "OpenAPI 3.1", "按消费者当前有效 Access Binding 动态裁剪生成的只读/写入契约。"],
  ["/mcp", "blue", "Consumer MCP", "Progressive Discovery、Resources 与可自愈结构化错误提示。"],
  ["/mcp-author", "amber", "Authoring MCP", "专供研发 Agent 探查表结构、校验与发起候选提案；严禁代审批/上线。"]
];

function renderWorkList(items, emptyText, rowFn) {
  return items.length ? `<ul class="work-list">${items.map((x) => `<li>${rowFn(x)}</li>`).join("")}</ul>` : `<div class="empty">${emptyText}</div>`;
}

const WORKBENCH_LIFECYCLE_ACTIONS = new Set([
  "candidate.propose",
  "candidate.approve",
  "candidate.request_changes",
  "candidate.activate",
  "release.rollback",
  "api.create",
  "write.ticket.issue",
  "write.ticket.revoke"
]);

function auditToneFor(action) {
  if (action === "PUBLISH" || action === "candidate.activate" || action === "candidate.approve" || action === "write.ticket.issue") return "green";
  if (action === "ROLLBACK" || action === "release.rollback" || action === "candidate.request_changes") return "amber";
  if (action === "candidate.propose" || action === "api.create") return "blue";
  return "red";
}

function renderWorkbench() {
  const apis = Store.apis;
  const isServer = Store.session.mode === "server";
  const pending = Store.pendingReview();
  const locks = Store.myLocks();
  const publishedApis = isServer
    ? apis.filter((a) => a.hasActiveRelease || a.activeReleaseNo > 0 || a.status === "Published")
    : apis.filter((a) => a.status === "Published");
  const draftCount = isServer
    ? apis.filter((a) => a.status === "Draft" && !a.hasActiveRelease && !(a.activeReleaseNo > 0)).length
    : apis.filter((a) => a.status === "Draft").length;
  const reviewCount = isServer
    ? Math.max(pending.length, apis.filter((a) => a.status === "Review").length)
    : apis.filter((a) => a.status === "Review").length;
  const highRiskCount = apis.filter((a) => a.risk === "High").length;

  const knownApiIds = new Set(apis.map((a) => a.id));
  const rawAudit = Store.recentAudit || [];
  const audit = isServer
    ? (() => {
        const lifecycle = rawAudit.filter((ev) => WORKBENCH_LIFECYCLE_ACTIONS.has(ev.action));
        const source = lifecycle.length ? lifecycle : rawAudit;
        return [...source]
          .sort((a, b) => (Date.parse(b.at || "") || 0) - (Date.parse(a.at || "") || 0))
          .slice(0, 6);
      })()
    : rawAudit;

  const kpis = [
    ["all", "blue", "SQL API", apis.length],
    ["draft", "gray", "草稿", draftCount],
    ["review", "amber", "评审中", reviewCount],
    ["published", "green", "已发布", publishedApis.length],
    ["high", "red", "高风险", highRiskCount]
  ];
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "http://127.0.0.1:4174";
  const subtitle = isServer
    ? `欢迎回来，${escapeHtml(Store.actor || "当前操作者")}。实时掌握待处理评审、已发布服务与最新生命周期变更。`
    : `${escapeHtml(Store.actor || "当前操作者")}，这里是需要你处理的评审、持有的编辑锁和最近的发布记录。`;

  const column2 = isServer
    ? panel(
        "",
        renderWorkList(
          publishedApis,
          `<div class="empty-badge">${icon("list", "sm")}</div><div>还没有已发布服务</div><div class="tiny muted">新建 API 编写并完成评审发布后将出现在这里。</div>`,
          (api) => `<button class="work-item" data-open-api="${escapeHtml(api.id)}" data-open-tab="overview" type="button"><span class="title">${escapeHtml(api.name)}</span><div class="row">${api.risk === "High" ? riskChip(api.risk) : ""}<span class="chip green">v${escapeHtml(api.version || api.activeReleaseNo || 1)}</span></div><span class="meta">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.path || "/")}</span><span class="chip gray">${escapeHtml(api.kind || "sql-read")}</span></span></button>`
        ),
        {
          attrs: `data-panel="published-services"`,
          headExtra: `<div class="head-left">${icon("check", "sm")}<h2>已发布服务</h2></div><span class="chip green">${publishedApis.length}</span>`,
          foot: `<div class="panel-foot-actions"><button class="btn ghost sm" data-section="apis" type="button">管理全部 API →</button></div>`
        }
      )
    : panel(
        "",
        renderWorkList(locks, "你没有持有编辑锁。", (api) => `<button class="work-item" data-open-api="${escapeHtml(api.id)}" data-open-tab="overview" type="button"><span class="title">${escapeHtml(api.name)}</span><span class="chip blue">${escapeHtml(lockSourceLabels[api.lock.source] || api.lock.source || "—")}</span><span class="meta">${icon("clock", "sm")}<span>${escapeHtml(fmtExpiry(api.lock.expiresAt))}</span></span></button>`),
        { headExtra: `<div class="head-left">${icon("lock", "sm")}<h2>我锁着的</h2></div><span class="chip gray">${locks.length}</span>` }
      );

  const canViewAudit = Store.hasAnyRole(["platform-admin", "api-admin", "auditor"]);
  const auditRowBtn = (row) => {
    const canOpenApi = Boolean(row.apiId && knownApiIds.has(row.apiId));
    const attr = canOpenApi
      ? `data-open-api="${escapeHtml(row.apiId)}" data-open-tab="${row.action === "BREAK" ? "overview" : "review"}"`
      : canViewAudit
        ? `data-nav-settings-tab="audit"`
        : `data-section="apis"`;
    const displayTitle = canOpenApi ? row.name || row.apiId : row.summary || row.targetId || auditLabels[row.action] || row.action;
    const tone = auditToneFor(row.action);
    return `<button class="work-item" ${attr} type="button"><span class="title">${escapeHtml(displayTitle)}</span><span class="chip ${tone}">${escapeHtml(auditLabels[row.action] || row.action)}${row.version != null ? ` v${escapeHtml(row.version)}` : ""}</span><span class="meta"><span>${escapeHtml(row.actor || "—")}</span>${row.at ? `<span class="subtle">${escapeHtml(fmtAt(row.at))}</span>` : ""}</span></button>`;
  };

  return `<div class="page"><div class="page-inner">
    <div class="page-head">
      <div><h1>工作台</h1><p>${subtitle}</p></div>
      <div class="row"><button class="btn primary" id="workbenchNewApiBtn" type="button">${icon("plus", "sm")}快速新建</button><button class="btn" data-section="apis" type="button">${icon("list", "sm")}浏览全部 API</button></div>
    </div>
    <div class="kpis">${kpis.map(([k, t, l, v]) => `<button class="kpi clickable ${t}" data-kpi-filter="${k}" type="button"><span>${l}</span><strong>${v}</strong></button>`).join("")}</div>
    <div class="columns">
      ${panel(
        "",
        readFailed(Store.readState.candidates)
          ? readFailurePanel(Store.readState.candidates, "candidates")
          : renderWorkList(
              pending,
              `<div class="empty-badge">${icon("check", "sm")}</div><div>没有待审的 SQL API</div><div class="tiny muted">有新候选版本提交后会在这里提醒审批。</div>`,
              (api) => `<button class="work-item" data-open-api="${escapeHtml(api.id)}" data-open-tab="review" type="button"><span class="title">${escapeHtml(api.name)}</span>${riskChip(api.risk)}<span class="meta">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.path || api.operation)}</span>${lockIsActive(api.lock) ? `<span>${icon("lock", "sm")} ${escapeHtml(api.lock.holder)}</span>` : ""}</span></button>`
            ),
        {
          headExtra: `<div class="head-left">${icon("review", "sm")}<h2>待我审的</h2></div><span class="chip ${pending.length ? "amber" : "gray"}">${pending.length}</span>`,
          foot: pending.length ? `<div class="panel-foot-actions"><button class="btn ghost sm" data-kpi-filter="review" type="button">在目录中查看 →</button></div>` : ""
        }
      )}
      ${column2}
      ${panel(
        "",
        readFailed(Store.readState.audit)
          ? readFailurePanel(Store.readState.audit, "audit")
          : renderWorkList(audit, `<div class="empty-badge">${icon("rotate", "sm")}</div><div>还没有发布记录</div>`, auditRowBtn),
        {
          headExtra: `<div class="head-left">${icon("rotate", "sm")}<h2>最近发布/回滚</h2></div><span class="chip gray">${audit.length}</span>`,
          foot: isServer && canViewAudit ? `<div class="panel-foot-actions"><button class="btn ghost sm" data-nav-settings-tab="audit" type="button">查看全部审计日志 →</button></div>` : ""
        }
      )}
    </div>
    ${panel(
      "",
      `<div class="quickstart-grid">${ENDPOINT_CARDS.map(([ep, tone, chip, desc]) => `<div class="endpoint-card"><div class="ep-top"><code>${ep}</code><span class="chip ${tone}">${chip}</span></div><p>${desc}</p></div>`).join("")}</div>
       <div class="row wrap tiny muted" style="margin-top:12px;justify-content:space-between;"><span>支持能力引擎：<span class="mono">sql-read</span> · <span class="mono">sql-write</span> · <span class="mono">http-upstream</span> · <span class="mono">python-transform</span></span><span class="mono">${escapeHtml(origin)}</span></div>`,
      {
        bodyPad: true,
        headExtra: `<div class="head-left">${icon("wand", "sm")}<h2>协议入口与接入指南</h2><span class="chip blue">HTTP + Dual MCP</span></div><button class="btn sm" data-copy-text="node src/cli/bin.js sync --dry-run" data-copy-label="GitOps 命令" type="button">${icon("copy", "sm")}复制 CLI Sync</button>`
      }
    )}
  </div></div>`;
}

/* ---------- API Catalog & Detail ---------- */

function renderRail() {
  const visible = Store.visibleApis();
  const apisRead = Store.readState.apis;
  return `<aside class="rail">
    <div class="rail-head">
      <div class="rail-title"><h2>SQL API</h2><span class="tiny">${visible.length} / ${Store.apis.length}</span></div>
      <button class="btn primary block" id="newApiBtn" type="button" ${disabledAttr(Store.busy)}>${icon("plus", "sm")}新建 SQL API</button>
      <label class="search">${icon("search", "sm")}<input id="apiSearch" type="search" placeholder="搜索名称、路由、负责人" aria-label="搜索 API" value="${escapeHtml(Store.query)}" /></label>
      <div class="segmented" role="tablist" aria-label="状态筛选">${Object.keys(filterLabels).map((f) => `<button class="${Store.filter === f ? "active" : ""}" data-filter="${f}" type="button">${filterLabels[f]}</button>`).join("")}</div>
    </div>
    <div class="rail-list">
      ${readFailed(apisRead) ? readFailurePanel(apisRead, "apis") : visible.map((i) => `<button class="rail-item ${i.id === Store.selectedId && Store.section === "api" ? "active" : ""}" data-open-api="${escapeHtml(i.id)}" type="button"><span class="rail-name">${escapeHtml(i.name)}</span><span class="status-dot ${escapeHtml(i.status)}" title="${escapeHtml(statusLabels[i.status] || i.status)}"></span><span class="rail-path">${methodBadge(i.method)}<span>${escapeHtml(i.path)}</span>${i.kind && i.kind !== "sql-read" ? `<span class="subtle">· ${escapeHtml(i.kind)}</span>` : ""}</span></button>`).join("") || `<div class="empty">没有匹配的 API。</div>`}
    </div>
    <div class="rail-foot">${Store.dirty ? `<span class="warn">有未保存修改</span>` : "所有修改已保存"}</div>
  </aside>`;
}

function renderCatalog() {
  const visible = Store.visibleApis();
  const apisRead = Store.readState.apis;
  const rows = visible.map((api) => `<tr data-open-row="${escapeHtml(api.id)}" tabindex="0">
    <td><strong>${escapeHtml(api.name)}</strong><div class="tiny mono">${escapeHtml(api.id)}</div></td>
    <td><div class="row">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.path)}</span></div></td>
    <td><span class="chip ${api.kind && api.kind !== "sql-read" ? "blue" : "gray"}">${escapeHtml(api.kind || "sql-read")}</span><div class="tiny mono">${escapeHtml(String(api.id || "").replace(/-/g, "_"))}</div></td>
    <td class="mono">${escapeHtml(api.operation)}</td><td>${statusChip(api.status)}</td><td>${riskChip(api.risk)}</td>
    <td>${escapeHtml(api.owner || "—")}</td>
    <td>${lockIsActive(api.lock) ? `<span class="row muted">${icon("lock", "sm")}${escapeHtml(api.lock.holder)}</span>` : `<span class="subtle">—</span>`}</td>
    <td class="number">v${escapeHtml(api.version ?? "—")}</td>
  </tr>`).join("");
  const highBanner = Store.filter === "high"
    ? `<div class="row" style="margin-bottom:4px;"><span class="chip red">当前筛选：仅高风险 API</span><button class="btn ghost sm" data-filter="all" type="button">清除筛选</button></div>`
    : "";
  return `<div class="main"><div class="main-scroll"><div class="page-inner">
    <div class="page-head"><div><h1>API 目录</h1><p>按状态、风险和编辑锁查看全部 API 服务。点击一行进入概览。</p></div></div>
    ${highBanner}
    <section class="panel">${readFailed(apisRead) ? readFailurePanel(apisRead, "apis") : tableView(["名称", "路由", "能力 / MCP", "操作", "状态", "风险", "负责人", "编辑锁", { label: "版本", cls: "number" }], rows, "没有匹配的 API。", "clickable")}</section>
  </div></div></div>`;
}

function lockSummary(api) {
  if (Store.heldLockIds.has(api.id)) return { state: "mine", holder: Store.actor, text: "你持有编辑锁" };
  const lock = Store.foreignLock || (lockIsActive(api.lock) ? api.lock : null);
  if (lock && lock.holder) return { state: "foreign", holder: lock.holder, expiresAt: lock.expiresAt, source: lock.source, text: `${lock.holder} 持有编辑锁` };
  return { state: "free", text: "无人持有编辑锁" };
}

function renderApiHeader(api) {
  const tabs = [["overview", "概览"], ["author", "编写"], ["debug", "调试"], ["review", "发布评审"]];
  const lock = lockSummary(api);
  return `<div class="api-header">
    <div class="crumbs"><button data-section="apis" type="button">API 目录</button>${icon("chevron", "sm")}<span>${escapeHtml(api.group || "未分组")}</span></div>
    <div class="api-title-row"><h1>${escapeHtml(api.name || "未命名 API")}</h1>${statusChip(api.status)}${riskChip(riskOf(api))}<span class="spacer"></span><span class="chip ${lock.state === "mine" ? "blue" : lock.state === "foreign" ? "amber" : "gray"}">${icon(lock.state === "free" ? "unlock" : "lock", "sm")}${escapeHtml(lock.text)}</span></div>
    <div class="api-route">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.path)}</span><span class="subtle">·</span><span>v${escapeHtml(api.version)}</span><span class="subtle">·</span><span>${escapeHtml(api.source || "—")}</span></div>
    <nav class="api-tabs" aria-label="API 视图">${tabs.map(([k, l]) => `<button class="api-tab ${Store.tab === k ? "active" : ""}" data-tab="${k}" type="button">${l}${k === "author" && Store.dirty ? `<span class="tab-dot" title="有未保存修改" aria-hidden="true"></span>` : ""}</button>`).join("")}</nav>
  </div>`;
}

function renderLockBanner() {
  if (!Store.isReadOnly()) return "";
  const lock = Store.foreignLock || Store.selectedApi.lock || {};
  return `<div class="lock-banner">${icon("lock", "sm")}编辑锁由 ${escapeHtml(lock.holder || "")} 持有，将于 ${escapeHtml(lock.expiresAt || "")} 过期。表单只读；保存会返回 SQLAPI_LOCK_HELD。</div>`;
}

const renderReasonItems = (api) =>
  riskReasons(api)
    .map((r) => `<li class="${r.tone === "green" ? "check" : r.tone === "red" ? "danger-text" : "warn"}">${icon(r.tone === "green" ? "check" : "alert", "sm")}<span class="muted">${escapeHtml(r.text)}</span></li>`)
    .join("");

function renderOverview(api) {
  const lock = lockSummary(api);
  const audit = [...(api.audit || [])].reverse();
  const facts = [
    ["方法", api.method], ["操作", api.operation], ["状态", statusLabels[api.status] || api.status], ["版本", `v${api.version}`],
    ["负责人", api.owner], ["数据源", api.source], ["Schema", api.schema], ["安全方式", api.security],
    ["缓存", cacheLabels[api.cache] || api.cache], ["参数", `${(api.params || []).length} 个`], ["回传字段", `${(api.fields || []).length} 个`], ["风险", riskLabels[riskOf(api)]]
  ];
  const lockFoot = lock.state === "mine"
    ? `<div class="panel-foot"><button class="btn block" id="releaseLockBtn" type="button">${icon("unlock", "sm")}释放锁</button></div>`
    : lock.state === "foreign"
      ? `<div class="panel-foot"><button class="btn ghost sm danger-text" id="breakLockBtn" type="button">强制解除锁（会写入审计）</button></div>`
      : "";
  const lockRows = [["持有人", escapeHtml(lock.holder || "无")]];
  if (lock.expiresAt) lockRows.push(["到期", escapeHtml(fmtExpiry(lock.expiresAt))]);
  if (lock.source) lockRows.push(["来源", escapeHtml(lockSourceLabels[lock.source] || lock.source)]);

  return `<div class="tab-content"><div class="overview-grid">
    <div class="stack">
      ${panel("定义", `<div class="facts">${facts.map(([l, v]) => `<div class="fact"><span>${l}</span><strong title="${escapeHtml(v || "—")}">${escapeHtml(v || "—")}</strong></div>`).join("")}</div>`, { headRight: `<span class="mono tiny">${escapeHtml(api.id)}</span>` })}
      ${panel("SQL", `<div class="sql-editor-wrap"><div class="sql-gutter">${gutterFor(api.sql)}</div><pre class="sql-highlight" style="position:static">${highlightSql(api.sql)}</pre></div>`, { headRight: `<span class="tiny">${escapeHtml(api.operation)}</span>` })}
      ${panel("最近事件", audit.length ? `<ul class="timeline">${audit.slice(0, 8).map((r) => `<li><span class="tl-dot ${escapeHtml(r.action)}">${icon(r.action === "PUBLISH" || r.action === "candidate.activate" ? "check" : r.action === "ROLLBACK" || r.action === "release.rollback" ? "rotate" : "x")}</span><div><strong>${escapeHtml(auditLabels[r.action] || r.action)}${r.version != null ? ` v${escapeHtml(r.version)}` : ""}</strong><div class="tiny">${escapeHtml(r.actor || "—")}</div></div><span class="tiny">${escapeHtml(fmtAt(r.at))}</span></li>`).join("")}</ul>` : `<div class="empty">还没有发布、回滚或解锁事件。</div>`, { headRight: `<span class="tiny">按时间倒序展示</span>` })}
    </div>
    <div class="stack">
      ${panel("下一步", `<div class="panel-body release-actions"><button class="btn primary block" data-tab="author" type="button">${icon("wand", "sm")}去编写</button><div class="pair"><button class="btn block" data-tab="debug" type="button">${icon("play", "sm")}去调试</button><button class="btn block" data-tab="review" type="button">${icon("review", "sm")}去发布评审</button></div></div>`)}
      ${panel("编辑锁", kvList(lockRows), { bodyPad: true, headExtra: `<h2>编辑锁</h2>${icon(lock.state === "free" ? "unlock" : "lock", "sm")}`, foot: lockFoot })}
      ${panel("风险", `<ul class="reason-list">${renderReasonItems(api)}</ul>`, { bodyPad: true, headExtra: `<h2>风险</h2>${riskChip(riskOf(api))}` })}
    </div>
  </div></div>`;
}

function renderValidation() {
  if (Store.validation.status === "Not validated") return `<span class="item warn">${icon("info", "sm")}未验证</span><span class="subtle">发布前需要完成验证。</span>`;
  if (Store.validation.status === "Passed") return `<span class="item check">${icon("check", "sm")}验证通过</span><span class="item check">${icon("check", "sm")}参数已绑定</span>`;
  return `<span class="item danger-text">${icon("alert", "sm")}验证未通过</span>${Store.validation.messages.map((m) => `<span class="warn">${escapeHtml(m)}</span>`).join("")}`;
}

function renderAuthor(api) {
  const locked = Store.isFormLocked();
  const dis = disabledAttr(locked);
  const kind = api.kind || "sql-read";
  const kindExtras = kind === "http-upstream"
    ? `<div class="basics">${selectHtml("upstreamMethodSelect", "上游方法", UPSTREAM_METHODS, api.upstream?.method || "GET", {}, dis)}${fieldWrap("上游 URL", `<input id="upstreamUrlInput" class="mono" aria-label="上游 URL" placeholder="https://internal.example.com/v1/items/{id}" value="${escapeHtml(api.upstream?.url || "")}" ${dis} />`, `style="grid-column: span 3;"`)}</div>`
    : kind === "sql-write"
      ? `<div class="basics">${fieldWrap("批量审批阈值", `<input id="batchThresholdInput" type="number" min="1" aria-label="批量审批阈值" placeholder="默认 100" value="${escapeHtml(api.limits?.batchThreshold ?? "")}" ${dis} />`)}<div class="tiny muted" style="grid-column: span 3; align-self: end;">受控写入强制校验 <code>idempotencyKey</code>，超过预估影响行阈值需提供 <code>approvalTicketId</code>；支持 <code>mode=dry-run</code> 影响预估。</div></div>`
      : kind === "python-transform"
        ? fieldWrap("Python 转换脚本（需定义 <code>def transform(rows, params):</code>，AST 导入白名单 + 子进程隔离执行）", `<textarea id="pythonScriptEditor" class="mono" rows="6" aria-label="Python 转换脚本" spellcheck="false" placeholder="def transform(rows, params):&#10;    return rows" ${dis}>${escapeHtml(api.python || "")}</textarea>`)
        : "";

  const isServer = Store.session.mode === "server";
  const dsChoices = isServer
    ? [...new Set([...(Store.authoringDatasources || []).map((d) => d.id), ...(api.source ? [api.source] : [])].filter(Boolean))]
    : [...new Set([...DATA_SOURCES, ...(api.source ? [api.source] : [])].filter(Boolean))];
  const liveHints = computeLiveSqlHints(api);
  const saveLabel = isServer ? "提交候选版本" : "保存";

  return `<div class="tab-content ${locked ? "is-locked" : ""}">
    ${renderLockBanner()}
    ${Store.canAuthor() ? "" : noticeBox("", "alert", "当前角色无编写权限（需要 developer-owner / platform-admin），服务端会拒绝提交候选版本。", `data-role-gate="author"`)}
    <div class="toolbar">
      <span class="state">${Store.dirty ? `<span class="warn">${icon("info", "sm")}</span>有未保存修改` : isServer ? `${icon("check", "sm")}与服务端定义一致` : `${icon("check", "sm")}草稿与磁盘一致`}</span>
      <span class="spacer"></span>
      <button class="btn" id="formatSqlBtn" type="button" ${dis}>${icon("wand", "sm")}格式化 SQL</button>
      <button class="btn" id="inferSqlBtn" type="button" ${dis}>${icon("list", "sm")}从 SQL 提取参数与字段</button>
      <button class="btn" data-action="validate" type="button" ${disabledAttr(Store.busy || !Store.canAuthor())}>${icon("check", "sm")}验证</button>
      <button class="btn primary" data-action="save" type="button" ${disabledAttr(Store.busy || !Store.canAuthor())}>${icon("save", "sm")}${saveLabel}</button>
    </div>
    ${panel("基本信息", `<div class="stack">
      <div class="basics">${isServer && api.isNewDraft ? fieldWrap("API ID (slug)", `<input id="apiIdInput" class="mono" aria-label="API ID" placeholder="my-orders-api" value="${escapeHtml(api.id)}" ${dis} />`) : ""}${fieldWrap("名称", `<input id="apiName" aria-label="API 名称" value="${escapeHtml(api.name)}" ${dis} />`)}${selectHtml("methodSelect", "方法", METHODS, api.method, {}, dis, "HTTP 方法")}${selectHtml("operationSelect", "操作", OPERATIONS, api.operation, {}, dis, "SQL 操作")}${fieldWrap("路由", `<input id="apiPath" class="mono" aria-label="路由" value="${escapeHtml(api.path)}" ${dis} />`)}</div>
      <div class="config-grid">${selectHtml("sourceSelect", "数据源", dsChoices.length ? dsChoices : ["default"], api.source, {}, dis)}${selectHtml("schemaSelect", "Schema", SCHEMAS, api.schema, {}, dis)}${selectHtml("securitySelect", "安全方式", SECURITY, api.security, {}, dis)}${selectHtml("cacheSelect", "缓存", CACHES, api.cache, cacheLabels, dis)}</div>
    </div>`, { bodyPad: true, headRight: `<span class="tiny">${isServer ? "路由、方法与数据源配置" : "定义保存至工作区"}</span>` })}
    ${panel("SQL", `<div class="sql-editor-wrap"><div class="sql-gutter" id="sqlGutter">${gutterFor(api.sql)}</div><div class="sql-area"><pre class="sql-highlight" id="sqlHighlight" aria-hidden="true">${highlightSql(api.sql)}</pre><textarea class="sql-editor" id="sqlEditor" aria-label="SQL 编辑器" spellcheck="false" ${dis}>${escapeHtml(api.sql)}</textarea></div></div><div class="sql-hints" id="sqlLiveHints" ${liveHints.length ? "" : 'style="display:none"'}>${liveHints.map((h) => `<span class="sql-hint">${icon("alert", "sm")}${escapeHtml(h)}</span>`).join("")}</div><div class="validation-row">${renderValidation()}</div>`, { headRight: `<span class="tiny">支持 :param 命名参数绑定</span>` })}
    ${panel("", tableView(["名称", "类型", "来源", "示例值", ""], (api.params || []).map((p, idx) => `<tr><td><input class="mono" data-param="${idx}" data-field="name" aria-label="参数名" value="${escapeHtml(p.name)}" ${dis} /></td><td><select data-param="${idx}" data-field="type" aria-label="参数类型" ${dis}>${options(PARAM_TYPES, p.type)}</select></td><td><select data-param="${idx}" data-field="source" aria-label="参数来源" ${dis}>${options(["Path", "Query", "Body"], p.source, sourceLabels)}</select></td><td><input data-param="${idx}" data-field="example" aria-label="示例值" value="${escapeHtml(p.example ?? "")}" ${dis} /></td><td><button class="btn ghost icon-only danger-text" data-delete-param="${idx}" type="button" aria-label="删除参数" ${dis}>${icon("trash", "sm")}</button></td></tr>`).join(""), "没有参数。", "editable"), { headExtra: `<div class="head-left"><h2>参数</h2><span class="chip gray">${(api.params || []).length}</span></div><button class="btn sm" id="addParamBtn" type="button" ${dis}>${icon("plus", "sm")}添加</button>` })}
    ${panel("", tableView(["字段", "类型", "权限", ""], (api.fields || []).map((f, idx) => `<tr><td><input class="mono" data-response-field="${idx}" data-field="name" aria-label="字段名" value="${escapeHtml(f.name)}" ${dis} /></td><td><select data-response-field="${idx}" data-field="type" aria-label="字段类型" ${dis}>${options(FIELD_TYPES, f.type)}</select></td><td><select data-response-field="${idx}" data-field="permission" aria-label="字段权限" ${dis}>${options(["Allowed", "Denied"], f.permission, permissionLabels)}</select></td><td><button class="btn ghost icon-only danger-text" data-delete-field="${idx}" type="button" aria-label="删除字段" ${dis}>${icon("trash", "sm")}</button></td></tr>`).join(""), "没有回传字段。", "editable"), { headExtra: `<div class="head-left"><h2>回传字段</h2><span class="chip gray">${(api.fields || []).length}</span></div><button class="btn sm" id="addFieldBtn" type="button" ${dis}>${icon("plus", "sm")}添加</button>` })}
    <div class="section-divider"><span>进阶能力与治理配置</span></div>
    ${panel("Agentic 能力与运行护栏", `<div class="stack">
      <div class="config-grid">
        ${selectHtml("capabilityKindSelect", "能力类型", CAPABILITY_KINDS, kind, kindLabels, dis)}
        ${fieldWrap("工具域 (Toolset)", `<input id="toolsetInput" class="mono" aria-label="工具域 (Toolset)" placeholder="例如 commerce-orders" value="${escapeHtml(api.toolset || "")}" ${dis} />`)}
        ${fieldWrap("响应字节预算", `<input id="maxResponseBytesInput" type="number" min="256" aria-label="响应字节预算" placeholder="默认 65536" value="${escapeHtml(api.limits?.maxResponseBytes ?? "")}" ${dis} />`)}
        <div class="field"><span>OBO 委派上下文</span><label class="checkbox-row"><input id="oboEnabledCheckbox" type="checkbox" aria-label="启用 OBO 委派上下文" ${api.agentic?.oboEnabled === false ? "" : "checked"} ${dis} /><span>按最终用户身份二次收敛字段权限</span></label></div>
      </div>${kindExtras}</div>`, { bodyPad: true, attrs: `data-agentic-config="true"`, headRight: `<span class="tiny">自动同步至 HTTP 与 MCP 工具契约</span>` })}
    ${panel("分页与行级权限（可选）", `<div class="stack">
      <div class="config-grid">
        <div class="field"><span>分页模式</span><select id="paginationModeSelect" aria-label="分页模式" ${dis}>${options(["none", "keyset"], api.pagination?.mode === "keyset" ? "keyset" : "none", { none: "默认（无游标分页）", keyset: "SQL Keyset 游标分页" })}</select></div>
        ${api.pagination?.mode === "keyset"
          ? `${fieldWrap("排序列 (col:ASC|DESC)", `<input id="paginationOrderByInput" class="mono" aria-label="Keyset 排序列" placeholder="created_at:DESC, id:ASC" value="${escapeHtml(api.pagination._orderByText !== undefined ? api.pagination._orderByText : formatKeysetOrderBy(api.pagination.orderBy))}" ${dis} />`)}${fieldWrap("默认页大小", `<input id="paginationDefaultSizeInput" type="number" min="1" aria-label="默认页大小" placeholder="20" value="${escapeHtml(api.pagination.defaultPageSize ?? "")}" ${dis} />`)}${fieldWrap("最大页大小", `<input id="paginationMaxSizeInput" type="number" min="1" aria-label="最大页大小" placeholder="100" value="${escapeHtml(api.pagination.maxPageSize ?? "")}" ${dis} />`)}`
          : `<div class="tiny muted" style="grid-column: span 3; align-self: end;">小结果集直接返回；需稳定翻页时启用 Keyset 游标分页，由数据库从上一页最后一行继续查询。</div>`}
      </div>
      <div class="config-grid">
        <div class="field"><span>强制 OBO 身份</span><label class="checkbox-row"><input id="oboRequiredCheckbox" type="checkbox" aria-label="强制 OBO 用户身份" ${api.agentic?.oboRequired ? "checked" : ""} ${dis} /><span>无已验证用户上下文时直接拒绝</span></label></div>
        ${fieldWrap("部门行隔离列", `<input id="rowScopeDeptInput" class="mono" aria-label="部门隔离列" placeholder="例如 department" value="${escapeHtml(api.agentic?.rowScope?.departmentColumn || "")}" ${dis} />`)}
        ${fieldWrap("区域行隔离列", `<input id="rowScopeRegionInput" class="mono" aria-label="区域隔离列" placeholder="例如 region" value="${escapeHtml(api.agentic?.rowScope?.regionColumn || "")}" ${dis} />`)}
        <div class="tiny muted" style="align-self: end;">配置部门或区域列名后，服务端会在执行前自动注入只读范围条件，不依赖 SQL 手写。</div>
      </div>
    </div>`, { bodyPad: true, attrs: `data-panel="author-governance"`, headRight: `<span class="tiny">游标分页与数据范围隔离</span>` })}
  </div>`;
}

function renderSchemaExplorer(api) {
  if (Store.session.mode !== "server" || Store.tab !== "author") return "";
  const st = Store.schemaState || {};
  const loadedForDs = st.dataSourceId === api.source && Array.isArray(st.tables);
  const body = st.loading
    ? `<div class="tiny muted">正在探查数据源 ${escapeHtml(api.source)} 表结构…</div>`
    : st.error
      ? `<div class="tiny danger-text">${escapeHtml(st.error)}</div>`
      : loadedForDs && st.tables.length
        ? `<div class="schema-tree">${st.tables.map((t) => `<div class="schema-table"><div class="schema-table-head"><button class="schema-col-chip" data-insert-sql="${escapeHtml(t.name)}" type="button">${escapeHtml(t.name)}</button><span class="tiny">${t.columns?.length || 0} 列</span></div><div class="schema-cols">${(t.columns || []).map((c) => `<button class="schema-col-chip" data-insert-sql="${escapeHtml(c.name)}" title="${escapeHtml(c.dataType || "")}" type="button">${escapeHtml(c.name)}</button>`).join("")}</div></div>`).join("")}</div>`
        : `<div class="tiny muted">点击上方按钮读取 <span class="mono">${escapeHtml(api.source || "default")}</span> 的只读表与列（点击列名可插入 SQL）。</div>`;
  return `<div class="insp-section" data-panel="schema-explorer"><div class="insp-head"><h3>数据源表结构</h3><button class="btn sm" id="loadSchemaBtn" type="button" ${disabledAttr(st.loading)}>${icon("rotate", "sm")}加载表结构</button></div>${body}</div>`;
}

function renderInspector(api) {
  const fields = api.fields || [];
  const allowed = fields.filter((f) => f.permission === "Allowed").length;
  const locked = Store.isFormLocked();
  const lock = lockSummary(api);
  return `<aside class="inspector" aria-label="治理检查">
    ${renderSchemaExplorer(api)}
    <div class="insp-section"><div class="insp-head"><h3>风险</h3>${riskChip(riskOf(api))}</div><ul class="reason-list">${renderReasonItems(api)}</ul></div>
    <div class="insp-section"><div class="insp-head"><h3>字段权限</h3><span class="${allowed < fields.length ? "warn" : "check"}">${allowed}/${fields.length} 允许</span></div><div class="perm-list">${fields.map((f, idx) => `<div class="perm-row"><span class="mono">${escapeHtml(f.name)}</span><button class="perm-toggle ${escapeHtml(f.permission)}" data-toggle-permission="${idx}" type="button" ${disabledAttr(locked)}>${permissionLabels[f.permission] || f.permission}</button></div>`).join("") || `<div class="empty">没有字段。</div>`}</div></div>
    <div class="insp-section" data-inspector="capability-ir"><div class="insp-head"><h3>Agentic MCP 契约</h3><span class="chip blue">${escapeHtml(api.kind || "sql-read")}</span></div><div class="stack" style="gap:6px;">
      <div class="row"><span class="tiny muted">工具名</span><span class="mono">${escapeHtml(String(api.id || "").replace(/-/g, "_") || "-")}</span></div>
      <div class="row"><span class="tiny muted">副作用</span><span class="chip ${(api.kind || "sql-read") === "sql-write" ? "amber" : "green"}">${(api.kind || "sql-read") === "sql-write" ? "write (需幂等键)" : "read-only"}</span></div>
      <div class="row"><span class="tiny muted">契约覆盖</span><span class="tiny mono">${(api.params || []).length} 参数 · ${allowed}/${fields.length} 字段</span></div>
      ${api.toolset ? `<div class="row"><span class="tiny muted">Toolset</span><span class="chip gray">${escapeHtml(api.toolset)}</span></div>` : ""}
      <button class="btn sm block" data-copy-text="${escapeHtml(buildDebugMcpSnippet(api))}" data-copy-label="MCP tools/call 模板" type="button">${icon("copy", "sm")}复制 MCP tools/call</button>
    </div></div>
    <div class="insp-section"><div class="insp-head"><h3>验证</h3><span class="${Store.validation.status === "Passed" ? "check" : "warn"}">${validationLabels[Store.validation.status]}</span></div>${Store.validation.messages.length ? `<ul class="reason-list">${Store.validation.messages.map((m) => `<li class="warn">${icon("alert", "sm")}<span class="muted">${escapeHtml(m)}</span></li>`).join("")}</ul>` : ""}</div>
    <div class="insp-section"><div class="insp-head"><h3>编辑锁</h3></div><div class="row muted">${icon(lock.state === "free" ? "unlock" : "lock", "sm")}<span>${escapeHtml(lock.text)}</span></div></div>
  </aside>`;
}

function renderDebug(api) {
  const st = Store.debugState;
  const fields = (api.fields || []).filter((f) => f.permission === "Allowed");
  const rows = st.resultRows || [];
  const statusCls = st.status === "200 OK" ? "check" : st.status === "Blocked" ? "danger-text" : "subtle";
  const kind = api.kind || "sql-read";
  const toolName = String(api.id || "").replace(/-/g, "_");
  const snippetText = Store.debugSnippetTab === "mcp" ? buildDebugMcpSnippet(api) : buildDebugCurl(api);
  const numCls = (f) => (f.type === "NUMERIC" || f.type === "INTEGER" ? "number" : "");
  const resultContent = rows.length
    ? Store.debugView === "json"
      ? `<pre class="json-pre mono" id="debugJsonPre">${escapeHtml(JSON.stringify(rows, null, 2))}</pre>`
      : `<div class="result-scroll">${tableView(fields.map((f) => ({ label: escapeHtml(f.name), cls: numCls(f) })), rows.map((r) => `<tr>${fields.map((f) => `<td class="${numCls(f)}">${escapeHtml(r[f.name] ?? "")}</td>`).join("")}</tr>`).join(""), "", "compact")}</div>`
    : `<div class="empty">${st.status === "Blocked" ? "调试被阻止，请先修复验证问题。" : "填写参数后运行调试，结果会显示在这里。"}</div>`;

  return `<div class="tab-content">
    ${Store.session.mode === "server" ? noticeBox("info", "info", "<strong>服务端调试</strong>：通过统一执行引擎校验参数、字段权限与运行护栏。") : noticeBox("", "info", "<strong>示例数据</strong>：本地调试不连接数据源，只验证定义并按字段类型生成样例行。真实执行将在服务端调试中接入数据面。")}
    <div class="agentic-hint" data-agentic-debug-hint="true">${icon("wand", "sm")}<div><strong>MCP Progressive Discovery</strong>：生产 /mcp 支持通过 <code>dataapi_discover_apis</code> → <code>dataapi_describe_api(toolName="${escapeHtml(toolName)}")</code> → <code>dataapi_invoke_api</code> 调用${kind === "sql-write" ? `；当前为 <span class="chip amber">sql-write · dry-run 预览</span> 模式` : ""}。</div></div>
    <div class="debug-grid">
      ${panel("请求", `<div class="stack">
        <div class="mono tiny" style="word-break:break-all">${escapeHtml(api.path)}</div>
        ${(api.params || []).map((p, i) => fieldWrap(`${escapeHtml(p.name)} <span class="subtle">${escapeHtml(p.type || "")} · ${escapeHtml(sourceLabels[p.source] || p.source || "")}</span>`, `<input class="mono" data-debug-param="${i}" value="${escapeHtml(p.example || "")}" />`)).join("") || `<div class="tiny">此 API 没有参数。</div>`}
        ${Store.canDebug() ? `<button class="btn primary block" id="runDebugBtn" type="button">${icon("play", "sm")}运行调试</button>` : noticeBox("", "alert", "当前角色无调试权限（需要 developer-owner / api-admin / platform-admin），服务端会拒绝调试请求。", `data-role-gate="debug"`)}
      </div>`, { bodyPad: true, headExtra: `<h2>请求</h2>${methodBadge(api.method)}` })}
      <section class="panel debug-result">
        <div class="panel-head"><h2>结果</h2><div class="row">
          <div class="view-toggle" role="tablist" aria-label="结果视图"><button class="${Store.debugView === "table" ? "active" : ""}" data-debug-view="table" type="button">表格</button><button class="${Store.debugView === "json" ? "active" : ""}" data-debug-view="json" type="button">JSON</button></div>
          <button class="btn sm" data-action="copy-result" type="button" ${rows.length ? "" : "disabled"}>${icon("copy", "sm")}复制</button>
          <button class="btn sm" data-action="download" type="button" ${rows.length ? "" : "disabled"}>${icon("download", "sm")}下载</button>
        </div></div>
        <div class="stats">
          <div class="stat"><span>状态</span><strong class="${statusCls}">${escapeHtml(debugStatusLabels[st.status] || st.status)}</strong></div>
          <div class="stat"><span>耗时</span><strong>${escapeHtml(st.time)}</strong></div>
          <div class="stat"><span>行数</span><strong>${escapeHtml(st.rows)}</strong></div>
          <div class="stat"><span>缓存</span><strong>${escapeHtml(st.cache)}</strong></div>
        </div>${resultContent}
      </section>
    </div>
    ${panel("", `<pre class="snippet-pre mono" id="debugSnippetPre">${escapeHtml(snippetText)}</pre>`, {
      headExtra: `<div class="head-left"><h2>调用代码片段</h2><span class="tiny">可直接用于终端或 Agent 调试</span></div><div class="row"><div class="view-toggle" role="tablist" aria-label="代码片段格式"><button class="${Store.debugSnippetTab === "curl" ? "active" : ""}" data-snippet-tab="curl" type="button">cURL</button><button class="${Store.debugSnippetTab === "mcp" ? "active" : ""}" data-snippet-tab="mcp" type="button">MCP tools/call</button></div><button class="btn sm" data-copy-text="${escapeHtml(snippetText)}" data-copy-label="调用代码片段" type="button">${icon("copy", "sm")}复制代码</button></div>`
    })}
    ${Store.session.mode === "server" ? renderConsumerPlayground(api) : ""}
    ${Store.session.mode === "server" ? renderAcceptancePanel(api, { editable: true }) : ""}
  </div>`;
}

function renderConsumerPlayground(api) {
  const pg = Store.playground || {};
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "http://127.0.0.1:4174";
  const mcpClientCfg = JSON.stringify({ mcpServers: { "dataapi-studio": { type: "streamable-http", url: `${origin}/mcp`, headers: { Authorization: "Bearer <YOUR_CONSUMER_SECRET>" } } } }, null, 2);
  const outHtml = pg.body !== null
    ? `<pre class="json-pre mono" id="playgroundOutputPre">${escapeHtml(JSON.stringify(pg.body, null, 2))}</pre>`
    : `<div class="tiny muted">输入 Consumer Credential（<code>dapi_...</code>，仅驻留内存不落盘），直接验证真实 /svc/* 限流、脱敏、OBO 与 Keyset 翻页或 /mcp 调用。</div>`;
  return panel("", `<div class="stack">
    <div class="inline-form-grid">
      ${fieldWrap("消费端凭据 (dapi_...)", `<input id="playgroundCredInput" type="password" class="mono" placeholder="dapi_..." value="${escapeHtml(pg.credential || "")}" />`)}
      ${fieldWrap("OBO 用户令牌（可选 X-Delegated-User-Token）", `<input id="playgroundDelegatedInput" type="password" class="mono" placeholder="dpat_...（用于行级权限隔离）" value="${escapeHtml(pg.delegatedToken || "")}" />`)}
      <div class="row wrap" style="gap:8px;">
        <button class="btn sm primary" id="playgroundRunHttpBtn" type="button" ${disabledAttr(pg.busy)}>${icon("play", "sm")}调用 /svc HTTP</button>
        <button class="btn sm" id="playgroundRunMcpBtn" type="button" ${disabledAttr(pg.busy)}>${icon("wand", "sm")}调用 /mcp 工具</button>
        ${pg.nextCursor ? `<button class="btn sm" id="playgroundNextPageBtn" type="button" ${disabledAttr(pg.busy)}>下一页 (Keyset)</button>` : ""}
      </div>
    </div>
    ${pg.status ? `<div class="row wrap tiny"><span class="chip ${pg.error ? "red" : "green"}">${escapeHtml(pg.status)}</span><span class="mono">${escapeHtml(pg.channel || "")}</span>${pg.traceparent ? `<span class="mono muted">traceparent: ${escapeHtml(pg.traceparent)}</span>` : ""}</div>` : ""}
    ${outHtml}
  </div>`, {
    bodyPad: true,
    attrs: `data-panel="consumer-playground"`,
    headExtra: `<div class="head-left"><h2>消费侧 HTTP / MCP 实时演练</h2><span class="chip blue">真实数据面</span></div><button class="btn sm" data-copy-text="${escapeHtml(mcpClientCfg)}" data-copy-label="MCP 客户端配置" type="button">${icon("copy", "sm")}复制 MCP 客户端配置</button>`
  });
}

const COMPAT_META = {
  compatible: { tone: "green", label: "旧请求仍能用" },
  migration_required: { tone: "amber", label: "需调用方迁移" },
  parallel_version_required: { tone: "red", label: "须并行发新版本" }
};

function renderAcceptancePanel(api, { editable = false } = {}) {
  if (Store.session.mode !== "server") return "";
  const cases = Array.isArray(api.acceptanceCases) ? api.acceptanceCases : [];
  const report = Store.acceptanceReport || (api.openCandidate && api.openCandidate.acceptanceReport) || null;
  const openHash = (api.openCandidate && api.openCandidate.definitionHash) || null;
  const isStale = Boolean(report && openHash && report.definitionHash && report.definitionHash !== openHash);
  const reportByCase = new Map((Array.isArray(report?.results) ? report.results : []).map((r) => [r.caseId, r]));

  const summaryChip = !cases.length
    ? `<span class="chip gray">尚未配置示例</span>`
    : !report
      ? `<span class="chip amber">待运行 (${cases.length} 组)</span>`
      : isStale
        ? `<span class="chip amber">报告已过期（请重跑）</span>`
        : report.passed
          ? `<span class="chip green">${icon("check", "sm")}通过 ${report.passedCases}/${report.totalCases}</span>`
          : `<span class="chip red">${icon("alert", "sm")}失败 ${report.failedCases}/${report.totalCases}</span>`;

  const chBadge = (chRes, name) => {
    if (!chRes) return `<span class="chip gray">${name}: —</span>`;
    return `<span class="chip ${chRes.passed ? "green" : "red"}">${name}: ${chRes.passed ? "PASS" : escapeHtml(chRes.errorCode || "FAIL")}</span>`;
  };

  if (!editable) {
    const rows = cases.map((c) => {
      const res = reportByCase.get(c.id);
      const httpRes = res && res.channels && res.channels.http;
      const mcpRes = res && res.channels && res.channels.mcp;
      const fails = [...((httpRes && httpRes.failures) || []), ...((mcpRes && mcpRes.failures) || [])];
      return `<tr>
        <td><strong>${escapeHtml(c.name)}</strong><div class="tiny mono">${escapeHtml(c.id)}</div></td>
        <td class="mono tiny">${escapeHtml(c.identity?.kind === "unauthenticated" ? "未认证" : c.identity?.consumerId || "虚拟消费端")}</td>
        <td><span class="chip ${c.expect?.outcome === "deny" ? "amber" : "blue"}">${c.expect?.outcome === "deny" ? `拒绝${c.expect?.errorCode ? ` (${escapeHtml(c.expect.errorCode)})` : ""}` : "允许"}</span></td>
        <td><div class="row wrap">${chBadge(httpRes, "HTTP")}${chBadge(mcpRes, "MCP")}</div>${fails.length ? `<div class="tiny danger-text">${escapeHtml(fails[0])}</div>` : ""}</td>
      </tr>`;
    }).join("");
    return panel("", tableView(["示例", "身份", "期望", "HTTP / MCP 验收结果"], rows, "未保存验收示例；建议在“调试”页添加后固化为发布门禁。"), {
      attrs: `data-panel="acceptance-review"`,
      headExtra: `<div class="head-left"><h2>可重复验收示例</h2>${summaryChip}</div><button class="btn sm" id="runReviewAcceptanceBtn" type="button" ${disabledAttr(Store.acceptanceBusy || !cases.length)}>${icon("play", "sm")}执行候选版本验收 (HTTP + MCP)</button>`
    });
  }

  const editRows = cases.map((c, idx) => {
    const res = reportByCase.get(c.id);
    const httpRes = res && res.channels && res.channels.http;
    const mcpRes = res && res.channels && res.channels.mcp;
    const paramsVal = c._paramsText !== undefined ? c._paramsText : JSON.stringify(c.request?.params || {});
    const reqVal = (c.expect?.requiredFields || []).join(", ");
    const forbVal = (c.expect?.forbiddenFields || []).join(", ");
    return `<tr>
      <td><input class="mono" data-acceptance-idx="${idx}" data-acceptance-field="name" aria-label="示例名称" value="${escapeHtml(c.name || "")}" /></td>
      <td><select data-acceptance-idx="${idx}" data-acceptance-field="identityKind" aria-label="调用身份">${options(["consumer", "unauthenticated"], c.identity?.kind || "consumer", { consumer: "消费端", unauthenticated: "未认证" })}</select><input class="mono" style="margin-top:4px;" data-acceptance-idx="${idx}" data-acceptance-field="consumerId" placeholder="消费端 ID（留空用虚拟绑定）" value="${escapeHtml(c.identity?.consumerId || "")}" /></td>
      <td><input class="mono" data-acceptance-idx="${idx}" data-acceptance-field="paramsJson" aria-label="参数 JSON" value="${escapeHtml(paramsVal)}" /></td>
      <td><select data-acceptance-idx="${idx}" data-acceptance-field="outcome" aria-label="期望结果">${options(["allow", "deny"], c.expect?.outcome || "allow", { allow: "允许", deny: "拒绝" })}</select><input class="mono" style="margin-top:4px;" data-acceptance-idx="${idx}" data-acceptance-field="errorCode" placeholder="拒绝错误码（可选）" value="${escapeHtml(c.expect?.errorCode || "")}" /></td>
      <td><input class="mono" data-acceptance-idx="${idx}" data-acceptance-field="requiredFields" placeholder="必含字段 a, b" value="${escapeHtml(reqVal)}" /><input class="mono" style="margin-top:4px;" data-acceptance-idx="${idx}" data-acceptance-field="forbiddenFields" placeholder="禁出字段 ssn" value="${escapeHtml(forbVal)}" /></td>
      <td><div class="row wrap">${chBadge(httpRes, "HTTP")}${chBadge(mcpRes, "MCP")}</div></td>
      <td><button class="btn ghost icon-only danger-text" data-delete-acceptance-case="${idx}" type="button" aria-label="删除验收示例">${icon("trash", "sm")}</button></td>
    </tr>`;
  }).join("");

  return panel("", tableView(["示例名称", "身份", "请求参数 (JSON)", "期望结果", "字段断言", "双通道状态", ""], editRows, "暂无验收示例。点击“添加示例”定义 HTTP + MCP 自动验收契约。", "editable"), {
    attrs: `data-panel="acceptance-cases"`,
    headExtra: `<div class="head-left"><h2>可重复验收示例 (HTTP + MCP)</h2>${summaryChip}</div><div class="row"><button class="btn sm" id="addAcceptanceCaseBtn" type="button">${icon("plus", "sm")}添加示例</button><button class="btn sm" id="saveAcceptanceCasesBtn" type="button">${icon("save", "sm")}保存验收示例</button><button class="btn sm primary" id="runAcceptanceBtn" type="button" ${disabledAttr(Store.acceptanceBusy || !cases.length)}>${icon("play", "sm")}运行 HTTP + MCP 验收</button></div>`
  });
}

function renderApprovalPolicy() {
  const rows = (Store.policies || []).map((r) => `<tr><td class="mono">${escapeHtml(r.operation)}</td><td>${escapeHtml(r.defaultAction)}</td><td>${escapeHtml(r.warning)}</td><td>${escapeHtml(r.approval)}</td></tr>`).join("");
  return panel("审批策略", Store.policies?.length ? tableView(["操作", "默认", "提醒", "审批"], rows, "") : `<div class="empty">${Store.govError ? "目录暂不可用。" : "暂无策略。"}</div>`, {
    chips: `<span class="chip amber">参考 · 本版本未执行</span>`,
    headRight: `<span class="tiny">默认不需要审批，命中风险规则时才需要</span>`
  });
}

function renderImpactPanel(impactRead) {
  if (!impactRead) return panel("影响分析", `<div class="empty">尚无待发布候选，暂无影响分析。</div>`);
  if (readFailed(impactRead)) {
    return panel("影响分析", noticeBox("", "alert", `影响分析未读取成功（${escapeHtml(readFailedLabel(impactRead, ""))}），为避免误判不显示为“无影响”。<button class="btn sm" type="button" data-selected-reload>重新加载</button>`, `data-role-gate="impact"`), {
      bodyPad: true,
      headExtra: `<h2>影响分析</h2><span class="chip amber">读取失败</span>`
    });
  }
  const imp = impactRead.data;
  if (!imp) return panel("影响分析", `<div class="empty">无待发布候选，暂无影响分析。</div>`);
  const added = (imp.fields && imp.fields.added) || [];
  const removed = (imp.fields && imp.fields.removed) || [];
  const compat = imp.compatibility || null;
  const verdict = (compat && compat.verdict) || "compatible";
  const cmeta = COMPAT_META[verdict] || COMPAT_META.compatible;
  const reasons = Array.isArray(compat && compat.reasons) ? compat.reasons : [];
  const reasonListHtml = reasons.length
    ? `<ul class="reason-list" style="margin-top:10px;">${reasons.map((r) => `<li class="${r.severity === "parallel_version_required" ? "danger-text" : "warn"}">${icon("alert", "sm")}<span class="muted"><span class="mono">${escapeHtml(r.code)}</span> · ${escapeHtml(r.message)}</span></li>`).join("")}</ul>`
    : "";

  return panel("影响分析", `${kvList([
    ["相容性判定", `<span class="chip ${cmeta.tone}" data-compatibility-verdict="${escapeHtml(verdict)}">${escapeHtml(cmeta.label)}</span>`],
    ["新增字段", added.length ? added.map(escapeHtml).join(", ") : "无", "mono"],
    ["移除字段", removed.length ? removed.map(escapeHtml).join(", ") : "无", "mono"],
    ["受影响绑定", String(imp.bindings ? imp.bindings.total : 0)],
    ["受影响消费者", String(imp.consumers ? imp.consumers.count : 0)]
  ])}${reasonListHtml}`, {
    bodyPad: true,
    headExtra: `<div class="head-left"><h2>影响分析</h2><span class="chip ${cmeta.tone}">${escapeHtml(cmeta.label)}</span></div><span class="tiny">环境 <span class="mono">${escapeHtml(imp.environment || "prod")}</span></span>`
  });
}

function isWriteApi(api) {
  if (!api) return false;
  if (api.kind === "sql-write") return true;
  const op = String(api.operation || "").toUpperCase();
  return op === "INSERT" || op === "UPDATE" || op === "DELETE";
}

function renderWriteTicketsPanel(api) {
  if (Store.session.mode !== "server" || !isWriteApi(api)) return "";
  const ticketsRead = api.writeTicketsRead || null;
  const tickets = Array.isArray(api.writeTickets) ? api.writeTickets : [];
  const headExtra = `<div class="head-left"><h2>批量写入审批单</h2><span class="chip gray">${tickets.length}</span></div><span class="tiny">环境 <span class="mono">${escapeHtml(Store.environment || "prod")}</span></span>`;
  if (readFailed(ticketsRead)) {
    return panel("", noticeBox("", "alert", `审批单读取失败（${escapeHtml(readFailedLabel(ticketsRead, ""))}）。<button class="btn sm" type="button" data-selected-reload>重新加载</button>`, `data-role-gate="write-tickets"`), {
      bodyPad: true,
      attrs: `data-panel="write-tickets"`,
      headExtra
    });
  }
  const nowMs = Date.now();
  const rows = tickets.map((t) => {
    const expired = t.expiresAt && Date.parse(t.expiresAt) <= nowMs;
    const statusChipHtml = t.revokedAt
      ? `<span class="chip red">已撤销</span>`
      : t.consumedAt
        ? `<span class="chip gray">已消费</span>`
        : expired
          ? `<span class="chip amber">已过期</span>`
          : `<span class="chip green">有效</span>`;
    const canRevoke = Store.canReview() && !t.revokedAt && !t.consumedAt && !expired;
    return `<tr>
      <td><span class="mono">${escapeHtml(t.ticketId)}</span><div class="tiny muted">${escapeHtml(t.reason || "")}</div></td>
      <td class="mono">${escapeHtml(t.environment || "prod")}</td>
      <td class="number mono">${escapeHtml(String(t.maxEstimatedRows ?? "—"))}</td>
      <td class="tiny">${escapeHtml(fmtAt(t.expiresAt) || t.expiresAt || "—")}</td>
      <td>${statusChipHtml}</td>
      <td>${canRevoke ? `<button class="btn ghost sm danger-text" data-revoke-write-ticket="${escapeHtml(t.ticketId)}" type="button" ${disabledAttr(Store.writeTicketBusy)}>撤销</button>` : `<span class="subtle">—</span>`}</td>
    </tr>`;
  }).join("");
  const foot = Store.canReview()
    ? `<div class="panel-foot"><div class="row wrap" style="gap:8px;width:100%;align-items:center;"><input id="writeTicketMaxRows" type="number" min="1" style="width:110px;" aria-label="最大影响行数" placeholder="最大行数" value="${escapeHtml(Store.writeTicketMaxRows)}" ${disabledAttr(Store.writeTicketBusy)} /><input id="writeTicketReason" style="flex:1;min-width:180px;" aria-label="审批单理由" placeholder="审批理由（至少 8 字，写入审计）" value="${escapeHtml(Store.writeTicketReason)}" ${disabledAttr(Store.writeTicketBusy)} /><button class="btn sm primary" id="issueWriteTicketBtn" type="button" ${disabledAttr(Store.writeTicketBusy)}>${icon("plus", "sm")}签发审批单</button></div></div>`
    : `<div class="panel-foot"><div class="tiny muted" data-role-gate="write-tickets">当前角色无签发审批单权限（需要 reviewer / api-admin / platform-admin）。</div></div>`;
  return panel("", tableView(["审批单号", "环境", "最大行数", "过期时间", "状态", "操作"], rows, "暂无批量写入审批单。"), {
    attrs: `data-panel="write-tickets"`,
    headExtra,
    foot
  });
}

function renderReview(api) {
  const locked = Store.isReadOnly();
  const previous = previousSnapshot(api);
  const diffRows = buildVersionDiff(api);
  const changed = diffRows.filter((r) => r.changed).length;
  const visibleDiff = Store.diffOnlyChanged ? diffRows.filter((r) => r.changed) : diffRows;
  const review = api.review || {};
  const approvalsRead = review.approvalsRead || null;
  const approvalsFailed = readFailed(approvalsRead);
  const settingsData = Store.settingsValue("settings");
  const pSum = settingsData && settingsData.approvalPolicy;
  const pRules = settingsData && settingsData.approvalPolicyRules;
  const approvalText = !pSum
    ? "审批要求以服务器返回的策略为准；当前未读取到策略明细。"
    : !Array.isArray(pRules)
      ? `服务器未返回策略规则明细（策略版本 ${pSum.version ?? "未提供"}）。`
      : pRules.length === 0
        ? "当前策略未定义任何审批规则；仅内建硬规则仍会阻止不安全发布。"
        : `发布需按当前策略满足：${pRules.map((r) => `${r.requiredRole || "未指定角色"}×${r.requiredCount ?? 0}`).join("、")}（策略 hash ${String(pSum.hash || "未提供").slice(0, 12)}…）。`;

  const reviewActions = Store.canReview() && !approvalsFailed
    ? `<div class="pair"><button class="btn" id="approveBtn" type="button">${icon("check", "sm")}通过审批</button><button class="btn" id="requestChangesBtn" type="button">要求修改</button></div>`
    : approvalsFailed
      ? noticeBox("", "alert", `审批记录未读取成功（${escapeHtml(readFailedLabel(approvalsRead, ""))}），为避免误判已禁用审批操作。<button class="btn sm" type="button" data-selected-reload>重新加载</button>`, `data-role-gate="approvals"`)
      : `<div class="tiny muted" data-role-gate="review">当前角色无审批权限（需要 reviewer / api-admin / platform-admin）。</div>`;
  const compatData = review.impact && review.impact.state === "ok" && review.impact.data ? review.impact.data.compatibility : null;
  const migrationGateHtml = Store.session.mode === "server" && compatData && compatData.verdict === "migration_required"
    ? `<div class="stack" style="gap:6px;" data-compatibility-ack="true"><label class="checkbox-row"><input id="compatibilityAckCheckbox" type="checkbox" ${Store.compatibilityAck ? "checked" : ""} /><span>确认已协调调用方完成迁移</span></label><input id="compatibilityAckNote" placeholder="迁移说明（可选）" value="${escapeHtml(Store.compatibilityAckNote || "")}" /></div>`
    : "";
  const emergencyGateHtml = Store.session.mode === "server" && compatData && compatData.canEmergencyOverride && Store.canEmergencyOverride()
    ? `<div class="stack" style="gap:6px;" data-emergency-revocation="true"><label class="checkbox-row"><input id="emergencyRevocationToggle" type="checkbox" ${Store.emergencyRevocation ? "checked" : ""} /><span>紧急撤权：立即收紧字段/移除曝光</span></label>${Store.emergencyRevocation ? `<input id="emergencyRevocationReason" placeholder="填写紧急撤权理由（至少 8 字，写入审计）" value="${escapeHtml(Store.emergencyRevocationReason || "")}" />` : ""}</div>`
    : "";

  const publishActions = Store.canPublish()
    ? `${migrationGateHtml}${emergencyGateHtml}<button class="btn primary block" id="publishBtn" type="button" ${disabledAttr(locked)}>立即发布</button><div class="pair"><button class="btn" id="scheduleBtn" type="button" ${disabledAttr(locked)}>${icon("calendar", "sm")}定时发布</button><button class="btn danger" id="rollbackBtn" type="button" ${disabledAttr(locked)}>${icon("rotate", "sm")}回滚</button></div>`
    : `<div class="tiny muted" data-role-gate="publish">当前角色无发布权限（需要 developer-owner / api-admin / platform-admin）。</div>`;

  const kvRows = [
    ["已审批", approvalsFailed ? "读取失败" : review.approved ? "是" : "否", approvalsFailed ? "warn" : review.approved ? "check" : ""],
    ["要求修改", approvalsFailed ? "读取失败" : review.changesRequested ? "是" : "否", approvalsFailed ? "warn" : review.changesRequested ? "warn" : ""]
  ];
  if (review.candidateState) kvRows.push(["候选状态", escapeHtml(review.candidateState), "mono"]);
  kvRows.push(["定时发布", review.scheduled ? "已安排" : "否"], ["版本", `v${escapeHtml(api.version)}`]);

  return `<div class="tab-content">${renderLockBanner()}<div class="review-grid">
    <div class="stack">
      ${panel("变更摘要", `<p class="muted">路由 <span class="mono">${escapeHtml(api.path)}</span> 使用 <span class="mono">${escapeHtml(api.operation)}</span>。当前有 ${(api.fields || []).length} 个回传字段、${(api.params || []).length} 个参数、${(api.fields || []).filter((f) => f.permission === "Denied").length} 个拒绝字段。${escapeHtml(approvalText)}</p>`, {
        bodyPad: true,
        headExtra: `<h2>变更摘要</h2>${riskChip(riskOf(api))}<label class="tiny env-picker"><span>环境</span><select id="environmentSelect" class="mono">${options(["dev", "test", "prod"], Store.environment)}</select></label>`
      })}
      ${panel("", tableView(["项目", "上一版本", "当前草稿"], visibleDiff.map((r) => `<tr class="${r.changed ? "changed" : ""}"><td>${r.label}</td><td>${escapeHtml(r.before)}</td><td>${escapeHtml(r.after)}</td></tr>`).join(""), "当前草稿与基线版本无差异。", "diff-table"), {
        headExtra: `<div class="head-left"><h2>版本差异</h2><span class="tiny">${diffBaseLabel(api, previous, changed)}</span></div><button class="btn sm ${Store.diffOnlyChanged ? "primary" : ""}" id="toggleDiffOnlyBtn" type="button">${Store.diffOnlyChanged ? "查看全部" : `仅看变更 (${changed})`}</button>`
      })}
      ${renderApprovalPolicy()}
      ${renderImpactPanel(review.impact)}
      ${Store.session.mode === "server" ? renderAcceptancePanel(api, { editable: false }) : ""}
      ${renderWriteTicketsPanel(api)}
    </div>
    <div class="stack sticky">
      ${panel("发布控制", kvList(kvRows), { bodyPad: true, headExtra: `<h2>发布控制</h2>${statusChip(api.status)}`, foot: `<div class="panel-foot release-actions">${reviewActions}${publishActions}</div>` })}
      ${isWriteApi(api)
        ? noticeBox("", "alert", "回滚说明：回滚服务版本只会恢复接口定义与路由，不会自动回退此前已修改的业务数据，历史写入需单独执行业务补偿。", 'data-write-rollback-warning="true"')
        : ""}
      ${Store.session.mode === "server"
        ? noticeBox("info", "shield", "服务端审批记录已绑定候选内容哈希与审批人身份，禁止自审与过期哈希发布。")
        : noticeBox("", "alert", "本地模式下审批只是一个标记，未绑定内容哈希与审批人身份。服务端模式将强制使用正式审批记录。")}
    </div>
  </div></div>`;
}

function renderStatusbar(api) {
  return `<footer class="statusbar">
    <span class="mono">API ID：${escapeHtml(api.id)}</span><span class="sep"></span>
    <span>版本：v${escapeHtml(api.version)}（${escapeHtml(statusLabels[api.status] || api.status)}）</span><span class="sep"></span>
    <span class="${Store.dirty ? "warn" : ""}">${Store.dirty ? "有未保存修改" : "所有修改已保存"}</span><span class="sep"></span>
    <span class="${Store.validation.status === "Passed" ? "check" : Store.validation.status === "Failed" ? "danger-text" : ""}">${validationLabels[Store.validation.status]}</span>
    <span class="spacer"></span><span>操作者 ${escapeHtml(Store.actor)}</span>
  </footer>`;
}

function renderApiDetail() {
  if (!Store.selected) return `<div class="main"><div class="empty">正在加载…</div></div>`;
  const api = Store.selectedApi;
  const withInspector = Store.tab === "author" || Store.tab === "debug";
  const content = Store.tab === "author" ? renderAuthor(api) : Store.tab === "debug" ? renderDebug(api) : Store.tab === "review" ? renderReview(api) : renderOverview(api);
  return `<div class="main">${renderApiHeader(api)}<div class="main-scroll"><div class="tab-body ${withInspector ? "with-inspector" : ""}">${content}${withInspector ? renderInspector(api) : ""}</div></div>${renderStatusbar(api)}</div>`;
}

/* ---------- Governance & Settings ---------- */

function renderGovernance() {
  const unavailable = `<div class="empty">目录暂不可用。</div>`;
  return `<div class="page"><div class="page-inner">
    <div class="page-head"><div><h1>治理</h1><p>平台级目录：错误码、审批策略、Python 包。与 <span class="mono">dataapi gov</span> 命令读取同一份数据，只读。</p></div></div>
    ${noticeBox("", "info", "标为 <strong>“参考 · 本版本未执行”</strong> 的目录描述目标策略，当前版本不会由平台强制执行。只有标为 <strong>“已执行”</strong> 的条目由运行时策略引擎实际返回。")}
    <div class="gov-grid">
      ${panel("", Store.govError ? unavailable : `<table class="table"><thead><tr><th>代码</th><th>何时</th></tr></thead><tbody id="errorCodeRows">${renderErrorCodeRows()}</tbody></table>`, {
        wide: true,
        headExtra: `<div class="head-left"><h2>统一错误码</h2><span class="chip green">${icon("check", "sm")}已执行</span><span class="tiny">失败必须返回明确代码与 traceId</span></div><input class="inline-search mono" id="errorCodeSearch" type="search" placeholder="筛选错误码或说明…" aria-label="筛选错误码" value="${escapeHtml(Store.govSearch)}" />`
      })}
      <div class="wide">${renderApprovalPolicy()}</div>
      ${panel("Python 包注册", Store.govError ? unavailable : tableView(["包", "版本", "来源", "锁定", "扫描"], (Store.packages || []).map((r) => `<tr><td class="mono">${escapeHtml(r.name)}</td><td class="mono">${escapeHtml(r.version)}</td><td>${escapeHtml(r.registry)}</td><td>${escapeHtml(r.lock)}</td><td class="muted">${escapeHtml(r.scan)}</td></tr>`).join(""), "暂无包目录。"), {
        wide: true,
        chips: `<span class="chip amber">参考 · 本版本未执行</span>`,
        headRight: `<span class="tiny">Nexus 内部源 · 版本锁定 · 扫描结果为示例</span>`
      })}
    </div>
  </div></div>`;
}

const boolChip = (v) => `<span class="chip ${v ? "green" : "gray"}">${v ? "已启用" : "未启用"}</span>`;
const optionalBoolChip = (v) => (v === undefined || v === null ? '<span class="chip gray">未提供</span>' : boolChip(Boolean(v)));
const optionalBoolText = (v) => (v === undefined || v === null ? "未提供" : v ? "是" : "否");
const missingValue = (v) => (v === undefined || v === null || v === "" ? '<span class="muted">未提供</span>' : `<span class="mono">${escapeHtml(String(v))}</span>`);
const missingText = (v) => (v === undefined || v === null || v === "" ? "未提供" : escapeHtml(String(v)));
const numberOrMissing = (v, unit = "") => (v === undefined || v === null || v === "" ? '<span class="muted">未提供</span>' : `${escapeHtml(String(v))}${unit ? ` ${escapeHtml(unit)}` : ""}`);
const storeTypeNote = (t) =>
  ({ postgres: "PostgreSQL 生产级共享存储", sqlite: "SQLite 嵌入式存储（单节点部署）", memory: "内存存储（仅用于临时测试，重启即清空）" }[t] ||
  "服务器未提供可解释的存储类型说明");

function settingsStatePanel(resource, retryKeys = []) {
  const state = resource ? resource.state : "error";
  const status = resource ? resource.status : 0;
  const label = state === "unauthorized" ? "401 未认证：Author Token 无效或已失效" : state === "forbidden" ? "403 无权限：当前账号不能读取该区段" : `加载失败${status ? ` (HTTP ${status})` : "：网络错误"}`;
  const detail = state === "unauthorized" ? "请重新登录后再试。" : state === "forbidden" ? "该区段需要更高角色（platform-admin / api-admin）。" : status ? `服务器返回 HTTP ${status}，界面不使用空结果冒充实数据。` : "无法连接服务器，界面不使用空结果冒充实数据。";
  return panel("", `<div class="panel-body"><p class="muted">${escapeHtml(detail)}</p><div class="row" style="gap:8px;"><button class="btn" type="button" data-settings-retry data-settings-retry-keys="${escapeHtml(retryKeys.join(","))}">重新加载</button>${state === "unauthorized" ? `<button class="btn danger" type="button" data-settings-relogin>重新登录</button>` : ""}</div></div>`, {
    wide: true,
    attrs: `data-settings-state="${escapeHtml(state)}"`,
    headExtra: `<div class="head-left">${icon("alert", "sm")}<h2>${escapeHtml(label)}</h2></div>`
  });
}

function renderStatusTab(s) {
  const lim = s.limits || {};
  const ret = s.retention || {};
  const lis = s.listen || {};
  const sec = s.secrets || {};
  const cors = s.cors || {};
  const ttlDays = s.tokenTtlDays ?? lim.tokenTtlDays;
  const secConf = sec.secretKeyConfigured ?? sec.configured?.secretKey;
  const paramConf = sec.paramHashKeyConfigured ?? sec.configured?.paramHashKey;
  const daysCell = (v) => (v === undefined || v === null ? '<span class="muted">未提供</span>' : `${escapeHtml(String(v))} 天${Number(v) === 0 ? "（不自动清理）" : ""}`);
  const retStatusText = !ret.status
    ? ""
    : typeof ret.status === "string"
      ? ret.status
      : ret.status.lastError
        ? `异常（${ret.status.lastError}）`
        : ret.status.running
          ? "运行中"
          : ret.status.enabled === false
            ? "未启用"
            : ret.status.lastRunAt
              ? `已启用（上次运行 ${fmtAt(ret.status.lastRunAt) || ret.status.lastRunAt}）`
              : "已就绪";

  const rows = [
    ["environment", "运行环境", missingValue(s.environment), "服务器配置的部署环境名"],
    ["role", "服务角色 (role)", missingValue(s.role), "all / control（控制面）/ data（数据面）", "mono"],
    ["storeType", "持久化存储", `<span class="chip blue">${missingValue(s.storeType ?? null)}</span>`, escapeHtml(storeTypeNote(s.storeType ?? null))],
    ["configSource", "配置来源", missingValue(s.configSource), "生效配置来源", "mono"],
    ["listen", "监听地址", `${missingText(lis.host)}:${missingText(lis.port)}`, `allowInsecureHttp：${optionalBoolText(lis.allowInsecureHttp)}`, "mono"],
    ["tls", "TLS 监听", optionalBoolChip(lis.tls), "直接 HTTPS 监听；未启用时需由可信代理终止 TLS", "setting-value"],
    ["behindTls", "反向代理 TLS (behindTls)", optionalBoolChip(s.behindTls), "由前置代理终止 TLS", "setting-value"],
    ["trustProxy", "信任代理 (trustProxy)", optionalBoolChip(s.trustProxy), "是否信任来自回环代理的 X-Forwarded-* 头", "setting-value"],
    ["trustedProxies", "可信代理地址 (trustedProxies)", s.trustedProxies === undefined ? '<span class="muted">未提供</span>' : escapeHtml((s.trustedProxies || []).join(", ") || "未配置"), "仅这些 IP/CIDR 可断言 X-Forwarded-Proto=https 或 X-Forwarded-For", "mono"],
    ["secrets", "密钥环境变量", `${missingText(sec.secretKeyEnv)} / ${missingText(sec.paramHashKeyEnv)}`, secConf === undefined && paramConf === undefined ? "服务器未提供“是否已配置”字段，工作台不读取密钥内容" : `secretKey：${optionalBoolText(secConf)}；paramHashKey：${optionalBoolText(paramConf)}`, "mono"],
    ["limits", "默认最大行数 (maxRows)", numberOrMissing(lim.defaultMaxRows), "服务端单次查询默认上限", "mono"],
    ["limits", "最大行数上限 (maxMaxRows)", numberOrMissing(lim.maxMaxRows), "服务端硬上限", "mono"],
    ["limits", "默认超时时间 (timeoutMs)", numberOrMissing(lim.defaultTimeoutMs, "ms"), "语句执行超时限制", "mono"],
    ["limits", "最大超时上限 (maxTimeoutMs)", numberOrMissing(lim.maxTimeoutMs, "ms"), "服务端硬上限", "mono"],
    ["limits", "默认限流 (rateLimitPerMin)", numberOrMissing(lim.defaultRateLimitPerMin, "req/min"), "每个 Binding 默认配额", "mono"],
    ["retention", "数据保留", `调用记录 ${daysCell(ret.invocationsDays)} / 审计 ${daysCell(ret.auditEventsDays)}`, `0 天表示不自动清理${retStatusText ? `；清理任务状态：${escapeHtml(retStatusText)}` : "；服务器未提供清理任务状态"}`, "mono"],
    ["tokenTtl", "Token 默认有效期", ttlDays === undefined || ttlDays === null ? "未配置" : `${escapeHtml(String(ttlDays))} 天`, ttlDays === undefined || ttlDays === null ? "当前服务端未提供 Token TTL 字段，工作台不显示推测值" : "服务器返回的签发默认窗口", "mono"],
    ["cors", "CORS", optionalBoolChip(cors.enabled), `允许来源：${escapeHtml((cors.allowedOrigins || []).join(", ") || "未提供")}`, "setting-value"],
    ["allowedHosts", "允许主机", escapeHtml((s.allowedHosts || []).join(", ") || "未提供"), "Host 头校验范围", "mono"]
  ];

  const policy = s.approvalPolicy || {};
  const rules = Array.isArray(s.approvalPolicyRules) ? s.approvalPolicyRules : [];
  const svcPol = s.serviceTokens;
  const svcWin = svcPol && (svcPol.personTokenDeadline === null ? (svcPol.allowPersonTokens ? "迁移窗口开放中（未设定截止日期）" : "迁移窗口已关闭") : `迁移窗口截止 ${escapeHtml(String(svcPol.personTokenDeadline))}`);

  return `
    ${panel("系统运行状态与生效限制", tableView(["配置项", "生效值", "说明"], rows.map(([k, lbl, val, desc, cls]) => `<tr data-setting="${k}"><td class="mono">${lbl}</td><td${cls ? ` class="${cls}"` : ""}>${val}</td><td class="muted">${desc}</td></tr>`).join(""), ""), {
      wide: true,
      chips: `<span class="chip green">服务器实测值</span>`,
      headRight: `<span class="tiny">只展示服务器返回的生效值；未提供的配置显示“未提供”，不显示推测默认值</span>`
    })}
    ${panel("审批策略（服务器已执行）", tableView(["规则", "结果", "需要的角色", "人数", "适用规则"], rules.map((r) => `<tr><td class="mono">${escapeHtml(r.id)}</td><td>${escapeHtml(r.outcome || "-")}</td><td class="mono">${escapeHtml(r.requiredRole || "-")}</td><td class="mono">${escapeHtml(String(r.requiredCount ?? 0))}</td><td class="mono">${escapeHtml(r.appliesTo || "-")}</td></tr>`).join(""), "服务器未提供策略规则明细。"), {
      wide: true,
      attrs: `data-panel="enforced-policy"`,
      chips: `<span class="chip green">已执行</span>`,
      headRight: `<span class="tiny">版本 ${escapeHtml(String(policy.version ?? "未提供"))} · hash ${escapeHtml(String(policy.hash || "未提供").slice(0, 23))}… · 来源 ${escapeHtml(String(policy.source || "未提供"))}</span>`
    })}
    ${panel("Agentic 平台端点与运行护栏", tableView(["能力模块", "状态 / 端点", "说明"], [
      `<tr><td class="mono">消费侧 MCP (/mcp)</td><td>${s.agentic ? `${optionalBoolChip(s.agentic.consumerMcpEnabled)} <span class="mono tiny">${escapeHtml(s.agentic.consumerMcpPath || "/mcp")}</span>` : '<span class="muted">未提供</span>'}</td><td class="muted">Progressive Discovery、Resources 与结构化自愈错误</td></tr>`,
      `<tr><td class="mono">研发侧 MCP (/mcp-author)</td><td>${s.agentic ? `${optionalBoolChip(s.agentic.authoringMcpEnabled)} <span class="mono tiny">${escapeHtml(s.agentic.authoringMcpPath || "/mcp-author")}</span>` : '<span class="muted">未提供</span>'}</td><td class="muted">仅限研发/管理员凭据；禁止 AI 直接审批、激活或回滚</td></tr>`,
      `<tr><td class="mono">运行护栏 (Guardrails)</td><td>${s.agentic?.guardrails ? `LoopBreaker: ${optionalBoolText(s.agentic.guardrails.loopBreaker)} · 字节预算: ${optionalBoolText(s.agentic.guardrails.payloadBudget)} · OBO: ${optionalBoolText(s.agentic.guardrails.oboDelegation)}` : '<span class="muted">未提供</span>'}</td><td class="muted">防死循环熔断、响应体积封顶与代表用户字段交集</td></tr>`,
      `<tr><td class="mono">支持的能力类型</td><td class="mono">${s.agentic?.supportedKinds ? escapeHtml(s.agentic.supportedKinds.join(", ")) : '<span class="muted">未提供</span>'}</td><td class="muted">由 CapabilityExecutor SPI 闭环派发</td></tr>`
    ].join(""), ""), { wide: true, attrs: `data-settings-panel="agentic"`, chips: `<span class="chip blue">MCP + Guardrails</span>`, headRight: `<span class="tiny">只展示服务器返回的能力开关状态</span>` })}
    ${svcPol ? panel("静态 Token 策略", `<table class="table"><tbody><tr><td class="mono">人员 token 上限</td><td class="mono">${escapeHtml(String(svcPol.personMaxTtlDays))} 天</td></tr><tr><td class="mono">服务账号 token 上限</td><td class="mono">${escapeHtml(String(svcPol.serviceMaxTtlDays))} 天</td></tr></tbody></table>`, {
      wide: true,
      attrs: `data-panel="service-tokens"`,
      chips: `<span class="chip ${svcPol.allowPersonTokens ? "amber" : "green"}">${svcPol.allowPersonTokens ? "人员迁移窗口开放" : "仅服务账号"}</span>`,
      headRight: `<span class="tiny">${svcWin}</span>`
    }) : ""}
    ${panel("确认 CLI 登录", `<form id="deviceApproveForm" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;"><label class="field" style="flex:1;min-width:220px;"><span>设备代码</span><input id="deviceUserCode" class="mono" value="${escapeHtml(Store.deviceCode || "")}" placeholder="XXXX-XXXX" required style="width:100%;height:38px;padding:0 12px;border:1px solid var(--border);border-radius:var(--radius);" /></label><button class="btn primary" type="submit" style="height:38px;">确认登录</button></form>${Store.deviceStatus ? `<div class="notice" style="margin-top:10px;">${icon(Store.deviceStatus.ok ? "check" : "alert", "sm")}<div>${escapeHtml(Store.deviceStatus.message)}</div></div>` : ""}`, { wide: true, attrs: `data-panel="device-confirm"`, headRight: `<span class="tiny">输入命令行显示的代码；确认后命令行才会拿到会话</span>` })}`;
}

const SETTINGS_TABLE_SPECS = {
  accounts: {
    title: "账号与团队角色",
    badge: (d) => `${d.length} 个账号`,
    hint: "平台账号与角色权限分配",
    cols: ["账号 ID", "名称", "角色", "所属团队", "状态"],
    empty: "暂无账号或当前账号无查询权限。",
    row: (a) => `<tr><td class="mono"><strong>${escapeHtml(a.id)}</strong></td><td>${escapeHtml(a.name || a.id)}</td><td>${(a.roles || []).map((r) => `<span class="chip blue">${escapeHtml(r)}</span>`).join(" ")}</td><td><span class="chip gray">${escapeHtml(a.team || "未提供")}</span></td><td><span class="chip ${a.status === "disabled" ? "red" : "green"}">${escapeHtml(a.status || "active")}</span></td></tr>`
  },
  tokens: {
    title: "Author Token 凭据管理",
    badge: (d) => `${d.length} 个`,
    hint: "凭据前缀展示、有效期控制与吊销状态",
    cols: ["ID", "所属账号", "Token 前缀", "角色", "最后使用", "有效期至", "状态"],
    empty: "暂无 Token 凭据记录。",
    row: (t) => `<tr><td class="mono">${escapeHtml(t.id || "—")}</td><td class="mono"><strong>${escapeHtml(t.accountId)}</strong></td><td class="mono">${t.tokenPrefix ? `${escapeHtml(t.tokenPrefix)}...` : '<span class="muted">未提供</span>'}</td><td>${(t.roles || []).map((r) => `<span class="chip blue">${escapeHtml(r)}</span>`).join(" ")}</td><td class="muted">${escapeHtml(t.lastUsedAt ? fmtAt(t.lastUsedAt) : "未使用")}</td><td class="muted">${t.expiresAt ? escapeHtml(fmtAt(t.expiresAt)) : '<span class="muted">未提供</span>'}</td><td><span class="chip ${t.revokedAt ? "red" : "green"}">${t.revokedAt ? "已吊销" : "有效"}</span></td></tr>`
  },
  datasources: {
    title: "数据源连接与状态",
    badge: (d) => `${d.length} 个`,
    hint: "只读数据源注册、连接测试与状态监控",
    cols: ["数据源 ID", "名称", "方言", "状态", "注册时间"],
    empty: "暂无已注册数据源。",
    row: (ds) => `<tr><td class="mono"><strong>${escapeHtml(ds.id)}</strong></td><td>${escapeHtml(ds.name || ds.id)}</td><td class="mono">${escapeHtml(ds.dialect)}</td><td><span class="chip ${ds.status === "connected" ? "green" : "red"}"><span class="dot"></span>${escapeHtml(ds.status)}</span></td><td class="muted">${escapeHtml(ds.createdAt ? fmtAt(ds.createdAt) : "—")}</td></tr>`
  },
  invocations: {
    title: "消费调用审计记录",
    badge: (d) => `${d.length} 条`,
    hint: "参数摘要脱敏与消费调用结果审计",
    cols: ["时间", "API", "渠道", "参数 Hash (HMAC)", "回传字段", "行数", "耗时", "结果"],
    empty: "暂无消费调用记录。",
    slice: (d) => d.slice(0, 50),
    row: (i) => `<tr><td class="muted">${escapeHtml(fmtAt(i.at))}</td><td class="mono"><strong>${escapeHtml(i.apiId || "—")}</strong></td><td><span class="chip blue">${escapeHtml(i.channel || "未提供")}</span></td><td class="mono text-xs" title="${escapeHtml(i.paramHash || "")}">${i.paramHash ? `${escapeHtml(String(i.paramHash).slice(0, 20))}...` : '<span class="muted">未提供</span>'}</td><td class="mono text-xs">${(i.fieldsReturned || []).join(", ") || "—"}</td><td class="mono">${i.rowCount ?? 0} 行</td><td class="mono">${i.durationMs ?? 0} ms</td><td><span class="chip ${i.outcome === "OK" ? "green" : "red"}">${escapeHtml(i.outcome)}</span></td></tr>`
  },
  audit: {
    title: "管理操作审计流水",
    badge: (d) => `${d.length} 条`,
    hint: "凭据签发、数据源变更、审批与发布操作记录",
    cols: ["时间", "操作者 (Actor)", "角色 / 团队", "动作", "目标", "摘要"],
    empty: "暂无管理操作审计流水。",
    slice: (d) => [...d].reverse().slice(0, 50),
    row: (aud) => `<tr><td class="muted">${escapeHtml(fmtAt(aud.at))}</td><td data-audit-actor><strong>${escapeHtml(aud.actorId || "unknown")}</strong></td><td>${(aud.actorRoles || []).map((r) => `<span class="chip blue">${escapeHtml(r)}</span>`).join(" ") || '<span class="muted">无角色记录</span>'}<div class="tiny muted">团队 ${escapeHtml(aud.actorTeam || "未记录")}</div></td><td><span class="chip blue">${escapeHtml(auditLabels[aud.action] || aud.action)}</span></td><td class="mono">${escapeHtml(aud.targetType || "—")}:${escapeHtml(aud.targetId || "—")}</td><td data-audit-summary>${escapeHtml(aud.summary || "—")}</td></tr>`
  }
};

function renderSettingsTabContent(tab) {
  if (tab === "status") {
    const res = Store.settingsResource("settings");
    return !res || res.state !== "ok" ? settingsStatePanel(res) : renderStatusTab(res.data || {});
  }
  if (tab === "consumers") {
    const cr = Store.settingsResource("consumers");
    const br = Store.settingsResource("bindings");
    if (!cr || cr.state !== "ok") return settingsStatePanel(cr, ["consumers"]);
    if (!br || br.state !== "ok") return settingsStatePanel(br, ["bindings"]);
    const consumers = Array.isArray(cr.data) ? cr.data : [];
    const bindings = Array.isArray(br.data) ? br.data : [];
    const canManage = Store.hasAnyRole(["platform-admin", "api-admin"]);
    const issued = Store.lastIssuedCredential;
    const secretBanner = issued
      ? `<div class="secret-banner wide" data-issued-secret="true"><div><strong>已为 ${escapeHtml(issued.consumerId)} 签发凭据（仅展示一次，不会再次显示）</strong><div class="mono" style="margin-top:4px;">${escapeHtml(issued.rawSecret)}</div></div><div class="row"><button class="btn sm" data-copy-text="${escapeHtml(issued.rawSecret)}" data-copy-label="消费端凭据" type="button">${icon("copy", "sm")}复制凭据</button><button class="btn sm" id="useIssuedCredBtn" type="button">填入演练栏</button><button class="btn ghost sm" id="dismissSecretBtn" type="button">关闭</button></div></div>`
      : "";
    const consumerRows = consumers.map((c) => `<tr>
      <td><strong>${escapeHtml(c.name || c.id)}</strong><div class="tiny mono">${escapeHtml(c.id)}</div></td>
      <td><span class="chip gray">${escapeHtml(c.kind || "system")}</span></td>
      <td class="mono">${escapeHtml(c.team || "default")}</td>
      <td><span class="chip ${c.revokedAt ? "red" : "green"}">${c.revokedAt ? "已吊销" : "有效"}</span></td>
      <td>${canManage && !c.revokedAt ? `<div class="row"><button class="btn sm" data-issue-cred="${escapeHtml(c.id)}" type="button">签发凭据</button><button class="btn ghost sm danger-text" data-revoke-consumer="${escapeHtml(c.id)}" type="button">吊销</button></div>` : `<span class="subtle">—</span>`}</td>
    </tr>`).join("");
    const consumerFoot = canManage
      ? `<div class="panel-foot"><div class="inline-form-grid">
          ${fieldWrap("消费端名称", `<input id="consumerNameInput" placeholder="例如 Billing AI Agent" value="${escapeHtml(Store.consumerForm?.name || "")}" />`)}
          ${fieldWrap("类型", `<select id="consumerKindSelect">${options(["agent", "system"], Store.consumerForm?.kind || "agent")}</select>`)}
          ${fieldWrap("所属团队", `<input id="consumerTeamInput" placeholder="default" value="${escapeHtml(Store.consumerForm?.team || "")}" />`)}
          <button class="btn sm primary" id="createConsumerBtn" type="button">${icon("plus", "sm")}新建消费端</button>
        </div></div>`
      : "";
    const consumersPanel = panel("消费端 (Consumers)", tableView(["名称 / ID", "类型", "团队", "状态", "操作"], consumerRows, "暂无消费端。"), {
      wide: true,
      attrs: `data-panel="consumers-manage"`,
      chips: `<span class="chip gray">${consumers.length} 消费端</span>`,
      headRight: `<span class="tiny">创建消费端身份并签发 dapi_* 凭据</span>`,
      foot: consumerFoot
    });
    const rows = bindings.map((b) => {
      const c = consumers.find((x) => x.id === b.consumerId) || {};
      return `<tr><td><strong>${escapeHtml(c.name || b.consumerId)}</strong><br/><span class="mono text-3 text-xs">${escapeHtml(b.consumerId)}</span></td><td><span class="chip gray">${escapeHtml(c.kind || "system")}</span> <span class="muted">${escapeHtml(c.team || "—")}</span></td><td class="mono"><strong>${escapeHtml(b.apiId)}</strong><div class="tiny">${escapeHtml(b.environment || "prod")}</div></td><td>${(b.allowedFields || []).map((f) => `<span class="chip green">${escapeHtml(f)}</span>`).join(" ") || "全部"}</td><td class="mono">${numberOrMissing(b.rateLimitPerMin, "req/min")}</td><td><span class="chip ${b.revokedAt ? "red" : "green"}">${b.revokedAt ? "已撤销" : "有效"}</span></td><td>${canManage && !b.revokedAt ? `<button class="btn ghost sm danger-text" data-revoke-binding="${escapeHtml(b.id)}" type="button">撤销</button>` : `<span class="subtle">—</span>`}</td></tr>`;
    }).join("");
    const activeConsumers = consumers.filter((c) => !c.revokedAt).map((c) => c.id);
    const apiIds = (Store.apis || []).map((a) => a.id).filter(Boolean);
    const curBindingConsumer = Store.bindingForm?.consumerId || activeConsumers[0] || "";
    const curBindingApi = Store.bindingForm?.apiId || apiIds[0] || "";
    const bindingFoot = canManage
      ? `<div class="panel-foot"><div class="inline-form-grid">
          ${fieldWrap("消费端 ID", activeConsumers.length ? `<select id="bindingConsumerSelect">${options(activeConsumers, curBindingConsumer)}</select>` : `<input id="bindingConsumerSelect" class="mono" placeholder="consumerId" value="${escapeHtml(curBindingConsumer)}" />`)}
          ${fieldWrap("目标 API", apiIds.length ? `<select id="bindingApiSelect">${options(apiIds, curBindingApi)}</select>` : `<input id="bindingApiSelect" class="mono" placeholder="apiId" value="${escapeHtml(curBindingApi)}" />`)}
          ${fieldWrap("环境", `<select id="bindingEnvSelect">${options(["prod", "test", "dev"], Store.bindingForm?.environment || "prod")}</select>`)}
          ${fieldWrap("允许字段 (逗号分隔)", `<input id="bindingFieldsInput" class="mono" placeholder="order_id, amount" value="${escapeHtml(Store.bindingForm?.allowedFields || "")}" />`)}
          ${fieldWrap("限流 (req/min)", `<input id="bindingRateInput" type="number" min="1" value="${escapeHtml(Store.bindingForm?.rateLimitPerMin || "120")}" />`)}
          <button class="btn sm primary" id="createBindingBtn" type="button">${icon("plus", "sm")}新增授权绑定</button>
        </div></div>`
      : "";
    const bindingsPanel = panel("消费端与 Access Bindings 授权", tableView(["消费端", "类型/团队", "绑定 API", "允许字段 (Allowed Fields)", "限流配额", "状态", "操作"], rows, "暂无 Access Binding 授权记录。"), {
      wide: true, chips: `<span class="chip gray">${consumers.length} 消费端 / ${bindings.length} 绑定</span>`, headRight: `<span class="tiny">最小权限字段投影与配额</span>`, foot: bindingFoot
    });
    return `${secretBanner}${consumersPanel}${bindingsPanel}`;
  }
  if (tab === "datasources") {
    const res = Store.settingsResource("datasources");
    if (!res || res.state !== "ok") return settingsStatePanel(res, ["datasources"]);
    const list = Array.isArray(res.data) ? res.data : [];
    const isAdmin = Store.hasAnyRole(["platform-admin"]);
    const rows = list.map((ds) => `<tr><td class="mono"><strong>${escapeHtml(ds.id)}</strong></td><td>${escapeHtml(ds.name || ds.id)}</td><td class="mono">${escapeHtml(ds.dialect)}</td><td><span class="chip ${ds.status === "connected" ? "green" : "amber"}"><span class="dot"></span>${escapeHtml(ds.status || "unknown")}</span></td><td class="muted">${escapeHtml(ds.createdAt ? fmtAt(ds.createdAt) : "—")}</td><td>${isAdmin ? `<div class="row"><button class="btn sm" data-test-datasource="${escapeHtml(ds.id)}" type="button">测试连接</button><button class="btn ghost sm danger-text" data-delete-datasource="${escapeHtml(ds.id)}" type="button">删除</button></div>` : `<span class="subtle">—</span>`}</td></tr>`).join("");
    const dsFoot = isAdmin
      ? `<div class="panel-foot"><div class="inline-form-grid" data-form="create-datasource">
          ${fieldWrap("数据源 ID", `<input id="dsIdInput" class="mono" placeholder="pg-analytics" value="${escapeHtml(Store.dsForm?.id || "")}" />`)}
          ${fieldWrap("名称", `<input id="dsNameInput" placeholder="Analytics Read Replica" value="${escapeHtml(Store.dsForm?.name || "")}" />`)}
          ${fieldWrap("方言", `<select id="dsDialectSelect">${options(["postgresql", "mysql"], Store.dsForm?.dialect || "postgresql")}</select>`)}
          ${fieldWrap("环境", `<select id="dsEnvSelect">${options(["prod", "test", "dev"], Store.dsForm?.environment || "prod")}</select>`)}
          ${fieldWrap("Host", `<input id="dsHostInput" class="mono" value="${escapeHtml(Store.dsForm?.host || "127.0.0.1")}" />`)}
          ${fieldWrap("Port", `<input id="dsPortInput" class="mono" type="number" value="${escapeHtml(Store.dsForm?.port || "5432")}" />`)}
          ${fieldWrap("Database", `<input id="dsDbInput" class="mono" placeholder="app" value="${escapeHtml(Store.dsForm?.database || "")}" />`)}
          ${fieldWrap("User", `<input id="dsUserInput" class="mono" placeholder="readonly" value="${escapeHtml(Store.dsForm?.user || "")}" />`)}
          ${fieldWrap("Password（可选）", `<input id="dsPassInput" type="password" value="${escapeHtml(Store.dsForm?.password || "")}" />`)}
          <button class="btn sm primary" id="createDatasourceBtn" type="button">${icon("plus", "sm")}注册数据源</button>
        </div></div>`
      : "";
    return panel("数据源连接与状态", tableView(["数据源 ID", "名称", "方言", "状态", "注册时间", "操作"], rows, "暂无已注册数据源。"), {
      wide: true, chips: `<span class="chip gray">${list.length} 个</span>`, headRight: `<span class="tiny">只读数据源注册、连通性检测与管理</span>`, foot: dsFoot
    });
  }
  const spec = SETTINGS_TABLE_SPECS[tab];
  const res = Store.settingsResource(tab);
  const summaryPrefix = tab === "invocations" ? renderInvocationSummary(Store.settingsResource("invocationsSummary")) : "";
  if (!res || res.state !== "ok") return `${summaryPrefix}${settingsStatePanel(res, tab === "invocations" ? ["invocations"] : [])}`;
  const list = Array.isArray(res.data) ? res.data : [];
  const rows = (spec.slice ? spec.slice(list) : list).map(spec.row).join("");
  return `${summaryPrefix}${panel(spec.title, tableView(spec.cols, rows, spec.empty), {
    wide: true, chips: `<span class="chip gray">${spec.badge(list)}</span>`, headRight: `<span class="tiny">${spec.hint}</span>`
  })}`;
}

function renderSettings() {
  if (Store.session.mode === "local") {
    return `<div class="page"><div class="page-inner">
      <div class="page-head"><div><h1>本地工作区设置</h1><p>当前运行在本地单机开发模式 (Local Workspace)。</p></div></div>
      <div class="panel" style="padding:24px;"><h3>本地单机开发模式</h3><p class="muted" style="margin:12px 0 20px;">本地模式下，定义保存在工作区目录中。系统账号、Author Token 凭据管理、数据源和平台集中审计等企业治理功能由 Studio Server 托管。</p><div style="background:var(--bg-subtle,#f8fafc);border:1px solid var(--border);border-radius:var(--radius);padding:16px;"><strong>连接到 Studio Server</strong><p class="tiny muted" style="margin:6px 0 12px;">如需使用企业治理与集中管理功能，请启动 Studio Server 后直接访问服务器地址（例如 http://127.0.0.1:4174）。</p></div></div>
    </div></div>`;
  }
  if (Store.settingsForbidden) {
    return `<div class="page"><div class="page-inner"><div class="page-head"><div><h1>系统设置与运维</h1><p>管理账号角色、Author Token 凭据、数据源连接与平台审计日志。</p></div></div><div class="panel" style="padding:40px;text-align:center;"><div style="color:var(--red,#ef4444);margin-bottom:12px;">${icon("alert", "lg")}</div><h2 style="color:var(--red,#ef4444);">无权限访问平台设置 (403 Forbidden)</h2><p class="muted" style="margin-top:8px;">系统设置仅对 platform-admin 与 api-admin 开放。当前账号角色 [${(Store.session.roles || []).join(", ") || "无角色"}] 无法查看或修改平台运维配置。</p></div></div></div>`;
  }
  if (Store.settingsLoading || !Store.settingsData) {
    return `<div class="page"><div class="page-inner"><div class="page-head"><div><h1>系统设置与运维</h1><p>正在从服务器读取真实生效配置与平台数据…</p></div></div><div class="panel" data-settings-state="loading" style="padding:40px;text-align:center;"><div class="muted">正在加载平台设置…</div></div></div></div>`;
  }
  const allSubTabs = [
    ["status", "系统状态与限制", "info"], ["accounts", "账号与权限", "shield"], ["tokens", "Token 凭据", "lock"],
    ["datasources", "数据源管理", "rotate"], ["consumers", "消费端与授权", "review"], ["invocations", "调用记录", "list"], ["audit", "管理审计日志", "calendar"]
  ];
  const auditorTabs = new Set(["status", "invocations", "audit"]);
  const subTabs = Store.isAuditorOnly() ? allSubTabs.filter(([k]) => auditorTabs.has(k)) : allSubTabs;
  let tab = Store.settingsTab || "status";
  if (!subTabs.some(([k]) => k === tab)) { Store.settingsTab = "status"; tab = "status"; }
  const token = Store.authToken || "";

  return `<div class="page"><div class="page-inner">
    <div class="page-head">
      <div><h1>系统设置与运维</h1><p>管理账号角色、数据源连接、消费端授权以及平台审计日志。</p></div>
      <details class="token-drawer">
        <summary class="token-drawer-summary">${icon("lock", "sm")}<span>${token ? `凭据 ${escapeHtml(token.slice(0, 10))}…` : "未配置 Token"}</span><span class="chip gray">切换</span></summary>
        <div class="token-drawer-body">
          <div class="tiny muted" style="margin-bottom:6px;">Author Token 凭据状态：${token ? `<span class="mono">${escapeHtml(token.slice(0, 10))}… (已配置)</span>` : "未配置"}</div>
          <div class="row" style="gap:8px;">
            <input type="password" id="authTokenInput" placeholder="输入 dpat_..." value="${escapeHtml(token)}" class="mono" style="min-width:220px;" />
            <button class="btn primary sm" id="saveTokenBtn" type="button">保存凭据</button>
            ${token ? `<button class="btn danger sm" id="clearTokenBtn" type="button">清除</button>` : ""}
          </div>
        </div>
      </details>
    </div>
    <div class="api-tabs settings-tabs">
      ${subTabs.map(([k, l, ico]) => `<button class="api-tab ${tab === k ? "active" : ""}" data-settings-tab="${k}" type="button">${icon(ico, "sm")}<span>${l}</span></button>`).join("")}
    </div>
    <div class="gov-grid">${renderSettingsTabContent(tab)}</div>
  </div></div>`;
}

function renderLoginCard() {
  const providers = Array.isArray(Store.loginProviders) ? Store.loginProviders : [];
  const pw = providers.filter((p) => p.flow === "password");
  const redir = providers.filter((p) => p.flow !== "password");
  const providerForm = pw.length
    ? `<div class="login-divider">或通过企业目录登录</div><div class="stack" style="gap:10px;"><h3 style="margin:0;font-size:14px;">企业身份登录</h3><p class="muted tiny">使用企业目录账号登录，会话由服务器签发。</p><form id="providerLoginForm" style="display:flex;flex-direction:column;gap:10px;">${pw.length > 1 ? `<label class="field"><span>身份提供方</span><select id="providerSelect">${pw.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)}</option>`).join("")}</select></label>` : `<input type="hidden" id="providerSelect" value="${escapeHtml(pw[0].id)}" />`}<label class="field"><span>用户名</span><input id="providerUsername" autocomplete="username" required style="height:36px;" /></label><label class="field"><span>密码</span><input type="password" id="providerPassword" autocomplete="current-password" required style="height:36px;" /></label><button class="btn primary" type="submit" style="width:100%;height:38px;">企业账号登录</button></form></div>`
    : redir.length
      ? `<div class="login-divider">或通过企业 SSO 登录</div><div class="stack" style="gap:8px;"><h3 style="margin:0;font-size:14px;">企业身份登录</h3>${redir.map((p) => `<button class="btn" type="button" data-provider-start="${escapeHtml(p.id)}" style="width:100%;height:38px;">使用 ${escapeHtml(p.id)} 登录</button>`).join("")}</div>`
      : "";
  return `<div class="login-page"><div class="login-card">
    <div style="text-align:center;margin-bottom:22px;"><div class="login-mark">${icon("lock")}</div><h2>DataAPI Studio Server 登录</h2><p class="muted" style="margin-top:6px;">请输入 Author Token (以 dpat_ 开头) 访问平台服务</p></div>
    <form id="loginForm" style="display:flex;flex-direction:column;gap:14px;"><label class="field"><span>Author Token</span><div class="row" style="gap:6px;"><input type="password" id="loginTokenInput" placeholder="dpat_..." class="mono" required autofocus style="height:36px;" /><button class="btn sm" id="toggleLoginTokenBtn" type="button" aria-label="切换 Token 显示" style="height:36px;">显示</button></div></label><button class="btn primary" type="submit" style="width:100%;height:38px;">登录工作台</button></form>
    ${providerForm}
    ${Store.loginError ? `<div class="notice" style="margin-top:14px;">${icon("alert", "sm")}<div>${escapeHtml(Store.loginError)}</div></div>` : ""}
    <div class="tiny muted" style="margin-top:18px;padding-top:14px;border-top:1px solid var(--border);text-align:center;">CLI 设备码登录：<span class="mono">dataapi login --server &lt;url&gt;</span></div>
  </div></div>`;
}

/* ---------- Root Render & Event Binding ---------- */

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
  $("#app").innerHTML = `<div class="app">${renderTopbar()}<div class="body">${renderBody()}</div>${renderCommandPalette()}</div>`;
  render.lastView = `${Store.section}:${Store.selectedId}:${Store.tab}`;
  if (sameView) {
    const scroller = $(".main-scroll") || $(".page");
    if (scroller) scroller.scrollTop = scroll;
  }
  autosizeSql();
  bindActions();
  if (Store.cmdOpen) {
    const cmdInput = $("#cmdInput");
    if (cmdInput) { cmdInput.focus(); cmdInput.setSelectionRange(cmdInput.value.length, cmdInput.value.length); }
  }
}

function autosizeSql() {
  const editor = $("#sqlEditor");
  if (editor) { editor.style.height = "auto"; editor.style.height = `${Math.max(200, editor.scrollHeight)}px`; }
}

async function run(task) {
  try {
    const msg = await task();
    if (msg) showToast(msg);
  } catch (error) {
    showToast(Store.fail(error));
  }
  render();
}

const on = (sel, evt, fn) => $(sel)?.addEventListener(evt, fn);
const onAll = (sel, evt, fn) => $$(sel).forEach((el) => el.addEventListener(evt, (e) => fn(el, e)));

function executeCommandItem(item) {
  if (!item) return;
  Store.cmdOpen = false; Store.cmdQuery = ""; Store.cmdIndex = 0;
  if (item.kind === "page") run(async () => { await Store.flushIfDirty(); Store.goSection(item.section); });
  else if (item.kind === "new-api") run(async () => { await Store.createApi(); return "新建 SQL API 已创建"; });
  else if (item.kind === "api") run(() => Store.openApi(item.apiId, "overview"));
}

function bindActions() {
  on("#toggleLoginTokenBtn", "click", () => {
    const inp = $("#loginTokenInput"); const btn = $("#toggleLoginTokenBtn");
    if (!inp || !btn) return;
    const isPw = inp.type === "password";
    inp.type = isPw ? "text" : "password";
    btn.textContent = isPw ? "隐藏" : "显示";
    inp.focus();
  });
  on("#loginForm", "submit", (e) => {
    e.preventDefault();
    run(async () => {
      const val = ($("#loginTokenInput")?.value || "").trim();
      if (!val) return;
      Store.authToken = val; Store.newSession(); persistToken(val);
      await Store.detectMode();
      if (Store.needsLogin) throw new Error("Author Token 无效或已被吊销 (401 Unauthorized)");
      await Store.refresh();
      Store.connectEventStream();
      return "登录成功";
    });
  });
  on("#logoutBtn", "click", () => run(async () => {
    Store.disconnectEventStream();
    if (!Store.authToken) await Store.sessionLogout();
    Store.authToken = ""; Store.newSession(); persistToken("");
    Store.needsLogin = true;
    Store.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
    return "已退出登录";
  }));
  on("#providerLoginForm", "submit", (e) => {
    e.preventDefault();
    run(async () => {
      const providerId = ($("#providerSelect")?.value || "").trim();
      const username = ($("#providerUsername")?.value || "").trim();
      const password = $("#providerPassword")?.value || "";
      Store.loginError = null;
      try { await Store.sessionLogin(providerId, { username, password }); }
      catch (err) { Store.loginError = err.message; throw err; }
      Store.authToken = ""; persistToken(""); Store.newSession();
      if (Store.needsLogin && !(await Store.tryCookieSession(() => true))) {
        Store.loginError = "登录未建立会话，请重试";
        throw new Error("登录未建立会话，请重试");
      }
      await Store.refresh();
      Store.connectEventStream();
      return "登录成功";
    });
  });
  onAll("[data-provider-start]", "click", (btn) => run(async () => {
    const url = await Store.authorizationStart(btn.dataset.providerStart);
    if (typeof window !== "undefined") window.location.href = url;
    return "正在跳转到企业授权页";
  }));

  onAll("[data-section]", "click", (btn) => run(async () => {
    await Store.flushIfDirty();
    if (btn.dataset.section === "settings" && Store.section === "settings") {
      Store.settingsTab = "status";
    }
    Store.goSection(btn.dataset.section);
  }));
  onAll("[data-nav-settings-tab]", "click", (btn) => run(async () => {
    await Store.flushIfDirty();
    const targetTab = btn.dataset.navSettingsTab || "status";
    Store.settingsTab = targetTab;
    if (Store.section !== "settings") {
      Store.goSection("settings");
    } else {
      await Store.reloadSettingsResource(targetTab);
    }
  }));
  onAll("[data-open-api]", "click", (btn) => {
    Store.busy = true;
    run(async () => { try { await Store.openApi(btn.dataset.openApi, btn.dataset.openTab || "overview"); } finally { Store.busy = false; } });
  });
  onAll("[data-open-row]", "click", (row) => run(() => Store.openApi(row.dataset.openRow, "overview")));
  onAll("[data-open-row]", "keydown", (row, e) => { if (e.key === "Enter") run(() => Store.openApi(row.dataset.openRow, "overview")); });
  onAll("[data-workbench-retry]", "click", () => run(async () => { await Store.refresh(); return "已重新加载"; }));
  onAll("[data-selected-reload]", "click", () => run(async () => { await Store.loadSelected(); return "已重新加载审批记录"; }));
  onAll("[data-tab]", "click", (btn) => run(() => Store.setTab(btn.dataset.tab)));
  onAll("[data-filter]", "click", (btn) => { Store.filter = btn.dataset.filter; render(); });
  on("#apiSearch", "input", (e) => {
    Store.query = e.target.value; render();
    const inp = $("#apiSearch");
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  });
  for (const id of ["#workbenchNewApiBtn", "#newApiBtn"]) {
    on(id, "click", () => run(async () => { await Store.createApi(); return "新建 SQL API 已创建"; }));
  }
  onAll("[data-kpi-filter]", "click", (btn) => run(async () => {
    await Store.flushIfDirty();
    Store.filter = ["all", "draft", "review", "published", "high"].includes(btn.dataset.kpiFilter) ? btn.dataset.kpiFilter : "all";
    Store.goSection("apis");
  }));
  onAll("[data-copy-text]", "click", (btn) => copyText(btn.dataset.copyText || "", `${btn.dataset.copyLabel || "内容"}已复制`).then(showToast));
  on("#errorCodeSearch", "input", (e) => { Store.govSearch = e.target.value; const tb = $("#errorCodeRows"); if (tb) tb.innerHTML = renderErrorCodeRows(Store.govSearch); });

  on("#openCmdBtn", "click", () => { Store.cmdOpen = true; Store.cmdQuery = ""; Store.cmdIndex = 0; render(); });
  on("#cmdBackdrop", "click", (e) => { if (e.target.id === "cmdBackdrop") { Store.cmdOpen = false; render(); } });
  const bindCmdClicks = () => onAll("[data-cmd-index]", "click", (btn) => executeCommandItem(buildCommandItems(Store.cmdQuery)[Number(btn.dataset.cmdIndex)]));
  bindCmdClicks();
  on("#cmdInput", "input", (e) => {
    Store.cmdQuery = e.target.value; Store.cmdIndex = 0;
    const list = $("#cmdResults");
    if (list) { list.innerHTML = renderCommandResults(buildCommandItems(Store.cmdQuery)); bindCmdClicks(); }
  });
  on("#cmdInput", "keydown", (e) => {
    const items = buildCommandItems(Store.cmdQuery);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!items.length) return;
      Store.cmdIndex = (Store.cmdIndex + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      const list = $("#cmdResults");
      if (list) { list.innerHTML = renderCommandResults(items); bindCmdClicks(); }
    } else if (e.key === "Enter") { e.preventDefault(); executeCommandItem(items[Math.min(Math.max(0, Store.cmdIndex), Math.max(0, items.length - 1))]); }
    else if (e.key === "Escape") { e.preventDefault(); Store.cmdOpen = false; render(); }
  });

  onAll("[data-action]", "click", (btn) => run(() => ActionRegistry.messageFor(btn.dataset.action)));
  on("#environmentSelect", "change", (e) => { Store.environment = e.target.value || "prod"; render(); });
  on("#formatSqlBtn", "click", () => { Store.updateApi({ sql: formatSql(Store.selectedApi.sql) }); showToast(ActionRegistry.messageFor("format")); render(); });
  on("#addParamBtn", "click", () => { Store.selectedApi.params.push({ name: `param${Store.selectedApi.params.length + 1}`, type: "TEXT", source: "Query", example: "value", required: false }); Store.markDirty(); render(); });
  on("#addFieldBtn", "click", () => { Store.selectedApi.fields.push({ name: `field_${Store.selectedApi.fields.length + 1}`, type: "TEXT", permission: "Allowed" }); Store.markDirty(); render(); });
  onAll("[data-delete-param]", "click", (btn) => { Store.selectedApi.params.splice(Number(btn.dataset.deleteParam), 1); Store.markDirty(); render(); });
  onAll("[data-delete-field]", "click", (btn) => { Store.selectedApi.fields.splice(Number(btn.dataset.deleteField), 1); Store.markDirty(); render(); });
  onAll("[data-toggle-permission]", "click", (btn) => { const f = Store.selectedApi.fields[Number(btn.dataset.togglePermission)]; f.permission = f.permission === "Allowed" ? "Denied" : "Allowed"; Store.markDirty(); render(); });
  on("#toggleDiffOnlyBtn", "click", () => { Store.diffOnlyChanged = !Store.diffOnlyChanged; render(); });
  onAll("[data-debug-view]", "click", (btn) => { Store.debugView = btn.dataset.debugView; render(); });
  onAll("[data-snippet-tab]", "click", (btn) => { Store.debugSnippetTab = btn.dataset.snippetTab; render(); });
  for (const [sel, fn] of [["#runDebugBtn", "runDebug"], ["#approveBtn", "approve"], ["#requestChangesBtn", "requestChanges"], ["#publishBtn", "publish"], ["#scheduleBtn", "schedule"], ["#rollbackBtn", "rollback"], ["#releaseLockBtn", "releaseLock"]]) {
    on(sel, "click", () => run(() => Store[fn]()));
  }
  on("#breakLockBtn", "click", () => { if (window.confirm("强制解除他人的编辑锁会写入审计记录。确定继续？")) run(() => Store.breakLock()); });

  onAll("[data-settings-tab]", "click", (btn) => {
    Store.settingsTab = btn.dataset.settingsTab;
    run(async () => { await Store.reloadSettingsResource(btn.dataset.settingsTab); return ""; });
  });
  onAll("[data-settings-retry]", "click", (btn) => run(async () => {
    const keys = (btn.dataset.settingsRetryKeys || "").split(",").filter(Boolean);
    await Store.reloadSettingsResources(keys.length ? keys : [Store.settingsTab || "status"]);
    return "已重新加载设置";
  }));
  onAll("[data-settings-relogin]", "click", () => { Store.authToken = ""; Store.newSession(); persistToken(""); Store.needsLogin = true; render(); });
  on("#deviceApproveForm", "submit", (e) => {
    e.preventDefault();
    run(async () => {
      const code = ($("#deviceUserCode")?.value || "").trim();
      if (!code) return "请输入设备代码";
      Store.deviceCode = code;
      try {
        const result = await Store.deviceApprove(code);
        Store.deviceStatus = { ok: true, message: `已确认账号 ${result.accountId} 的 CLI 登录` };
        return "已确认 CLI 登录";
      } catch (err) { Store.deviceStatus = { ok: false, message: `${err.message}` }; throw err; }
    });
  });
  on("#saveTokenBtn", "click", () => run(async () => {
    const token = ($("#authTokenInput")?.value || "").trim();
    Store.authToken = token; Store.newSession(); persistToken(token);
    await Store.detectMode();
    if (!Store.needsLogin) await Store.loadSettingsData();
    return "Author Token 已保存并重新加载设置";
  }));
  on("#clearTokenBtn", "click", () => run(async () => {
    Store.authToken = ""; Store.newSession(); persistToken("");
    const inp = $("#authTokenInput"); if (inp) inp.value = "";
    Store.needsLogin = true;
    Store.session = { actor: "", roles: [], team: "", mode: Store.session.mode, verified: false };
    return "Author Token 已清除";
  }));

  // Settings CRUD bindings (Datasources, Consumers, Bindings)
  for (const [sel, key] of [["#dsIdInput", "id"], ["#dsNameInput", "name"], ["#dsDialectSelect", "dialect"], ["#dsEnvSelect", "environment"], ["#dsHostInput", "host"], ["#dsPortInput", "port"], ["#dsDbInput", "database"], ["#dsUserInput", "user"], ["#dsPassInput", "password"]]) {
    on(sel, sel.includes("Select") ? "change" : "input", (e) => { Store.dsForm[key] = e.target.value; });
  }
  on("#createDatasourceBtn", "click", () => run(() => Store.createDatasource()));
  onAll("[data-test-datasource]", "click", (btn) => run(() => Store.testDatasource(btn.dataset.testDatasource)));
  onAll("[data-delete-datasource]", "click", (btn) => run(() => Store.deleteDatasource(btn.dataset.deleteDatasource)));

  for (const [sel, key] of [["#consumerNameInput", "name"], ["#consumerKindSelect", "kind"], ["#consumerTeamInput", "team"]]) {
    on(sel, sel.includes("Select") ? "change" : "input", (e) => { Store.consumerForm[key] = e.target.value; });
  }
  on("#createConsumerBtn", "click", () => run(() => Store.createConsumer()));
  onAll("[data-issue-cred]", "click", (btn) => run(() => Store.issueConsumerCred(btn.dataset.issueCred)));
  onAll("[data-revoke-consumer]", "click", (btn) => run(() => Store.revokeConsumer(btn.dataset.revokeConsumer)));
  on("#dismissSecretBtn", "click", () => { Store.lastIssuedCredential = null; render(); });
  on("#useIssuedCredBtn", "click", () => {
    if (Store.lastIssuedCredential?.rawSecret) {
      Store.playground.credential = Store.lastIssuedCredential.rawSecret;
      showToast("已填入消费演练凭据（仅驻留内存）");
    }
  });

  for (const [sel, key] of [["#bindingConsumerSelect", "consumerId"], ["#bindingApiSelect", "apiId"], ["#bindingEnvSelect", "environment"], ["#bindingFieldsInput", "allowedFields"], ["#bindingRateInput", "rateLimitPerMin"]]) {
    on(sel, sel.includes("Select") ? "change" : "input", (e) => { Store.bindingForm[key] = e.target.value; });
  }
  on("#createBindingBtn", "click", () => {
    const cSel = $("#bindingConsumerSelect");
    const aSel = $("#bindingApiSelect");
    const eSel = $("#bindingEnvSelect");
    if (cSel && !Store.bindingForm.consumerId) Store.bindingForm.consumerId = cSel.value;
    if (aSel && !Store.bindingForm.apiId) Store.bindingForm.apiId = aSel.value;
    if (eSel && !Store.bindingForm.environment) Store.bindingForm.environment = eSel.value;
    return run(() => Store.createBinding());
  });
  onAll("[data-revoke-binding]", "click", (btn) => run(() => Store.revokeBinding(btn.dataset.revokeBinding)));

  // Debug Consumer / MCP Playground bindings
  on("#playgroundCredInput", "input", (e) => { Store.playground.credential = e.target.value; });
  on("#playgroundDelegatedInput", "input", (e) => { Store.playground.delegatedToken = e.target.value; });
  on("#playgroundRunHttpBtn", "click", () => run(() => Store.runPlaygroundHttp(null)));
  on("#playgroundNextPageBtn", "click", () => run(() => Store.runPlaygroundHttp(Store.playground.nextCursor)));
  on("#playgroundRunMcpBtn", "click", () => run(() => Store.runPlaygroundMcp()));

  const api = Store.selectedApi;
  onAll("[data-debug-param]", "input", (inp, e) => { api.params[Number(inp.dataset.debugParam)].example = e.target.value; });
  on("#compatibilityAckCheckbox", "change", (e) => { Store.compatibilityAck = Boolean(e.target.checked); render(); });
  on("#compatibilityAckNote", "input", (e) => { Store.compatibilityAckNote = e.target.value; });
  on("#emergencyRevocationToggle", "change", (e) => { Store.emergencyRevocation = Boolean(e.target.checked); render(); });
  on("#emergencyRevocationReason", "input", (e) => { Store.emergencyRevocationReason = e.target.value; });
  on("#addAcceptanceCaseBtn", "click", () => {
    if (!Array.isArray(api.acceptanceCases)) api.acceptanceCases = [];
    const n = api.acceptanceCases.length + 1;
    api.acceptanceCases.push({
      id: `case-${n}`,
      name: `验收示例 ${n}`,
      identity: { kind: "consumer", consumerId: null, allowedFields: null },
      request: { params: Object.fromEntries((api.params || []).map((p) => [p.name, p.example || ""])), channels: ["http", "mcp"] },
      expect: { outcome: "allow", errorCode: null, requiredFields: [], forbiddenFields: [], maskedFields: [] }
    });
    render();
  });
  on("#saveAcceptanceCasesBtn", "click", () => run(() => {
    for (const c of api.acceptanceCases || []) {
      if (typeof c._paramsText === "string") {
        c.request = c.request || { channels: ["http", "mcp"] };
        c.request.params = JSON.parse(c._paramsText || "{}");
        delete c._paramsText;
      }
    }
    return Store.saveAcceptanceCases();
  }));
  on("#runAcceptanceBtn", "click", () => run(() => Store.runAcceptance()));
  on("#runReviewAcceptanceBtn", "click", () => run(() => Store.runAcceptance(api.openCandidate && api.openCandidate.id)));
  on("#writeTicketMaxRows", "input", (e) => { Store.writeTicketMaxRows = e.target.value; });
  on("#writeTicketReason", "input", (e) => { Store.writeTicketReason = e.target.value; });
  on("#issueWriteTicketBtn", "click", () => run(() => Store.issueWriteTicket()));
  onAll("[data-revoke-write-ticket]", "click", (btn) => run(() => Store.revokeWriteTicket(btn.dataset.revokeWriteTicket)));
  onAll("[data-delete-acceptance-case]", "click", (btn) => {
    (api.acceptanceCases || []).splice(Number(btn.dataset.deleteAcceptanceCase), 1);
    render();
  });
  const parseCsv = (txt) => String(txt || "").split(",").map((s) => s.trim()).filter(Boolean);
  onAll("[data-acceptance-idx]", "input", (inp, e) => {
    const c = (api.acceptanceCases || [])[Number(inp.dataset.acceptanceIdx)];
    if (!c) return;
    const f = inp.dataset.acceptanceField;
    const val = e.target.value;
    if (f === "name") c.name = val;
    else if (f === "consumerId") { c.identity = c.identity || { kind: "consumer" }; c.identity.consumerId = val.trim() || null; }
    else if (f === "paramsJson") c._paramsText = val;
    else if (f === "errorCode") { c.expect = c.expect || { outcome: "allow" }; c.expect.errorCode = val.trim() || null; }
    else if (f === "requiredFields") { c.expect = c.expect || { outcome: "allow" }; c.expect.requiredFields = parseCsv(val); }
    else if (f === "forbiddenFields") { c.expect = c.expect || { outcome: "allow" }; c.expect.forbiddenFields = parseCsv(val); }
  });
  onAll("[data-acceptance-idx]", "change", (inp, e) => {
    if (inp.tagName !== "SELECT") return;
    const c = (api.acceptanceCases || [])[Number(inp.dataset.acceptanceIdx)];
    if (!c) return;
    const f = inp.dataset.acceptanceField;
    if (f === "identityKind") {
      c.identity = c.identity || {};
      c.identity.kind = e.target.value;
      if (e.target.value === "unauthenticated") { c.identity.consumerId = null; c.identity.allowedFields = null; }
    } else if (f === "outcome") {
      c.expect = c.expect || {};
      c.expect.outcome = e.target.value;
      if (e.target.value === "allow") c.expect.errorCode = null;
    }
    render();
  });
  on("#inferSqlBtn", "click", () => run(() => Store.inferFromSql()));
  on("#loadSchemaBtn", "click", () => run(() => Store.loadSchema()));
  onAll("[data-insert-sql]", "click", (btn) => {
    const editor = $("#sqlEditor");
    const token = btn.dataset.insertSql || "";
    if (!editor || !token) return;
    const start = editor.selectionStart ?? editor.value.length;
    const end = editor.selectionEnd ?? editor.value.length;
    editor.setRangeText(token, start, end, "end");
    editor.focus();
    editor.dispatchEvent(new Event("input"));
  });
  if (Store.isFormLocked()) return;
  for (const [sel, key] of [["#apiIdInput", "id"], ["#apiName", "name"], ["#apiPath", "path"], ["#pythonScriptEditor", "python"]]) {
    on(sel, "input", (e) => Store.updateApi({ [key]: key === "id" ? e.target.value.trim() : e.target.value }));
  }
  for (const [sel, key] of [["#methodSelect", "method"], ["#operationSelect", "operation"], ["#sourceSelect", "source"], ["#schemaSelect", "schema"], ["#securitySelect", "security"], ["#cacheSelect", "cache"], ["#capabilityKindSelect", "kind"]]) {
    on(sel, "change", (e) => { Store.updateApi({ [key]: e.target.value }); render(); });
  }
  on("#toolsetInput", "input", (e) => Store.updateApi({ toolset: e.target.value.trim() }));
  const bindLimitInput = (sel, key, minVal) => on(sel, "input", (e) => {
    const raw = e.target.value.trim();
    const next = { ...(Store.selectedApi.limits || {}) };
    if (raw === "") delete next[key];
    else { const n = Number(raw); if (Number.isFinite(n) && n >= minVal) next[key] = Math.floor(n); }
    Store.updateApi({ limits: next });
  });
  bindLimitInput("#maxResponseBytesInput", "maxResponseBytes", 1);
  bindLimitInput("#batchThresholdInput", "batchThreshold", 1);
  on("#oboEnabledCheckbox", "change", (e) => Store.updateApi({ agentic: { ...(Store.selectedApi.agentic || {}), oboEnabled: Boolean(e.target.checked) } }));
  on("#oboRequiredCheckbox", "change", (e) => Store.updateApi({ agentic: { ...(Store.selectedApi.agentic || {}), oboRequired: Boolean(e.target.checked) } }));
  const bindRowScopeInput = (sel, key) => on(sel, "input", (e) => {
    const cur = Store.selectedApi.agentic || {};
    Store.updateApi({ agentic: { ...cur, rowScope: { ...(cur.rowScope || {}), [key]: e.target.value.trim() } } });
  });
  bindRowScopeInput("#rowScopeDeptInput", "departmentColumn");
  bindRowScopeInput("#rowScopeRegionInput", "regionColumn");
  on("#paginationModeSelect", "change", (e) => {
    if (e.target.value === "keyset") {
      const cur = Store.selectedApi.pagination;
      const orderBy = Array.isArray(cur?.orderBy) && cur.orderBy.length ? cur.orderBy : [{ column: "id", direction: "ASC" }];
      Store.updateApi({
        pagination: {
          mode: "keyset",
          orderBy,
          _orderByText: formatKeysetOrderBy(orderBy),
          defaultPageSize: cur?.defaultPageSize || 20,
          maxPageSize: cur?.maxPageSize || 100
        }
      });
    } else {
      Store.updateApi({ pagination: null });
    }
    render();
  });
  on("#paginationOrderByInput", "input", (e) => {
    const cur = Store.selectedApi.pagination || { mode: "keyset", orderBy: [], defaultPageSize: 20, maxPageSize: 100 };
    Store.updateApi({ pagination: { ...cur, _orderByText: e.target.value, orderBy: parseKeysetOrderBy(e.target.value) } });
  });
  const bindPaginationSizeInput = (sel, key) => on(sel, "input", (e) => {
    const cur = Store.selectedApi.pagination || { mode: "keyset", orderBy: [] };
    const next = { ...cur };
    const raw = e.target.value.trim();
    if (raw === "") delete next[key];
    else { const n = Number(raw); if (Number.isFinite(n) && n >= 1) next[key] = Math.floor(n); }
    Store.updateApi({ pagination: next });
  });
  bindPaginationSizeInput("#paginationDefaultSizeInput", "defaultPageSize");
  bindPaginationSizeInput("#paginationMaxSizeInput", "maxPageSize");
  on("#upstreamMethodSelect", "change", (e) => Store.updateApi({ upstream: { ...(Store.selectedApi.upstream || {}), method: e.target.value } }));
  on("#upstreamUrlInput", "input", (e) => Store.updateApi({ upstream: { ...(Store.selectedApi.upstream || {}), url: e.target.value.trim() } }));
  on("#sqlEditor", "input", (e) => {
    Store.updateApi({ sql: e.target.value });
    $("#sqlHighlight").innerHTML = highlightSql(e.target.value);
    $("#sqlGutter").textContent = gutterFor(e.target.value);
    const hintsEl = $("#sqlLiveHints");
    if (hintsEl) {
      const hints = computeLiveSqlHints(Store.selectedApi);
      hintsEl.style.display = hints.length ? "" : "none";
      hintsEl.innerHTML = hints.map((h) => `<span class="sql-hint">${icon("alert", "sm")}${escapeHtml(h)}</span>`).join("");
    }
    autosizeSql();
  });
  on("#sqlEditor", "keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    e.target.setRangeText("  ", e.target.selectionStart, e.target.selectionEnd, "end");
    e.target.dispatchEvent(new Event("input"));
  });
  for (const [attr, listKey] of [["data-param", "params"], ["data-response-field", "fields"]]) {
    onAll(`[${attr}]`, "input", (inp, e) => {
      const idxKey = attr === "data-param" ? "param" : "responseField";
      api[listKey][Number(inp.dataset[idxKey])][inp.dataset.field] = e.target.value;
      Store.markDirty();
    });
    onAll(`[${attr}]`, "change", (inp) => { if (inp.tagName === "SELECT") render(); });
  }
  document.onkeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && !Store.needsLogin) {
      e.preventDefault(); Store.cmdOpen = !Store.cmdOpen; Store.cmdQuery = ""; Store.cmdIndex = 0; render(); return;
    }
    if (e.key === "Escape" && Store.cmdOpen) { e.preventDefault(); Store.cmdOpen = false; render(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && Store.section === "api") { e.preventDefault(); run(() => Store.save()); }
  };
}

async function start() {
  $("#app").innerHTML = `<div class="boot">正在加载 DataAPI Studio…</div>`;
  Store.startHeartbeat();
  window.addEventListener("beforeunload", () => Store.releaseHeldLocks());
  try {
    const code = new URLSearchParams(window.location.search || "").get("device");
    if (code) { Store.deviceCode = code.trim().toUpperCase(); Store.settingsTab = "status"; Store.section = "settings"; }
  } catch {}
  try {
    await Store.detectMode();
    if (!Store.needsLogin) {
      await Store.refresh();
      Store.connectEventStream();
    } else await Store.loadProviders();
  } catch (error) { showToast(Store.fail(error)); }
  render();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
