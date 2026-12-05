/* DataAPI Studio workbench
   IA: 工作台 / API / 治理 (docs/superpowers/specs/2026-08-19-workbench-ia-design.md)
   All rules live in the Studio Kernel; this file only renders and calls /api. */

// The CSRF token is stored in a readable double-submit cookie; the session
// cookie itself stays HttpOnly and is never touched by JavaScript.
function csrfFromCookie() {
  if (typeof document === "undefined") return "";
  const entry = String(document.cookie || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("dataapi_session_csrf="));
  return entry ? decodeURIComponent(entry.slice("dataapi_session_csrf=".length)) : "";
}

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
  // Session login (G3). The CSRF token lives only in memory and is refreshed
  // from the readable double-submit cookie; the session itself stays HttpOnly.
  csrfToken: "",
  loginProviders: [],
  loginError: null,
  loginBusy: false,
  // Device-code confirmation (R207-17): the code the CLI printed, and the
  // result of the last attempt. Never a credential.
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
  debugView: "table", // table | json
  debugSnippetTab: "curl", // curl | mcp
  diffOnlyChanged: false,
  govSearch: "",
  cmdOpen: false,
  cmdQuery: "",
  cmdIndex: 0,
  // Session generation: every login/logout bumps it so a response that starts
  // under one account can never be written into another account's view.
  sessionGeneration: 0,
  readState: { apis: null, candidates: null, audit: null },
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
    if (this.session.mode !== "server") {
      return this.apis.filter((api) => api.status === "Review");
    }
    // Server mode: the review inbox is the set of candidates that still need a
    // decision, already filtered by the server to the actor's team.
    const awaiting = new Set(
      (this.candidates || [])
        .filter((candidate) => candidate.state === "AwaitingApproval")
        .map((candidate) => candidate.apiId)
    );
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
  // Local mode keeps its single-actor workflow; server mode is scoped by role.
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
  // The read-only auditor sees the compliance surface (status, invocations,
  // audit) and none of the management tabs. Platform/api admins see everything.
  isAuditorOnly() {
    if (this.session.mode !== "server") return false;
    if (this.hasAnyRole(["platform-admin", "api-admin"])) return false;
    return this.hasAnyRole(["auditor"]);
  },
  settingsResource(key) {
    return (this.settingsData && this.settingsData[key]) || null;
  },
  settingsValue(key) {
    const resource = this.settingsResource(key);
    return resource && resource.state === "ok" ? resource.data : null;
  },
  /**
   * Forget everything read for the previous account. Called on every
   * login/logout so late responses cannot repopulate the view.
   */
  newSession() {
    this.sessionGeneration += 1;
    this.apis = [];
    this.candidates = [];
    this.recentAudit = [];
    this.selected = null;
    this.selectedId = null;
    this.heldLockIds = new Set();
    this.foreignLock = null;
    this.lockError = null;
    this.settingsData = null;
    // The selected environment is part of the session view; it is cleared with
    // everything else so a new login never inherits another account's choice.
    this.environment = "prod";
    this.settingsForbidden = false;
    this.settingsLoading = false;
    this.readState = { apis: null, candidates: null, audit: null };
    return this.sessionGeneration;
  },
  isCurrentSession(generation) {
    return generation === this.sessionGeneration;
  },
  async manageApi(pathname, { method = "GET", body } = {}) {
    const token = this.authToken || (typeof localStorage !== "undefined" && localStorage.getItem("dataapi_author_token")) || "";
    const options = { method, headers: {}, credentials: "same-origin" };
    if (token) {
      options.headers["Authorization"] = `Bearer ${token}`;
    } else {
      const csrf = this.csrfToken || csrfFromCookie();
      if (csrf && method !== "GET") options.headers["X-CSRF-Token"] = csrf;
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
    // Session-ownership guard: a slower whoami answer from a previous login
    // must never overwrite the session that was created after it.
    const generation = this.sessionGeneration;
    const isCurrent = () => this.isCurrentSession(generation);
    let mode = typeof window !== "undefined" ? window.__DATAAPI_MODE__ : null;
    const token = this.authToken || (typeof localStorage !== "undefined" && localStorage.getItem("dataapi_author_token")) || "";

    if (mode === "server") {
      if (!isCurrent()) return this.session.mode;
      this.session.mode = "server";
      if (!token) {
        // No token: a browser session may already exist through the HttpOnly
        // cookie (G3). Only when that also fails is the login card shown.
        if (await this.tryCookieSession(isCurrent)) return "server";
        if (!isCurrent()) return this.session.mode;
        this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
        this.needsLogin = true;
        return "server";
      }
      try {
        const res = await fetch("/manage/whoami", {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (!isCurrent()) return this.session.mode;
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
      if (!isCurrent()) return this.session.mode;
      this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
      this.needsLogin = true;
      return "server";
    }

    if (mode === "local") {
      try {
        const res = await fetch("/api/session");
        if (!isCurrent()) return this.session.mode;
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
      if (!isCurrent()) return this.session.mode;
      this.session = { actor: "local-user", mode: "local", verified: false };
      this.needsLogin = false;
      return "local";
    }

    try {
      const res = await fetch("/api/session");
      if (!isCurrent()) return this.session.mode;
      if (res.status === 200) {
        const session = await res.json();
        this.session = { ...session, mode: "local", verified: false };
        this.needsLogin = false;
        return "local";
      }
    } catch {}

    if (!isCurrent()) return this.session.mode;
    this.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
    this.needsLogin = !token;
    if (token) {
      try {
        const res = await fetch("/manage/whoami", { headers: { Authorization: `Bearer ${token}` } });
        if (!isCurrent()) return this.session.mode;
        if (res.status === 200) {
          const whoami = await res.json();
          this.session = { actor: whoami.id, roles: whoami.roles || [], team: whoami.team || "default", mode: "server", verified: true };
          this.needsLogin = false;
          return "server";
        }
        // A rejected token must send the operator back to the login card. It
        // must never look like a valid session or a local workspace.
        if (res.status === 401 || res.status === 403) {
          this.needsLogin = true;
          return "server";
        }
      } catch {}
    }
    if (!isCurrent()) return this.session.mode;
    return "server";
  },
  /**
   * Adopt an existing server session established through the HttpOnly cookie.
   * A browser that already signed in never needs a token in localStorage, and
   * a stale token is not required to be present at all.
   */
  async tryCookieSession(isCurrent = () => true) {
    try {
      const res = await fetch("/manage/auth/session", { credentials: "same-origin" });
      if (!isCurrent()) return false;
      if (res.status !== 200) return false;
      const data = await res.json();
      this.session = {
        actor: data.id,
        roles: data.roles || [],
        team: data.team || "default",
        mode: "server",
        verified: true
      };
      this.csrfToken = csrfFromCookie();
      if (Array.isArray(data.providers)) this.loginProviders = data.providers;
      this.needsLogin = false;
      return true;
    } catch {
      return false;
    }
  },
  /** The configured identity providers (public endpoint; never a secret). */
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
  /** Password-flow login (LDAP/AD). The cookie and CSRF token arrive in the response. */
  async sessionLogin(providerId, payload) {
    const res = await fetch(`/auth/login/${encodeURIComponent(providerId)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    if (!res.ok) {
      const error = new Error((data && data.message) || `登录失败 (${res.status})`);
      error.status = res.status;
      throw error;
    }
    this.csrfToken = (data && data.csrfToken) || csrfFromCookie();
    return data;
  },
  /**
   * POST to an /auth/* endpoint with the ambient session cookie. A cookie write
   * (device approval) needs the CSRF token, exactly like every other cookie
   * write (R207-17).
   */
  async authPost(pathname, body) {
    const csrf = this.csrfToken || csrfFromCookie();
    const headers = { "Content-Type": "application/json" };
    if (csrf) headers["X-CSRF-Token"] = csrf;
    const response = await fetch(pathname, {
      method: "POST",
      headers,
      credentials: "same-origin",
      body: JSON.stringify(body || {})
    });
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
  async deviceApprove(userCode) {
    return this.authPost("/auth/device/approve", { userCode });
  },
  /** Authorization-code providers return a URL the browser must visit. */
  async authorizationStart(providerId) {
    const res = await fetch(`/auth/login/${encodeURIComponent(providerId)}/start`, {
      credentials: "same-origin"
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.authorizeUrl) {
      throw new Error((data && data.message) || `无法开始 ${providerId} 授权登录`);
    }
    return data.authorizeUrl;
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

    const roles = this.serverRoles();
    const hasAdmin = roles.includes("platform-admin") || roles.includes("api-admin") || roles.includes("auditor");
    if (!hasAdmin) {
      this.settingsForbidden = true;
      this.settingsData = null;
      this.settingsLoading = false;
      return;
    }

    // Nothing is rendered from defaults: until every resource has answered,
    // the page shows a loading state instead of sqlite/prod placeholders.
    const generation = this.sessionGeneration;
    this.settingsData = null;
    this.settingsLoading = true;
    const resources = [
      ["accounts", "/accounts"],
      ["tokens", "/tokens"],
      ["datasources", "/datasources"],
      ["consumers", "/consumers"],
      ["bindings", "/bindings"],
      ["invocations", "/invocations"],
      ["invocationsSummary", "/invocations/summary"],
      ["audit", "/audit"],
      ["settings", "/settings"]
    ];
    const results = await Promise.all(
      resources.map(async ([key, path]) => {
        try {
          return [key, { state: "ok", status: 200, data: await this.manageApi(path) }];
        } catch (error) {
          const status = error && error.status ? error.status : 0;
          if (status === 401) {
            return [key, { state: "unauthorized", status, message: error.message }];
          }
          if (status === 403) {
            return [key, { state: "forbidden", status, message: error.message }];
          }
          return [key, { state: "error", status, message: error.message }];
        }
      })
    );
    if (!this.isCurrentSession(generation)) return;
    this.settingsData = Object.fromEntries(results);
    this.settingsLoading = false;
  },
  /**
   * Re-read one or more settings sections. Switching a tab must show the
   * current server answer (including a 401/403/5xx failure), never the previous
   * cached table, and a retry must hit exactly the sections that failed.
   */
  async reloadSettingsResources(keys) {
    if (this.session.mode !== "server" || this.settingsForbidden) return;
    const generation = this.sessionGeneration;
    const paths = {
      settings: "/settings",
      accounts: "/accounts",
      tokens: "/tokens",
      datasources: "/datasources",
      consumers: "/consumers",
      bindings: "/bindings",
      invocations: "/invocations",
      invocationsSummary: "/invocations/summary",
      audit: "/audit"
    };
    const requested = (Array.isArray(keys) ? keys : [keys])
      .map((key) => (key === "status" ? "settings" : key))
      .filter((key) => paths[key]);
    const results = await Promise.all(
      requested.map(async (key) => {
        try {
          return [key, { state: "ok", status: 200, data: await this.manageApi(paths[key]) }];
        } catch (error) {
          const status = error && error.status ? error.status : 0;
          const state = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "error";
          return [key, { state, status, message: error.message }];
        }
      })
    );
    if (!this.isCurrentSession(generation)) return;
    this.settingsData = { ...(this.settingsData || {}), ...Object.fromEntries(results) };
  },
  async reloadSettingsResource(tabKey) {
    // The consumers page renders both consumers and bindings, so a tab entry or
    // retry must refresh both; a failure of either is retried by its own key.
    const keys = tabKey === "consumers" ? ["consumers", "bindings"] : [tabKey];
    return this.reloadSettingsResources(keys);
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
    const generation = this.sessionGeneration;
    if (this.session.mode === "server") {
      const read = async (path) => {
        try {
          return { state: "ok", status: 200, data: await this.manageApi(path) };
        } catch (error) {
          const status = error && error.status ? error.status : 0;
          if (status === 401) {
            return { state: "unauthorized", status, message: error.message };
          }
          if (status === 403) return { state: "forbidden", status, message: error.message };
          return { state: "error", status, message: error.message };
        }
      };
      const [apisRead, candidatesRead, auditRead] = await Promise.all([
        read("/apis"),
        read("/candidates"),
        // No query parameters: the management audit endpoint validates a
        // numeric limit, so the newest slice is taken here instead.
        read("/audit")
      ]);
      // Every store mutation happens after this check: a response that belongs
      // to a previous account can neither fill this view nor log it out.
      if (!this.isCurrentSession(generation)) return;
      this.readState = { apis: apisRead, candidates: candidatesRead, audit: auditRead };
      this.apis =
        apisRead.state === "ok"
          ? (apisRead.data || []).map((a) => ({
              ...a,
              name: a.name || a.id,
              status: a.status || (a.activeRelease ? "Published" : "Draft"),
              risk: a.risk || "Low",
              operation: a.operation || "SELECT",
              method: a.method || "GET"
            }))
          : [];
      this.candidates =
        candidatesRead.state === "ok"
          ? (candidatesRead.data || []).map((candidate) => ({
              id: candidate.id,
              apiId: candidate.apiId,
              state: candidate.state,
              definitionHash: candidate.definitionHash,
              proposedBy: candidate.proposedBy
            }))
          : [];
      this.recentAudit =
        auditRead.state === "ok"
          ? (auditRead.data || []).map((ev) => ({
              apiId: ev.targetId,
              name: ev.targetId,
              action: ev.action,
              actor: ev.actorId,
              at: ev.at
            }))
          : [];
      this.packages = [];
      this.policies = [];
      this.errorCodes = [];
      this.govError = false;
      if (apisRead.state === "unauthorized" || candidatesRead.state === "unauthorized" || auditRead.state === "unauthorized") {
        throw new Error("认证失效，请重新登录");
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
    const generation = this.sessionGeneration;
    if (this.session.mode === "server") {
      const loaded = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}`);
      if (!this.isCurrentSession(generation)) return;
      const candidates = loaded.candidates || [];
      const openCandidate =
        [...candidates].reverse().find((candidate) => ["Proposed", "Ready", "AwaitingApproval", "ChangesRequested"].includes(candidate.state)) ||
        null;
      const def = (openCandidate && openCandidate.definition) ||
        (loaded.activeRelease && loaded.activeRelease.definition) ||
        (loaded.candidates && loaded.candidates.length && loaded.candidates[loaded.candidates.length - 1].definition) ||
        { api: { id: this.selectedId, name: this.selectedId }, sql: "SELECT 1;", params: [], fields: [] };
      // An unread approvals list is not "not approved": keep the failure and
      // disable decisions that would depend on it.
      let approvalsRead = { state: "ok", status: 200, data: [] };
      // Change impact (review-06 §3): the review page reads the real service
      // result. An unreadable impact is kept as a failure, never shown as "no
      // impact".
      let impactRead = { state: "ok", status: 200, data: null };
      let candidateState = openCandidate ? openCandidate.state : null;
      if (openCandidate) {
        try {
          const detail = await this.manageApi(`/candidates/${encodeURIComponent(openCandidate.id)}`);
          approvalsRead = { state: "ok", status: 200, data: detail.approvals || [] };
          candidateState = (detail.candidate && detail.candidate.state) || candidateState;
        } catch (error) {
          const status = error && error.status ? error.status : 0;
          approvalsRead = {
            state: status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "error",
            status,
            message: error.message
          };
        }
        try {
          impactRead = {
            state: "ok",
            status: 200,
            data: await this.manageApi(`/candidates/${encodeURIComponent(openCandidate.id)}/impact`)
          };
        } catch (error) {
          const status = error && error.status ? error.status : 0;
          impactRead = {
            state: status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "error",
            status,
            message: error.message
          };
        }
        if (!this.isCurrentSession(generation)) return;
      }
      const approvals = approvalsRead.state === "ok" ? approvalsRead.data : [];
      this.selected = {
        id: this.selectedId,
        name: loaded.api?.name || this.selectedId,
        path: def.api?.path || `/${this.selectedId}`,
        method: def.api?.method || "GET",
        operation: def.api?.operation || "SELECT",
        source: def.api?.dataSource || "default",
        kind: def.api?.kind || (def.api?.upstream ? "http-upstream" : "sql-read"),
        toolset: def.api?.toolset || "",
        upstream: def.api?.upstream ? { method: def.api.upstream.method || "GET", url: def.api.upstream.url || "" } : { method: "GET", url: "" },
        python: def.api?.python || def.python || "",
        limits: def.api?.limits ? { ...def.api.limits } : {},
        agentic: def.api?.agentic ? { ...def.api.agentic } : {},
        sql: def.sql || "",
        params: def.params || [],
        fields: def.fields || [],
        status: loaded.api?.status || (loaded.activeRelease ? "Published" : "Draft"),
        risk: def.risk || "Low",
        owner: loaded.api?.owner || loaded.api?.ownerTeam,
        activeRelease: loaded.activeRelease,
        candidates,
        openCandidate,
        review: {
          approved: approvalsRead.state === "ok" ? approvals.some((approval) => approval.decision === "approve") : null,
          changesRequested: approvalsRead.state === "ok" ? approvals.some((approval) => approval.decision === "request-changes") : null,
          scheduled: false,
          candidateState,
          approvals,
          approvalsRead,
          impact: impactRead
        }
      };
      // The diff is computed against the release the open candidate was proposed
      // from — its own recorded `baseReleaseNo` — never against the candidate
      // itself: comparing a definition with itself reports "0 项变化" for a
      // candidate that changes everything (review-08 §4).
      const baseReleases = Array.isArray(loaded.baseReleases) ? loaded.baseReleases : [];
      const baseRelease =
        openCandidate && openCandidate.baseReleaseNo
          ? baseReleases.find((release) => String(release.releaseNo) === String(openCandidate.baseReleaseNo)) || null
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
    } else if (section === "workbench") {
      // Re-enter the workbench with current server data (or its read error).
      await this.refresh();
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
      if (!this.canAuthor()) return "当前角色无编写权限";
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
    if (!this.canDebug()) return "当前角色无调试权限";
    const generation = this.sessionGeneration;
    if (this.session.mode === "server") {
      try {
        const params = Object.fromEntries((this.selectedApi.params || []).map((param) => [param.name, param.example]));
        const result = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}/debug`, {
          method: "POST",
          body: { params }
        });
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
      if (this.session.mode === "server") {
        if (!this.canReview()) return "当前角色无审批权限";
        const candidate = this.selected && this.selected.openCandidate;
        if (!candidate) return "没有待审的候选版本";
        await this.manageApi(`/candidates/${encodeURIComponent(candidate.id)}/approve`, {
          method: "POST",
          body: { decision: "approve" }
        });
        await this.refresh();
        return "发布评审已通过";
      }
      await this.api(`/apis/${encodeURIComponent(this.selectedId)}/approve`, { method: "POST" });
      await this.refresh();
      return "发布评审已通过";
    } catch (error) {
      return this.fail(error);
    }
  },
  async requestChanges() {
    try {
      if (this.session.mode === "server") {
        if (!this.canReview()) return "当前角色无审批权限";
        const candidate = this.selected && this.selected.openCandidate;
        if (!candidate) return "没有待审的候选版本";
        await this.manageApi(`/candidates/${encodeURIComponent(candidate.id)}/request-changes`, {
          method: "POST",
          body: { decision: "request-changes" }
        });
        await this.refresh();
        return "已要求修改";
      }
      await this.api(`/apis/${encodeURIComponent(this.selectedId)}/request-changes`, { method: "POST" });
      await this.refresh();
      return "已要求修改";
    } catch (error) {
      return this.fail(error);
    }
  },
  async publish() {
    try {
      if (this.session.mode === "server") {
        if (!this.canPublish()) return "当前角色无发布权限";
        const candidate = this.selected && this.selected.openCandidate;
        if (!candidate) return "没有可发布的候选版本";
        // The selected environment is sent explicitly; the server refuses a
        // mismatch with the candidate's own environment.
        const result = await this.manageApi(`/candidates/${encodeURIComponent(candidate.id)}/activate`, {
          method: "POST",
          body: { environment: this.environment || "prod" }
        });
        await this.refresh();
        const releaseNo = result && result.release ? result.release.releaseNo ?? result.release.version : undefined;
        return releaseNo !== undefined ? `已发布 v${releaseNo}` : "已发布";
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
  async schedule() {
    try {
      if (this.session.mode === "server") {
        return "服务端模式暂未提供定时发布（未实现）";
      }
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
      if (this.session.mode === "server") {
        if (!this.canPublish()) return "当前角色无发布权限";
        const result = await this.manageApi(`/apis/${encodeURIComponent(this.selectedId)}/rollback`, {
          method: "POST",
          body: { environment: this.environment || "prod" }
        });
        await this.refresh();
        return result && result.version !== undefined ? `已回滚到 v${result.version}` : "已回滚";
      }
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
const CAPABILITY_KINDS = ["sql-read", "sql-write", "http-upstream", "python-transform"];
const kindLabels = {
  "sql-read": "只读 SQL 查询 (sql-read)",
  "sql-write": "受控 SQL 写入 (sql-write)",
  "http-upstream": "受控 HTTP 上游 (http-upstream)",
  "python-transform": "受控 Python 转换 (python-transform)"
};
const UPSTREAM_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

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
    kind: "sql-read", toolset: "", upstream: { method: "GET", url: "" }, python: "", limits: {}, agentic: { oboEnabled: true },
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
    kind: api.kind || (api.upstream ? "http-upstream" : "sql-read"),
    toolset: api.toolset || "",
    upstream: api.upstream ? { method: api.upstream.method || "GET", url: api.upstream.url || "" } : { method: "GET", url: "" },
    python: api.python || loaded?.python || "",
    limits: api.limits ? { ...api.limits } : {},
    agentic: api.agentic ? { ...api.agentic } : { oboEnabled: true },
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
  const apiMeta = {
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
  };
  if (api.kind && api.kind !== "sql-read") apiMeta.kind = api.kind;
  else if (api.kind === "sql-read") apiMeta.kind = "sql-read";
  if (api.toolset) apiMeta.toolset = api.toolset;
  if (api.kind === "http-upstream" || (api.upstream && api.upstream.url)) {
    apiMeta.upstream = {
      method: (api.upstream && api.upstream.method) || "GET",
      url: (api.upstream && api.upstream.url) || ""
    };
  }
  if (api.kind === "python-transform" || api.python) {
    apiMeta.python = api.python || "";
  }
  if (api.limits && (api.limits.maxResponseBytes || api.limits.batchThreshold)) {
    apiMeta.limits = { ...api.limits };
  }
  if (api.agentic && api.agentic.oboEnabled !== undefined) {
    apiMeta.agentic = { ...api.agentic };
  }
  return {
    api: apiMeta,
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

/**
 * A release row carries its definition under `definition` and is identified by
 * its release number and definition hash. In server mode it is the compare base
 * of a candidate (the release that candidate was proposed from), so the snapshot
 * keeps both identifiers and the panel can name what it compared against.
 */
function releaseSnapshot(release) {
  const definition = (release && release.definition) || {};
  const api = { ...(definition.api || {}), version: release.releaseNo };
  // A stored definition names its data source `dataSource` (the runtime field);
  // the panel's row is `source`. Without this the base would show "无" and the
  // row would look changed when it is the same data source.
  if (api.source === undefined && api.dataSource !== undefined) api.source = api.dataSource;
  return {
    ...flattenSnapshot({ ...definition, api }),
    releaseNo: release.releaseNo,
    definitionHash: release.definitionHash || null
  };
}

function previousSnapshot(api) {
  return api.compareBase || (api.versionHistory && api.versionHistory.at(-1)) || createVersionSnapshot(api);
}

/**
 * Say what the diff was actually computed against. Without a base the two sides
 * of `buildVersionDiff` are the same definition, so the "0 项变化" it would
 * report is an artefact of the missing base, not a statement about the draft;
 * the panel says that instead (review-08 §4).
 */
function diffBaseLabel(api, previous, changed) {
  if (!api.compareBase) return "无对比基线：未取得上一版本";
  const hash = api.compareBase.definitionHash
    ? ` · ${escapeHtml(String(api.compareBase.definitionHash).slice(0, 12))}…`
    : "";
  return `v${escapeHtml(String(previous.version ?? "—"))}${hash} → 当前草稿 · ${changed} 项变化`;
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

async function copyText(text, okMessage = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(String(text || ""));
    return okMessage;
  } catch {
    return "复制失败：浏览器拒绝访问剪贴板";
  }
}

async function copyResult() {
  return copyText(JSON.stringify(Store.debugState.resultRows || [], null, 2), "结果已复制");
}

function buildDebugCurl(api) {
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "http://127.0.0.1:4174";
  const method = String(api.method || "GET").toUpperCase();
  const params = Array.isArray(api.params) ? api.params : [];
  let pathTemplate = String(api.path || "/v1/example");
  const queryParts = [];
  const bodyObj = {};
  for (const p of params) {
    const name = String(p.name || "").trim();
    if (!name) continue;
    const val = p.example !== undefined && p.example !== "" ? String(p.example) : `<${name}>`;
    const src = String(p.source || "Query").toLowerCase();
    if (src === "path") {
      pathTemplate = pathTemplate.replace(`{${name}}`, encodeURIComponent(val));
    } else if (src === "body" && method !== "GET") {
      bodyObj[name] = p.example ?? val;
    } else {
      queryParts.push(`${encodeURIComponent(name)}=${encodeURIComponent(val)}`);
    }
  }
  const qs = queryParts.length ? `?${queryParts.join("&")}` : "";
  const url = `${origin}/svc${pathTemplate.startsWith("/") ? pathTemplate : `/${pathTemplate}`}${qs}`;
  if (method === "GET") {
    return `curl -H "Authorization: Bearer <consumerSecret>" \\\n  "${url}"`;
  }
  const payload = JSON.stringify(bodyObj, null, 2);
  return `curl -X ${method} -H "Authorization: Bearer <consumerSecret>" \\\n  -H "Content-Type: application/json" \\\n  -d '${payload}' \\\n  "${url}"`;
}

function buildDebugMcpSnippet(api) {
  const toolName = String(api.id || "example_api").replace(/-/g, "_");
  const args = {};
  for (const p of Array.isArray(api.params) ? api.params : []) {
    const name = String(p.name || "").trim();
    if (!name) continue;
    args[name] = p.example !== undefined && p.example !== "" ? p.example : `<${name}>`;
  }
  return JSON.stringify(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "dataapi_invoke_api",
        arguments: {
          toolName,
          params: args
        }
      }
    },
    null,
    2
  );
}

function renderErrorCodeRows(queryText = Store.govSearch) {
  const needle = String(queryText || "").trim().toLowerCase();
  const rows = (Store.errorCodes || []).filter((row) => {
    if (!needle) return true;
    return `${row.code} ${row.when}`.toLowerCase().includes(needle);
  });
  return rows.length
    ? rows.map((row) => `<tr><td class="mono">${escapeHtml(row.code)}</td><td class="muted">${escapeHtml(row.when)}</td></tr>`).join("")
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
      kind: "api",
      apiId: api.id,
      title: api.name || api.id,
      meta: `${api.method || "GET"} ${api.path || ""} · ${api.kind || "sql-read"}`
    }))
  ];
  return items.filter((item) => !needle || `${item.title} ${item.meta} ${item.apiId || ""}`.toLowerCase().includes(needle)).slice(0, 14);
}

function renderCommandResults(items) {
  if (!items.length) return `<div class="empty">没有匹配的页面或 API。</div>`;
  const activeIdx = Math.min(Math.max(0, Store.cmdIndex), items.length - 1);
  return items
    .map(
      (item, idx) => `
        <button class="cmd-item ${idx === activeIdx ? "active" : ""}" data-cmd-index="${idx}" type="button">
          <span><strong>${escapeHtml(item.title)}</strong></span>
          <span class="cmd-meta mono">${escapeHtml(item.meta)}</span>
        </button>`
    )
    .join("");
}

function renderCommandPalette() {
  if (!Store.cmdOpen) return "";
  const items = buildCommandItems(Store.cmdQuery);
  return `
    <div class="cmd-backdrop" id="cmdBackdrop" role="dialog" aria-modal="true" aria-label="快速命令面板">
      <div class="cmd-dialog">
        <div class="cmd-input-row">
          ${icon("search", "sm")}
          <input id="cmdInput" type="search" placeholder="搜索 API 名称 / 路由 / 页面或输入新建…" value="${escapeHtml(Store.cmdQuery)}" autocomplete="off" />
          <span class="cmd-kbd">ESC</span>
        </div>
        <div class="cmd-list" id="cmdResults">${renderCommandResults(items)}</div>
        <div class="cmd-foot">
          <span>↑↓ 选择 · Enter 确认跳转</span>
          <span>Ctrl+S 保存当前编写草稿</span>
        </div>
      </div>
    </div>
  `;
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
  // Three honest states: a server page waiting for a token is not "local".
  const badge = !isServer
    ? { cls: "", text: "本地 · 未验证", title: "本地 Workspace 模式：审批、发布和调试结果不构成可信记录（ADR-0018 / ADR-0024）" }
    : Store.needsLogin
      ? { cls: "amber", text: "服务器 · 未登录", title: "Studio Server 模式：需要有效 Author Token 才能访问" }
      : { cls: "green", text: "服务器 · 已验证", title: "Studio Server 模式：严格身份鉴权与团队隔离" };
  return `
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h9"/></svg></span>
        <span class="brand-name">DataAPI Studio</span>
        <span class="brand-pill">Agentic</span>
      </div>
      <nav class="nav" aria-label="主导航">
        ${nav.map(([key, label, ico, extra]) => `<button class="nav-item ${activeTop === key ? "active" : ""}" data-section="${key}" type="button">${icon(ico, "sm")}<span>${label}</span>${extra}</button>`).join("")}
      </nav>
      <div class="topbar-right">
        <button class="cmd-trigger" id="openCmdBtn" type="button" title="搜索与快速跳转 (Ctrl+K)">${icon("search", "sm")}<span>搜索 / 跳转</span><span class="cmd-kbd">Ctrl K</span></button>
        <span class="mode-badge ${badge.cls}" title="${badge.title}"><span class="dot"></span>${badge.text}</span>
        <span class="actor-chip" title="当前操作者"><span class="avatar">${escapeHtml(actor.slice(0, 2))}</span><span>${escapeHtml(actor)}</span></span>
        ${isServer && !Store.needsLogin ? `<button class="btn ghost sm" id="logoutBtn" type="button" style="margin-left:8px;" title="退出登录">退出</button>` : ""}
      </div>
    </header>
  `;
}

/* ---------- Workbench ---------- */

function readFailed(state) {
  return Boolean(state && state.state !== "ok");
}

/**
 * Consumption summary (Phase 6): the same records the table below lists,
 * aggregated by API, consumer and outcome. The window it covers, how many
 * records were actually read and whether that read was capped are all shown —
 * a total that does not say what it covers invites the wrong conclusion, and a
 * section that failed to load is never shown as "no traffic".
 */
function renderInvocationSummary(state) {
  const head = `<div class="panel-head"><div class="head-left"><h2>调用统计</h2></div><span class="tiny">按 API / 消费者 / 结果聚合</span></div>`;
  if (!state || state.state !== "ok") {
    const label =
      state && state.state === "unauthorized"
        ? "401 未认证：登录已失效"
        : state && state.state === "forbidden"
          ? "403 无权限：当前账号不能读取调用统计"
          : `读取失败${state && state.status ? ` (HTTP ${state.status})` : "：网络错误"}`;
    return `
      <section class="panel wide" data-workbench-state="${escapeHtml((state && state.state) || "error")}">
        ${head}
        <div class="empty">
          <div class="danger-text">${escapeHtml(label)}</div>
          <div class="tiny muted" style="margin:6px 0 10px;">该区段没有读取成功，界面不把它显示为空结果。</div>
          <button class="btn sm" type="button" data-settings-retry data-settings-retry-keys="invocationsSummary">重新加载</button>
        </div>
      </section>
    `;
  }

  const summary = state.data || {};
  const totals = summary.totals || { calls: 0, failures: 0 };
  const byApi = Array.isArray(summary.byApi) ? summary.byApi : [];
  const byConsumer = Array.isArray(summary.byConsumer) ? summary.byConsumer : [];
  const byOutcome = Array.isArray(summary.byOutcome) ? summary.byOutcome : [];
  const omitted = summary.omitted || {};
  const window = summary.window || {};
  const rate = totals.calls > 0 ? `${((totals.failures / totals.calls) * 100).toFixed(1)}%` : "—";
  const windowNote = window.days
    ? `最近 ${window.days} 天（${escapeHtml(fmtAt(window.since))} 起）`
    : "窗口未提供";
  const scanNote = `已读取 ${summary.scanned ?? 0} 条${summary.truncated ? `：窗口内记录超过 ${summary.maxRows} 条，只统计了最新 ${summary.maxRows} 条` : ""}`;
  const more = (count, name) => (count ? `<tr><td colspan="4" class="empty">另有 ${count} 个${name}未显示</td></tr>` : "");

  return `
    <section class="panel wide">
      <div class="panel-head"><div class="head-left"><h2>调用统计</h2><span class="chip gray">${escapeHtml(windowNote)}</span></div><span class="tiny">${escapeHtml(scanNote)}</span></div>
      <div class="panel-body">
        <div class="kv">
          <div class="kv-row"><span>调用次数</span><strong class="mono">${totals.calls ?? 0}</strong></div>
          <div class="kv-row"><span>失败次数</span><strong class="mono ${totals.failures ? "warn" : ""}">${totals.failures ?? 0}</strong></div>
          <div class="kv-row"><span>失败率</span><strong class="mono">${escapeHtml(rate)}</strong></div>
          <div class="kv-row"><span>结果分布</span><strong>${
            byOutcome.length
              ? byOutcome
                  .map(
                    (entry) =>
                      `<span class="chip ${entry.outcome === "OK" ? "green" : "red"}">${escapeHtml(entry.outcome)} · ${entry.calls}</span>`
                  )
                  .join(" ")
              : '<span class="muted">窗口内没有记录</span>'
          }</strong></div>
        </div>
        <table class="table" style="margin-top:10px;">
          <thead><tr><th>API</th><th>调用</th><th>失败</th><th>失败率</th></tr></thead>
          <tbody>
            ${byApi.length
              ? byApi
                  .slice(0, 10)
                  .map(
                    (entry) => `<tr>
                      <td class="mono"><strong>${escapeHtml(entry.apiId)}</strong></td>
                      <td class="mono">${entry.calls}</td>
                      <td class="mono">${entry.failures}</td>
                      <td class="mono">${entry.calls > 0 ? `${((entry.failures / entry.calls) * 100).toFixed(1)}%` : "—"}</td>
                    </tr>`
                  )
                  .join("")
              : `<tr><td colspan="4" class="empty">窗口内没有消费调用记录。</td></tr>`}
            ${more(omitted.apis, "API ")}
          </tbody>
        </table>
        <table class="table">
          <thead><tr><th>消费者</th><th>类型</th><th>调用</th><th>失败</th></tr></thead>
          <tbody>
            ${byConsumer.length
              ? byConsumer
                  .slice(0, 10)
                  .map(
                    (entry) => `<tr>
                      <td class="mono"><strong>${escapeHtml(entry.consumerId)}</strong></td>
                      <td><span class="chip gray">${escapeHtml(entry.kind || "未提供")}</span></td>
                      <td class="mono">${entry.calls}</td>
                      <td class="mono">${entry.failures}</td>
                    </tr>`
                  )
                  .join("")
              : `<tr><td colspan="4" class="empty">窗口内没有消费调用记录。</td></tr>`}
            ${more(omitted.consumers, "消费者 ")}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

/**
 * A section that could not be read is shown as its own state with a retry.
 * It is never rendered as the "nothing here" empty result.
 */
function readFailurePanel(state, key) {
  if (!readFailed(state)) return "";
  const label =
    state.state === "unauthorized"
      ? "401 未认证：登录已失效"
      : state.state === "forbidden"
        ? "403 无权限"
        : `读取失败${state.status ? ` (HTTP ${state.status})` : "：网络错误"}`;
  return `<div class="empty" data-workbench-state="${escapeHtml(state.state)}">
    <div class="danger-text">${escapeHtml(label)}</div>
    <div class="tiny muted" style="margin:6px 0 10px;">该区段没有读取成功，界面不把它显示为空结果。</div>
    <button class="btn sm" type="button" data-workbench-retry="${escapeHtml(key)}">重新加载</button>
  </div>`;
}

function renderWorkbench() {
  const apis = Store.apis;
  const count = (status) => apis.filter((api) => api.status === status).length;
  const pending = Store.pendingReview();
  const locks = Store.myLocks();
  const audit = Store.recentAudit;
  const candidatesRead = Store.readState.candidates;
  const auditRead = Store.readState.audit;
  const kpis = [
    ["all", "blue", "SQL API", apis.length],
    ["draft", "gray", "草稿", count("Draft")],
    ["review", "amber", "评审中", count("Review")],
    ["published", "green", "已发布", count("Published")],
    ["high", "red", "高风险", apis.filter((api) => api.risk === "High").length]
  ];
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "http://127.0.0.1:4174";
  return `
    <div class="page"><div class="page-inner">
      <div class="page-head">
        <div>
          <h1>工作台</h1>
          <p>${escapeHtml(Store.actor || "当前操作者")}，这里是需要你处理的评审、持有的编辑锁和最近的发布记录。</p>
        </div>
        <div class="row">
          <button class="btn primary" id="workbenchNewApiBtn" type="button">${icon("plus", "sm")}快速新建</button>
          <button class="btn" data-section="apis" type="button">${icon("list", "sm")}浏览全部 API</button>
        </div>
      </div>
      <div class="kpis">${kpis.map(([filterKey, tone, label, value]) => `<button class="kpi clickable ${tone}" data-kpi-filter="${filterKey}" type="button"><span>${label}</span><strong>${value}</strong></button>`).join("")}</div>
      <div class="columns">
        <section class="panel">
          <div class="panel-head"><div class="head-left">${icon("review", "sm")}<h2>待我审的</h2></div><span class="chip gray">${pending.length}</span></div>
          ${readFailed(candidatesRead) ? readFailurePanel(candidatesRead, "candidates") : pending.length ? `<ul class="work-list">${pending.map((api) => `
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
          ${readFailed(auditRead) ? readFailurePanel(auditRead, "audit") : audit.length ? `<ul class="work-list">${audit.map((row) => `
            <li><button class="work-item" data-open-api="${escapeHtml(row.apiId)}" data-open-tab="${row.action === "BREAK" ? "overview" : "review"}" type="button">
              <span class="title">${escapeHtml(row.name || row.apiId)}</span><span class="chip ${row.action === "PUBLISH" ? "green" : row.action === "ROLLBACK" ? "amber" : "red"}">${escapeHtml(auditLabels[row.action] || row.action)}${row.version != null ? ` v${escapeHtml(row.version)}` : ""}</span>
              <span class="meta"><span>${escapeHtml(row.actor || "—")}</span>${row.at ? `<span class="subtle">${escapeHtml(fmtAt(row.at))}</span>` : ""}</span>
            </button></li>`).join("")}</ul>` : `<div class="empty">还没有发布记录。</div>`}
        </section>
      </div>
      <section class="panel">
        <div class="panel-head">
          <div class="head-left">${icon("wand", "sm")}<h2>Agentic 接入与协议入口</h2><span class="chip blue">CapabilityIR + Dual MCP</span></div>
          <button class="btn sm" data-copy-text="node src/cli/bin.js sync --dry-run" data-copy-label="GitOps 命令" type="button">${icon("copy", "sm")}复制 CLI Sync</button>
        </div>
        <div class="panel-body">
          <div class="quickstart-grid">
            <div class="endpoint-card">
              <div class="ep-top"><code>/svc/*</code><span class="chip green">HTTP 数据面</span></div>
              <p>受最小字段交集、OBO 委派与响应预算护栏保护的消费侧路由。</p>
            </div>
            <div class="endpoint-card">
              <div class="ep-top"><code>/svc/_openapi</code><span class="chip blue">OpenAPI 3.1</span></div>
              <p>按消费者当前有效 Access Binding 动态裁剪生成的只读/写入契约。</p>
            </div>
            <div class="endpoint-card">
              <div class="ep-top"><code>/mcp</code><span class="chip blue">Consumer MCP</span></div>
              <p>Progressive Discovery、Resources 与可自愈结构化错误提示。</p>
            </div>
            <div class="endpoint-card">
              <div class="ep-top"><code>/mcp-author</code><span class="chip amber">Authoring MCP</span></div>
              <p>专供研发 Agent 探查表结构、校验与发起候选提案；严禁代审批/上线。</p>
            </div>
          </div>
          <div class="row wrap tiny muted" style="margin-top:10px;justify-content:space-between;">
            <span>支持能力后端：<span class="mono">sql-read</span>（PG/MySQL） · <span class="mono">sql-write</span> · <span class="mono">http-upstream</span> · <span class="mono">python-transform</span></span>
            <span class="mono">${escapeHtml(origin)}</span>
          </div>
        </div>
      </section>
    </div></div>
  `;
}

/* ---------- API catalog ---------- */

function renderRail() {
  const visible = Store.visibleApis();
  const apisRead = Store.readState.apis;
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
        ${readFailed(apisRead) ? readFailurePanel(apisRead, "apis") : visible.map((item) => `
          <button class="rail-item ${item.id === Store.selectedId && Store.section === "api" ? "active" : ""}" data-open-api="${escapeHtml(item.id)}" type="button">
            <span class="rail-name">${escapeHtml(item.name)}</span>
            <span class="status-dot ${escapeHtml(item.status)}" title="${escapeHtml(statusLabels[item.status] || item.status)}"></span>
            <span class="rail-path">${methodBadge(item.method)}<span>${escapeHtml(item.path)}</span>${item.kind && item.kind !== "sql-read" ? `<span class="subtle">· ${escapeHtml(item.kind)}</span>` : ""}</span>
          </button>`).join("") || `<div class="empty">没有匹配的 API。</div>`}
      </div>
      <div class="rail-foot">${Store.dirty ? `<span class="warn">有未保存修改</span>` : "所有修改已保存"}</div>
    </aside>
  `;
}

function renderCatalog() {
  const visible = Store.visibleApis();
  const apisRead = Store.readState.apis;
  return `
    <div class="main"><div class="main-scroll"><div class="page-inner">
      <div class="page-head">
        <div><h1>API 目录</h1><p>按状态、风险和编辑锁查看 Workspace 中的全部 SQL API。点击一行进入概览。</p></div>
      </div>
      <section class="panel">
        ${readFailed(apisRead) ? readFailurePanel(apisRead, "apis") : visible.length ? `
        <table class="table clickable">
          <thead><tr><th>名称</th><th>路由</th><th>能力 / MCP</th><th>操作</th><th>状态</th><th>风险</th><th>负责人</th><th>编辑锁</th><th class="number">版本</th></tr></thead>
          <tbody>
            ${visible.map((api) => `
              <tr data-open-row="${escapeHtml(api.id)}" tabindex="0">
                <td><strong>${escapeHtml(api.name)}</strong><div class="tiny mono">${escapeHtml(api.id)}</div></td>
                <td><div class="row">${methodBadge(api.method)}<span class="mono">${escapeHtml(api.path)}</span></div></td>
                <td><span class="chip ${api.kind && api.kind !== "sql-read" ? "blue" : "gray"}">${escapeHtml(api.kind || "sql-read")}</span><div class="tiny mono">${escapeHtml(String(api.id || "").replace(/-/g, "_"))}</div></td>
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
      ${Store.canAuthor() ? "" : `<div class="notice" data-role-gate="author">${icon("alert", "sm")}<div>当前角色无编写权限（需要 developer-owner / platform-admin），服务端会拒绝提交候选版本。</div></div>`}
      <div class="toolbar">
        <span class="state">${Store.dirty ? `<span class="warn">${icon("info", "sm")}</span>有未保存修改` : `${icon("check", "sm")}草稿与磁盘一致`}</span>
        <span class="spacer"></span>
        <button class="btn" id="formatSqlBtn" type="button" ${disabled}>${icon("wand", "sm")}格式化 SQL</button>
        <button class="btn" data-action="validate" type="button" ${disabledAttr(Store.busy || !Store.canAuthor())}>${icon("check", "sm")}验证</button>
        <button class="btn primary" data-action="save" type="button" ${disabledAttr(Store.busy || !Store.canAuthor())}>${icon("save", "sm")}保存</button>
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

      <section class="panel" data-agentic-config="true">
        <div class="panel-head"><h2>Agentic 能力与运行护栏</h2><span class="tiny">编译至 CapabilityIR · 同步到 /mcp 工具契约</span></div>
        <div class="panel-body stack">
          <div class="config-grid">
            <label class="field"><span>能力类型</span><select id="capabilityKindSelect" aria-label="能力类型" ${disabled}>${options(CAPABILITY_KINDS, api.kind || "sql-read", kindLabels)}</select></label>
            <label class="field"><span>工具域 (Toolset)</span><input id="toolsetInput" class="mono" aria-label="工具域 (Toolset)" placeholder="例如 commerce-orders" value="${escapeHtml(api.toolset || "")}" ${disabled} /></label>
            <label class="field"><span>响应字节预算</span><input id="maxResponseBytesInput" type="number" min="256" aria-label="响应字节预算" placeholder="默认 65536" value="${escapeHtml(api.limits?.maxResponseBytes ?? "")}" ${disabled} /></label>
            <div class="field"><span>OBO 委派上下文</span><label class="checkbox-row"><input id="oboEnabledCheckbox" type="checkbox" aria-label="启用 OBO 委派上下文" ${api.agentic?.oboEnabled === false ? "" : "checked"} ${disabled} /><span>按最终用户身份二次收敛字段权限</span></label></div>
          </div>
          ${(api.kind || "sql-read") === "http-upstream" ? `
          <div class="basics">
            <label class="field"><span>上游方法</span><select id="upstreamMethodSelect" aria-label="上游方法" ${disabled}>${options(UPSTREAM_METHODS, api.upstream?.method || "GET")}</select></label>
            <label class="field" style="grid-column: span 3;"><span>上游 URL</span><input id="upstreamUrlInput" class="mono" aria-label="上游 URL" placeholder="https://internal.example.com/v1/items/{id}" value="${escapeHtml(api.upstream?.url || "")}" ${disabled} /></label>
          </div>` : ""}
          ${(api.kind || "sql-read") === "sql-write" ? `
          <div class="basics">
            <label class="field"><span>批量审批阈值</span><input id="batchThresholdInput" type="number" min="1" aria-label="批量审批阈值" placeholder="默认 100" value="${escapeHtml(api.limits?.batchThreshold ?? "")}" ${disabled} /></label>
            <div class="tiny muted" style="grid-column: span 3; align-self: end;">受控写入强制校验 <code>idempotencyKey</code>，超过预估影响行阈值需提供 <code>approvalTicketId</code>；支持 <code>mode=dry-run</code> 影响预估。</div>
          </div>` : ""}
          ${(api.kind || "sql-read") === "python-transform" ? `
          <label class="field">
            <span>Python 转换脚本（需定义 <code>def transform(rows, params):</code>，AST 导入白名单 + 子进程隔离执行）</span>
            <textarea id="pythonScriptEditor" class="mono" rows="6" aria-label="Python 转换脚本" spellcheck="false" placeholder="def transform(rows, params):&#10;    return rows" ${disabled}>${escapeHtml(api.python || "")}</textarea>
          </label>` : ""}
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
      <div class="insp-section" data-inspector="capability-ir">
        <div class="insp-head"><h3>Agentic MCP 契约</h3><span class="chip blue">${escapeHtml(api.kind || "sql-read")}</span></div>
        <div class="stack" style="gap:6px;">
          <div class="row"><span class="tiny muted">工具名</span><span class="mono">${escapeHtml(String(api.id || "").replace(/-/g, "_") || "-")}</span></div>
          <div class="row"><span class="tiny muted">副作用</span><span class="chip ${(api.kind || "sql-read") === "sql-write" ? "amber" : "green"}">${(api.kind || "sql-read") === "sql-write" ? "write (需幂等键)" : "read-only"}</span></div>
          <div class="row"><span class="tiny muted">契约覆盖</span><span class="tiny mono">${(api.params || []).length} 参数 · ${allowed}/${fields.length} 字段</span></div>
          ${api.toolset ? `<div class="row"><span class="tiny muted">Toolset</span><span class="chip gray">${escapeHtml(api.toolset)}</span></div>` : ""}
          <button class="btn sm block" data-copy-text="${escapeHtml(buildDebugMcpSnippet(api))}" data-copy-label="MCP tools/call 模板" type="button">${icon("copy", "sm")}复制 MCP tools/call</button>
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
  const kind = api.kind || "sql-read";
  const toolName = String(api.id || "").replace(/-/g, "_");
  const isServer = Store.session.mode === "server";
  const snippetText = Store.debugSnippetTab === "mcp" ? buildDebugMcpSnippet(api) : buildDebugCurl(api);
  return `
    <div class="tab-content">
      ${isServer
        ? `<div class="notice info">${icon("info", "sm")}<div><strong>服务端调试</strong>：通过统一 ExecutionService.executeDebug 执行参数校验、字段交集与护栏策略。</div></div>`
        : `<div class="notice">${icon("info", "sm")}<div><strong>示例数据</strong>：本地调试不连接数据源，只验证定义并按字段类型生成样例行。真实执行将在服务端调试中接入数据面（ADR-0024）。</div></div>`}
      <div class="agentic-hint" data-agentic-debug-hint="true">${icon("wand", "sm")}<div><strong>MCP Progressive Discovery</strong>：生产 /mcp 支持通过 <code>dataapi_discover_apis</code> → <code>dataapi_describe_api(toolName="${escapeHtml(toolName)}")</code> → <code>dataapi_invoke_api</code> 调用${kind === "sql-write" ? `；当前为 <span class="chip amber">sql-write · dry-run 预览</span> 模式` : ""}。</div></div>
      <div class="debug-grid">
        <section class="panel">
          <div class="panel-head"><h2>请求</h2>${methodBadge(api.method)}</div>
          <div class="panel-body stack">
            <div class="mono tiny" style="word-break:break-all">${escapeHtml(api.path)}</div>
            ${(api.params || []).map((param, index) => `<label class="field"><span>${escapeHtml(param.name)} <span class="subtle">${escapeHtml(param.type || "")} · ${escapeHtml(sourceLabels[param.source] || param.source || "")}</span></span><input class="mono" data-debug-param="${index}" value="${escapeHtml(param.example || "")}" /></label>`).join("") || `<div class="tiny">此 API 没有参数。</div>`}
            ${Store.canDebug()
              ? `<button class="btn primary block" id="runDebugBtn" type="button">${icon("play", "sm")}运行调试</button>`
              : `<div class="notice" data-role-gate="debug">${icon("alert", "sm")}<div>当前角色无调试权限（需要 developer-owner / api-admin / platform-admin），服务端会拒绝调试请求。</div></div>`}
          </div>
        </section>
        <section class="panel debug-result">
          <div class="panel-head"><h2>结果</h2>
            <div class="row">
              <div class="view-toggle" role="tablist" aria-label="结果视图">
                <button class="${Store.debugView === "table" ? "active" : ""}" data-debug-view="table" type="button">表格</button>
                <button class="${Store.debugView === "json" ? "active" : ""}" data-debug-view="json" type="button">JSON</button>
              </div>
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
          ${rows.length
            ? Store.debugView === "json"
              ? `<pre class="json-pre mono" id="debugJsonPre">${escapeHtml(JSON.stringify(rows, null, 2))}</pre>`
              : `<div class="result-scroll"><table class="table compact"><thead><tr>${fields.map((field) => `<th class="${field.type === "NUMERIC" || field.type === "INTEGER" ? "number" : ""}">${escapeHtml(field.name)}</th>`).join("")}</tr></thead><tbody>
                  ${rows.map((row) => `<tr>${fields.map((field) => `<td class="${field.type === "NUMERIC" || field.type === "INTEGER" ? "number" : ""}">${escapeHtml(row[field.name] ?? "")}</td>`).join("")}</tr>`).join("")}
                </tbody></table></div>`
            : `<div class="empty">${state.status === "Blocked" ? "调试被阻止，请先修复验证问题。" : "填写参数后运行调试，结果会显示在这里。"}</div>`}
        </section>
      </div>
      <section class="panel">
        <div class="panel-head">
          <div class="head-left"><h2>调用代码片段</h2><span class="tiny">可直接用于终端或 Agent 调试</span></div>
          <div class="row">
            <div class="view-toggle" role="tablist" aria-label="代码片段格式">
              <button class="${Store.debugSnippetTab === "curl" ? "active" : ""}" data-snippet-tab="curl" type="button">cURL</button>
              <button class="${Store.debugSnippetTab === "mcp" ? "active" : ""}" data-snippet-tab="mcp" type="button">MCP tools/call</button>
            </div>
            <button class="btn sm" data-copy-text="${escapeHtml(snippetText)}" data-copy-label="调用代码片段" type="button">${icon("copy", "sm")}复制代码</button>
          </div>
        </div>
        <pre class="snippet-pre mono" id="debugSnippetPre">${escapeHtml(snippetText)}</pre>
      </section>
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

// Change impact panel (review-06 §3). Empty, unreadable and loaded are three
// distinct states: an unreadable impact is never shown as "no impact".
function renderImpactPanel(impactRead) {
  if (!impactRead) {
    return `<section class="panel"><div class="panel-head"><h2>影响分析</h2></div><div class="empty">尚无待发布候选，暂无影响分析。</div></section>`;
  }
  if (readFailed(impactRead)) {
    const label =
      impactRead.state === "unauthorized"
        ? "401 未认证"
        : impactRead.state === "forbidden"
          ? "403 无权限"
          : impactRead.status
            ? `HTTP ${impactRead.status}`
            : "网络错误";
    return `<section class="panel"><div class="panel-head"><h2>影响分析</h2><span class="chip amber">读取失败</span></div><div class="panel-body"><div class="notice" data-role-gate="impact">${icon("alert", "sm")}<div>影响分析未读取成功（${escapeHtml(label)}），为避免误判不显示为“无影响”。<button class="btn sm" type="button" data-selected-reload>重新加载</button></div></div></div></section>`;
  }
  const impact = impactRead.data;
  if (!impact) {
    return `<section class="panel"><div class="panel-head"><h2>影响分析</h2></div><div class="empty">无待发布候选，暂无影响分析。</div></section>`;
  }
  const added = (impact.fields && impact.fields.added) || [];
  const removed = (impact.fields && impact.fields.removed) || [];
  const bindingsTotal = impact.bindings ? impact.bindings.total : 0;
  const consumers = impact.consumers ? impact.consumers.count : 0;
  return `
    <section class="panel">
      <div class="panel-head"><h2>影响分析</h2><span class="tiny">环境 <span class="mono">${escapeHtml(impact.environment || "prod")}</span></span></div>
      <div class="panel-body">
        <div class="kv">
          <div class="kv-row"><span>新增字段</span><strong class="mono">${added.length ? added.map((field) => escapeHtml(field)).join(", ") : "无"}</strong></div>
          <div class="kv-row"><span>移除字段</span><strong class="mono">${removed.length ? removed.map((field) => escapeHtml(field)).join(", ") : "无"}</strong></div>
          <div class="kv-row"><span>受影响绑定</span><strong>${bindingsTotal}</strong></div>
          <div class="kv-row"><span>受影响消费者</span><strong>${consumers}</strong></div>
        </div>
      </div>
    </section>
  `;
}

function renderReview(api) {
  const locked = Store.isReadOnly();
  const canReview = Store.canReview();
  const canPublish = Store.canPublish();
  const previous = previousSnapshot(api);
  const diffRows = buildVersionDiff(api);
  const changed = diffRows.filter((row) => row.changed).length;
  const review = api.review || {};
  const approvalsRead = review.approvalsRead || null;
  const approvalsFailed = readFailed(approvalsRead);
  const risk = riskOf(api);
  // R207-09: the approval statement comes from the SERVER's enforced policy
  // (role + distinct-approver count), not from a local High/other split. When
  // the server has not reported the policy, we say so instead of guessing.
  const settingsForPolicy = (() => {
    const resource = typeof Store.settingsResource === "function" ? Store.settingsResource("settings") : null;
    return resource && resource.state === "ok" ? resource.data || {} : null;
  })();
  const policySummary = (settingsForPolicy && settingsForPolicy.approvalPolicy) || null;
  const policyRules = (settingsForPolicy && settingsForPolicy.approvalPolicyRules) || null;
  const approvalText = (() => {
    if (!policySummary) return "审批要求以服务器返回的策略为准；当前未读取到策略明细。";
    if (!Array.isArray(policyRules)) return `服务器未返回策略规则明细（策略版本 ${policySummary.version ?? "未提供"}）。`;
    if (policyRules.length === 0) return "当前策略未定义任何审批规则；仅内建硬规则仍会阻止不安全发布。";
    const parts = policyRules.map((rule) => `${rule.requiredRole || "未指定角色"}×${rule.requiredCount ?? 0}`);
    return `发布需按当前策略满足：${parts.join("、")}（策略 hash ${String(policySummary.hash || "未提供").slice(0, 12)}…）。`;
  })();
  return `
    <div class="tab-content">
      ${renderLockBanner()}
      <div class="review-grid">
        <div class="stack">
          <section class="panel">
            <div class="panel-head"><h2>变更摘要</h2>${riskChip(risk)}
              <label class="tiny env-picker"><span>环境</span>
                <select id="environmentSelect" class="mono">
                  ${["dev", "test", "prod"]
                    .map((env) => `<option value="${env}"${Store.environment === env ? " selected" : ""}>${env}</option>`)
                    .join("")}
                </select>
              </label>
            </div>
            <div class="panel-body"><p class="muted">路由 <span class="mono">${escapeHtml(api.path)}</span> 使用 <span class="mono">${escapeHtml(api.operation)}</span>。当前有 ${(api.fields || []).length} 个回传字段、${(api.params || []).length} 个参数、${(api.fields || []).filter((field) => field.permission === "Denied").length} 个拒绝字段。${escapeHtml(approvalText)}</p></div>
          </section>
          <section class="panel">
            <div class="panel-head">
              <div class="head-left"><h2>版本差异</h2><span class="tiny">${diffBaseLabel(api, previous, changed)}</span></div>
              <button class="btn sm ${Store.diffOnlyChanged ? "primary" : ""}" id="toggleDiffOnlyBtn" type="button">${Store.diffOnlyChanged ? "查看全部" : `仅看变更 (${changed})`}</button>
            </div>
            <table class="table diff-table"><thead><tr><th>项目</th><th>上一版本</th><th>当前草稿</th></tr></thead><tbody>
              ${(() => {
                const visibleRows = Store.diffOnlyChanged ? diffRows.filter((row) => row.changed) : diffRows;
                return visibleRows.length
                  ? visibleRows.map((row) => `<tr class="${row.changed ? "changed" : ""}"><td>${row.label}</td><td>${escapeHtml(row.before)}</td><td>${escapeHtml(row.after)}</td></tr>`).join("")
                  : `<tr><td colspan="3" class="empty">当前草稿与基线版本无差异。</td></tr>`;
              })()}
            </tbody></table>
          </section>
          ${renderApprovalPolicy()}
          ${renderImpactPanel(review.impact)}
        </div>
        <div class="stack sticky">
          <section class="panel">
            <div class="panel-head"><h2>发布控制</h2>${statusChip(api.status)}</div>
            <div class="panel-body">
              <div class="kv">
                <div class="kv-row"><span>已审批</span>${approvalsFailed ? `<strong class="warn">读取失败</strong>` : `<strong class="${review.approved ? "check" : ""}">${review.approved ? "是" : "否"}</strong>`}</div>
                <div class="kv-row"><span>要求修改</span>${approvalsFailed ? `<strong class="warn">读取失败</strong>` : `<strong class="${review.changesRequested ? "warn" : ""}">${review.changesRequested ? "是" : "否"}</strong>`}</div>
                ${review.candidateState ? `<div class="kv-row"><span>候选状态</span><strong class="mono">${escapeHtml(review.candidateState)}</strong></div>` : ""}
                <div class="kv-row"><span>定时发布</span><strong>${review.scheduled ? "已安排" : "否"}</strong></div>
                <div class="kv-row"><span>版本</span><strong>v${escapeHtml(api.version)}</strong></div>
              </div>
            </div>
            <div class="panel-foot release-actions">
              ${canReview && !approvalsFailed ? `
                <div class="pair">
                  <button class="btn" id="approveBtn" type="button">${icon("check", "sm")}通过审批</button>
                  <button class="btn" id="requestChangesBtn" type="button">要求修改</button>
                </div>` : approvalsFailed ? `
                <div class="notice" data-role-gate="approvals">${icon("alert", "sm")}<div>审批记录未读取成功（${escapeHtml(approvalsRead.state === "unauthorized" ? "401 未认证" : approvalsRead.state === "forbidden" ? "403 无权限" : approvalsRead.status ? `HTTP ${approvalsRead.status}` : "网络错误")}），为避免误判已禁用审批操作。<button class="btn sm" type="button" data-selected-reload>重新加载</button></div></div>` : `<div class="tiny muted" data-role-gate="review">当前角色无审批权限（需要 reviewer / api-admin / platform-admin）。</div>`}
              ${canPublish ? `
                <button class="btn primary block" id="publishBtn" type="button" ${disabledAttr(locked)}>立即发布</button>
                <div class="pair">
                  <button class="btn" id="scheduleBtn" type="button" ${disabledAttr(locked)}>${icon("calendar", "sm")}定时发布</button>
                  <button class="btn danger" id="rollbackBtn" type="button" ${disabledAttr(locked)}>${icon("rotate", "sm")}回滚</button>
                </div>` : `<div class="tiny muted" data-role-gate="publish">当前角色无发布权限（需要 developer-owner / api-admin / platform-admin）。</div>`}
            </div>
          </section>
          ${Store.session.mode === "server"
            ? `<div class="notice info">${icon("shield", "sm")}<div>服务端审批记录已绑定候选内容哈希与审批人身份，禁止自审与过期哈希发布（ADR-0019）。</div></div>`
            : `<div class="notice">${icon("alert", "sm")}<div>本地模式下审批只是一个标记，未绑定内容哈希与审批人身份。服务端模式将改为审批记录（ADR-0019）。</div></div>`}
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
          <div class="panel-head">
            <div class="head-left"><h2>统一错误码</h2><span class="chip green">${icon("check", "sm")}已执行</span><span class="tiny">失败必须返回明确代码与 traceId</span></div>
            <input class="inline-search mono" id="errorCodeSearch" type="search" placeholder="筛选错误码或说明…" aria-label="筛选错误码" value="${escapeHtml(Store.govSearch)}" />
          </div>
          ${Store.govError ? unavailable : `<table class="table"><thead><tr><th>代码</th><th>何时</th></tr></thead><tbody id="errorCodeRows">
            ${renderErrorCodeRows()}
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

function boolChip(value) {
  return value
    ? `<span class="chip green">已启用</span>`
    : `<span class="chip gray">未启用</span>`;
}

/** A missing boolean is unknown, never false. */
function optionalBoolChip(value) {
  if (value === undefined || value === null) return '<span class="chip gray">未提供</span>';
  return boolChip(Boolean(value));
}

function optionalBoolText(value) {
  if (value === undefined || value === null) return "未提供";
  return value ? "是" : "否";
}

function missingValue(value) {
  if (value === undefined || value === null || value === "") return '<span class="muted">未提供</span>';
  return `<span class="mono">${escapeHtml(String(value))}</span>`;
}

function missingText(value) {
  if (value === undefined || value === null || value === "") return "未提供";
  return escapeHtml(String(value));
}

function numberOrMissing(value, unit = "") {
  if (value === undefined || value === null || value === "") return '<span class="muted">未提供</span>';
  const suffix = unit ? ` ${escapeHtml(unit)}` : "";
  return `${escapeHtml(String(value))}${suffix}`;
}

function storeTypeNote(storeType) {
  if (storeType === "postgres") return "PostgreSQL 正式存储（ADR-0026）";
  if (storeType === "sqlite") return "SQLite 嵌入式存储（ADR-0025，单实例，不支持集群协调）";
  if (storeType === "memory") return "内存存储：仅测试/临时实例使用，重启即丢失";
  return "服务器未提供可解释的存储类型说明";
}

/**
 * R207-09: the workbench shows the policy the SERVER enforces - version, hash,
 * source and the per-rule role/count - instead of inferring "no approval
 * needed" from a risk level.
 */
function renderEnforcedPolicy(settings) {
  const summary = settings.approvalPolicy || {};
  const rules = Array.isArray(settings.approvalPolicyRules) ? settings.approvalPolicyRules : [];
  const rows = rules
    .map(
      (rule) => `<tr>
        <td class="mono">${escapeHtml(rule.id)}</td>
        <td>${escapeHtml(rule.outcome || "-")}</td>
        <td class="mono">${escapeHtml(rule.requiredRole || "-")}</td>
        <td class="mono">${escapeHtml(String(rule.requiredCount ?? 0))}</td>
        <td class="mono">${escapeHtml(rule.appliesTo || "-")}</td>
      </tr>`
    )
    .join("");
  return `
    <section class="panel wide" data-panel="enforced-policy">
      <div class="panel-head"><div class="head-left"><h2>审批策略（服务器已执行）</h2><span class="chip green">已执行</span></div>
      <span class="tiny">版本 ${escapeHtml(String(summary.version ?? "未提供"))} · hash ${escapeHtml(String(summary.hash || "未提供").slice(0, 23))}… · 来源 ${escapeHtml(String(summary.source || "未提供"))}</span></div>
      <table class="table">
        <thead><tr><th>规则</th><th>结果</th><th>需要的角色</th><th>人数</th><th>适用规则</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5" class="empty">服务器未提供策略规则明细。</td></tr>`}</tbody>
      </table>
    </section>`;
}

/** R207-02: the static-token policy the server actually enforces. */
function renderServiceTokenPolicy(settings) {
  const policy = settings.serviceTokens;
  if (!policy) return "";
  const window =
    policy.personTokenDeadline === null
      ? policy.allowPersonTokens
        ? "迁移窗口开放中（未设定截止日期）"
        : "迁移窗口已关闭"
      : `迁移窗口截止 ${escapeHtml(String(policy.personTokenDeadline))}`;
  return `
    <section class="panel wide" data-panel="service-tokens">
      <div class="panel-head"><div class="head-left"><h2>静态 Token 策略</h2><span class="chip ${policy.allowPersonTokens ? "amber" : "green"}">${policy.allowPersonTokens ? "人员迁移窗口开放" : "仅服务账号"}</span></div>
      <span class="tiny">${window}</span></div>
      <table class="table"><tbody>
        <tr><td class="mono">人员 token 上限</td><td class="mono">${escapeHtml(String(policy.personMaxTtlDays))} 天</td></tr>
        <tr><td class="mono">服务账号 token 上限</td><td class="mono">${escapeHtml(String(policy.serviceMaxTtlDays))} 天</td></tr>
      </tbody></table>
    </section>`;
}

/** R207-17: confirm a CLI device-code login from the workbench. */
function renderDeviceConfirm() {
  const preset = Store.deviceCode || "";
  const status = Store.deviceStatus;
  return `
    <section class="panel wide" data-panel="device-confirm">
      <div class="panel-head"><div class="head-left"><h2>确认 CLI 登录</h2></div><span class="tiny">输入命令行显示的代码；确认后命令行才会拿到会话</span></div>
      <form id="deviceApproveForm" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;">
        <label class="field" style="flex:1;min-width:220px;"><span>设备代码</span>
          <input id="deviceUserCode" class="mono" value="${escapeHtml(preset)}" placeholder="XXXX-XXXX" required style="width:100%;height:38px;padding:0 12px;border:1px solid var(--border);border-radius:var(--radius);" />
        </label>
        <button class="btn primary" type="submit" style="height:38px;">确认登录</button>
      </form>
      ${
        status
          ? `<div class="notice ${status.ok ? "" : ""}" style="margin-top:10px;">${icon(status.ok ? "check" : "alert", "sm")}<div>${escapeHtml(status.message)}</div></div>`
          : ""
      }
    </section>`;
}

/**
 * Render a section that could not be loaded. A failed read is never shown as
 * an empty table: the operator sees the real status and a retry action.
 */
function settingsStatePanel(resource, retryKeys = []) {
  const state = resource ? resource.state : "error";
  const status = resource ? resource.status : 0;
  const retryAttr = ` data-settings-retry-keys="${escapeHtml(retryKeys.join(","))}"`;
  const label =
    state === "unauthorized"
      ? "401 未认证：Author Token 无效或已失效"
      : state === "forbidden"
        ? "403 无权限：当前账号不能读取该区段"
        : `加载失败${status ? ` (HTTP ${status})` : "：网络错误"}`;
  const detail =
    state === "unauthorized"
      ? "请重新登录后再试。"
      : state === "forbidden"
        ? "该区段需要更高角色（platform-admin / api-admin）。"
        : status
          ? `服务器返回 HTTP ${status}，界面不使用空结果冒充实数据。`
          : "无法连接服务器，界面不使用空结果冒充实数据。";
  return `
    <section class="panel wide" data-settings-state="${escapeHtml(state)}">
      <div class="panel-head"><div class="head-left">${icon("alert", "sm")}<h2>${escapeHtml(label)}</h2></div></div>
      <div class="panel-body">
        <p class="muted">${escapeHtml(detail)}</p>
        <div class="row" style="gap:8px;">
          <button class="btn" type="button" data-settings-retry${retryAttr}>重新加载</button>
          ${state === "unauthorized" ? `<button class="btn danger" type="button" data-settings-relogin>重新登录</button>` : ""}
        </div>
      </div>
    </section>
  `;
}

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

  if (Store.settingsLoading || !Store.settingsData) {
    return `
      <div class="page"><div class="page-inner">
        <div class="page-head">
          <div>
            <h1>系统设置与运维</h1>
            <p>正在从服务器读取真实生效配置与平台数据…</p>
          </div>
        </div>
        <div class="panel" data-settings-state="loading" style="padding:40px;text-align:center;">
          <div class="muted">正在加载平台设置…</div>
        </div>
      </div></div>
    `;
  }

  const token = Store.authToken || "";
  let tab = Store.settingsTab || "status";

  const allSubTabs = [
    ["status", "系统状态与限制", "info"],
    ["accounts", "账号与权限", "shield"],
    ["tokens", "Token 凭据", "lock"],
    ["datasources", "数据源管理", "rotate"],
    ["consumers", "消费端与授权", "review"],
    ["invocations", "调用记录", "list"],
    ["audit", "管理审计日志", "calendar"]
  ];
  // The read-only auditor sees only the compliance surface: no management tab
  // is offered, so the interface never implies a capability the server refuses.
  const auditorTabs = new Set(["status", "invocations", "audit"]);
  const subTabs = Store.isAuditorOnly() ? allSubTabs.filter(([key]) => auditorTabs.has(key)) : allSubTabs;
  // A tab that this role may not see is never rendered from stale state.
  if (!subTabs.some(([key]) => key === tab)) {
    Store.settingsTab = "status";
    tab = "status";
  }

  let tabContent = "";
  if (tab === "status") {
    const resource = Store.settingsResource("settings");
    if (!resource || resource.state !== "ok") {
      tabContent = settingsStatePanel(resource);
    } else {
      const s = resource.data || {};
      const limits = s.limits || {};
      const retention = s.retention || {};
      const listen = s.listen || {};
      const secrets = s.secrets || {};
      const cors = s.cors || {};
      const storeType = s.storeType ?? null;
      const ttlDays = s.tokenTtlDays ?? limits.tokenTtlDays;
      const secretConfigured = secrets.secretKeyConfigured ?? (secrets.configured && secrets.configured.secretKey);
      const paramConfigured = secrets.paramHashKeyConfigured ?? (secrets.configured && secrets.configured.paramHashKey);
      const daysCell = (value) =>
        value === undefined || value === null
          ? '<span class="muted">未提供</span>'
          : `${escapeHtml(String(value))} 天${Number(value) === 0 ? "（不自动清理）" : ""}`;
      tabContent = `
        <section class="panel wide">
          <div class="panel-head"><div class="head-left"><h2>系统运行状态与生效限制</h2><span class="chip green">服务器实测值</span></div><span class="tiny">只展示服务器返回的生效值；未提供的配置显示“未提供”，不显示推测默认值</span></div>
          <table class="table">
            <thead><tr><th>配置项</th><th>生效值</th><th>说明</th></tr></thead>
            <tbody>
              <tr data-setting="environment"><td class="mono">运行环境</td><td>${missingValue(s.environment)}</td><td class="muted">服务器配置的部署环境名</td></tr>
              <tr data-setting="role"><td class="mono">服务角色 (role)</td><td class="mono">${missingValue(s.role)}</td><td class="muted">all / control（控制面）/ data（数据面）</td></tr>
              <tr data-setting="storeType"><td class="mono">持久化存储</td><td><span class="chip blue">${missingValue(storeType)}</span></td><td class="muted">${escapeHtml(storeTypeNote(storeType))}</td></tr>
              <tr data-setting="configSource"><td class="mono">配置来源</td><td class="mono">${missingValue(s.configSource)}</td><td class="muted">生效配置来源</td></tr>
              <tr data-setting="listen"><td class="mono">监听地址</td><td class="mono">${missingText(listen.host)}:${missingText(listen.port)}</td><td class="muted">allowInsecureHttp：${optionalBoolText(listen.allowInsecureHttp)}</td></tr>
              <tr data-setting="tls"><td class="mono">TLS 监听</td><td class="setting-value">${optionalBoolChip(listen.tls)}</td><td class="muted">直接 HTTPS 监听；未启用时需由可信代理终止 TLS</td></tr>
              <tr data-setting="behindTls"><td class="mono">反向代理 TLS (behindTls)</td><td class="setting-value">${optionalBoolChip(s.behindTls)}</td><td class="muted">由前置代理终止 TLS</td></tr>
              <tr data-setting="trustProxy"><td class="mono">信任代理 (trustProxy)</td><td class="setting-value">${optionalBoolChip(s.trustProxy)}</td><td class="muted">是否信任来自回环代理的 X-Forwarded-* 头</td></tr>
              <tr data-setting="trustedProxies"><td class="mono">可信代理地址 (trustedProxies)</td><td class="mono">${s.trustedProxies === undefined ? '<span class="muted">未提供</span>' : escapeHtml((s.trustedProxies || []).join(", ") || "未配置")}</td><td class="muted">仅这些 IP/CIDR 可断言 X-Forwarded-Proto=https 或 X-Forwarded-For</td></tr>
              <tr data-setting="secrets"><td class="mono">密钥环境变量</td><td class="mono">${missingText(secrets.secretKeyEnv)} / ${missingText(secrets.paramHashKeyEnv)}</td><td class="muted">${secretConfigured === undefined && paramConfigured === undefined
                ? "服务器未提供“是否已配置”字段，工作台不读取密钥内容"
                : `secretKey：${optionalBoolText(secretConfigured)}；paramHashKey：${optionalBoolText(paramConfigured)}`}</td></tr>
              <tr data-setting="limits"><td class="mono">默认最大行数 (maxRows)</td><td class="mono">${numberOrMissing(limits.defaultMaxRows)}</td><td class="muted">服务端单次查询默认上限</td></tr>
              <tr data-setting="limits"><td class="mono">最大行数上限 (maxMaxRows)</td><td class="mono">${numberOrMissing(limits.maxMaxRows)}</td><td class="muted">服务端硬上限</td></tr>
              <tr data-setting="limits"><td class="mono">默认超时时间 (timeoutMs)</td><td class="mono">${numberOrMissing(limits.defaultTimeoutMs, "ms")}</td><td class="muted">语句执行超时限制</td></tr>
              <tr data-setting="limits"><td class="mono">最大超时上限 (maxTimeoutMs)</td><td class="mono">${numberOrMissing(limits.maxTimeoutMs, "ms")}</td><td class="muted">服务端硬上限</td></tr>
              <tr data-setting="limits"><td class="mono">默认限流 (rateLimitPerMin)</td><td class="mono">${numberOrMissing(limits.defaultRateLimitPerMin, "req/min")}</td><td class="muted">每个 Binding 默认配额</td></tr>
              <tr data-setting="retention"><td class="mono">数据保留</td><td class="mono">调用记录 ${daysCell(retention.invocationsDays)} / 审计 ${daysCell(retention.auditEventsDays)}</td><td class="muted">0 天表示不自动清理${retention.status ? `；清理任务状态：${escapeHtml(String(retention.status))}` : "；服务器未提供清理任务状态"}</td></tr>
              <tr data-setting="tokenTtl"><td class="mono">Token 默认有效期</td><td class="mono">${ttlDays === undefined || ttlDays === null ? "未配置" : `${escapeHtml(String(ttlDays))} 天`}</td><td class="muted">${ttlDays === undefined || ttlDays === null ? "当前服务端未提供 Token TTL 字段，工作台不显示推测值" : "服务器返回的签发默认窗口"}</td></tr>
              <tr data-setting="cors"><td class="mono">CORS</td><td class="setting-value">${optionalBoolChip(cors.enabled)}</td><td class="muted">允许来源：${escapeHtml((cors.allowedOrigins || []).join(", ") || "未提供")}</td></tr>
              <tr data-setting="allowedHosts"><td class="mono">允许主机</td><td class="mono">${escapeHtml((s.allowedHosts || []).join(", ") || "未提供")}</td><td class="muted">Host 头校验范围</td></tr>
            </tbody>
          </table>
        </section>
        ${renderEnforcedPolicy(s)}
        <section class="panel wide" data-settings-panel="agentic">
          <div class="panel-head"><div class="head-left"><h2>Agentic 平台端点与运行护栏</h2><span class="chip blue">MCP + Guardrails</span></div><span class="tiny">只展示服务器返回的能力开关状态</span></div>
          <table class="table">
            <thead><tr><th>能力模块</th><th>状态 / 端点</th><th>说明</th></tr></thead>
            <tbody>
              <tr><td class="mono">消费侧 MCP (/mcp)</td><td>${s.agentic ? `${optionalBoolChip(s.agentic.consumerMcpEnabled)} <span class="mono tiny">${escapeHtml(s.agentic.consumerMcpPath || "/mcp")}</span>` : '<span class="muted">未提供</span>'}</td><td class="muted">Progressive Discovery、Resources 与结构化自愈错误</td></tr>
              <tr><td class="mono">研发侧 MCP (/mcp-author)</td><td>${s.agentic ? `${optionalBoolChip(s.agentic.authoringMcpEnabled)} <span class="mono tiny">${escapeHtml(s.agentic.authoringMcpPath || "/mcp-author")}</span>` : '<span class="muted">未提供</span>'}</td><td class="muted">仅限研发/管理员凭据；禁止 AI 直接审批、激活或回滚</td></tr>
              <tr><td class="mono">运行护栏 (Guardrails)</td><td>${s.agentic?.guardrails ? `LoopBreaker: ${optionalBoolText(s.agentic.guardrails.loopBreaker)} · 字节预算: ${optionalBoolText(s.agentic.guardrails.payloadBudget)} · OBO: ${optionalBoolText(s.agentic.guardrails.oboDelegation)}` : '<span class="muted">未提供</span>'}</td><td class="muted">防死循环熔断、响应体积封顶与代表用户字段交集</td></tr>
              <tr><td class="mono">支持的能力类型</td><td class="mono">${s.agentic?.supportedKinds ? escapeHtml(s.agentic.supportedKinds.join(", ")) : '<span class="muted">未提供</span>'}</td><td class="muted">由 CapabilityExecutor SPI 闭环派发</td></tr>
            </tbody>
          </table>
        </section>
        ${renderServiceTokenPolicy(s)}
        ${renderDeviceConfirm()}
      `;
    }
  } else if (tab === "accounts") {
    const resource = Store.settingsResource("accounts");
    if (!resource || resource.state !== "ok") {
      tabContent = settingsStatePanel(resource);
    } else {
      const accounts = Array.isArray(resource.data) ? resource.data : [];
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
                  <td><span class="chip gray">${escapeHtml(a.team || "未提供")}</span></td>
                  <td><span class="chip ${a.status === "disabled" ? "red" : "green"}">${escapeHtml(a.status || "active")}</span></td>
                </tr>
              `).join("") : `<tr><td colspan="5" class="empty">暂无账号或未通过 platform-admin 凭据查询。</td></tr>`}
            </tbody>
          </table>
        </section>
      `;
    }
  } else if (tab === "tokens") {
    const resource = Store.settingsResource("tokens");
    if (!resource || resource.state !== "ok") {
      tabContent = settingsStatePanel(resource);
    } else {
      const tokens = Array.isArray(resource.data) ? resource.data : [];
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
                  <td class="mono">${t.tokenPrefix ? `${escapeHtml(t.tokenPrefix)}...` : '<span class="muted">未提供</span>'}</td>
                  <td>${(t.roles || []).map((r) => `<span class="chip blue">${escapeHtml(r)}</span>`).join(" ")}</td>
                  <td class="muted">${escapeHtml(t.lastUsedAt ? fmtAt(t.lastUsedAt) : "未使用")}</td>
                  <td class="muted">${t.expiresAt ? escapeHtml(fmtAt(t.expiresAt)) : '<span class="muted">未提供</span>'}</td>
                  <td><span class="chip ${t.revokedAt ? "red" : "green"}">${t.revokedAt ? "已吊销" : "有效"}</span></td>
                </tr>
              `).join("") : `<tr><td colspan="7" class="empty">暂无 Token 凭据记录。</td></tr>`}
            </tbody>
          </table>
        </section>
      `;
    }
  } else if (tab === "datasources") {
    const resource = Store.settingsResource("datasources");
    if (!resource || resource.state !== "ok") {
      tabContent = settingsStatePanel(resource);
    } else {
      const dss = Array.isArray(resource.data) ? resource.data : [];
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
    const consumerResource = Store.settingsResource("consumers");
    const bindingResource = Store.settingsResource("bindings");
    if (!consumerResource || consumerResource.state !== "ok") {
      tabContent = settingsStatePanel(consumerResource, ["consumers"]);
    } else if (!bindingResource || bindingResource.state !== "ok") {
      tabContent = settingsStatePanel(bindingResource, ["bindings"]);
    } else {
    const consumers = Array.isArray(consumerResource.data) ? consumerResource.data : [];
    const bindings = Array.isArray(bindingResource.data) ? bindingResource.data : [];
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
                  <td class="mono">${numberOrMissing(b.rateLimitPerMin, "req/min")}</td>
                  <td><span class="chip ${b.revokedAt ? "red" : "green"}">${b.revokedAt ? "已撤销" : "有效"}</span></td>
                </tr>
              `;
            }).join("") : `<tr><td colspan="6" class="empty">暂无 Access Binding 授权记录。</td></tr>`}
          </tbody>
        </table>
      </section>
    `;
    }
  } else if (tab === "invocations") {
    const resource = Store.settingsResource("invocations");
    // The aggregate and the record list are separate reads with separate
    // failures: one failing must not hide the other, and each carries its own
    // retry so a retry asks again for exactly what was missing.
    const summaryPanel = renderInvocationSummary(Store.settingsResource("invocationsSummary"));
    if (!resource || resource.state !== "ok") {
      tabContent = `${summaryPanel}${settingsStatePanel(resource, ["invocations"])}`;
    } else {
    const invs = Array.isArray(resource.data) ? resource.data : [];
    tabContent = `
      ${renderInvocationSummary(Store.settingsResource("invocationsSummary"))}
      <section class="panel wide">
        <div class="panel-head"><div class="head-left"><h2>消费调用审计记录</h2><span class="chip gray">${invs.length} 条</span></div><span class="tiny">参数 HMAC 脱敏 (ADR-0023) 与结果审计</span></div>
        <table class="table">
          <thead><tr><th>时间</th><th>API</th><th>渠道</th><th>参数 Hash (HMAC)</th><th>回传字段</th><th>行数</th><th>耗时</th><th>结果</th></tr></thead>
          <tbody>
            ${invs.length ? invs.slice(0, 50).map((i) => `
              <tr>
                <td class="muted">${escapeHtml(fmtAt(i.at))}</td>
                <td class="mono"><strong>${escapeHtml(i.apiId || "—")}</strong></td>
                <td><span class="chip blue">${escapeHtml(i.channel || "未提供")}</span></td>
                <td class="mono text-xs" title="${escapeHtml(i.paramHash || "")}">${i.paramHash ? `${escapeHtml(String(i.paramHash).slice(0, 20))}...` : '<span class="muted">未提供</span>'}</td>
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
    }
  } else if (tab === "audit") {
    const resource = Store.settingsResource("audit");
    if (!resource || resource.state !== "ok") {
      tabContent = settingsStatePanel(resource);
    } else {
    const auditEvents = Array.isArray(resource.data) ? resource.data : [];
    tabContent = `
      <section class="panel wide">
        <div class="panel-head"><div class="head-left"><h2>管理操作审计流水 (Audit Events)</h2><span class="chip gray">${auditEvents.length} 条</span></div><span class="tiny">S8：凭据签发、数据源变更、审批与发布记录</span></div>
        <table class="table">
          <thead><tr><th>时间</th><th>操作者 (Actor)</th><th>角色 / 团队</th><th>动作</th><th>目标</th><th>摘要</th></tr></thead>
          <tbody>
            ${auditEvents.length ? [...auditEvents].reverse().slice(0, 50).map((aud) => `
              <tr>
                <td class="muted">${escapeHtml(fmtAt(aud.at))}</td>
                <td data-audit-actor><strong>${escapeHtml(aud.actorId || "unknown")}</strong></td>
                <td>${(aud.actorRoles || []).map((role) => `<span class="chip blue">${escapeHtml(role)}</span>`).join(" ") || '<span class="muted">无角色记录</span>'}
                  <div class="tiny muted">团队 ${escapeHtml(aud.actorTeam || "未记录")}</div></td>
                <td><span class="chip blue">${escapeHtml(aud.action)}</span></td>
                <td class="mono">${escapeHtml(aud.targetType || "—")}:${escapeHtml(aud.targetId || "—")}</td>
                <td data-audit-summary>${escapeHtml(aud.summary || "—")}</td>
              </tr>
            `).join("") : `<tr><td colspan="6" class="empty">暂无管理操作审计流水。</td></tr>`}
          </tbody>
        </table>
      </section>
    `;
    }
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
  const providers = Array.isArray(Store.loginProviders) ? Store.loginProviders : [];
  const passwordProviders = providers.filter((p) => p.flow === "password");
  const redirectProviders = providers.filter((p) => p.flow !== "password");
  const providerForm = passwordProviders.length
    ? `
        <div class="login-divider">或通过企业目录登录</div>
        <div class="stack" style="gap:10px;">
          <h3 style="margin:0;font-size:14px;">企业身份登录</h3>
          <p class="muted tiny">使用企业目录账号登录，会话由服务器签发。</p>
          <form id="providerLoginForm" style="display:flex;flex-direction:column;gap:10px;">
            ${
              passwordProviders.length > 1
                ? `<label class="field"><span>身份提供方</span><select id="providerSelect">${passwordProviders
                    .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)}</option>`)
                    .join("")}</select></label>`
                : `<input type="hidden" id="providerSelect" value="${escapeHtml(passwordProviders[0].id)}" />`
            }
            <label class="field"><span>用户名</span><input id="providerUsername" autocomplete="username" required style="height:36px;" /></label>
            <label class="field"><span>密码</span><input type="password" id="providerPassword" autocomplete="current-password" required style="height:36px;" /></label>
            <button class="btn primary" type="submit" style="width:100%;height:38px;">企业账号登录</button>
          </form>
        </div>`
    : redirectProviders.length
      ? `
        <div class="login-divider">或通过企业 SSO 登录</div>
        <div class="stack" style="gap:8px;">
          <h3 style="margin:0;font-size:14px;">企业身份登录</h3>
          ${redirectProviders
            .map((p) => `<button class="btn" type="button" data-provider-start="${escapeHtml(p.id)}" style="width:100%;height:38px;">使用 ${escapeHtml(p.id)} 登录</button>`)
            .join("")}
        </div>`
      : "";
  return `
    <div class="login-page">
      <div class="login-card">
        <div style="text-align:center;margin-bottom:22px;">
          <div class="login-mark">
            ${icon("lock")}
          </div>
          <h2>DataAPI Studio Server 登录</h2>
          <p class="muted" style="margin-top:6px;">请输入 Author Token (以 dpat_ 开头) 访问平台服务</p>
        </div>
        <form id="loginForm" style="display:flex;flex-direction:column;gap:14px;">
          <label class="field">
            <span>Author Token</span>
            <div class="row" style="gap:6px;">
              <input type="password" id="loginTokenInput" placeholder="dpat_..." class="mono" required autofocus style="height:36px;" />
              <button class="btn sm" id="toggleLoginTokenBtn" type="button" aria-label="切换 Token 显示" style="height:36px;">显示</button>
            </div>
          </label>
          <button class="btn primary" type="submit" style="width:100%;height:38px;">登录工作台</button>
        </form>
        ${providerForm}
        ${Store.loginError ? `<div class="notice" style="margin-top:14px;">${icon("alert", "sm")}<div>${escapeHtml(Store.loginError)}</div></div>` : ""}
        <div class="tiny muted" style="margin-top:18px;padding-top:14px;border-top:1px solid var(--border);text-align:center;">
          CLI 设备码登录：<span class="mono">dataapi login --server &lt;url&gt;</span>
        </div>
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
    if (cmdInput) {
      cmdInput.focus();
      cmdInput.setSelectionRange(cmdInput.value.length, cmdInput.value.length);
    }
  }
}

function autosizeSql() {
  const editor = $("#sqlEditor");
  if (!editor) return;
  editor.style.height = "auto";
  editor.style.height = `${Math.max(200, editor.scrollHeight)}px`;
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
  bindCommandPalette();
  bindApiActions();
  bindEditableFields();
  bindSettingsActions();
}

function bindLoginActions() {
  $("#toggleLoginTokenBtn")?.addEventListener("click", () => {
    const input = $("#loginTokenInput");
    const btn = $("#toggleLoginTokenBtn");
    if (!input || !btn) return;
    const isPassword = input.type === "password";
    input.type = isPassword ? "text" : "password";
    btn.textContent = isPassword ? "隐藏" : "显示";
    input.focus();
  });
  $("#loginForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    run(async () => {
      const val = ($("#loginTokenInput")?.value || "").trim();
      if (!val) return;
      Store.authToken = val;
      Store.newSession();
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
    // Revoke the server-side session first when the credential was a cookie
    // session; a token session has no cookie to revoke.
    if (!Store.authToken) await Store.sessionLogout();
    Store.authToken = "";
    Store.newSession();
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("dataapi_author_token");
    }
    Store.needsLogin = true;
    Store.session = { actor: "", roles: [], team: "", mode: "server", verified: false };
    return "已退出登录";
  }));

  $("#providerLoginForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    run(async () => {
      const providerId = ($("#providerSelect")?.value || "").trim();
      const username = ($("#providerUsername")?.value || "").trim();
      const password = $("#providerPassword")?.value || "";
      Store.loginError = null;
      try {
        await Store.sessionLogin(providerId, { username, password });
      } catch (error) {
        Store.loginError = error.message;
        throw error;
      }
      Store.authToken = "";
      if (typeof localStorage !== "undefined") localStorage.removeItem("dataapi_author_token");
      Store.newSession();
      if (Store.needsLogin && !(await Store.tryCookieSession(() => true))) {
        Store.loginError = "登录未建立会话，请重试";
        throw new Error("登录未建立会话，请重试");
      }
      await Store.refresh();
      return "登录成功";
    });
  });

  $$("[data-provider-start]").forEach((button) => button.addEventListener("click", () => {
    run(async () => {
      const url = await Store.authorizationStart(button.dataset.providerStart);
      if (typeof window !== "undefined") window.location.href = url;
      return "正在跳转到企业授权页";
    });
  }));
}

function bindSettingsActions() {
  $$("[data-settings-tab]").forEach((button) => button.addEventListener("click", () => {
    Store.settingsTab = button.dataset.settingsTab;
    run(async () => {
      await Store.reloadSettingsResource(button.dataset.settingsTab);
      return "";
    });
  }));
  $$("[data-settings-retry]").forEach((button) => button.addEventListener("click", () => run(async () => {
    const keys = (button.dataset.settingsRetryKeys || "").split(",").filter(Boolean);
    await Store.reloadSettingsResources(keys.length ? keys : [Store.settingsTab || "status"]);
    return "已重新加载设置";
  })));
  $$("[data-settings-relogin]").forEach((button) => button.addEventListener("click", () => {
    Store.authToken = "";
    Store.newSession();
    if (typeof localStorage !== "undefined") localStorage.removeItem("dataapi_author_token");
    Store.needsLogin = true;
    render();
  }));
  // CLI device-code confirmation (R207-17). A failure is shown verbatim; a
  // wrong/expired/consumed code is reported instead of being treated as success.
  $("#deviceApproveForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    run(async () => {
      const code = ($("#deviceUserCode")?.value || "").trim();
      if (!code) return "请输入设备代码";
      Store.deviceCode = code;
      try {
        const result = await Store.deviceApprove(code);
        Store.deviceStatus = { ok: true, message: `已确认账号 ${result.accountId} 的 CLI 登录` };
        return "已确认 CLI 登录";
      } catch (error) {
        Store.deviceStatus = { ok: false, message: `${error.message}` };
        throw error;
      }
    });
  });
  $("#saveTokenBtn")?.addEventListener("click", () => run(async () => {
    const input = $("#authTokenInput");
    const token = (input ? input.value : "").trim();
    Store.authToken = token;
    Store.newSession();
    if (typeof localStorage !== "undefined") {
      if (token) localStorage.setItem("dataapi_author_token", token);
      else localStorage.removeItem("dataapi_author_token");
    }
    await Store.detectMode();
    if (!Store.needsLogin) await Store.loadSettingsData();
    return "Author Token 已保存并重新加载设置";
  }));
  $("#clearTokenBtn")?.addEventListener("click", () => run(async () => {
    Store.authToken = "";
    Store.newSession();
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("dataapi_author_token");
    }
    const input = $("#authTokenInput");
    if (input) input.value = "";
    Store.needsLogin = true;
    Store.session = { actor: "", roles: [], team: "", mode: Store.session.mode, verified: false };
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
  $$("[data-workbench-retry]").forEach((button) => button.addEventListener("click", () => run(async () => {
    await Store.refresh();
    return "已重新加载";
  })));
  $$("[data-selected-reload]").forEach((button) => button.addEventListener("click", () => run(async () => {
    await Store.loadSelected();
    return "已重新加载审批记录";
  })));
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
  $("#workbenchNewApiBtn")?.addEventListener("click", () => run(async () => {
    await Store.createApi();
    return "新建 SQL API 已创建";
  }));
  $("#newApiBtn")?.addEventListener("click", () => run(async () => {
    await Store.createApi();
    return "新建 SQL API 已创建";
  }));
  $$("[data-kpi-filter]").forEach((button) => button.addEventListener("click", () => run(async () => {
    await Store.flushIfDirty();
    const target = button.dataset.kpiFilter;
    Store.filter = ["all", "draft", "review", "published"].includes(target) ? target : "all";
    Store.goSection("apis");
  })));
  $$("[data-copy-text]").forEach((button) => button.addEventListener("click", () => {
    const label = button.dataset.copyLabel || "内容";
    copyText(button.dataset.copyText || "", `${label}已复制`).then((msg) => showToast(msg));
  }));
  $("#errorCodeSearch")?.addEventListener("input", (event) => {
    Store.govSearch = event.target.value;
    const tbody = $("#errorCodeRows");
    if (tbody) tbody.innerHTML = renderErrorCodeRows(Store.govSearch);
  });
}

function executeCommandItem(item) {
  if (!item) return;
  Store.cmdOpen = false;
  Store.cmdQuery = "";
  Store.cmdIndex = 0;
  if (item.kind === "page") {
    run(async () => {
      await Store.flushIfDirty();
      Store.goSection(item.section);
    });
  } else if (item.kind === "new-api") {
    run(async () => {
      await Store.createApi();
      return "新建 SQL API 已创建";
    });
  } else if (item.kind === "api") {
    run(() => Store.openApi(item.apiId, "overview"));
  }
}

function bindCommandPalette() {
  $("#openCmdBtn")?.addEventListener("click", () => {
    Store.cmdOpen = true;
    Store.cmdQuery = "";
    Store.cmdIndex = 0;
    render();
  });
  $("#cmdBackdrop")?.addEventListener("click", (event) => {
    if (event.target.id === "cmdBackdrop") {
      Store.cmdOpen = false;
      render();
    }
  });
  const bindResultClicks = () => {
    $$("[data-cmd-index]").forEach((button) => button.addEventListener("click", () => {
      const items = buildCommandItems(Store.cmdQuery);
      executeCommandItem(items[Number(button.dataset.cmdIndex)]);
    }));
  };
  bindResultClicks();
  $("#cmdInput")?.addEventListener("input", (event) => {
    Store.cmdQuery = event.target.value;
    Store.cmdIndex = 0;
    const list = $("#cmdResults");
    if (list) {
      list.innerHTML = renderCommandResults(buildCommandItems(Store.cmdQuery));
      bindResultClicks();
    }
  });
  $("#cmdInput")?.addEventListener("keydown", (event) => {
    const items = buildCommandItems(Store.cmdQuery);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!items.length) return;
      Store.cmdIndex = (Store.cmdIndex + 1) % items.length;
      const list = $("#cmdResults");
      if (list) { list.innerHTML = renderCommandResults(items); bindResultClicks(); }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!items.length) return;
      Store.cmdIndex = (Store.cmdIndex - 1 + items.length) % items.length;
      const list = $("#cmdResults");
      if (list) { list.innerHTML = renderCommandResults(items); bindResultClicks(); }
    } else if (event.key === "Enter") {
      event.preventDefault();
      executeCommandItem(items[Math.min(Math.max(0, Store.cmdIndex), Math.max(0, items.length - 1))]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      Store.cmdOpen = false;
      render();
    }
  });
}

function bindApiActions() {
  $$("[data-action]").forEach((button) => button.addEventListener("click", () => run(() => ActionRegistry.messageFor(button.dataset.action))));
  // Environment selection (R207-09): the choice is session state, is cleared on
  // login/logout with the rest of the view, and is sent explicitly on
  // activate/rollback where the server validates it.
  $("#environmentSelect")?.addEventListener("change", (event) => {
    Store.environment = event.target.value || "prod";
    render();
  });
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
  $("#toggleDiffOnlyBtn")?.addEventListener("click", () => {
    Store.diffOnlyChanged = !Store.diffOnlyChanged;
    render();
  });
  $$("[data-debug-view]").forEach((button) => button.addEventListener("click", () => {
    Store.debugView = button.dataset.debugView;
    render();
  }));
  $$("[data-snippet-tab]").forEach((button) => button.addEventListener("click", () => {
    Store.debugSnippetTab = button.dataset.snippetTab;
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
  $("#capabilityKindSelect")?.addEventListener("change", (event) => {
    Store.updateApi({ kind: event.target.value });
    render();
  });
  $("#toolsetInput")?.addEventListener("input", (event) => {
    Store.updateApi({ toolset: event.target.value.trim() });
  });
  $("#maxResponseBytesInput")?.addEventListener("input", (event) => {
    const raw = event.target.value.trim();
    const nextLimits = { ...(Store.selectedApi.limits || {}) };
    if (raw === "") delete nextLimits.maxResponseBytes;
    else {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) nextLimits.maxResponseBytes = Math.floor(n);
    }
    Store.updateApi({ limits: nextLimits });
  });
  $("#batchThresholdInput")?.addEventListener("input", (event) => {
    const raw = event.target.value.trim();
    const nextLimits = { ...(Store.selectedApi.limits || {}) };
    if (raw === "") delete nextLimits.batchThreshold;
    else {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 1) nextLimits.batchThreshold = Math.floor(n);
    }
    Store.updateApi({ limits: nextLimits });
  });
  $("#oboEnabledCheckbox")?.addEventListener("change", (event) => {
    Store.updateApi({
      agentic: { ...(Store.selectedApi.agentic || {}), oboEnabled: Boolean(event.target.checked) }
    });
  });
  $("#upstreamMethodSelect")?.addEventListener("change", (event) => {
    Store.updateApi({
      upstream: { ...(Store.selectedApi.upstream || {}), method: event.target.value }
    });
  });
  $("#upstreamUrlInput")?.addEventListener("input", (event) => {
    Store.updateApi({
      upstream: { ...(Store.selectedApi.upstream || {}), url: event.target.value.trim() }
    });
  });
  $("#pythonScriptEditor")?.addEventListener("input", (event) => {
    Store.updateApi({ python: event.target.value });
  });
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
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !Store.needsLogin) {
      event.preventDefault();
      Store.cmdOpen = !Store.cmdOpen;
      Store.cmdQuery = "";
      Store.cmdIndex = 0;
      render();
      return;
    }
    if (event.key === "Escape" && Store.cmdOpen) {
      event.preventDefault();
      Store.cmdOpen = false;
      render();
      return;
    }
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
  // Deep link from the CLI: /?device=CODE pre-fills the confirmation panel so
  // the operator only has to sign in and confirm (R207-17).
  try {
    const params = new URLSearchParams(window.location.search || "");
    const deviceCode = params.get("device");
    if (deviceCode) {
      Store.deviceCode = deviceCode.trim().toUpperCase();
      Store.settingsTab = "status";
      Store.section = "settings";
    }
  } catch {
    /* a malformed query string must not block startup */
  }
  try {
    await Store.detectMode();
    if (!Store.needsLogin) {
      await Store.refresh();
    } else {
      // The login card lists only the providers the server actually has
      // configured; an unconfigured provider never renders a button.
      await Store.loadProviders();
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
