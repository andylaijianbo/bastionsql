import i18n from "i18next";
import { initReactI18next } from "react-i18next";

export type SupportedLocale = "en" | "zh";

const STORAGE_KEY = "bastion_locale";

export function detectInitialLocale(): SupportedLocale {
  try {
    const params = new URLSearchParams(window.location.search);
    const q = params.get("lang");
    if (q === "en" || q === "zh") {
      return q;
    }
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "zh") {
      return saved;
    }
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  return "en";
}

export function persistLocale(locale: SupportedLocale): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Ignore storage write errors.
  }
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
}

const resources = {
  en: {
    translation: {
      brandTagline: "Governed SQL-to-API & Dual-Plane MCP Gateway",
      langToggleLabel: "ZH",
      nav: {
        overview: "Overview",
        studio: "API Studio",
        governance: "Governance",
        datasources: "Datasources",
        consumers: "Consumers & Sandbox",
        observability: "Observability & Audit",
      },
      common: {
        ready: "System Ready",
        loading: "Loading...",
        refresh: "Refresh",
        signOut: "Sign out",
        save: "Save",
        cancel: "Cancel",
        environment: "Environment",
        status: "Status",
        actions: "Actions",
        copy: "Copy",
        copied: "Copied",
        noData: "No records found",
      },
      login: {
        title: "Sign in to BastionSQL Control Plane",
        subtitle: "Dual-plane isolation separates human governance from agent execution.",
        username: "Username or Account ID",
        password: "Password",
        submit: "Sign in",
        signingIn: "Signing in...",
        quickDemo: "Quick Demo Accounts (password: demo)",
      },
      overview: {
        title: "Cluster Runtime & Security Posture",
        subtitle: "Zero-CGO single binary embedding control plane, WASM SQL AST firewall, and dual MCP surfaces.",
        policyCard: "ADR-0031 Approval Policy",
        storeCard: "Metadata Store",
        wasmCard: "WASM Parser Warmup",
        apisCard: "Active Governed APIs",
        pendingCard: "Pending Approvals",
        consumersCard: "Registered Consumers",
        quickHttpTitle: "Data Plane HTTP Endpoint",
        quickMcpTitle: "Consumer Streamable MCP",
        authorMcpTitle: "AI Authoring MCP (No Approve/Activate)",
      },
      studio: {
        catalogTitle: "API Catalog",
        lockAcquire: "Acquire Edit Lock",
        lockRelease: "Release Lock",
        lockedBy: "Locked by",
        saveDraft: "Save Draft",
        debugRun: "Debug Run",
        proposeCandidate: "Propose Candidate",
        sqlLabel: "SQL Template (Parameterized AST Guarded)",
        paramsTitle: "Input Parameters",
        fieldsTitle: "Field Visibility & Masking Matrix",
        debugResults: "Debug Execution Output",
        releasesTitle: "Immutable Releases",
        rollback: "Rollback",
        debugPlaceholderParams: "Optional JSON params, e.g. {\"status\":\"paid\"}",
        proposeSuccess: "Release candidate proposed with automated HTTP + MCP acceptance.",
      },
      governance: {
        title: "Human Approval & Release Queue",
        subtitle: "Changes require human review respecting Separation of Duties and ADR-0031 risk policies.",
        rerunAcceptance: "Re-run Acceptance",
        approve: "Approve",
        reject: "Request Changes",
        activate: "Activate Release",
        impactDiff: "Impact & Risk Evaluation",
        acceptanceTitle: "Dual-Channel Acceptance (HTTP + MCP)",
        proposedBy: "Proposed by",
        requiredRole: "Required Role",
        decisionComment: "Review comment (optional)",
      },
      datasources: {
        title: "Encrypted Datasources",
        subtitle: "Connection strings are sealed with AES-256-GCM KeyRing and never returned in plaintext.",
        addTitle: "Register Datasource",
        nameLabel: "Name",
        dialectLabel: "Dialect",
        dsnLabel: "Connection DSN / File Path / Base URL",
        testBtn: "Test Connection",
        schemaBtn: "Browse Schema",
        schemaTitle: "Schema Explorer",
        columnsCount: "columns",
        primaryKey: "PK",
      },
      consumers: {
        title: "Consumers, Credentials & Access Bindings",
        subtitle: "Issue scoped bsql_c_* keys, enforce per-API field allowlists, and test live Data Plane responses.",
        createBtn: "Create Consumer",
        issueKeyBtn: "Issue Key",
        issuedSecretBanner: "Copy this bsql_c_* secret now — it will never be shown again:",
        bindingsTitle: "Access Bindings",
        grantBindingTitle: "Grant / Update Binding",
        sandboxTitle: "Data Plane Live Sandbox (/svc/* & /mcp)",
        tokenLabel: "Consumer Token (bsql_c_*)",
        oboLabel: "Delegated User Token (OBO bsql_a_*)",
        apiPathLabel: "Target Path (/commerce/orders)",
        runHttp: "Execute HTTP /svc/*",
        runMcp: "Execute MCP tools/call",
      },
      observability: {
        title: "Invocations & Tamper-Evident Audit Chain",
        subtitle: "Immutable HMAC-SHA256 hash chain over every governance mutation and secret rotation.",
        chainVerified: "Audit Hash Chain Verified",
        chainTampered: "Audit Chain Integrity Failure",
        exportSnapshot: "Export Portable Snapshot JSON",
        invocationsTitle: "Recent Data Plane Invocations",
        auditTitle: "Control Plane Audit Ledger",
      },
    },
  },
  zh: {
    translation: {
      brandTagline: "面向 AI Agent 的受控 SQL-to-API 与双面 MCP 网关",
      langToggleLabel: "EN",
      nav: {
        overview: "系统概览",
        studio: "API 编排台",
        governance: "审批治理",
        datasources: "数据源管理",
        consumers: "消费方与沙箱",
        observability: "调用与审计链",
      },
      common: {
        ready: "系统就绪",
        loading: "加载中...",
        refresh: "刷新",
        signOut: "退出登录",
        save: "保存",
        cancel: "取消",
        environment: "环境",
        status: "状态",
        actions: "操作",
        copy: "复制",
        copied: "已复制",
        noData: "暂无记录",
      },
      login: {
        title: "登录 BastionSQL 控制面",
        subtitle: "控制面与数据面严格隔离，将人类治理审批与 Agent 运行消费彻底解耦。",
        username: "用户名或账号 ID",
        password: "密码",
        submit: "登录",
        signingIn: "登录中...",
        quickDemo: "快速填入演示账号（密码：demo）",
      },
      overview: {
        title: "集群运行态与安全态势",
        subtitle: "零 CGO 单二进制内置控制面、WASM SQL AST 防火墙与双面 MCP 接口。",
        policyCard: "ADR-0031 审批策略",
        storeCard: "元数据存储引擎",
        wasmCard: "WASM 解析器预热",
        apisCard: "已纳管活跃 API",
        pendingCard: "待审批候选版本",
        consumersCard: "已注册消费方",
        quickHttpTitle: "数据面 HTTP 消费端点",
        quickMcpTitle: "消费端 Streamable MCP",
        authorMcpTitle: "AI 编排端 MCP（禁用审批/激活）",
      },
      studio: {
        catalogTitle: "API 目录",
        lockAcquire: "获取编辑锁",
        lockRelease: "释放编辑锁",
        lockedBy: "锁持有者",
        saveDraft: "保存草稿",
        debugRun: "试跑调试",
        proposeCandidate: "提交发布候选",
        sqlLabel: "SQL 模板（参数化 AST 安全校验）",
        paramsTitle: "输入参数契约",
        fieldsTitle: "字段可见性与脱敏矩阵",
        debugResults: "调试返回结果",
        releasesTitle: "不可变发布历史",
        rollback: "回滚到此版本",
        debugPlaceholderParams: "可选参数 JSON，如 {\"status\":\"paid\"}",
        proposeSuccess: "已提交发布候选，并完成 HTTP + MCP 双通道自动验收。",
      },
      governance: {
        title: "人类审批与发布队列",
        subtitle: "遵循职责分离原则与 ADR-0031 风险策略，仅人类审核员可批准或激活。",
        rerunAcceptance: "重跑双通道验收",
        approve: "批准通过",
        reject: "退回修改",
        activate: "激活上线",
        impactDiff: "影响差异与风险评估",
        acceptanceTitle: "双通道自动验收（HTTP + MCP）",
        proposedBy: "提交人",
        requiredRole: "最低审批角色",
        decisionComment: "审批备注（可选）",
      },
      datasources: {
        title: "加密数据源管理",
        subtitle: "所有连接凭据由 AES-256-GCM 密钥环信封加密落库，API 永不返回明文。",
        addTitle: "注册数据源",
        nameLabel: "名称",
        dialectLabel: "数据库方言",
        dsnLabel: "连接 DSN / 文件路径 / HTTP 基址",
        testBtn: "连通性测试",
        schemaBtn: "浏览 Schema",
        schemaTitle: "表结构浏览器",
        columnsCount: "列",
        primaryKey: "主键",
      },
      consumers: {
        title: "消费方、密钥与访问绑定",
        subtitle: "签发仅显示一次的 bsql_c_* 密钥、配置字段级白名单并在沙箱实时测试数据面。",
        createBtn: "新建消费方",
        issueKeyBtn: "签发密钥",
        issuedSecretBanner: "请立即复制保存 bsql_c_* 密钥（关闭后将不再明文展示）：",
        bindingsTitle: "访问授权绑定",
        grantBindingTitle: "授权 / 更新绑定",
        sandboxTitle: "数据面实时沙箱（/svc/* 与 /mcp）",
        tokenLabel: "消费方令牌（bsql_c_*）",
        oboLabel: "委托用户身份令牌（OBO bsql_a_*）",
        apiPathLabel: "目标路径（/commerce/orders）",
        runHttp: "调用 HTTP /svc/*",
        runMcp: "调用 MCP tools/call",
      },
      observability: {
        title: "调用日志与防篡改审计链",
        subtitle: "覆盖每一次配置变更与密钥轮换的不可变 HMAC-SHA256 哈希链。",
        chainVerified: "审计哈希链校验通过",
        chainTampered: "警告：审计哈希链校验异常",
        exportSnapshot: "导出可移植快照 JSON",
        invocationsTitle: "最近数据面调用记录",
        auditTitle: "控制面不可变审计账本",
      },
    },
  },
};

const initialLocale = detectInitialLocale();
persistLocale(initialLocale);

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale,
  fallbackLng: "en",
  interpolation: {
    escapeValue: false,
  },
});

export default i18n;
