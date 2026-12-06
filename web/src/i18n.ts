import i18n from "i18next";
import { initReactI18next } from "react-i18next";

export type SupportedLocale = "en" | "zh";

const STORAGE_KEY = "bastion_locale";

export function detectInitialLocale(): SupportedLocale {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "zh") {
      return saved;
    }
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  const navLang = typeof navigator !== "undefined" ? navigator.language.toLowerCase() : "en";
  return navLang.startsWith("zh") ? "zh" : "en";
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
      brandTagline: "The Governed SQL-to-API & MCP Gateway for AI Agents",
      milestoneBadge: "M0 · Embedded Runtime",
      heroTitle: "Single-Binary Embedded Control & Data Foundation",
      heroSubtitle:
        "All static assets, SQLite/PostgreSQL migrations, approval policy YAML, and ADR 0031 records are compiled into one zero-CGO Go binary.",
      statusReady: "Ready",
      statusLoading: "Checking /readyz...",
      statusError: "Readiness probe failed",
      refreshBtn: "Re-verify /readyz",
      cards: {
        policyTitle: "Embedded Approval Policy",
        policyDesc: "Loaded and verified via io/fs.FS against embedded ADR",
        storeTitle: "Embedded SQLite Store",
        storeDesc: "Zero-CGO modernc.org/sqlite initialized from embedded SQL",
        runtimeTitle: "Runtime & Plane",
        runtimeDesc: "Dual-surface isolation & single-binary runtime metadata",
      },
      labels: {
        version: "Version",
        adr: "ADR Reference",
        hash: "Policy Hash",
        source: "Source",
        dialect: "Dialect",
        migrations: "Migrations Applied",
        latestMigration: "Latest Version",
        role: "Node Role",
        mode: "Mode",
        goVersion: "Go Toolchain",
      },
    },
  },
  zh: {
    translation: {
      brandTagline: "面向 AI Agent 的受控 SQL-to-API 与 MCP 网关",
      milestoneBadge: "M0 · 单二进制内嵌运行态",
      heroTitle: "单静态二进制内嵌控制面与数据面底座",
      heroSubtitle:
        "前端静态资源、SQLite/PostgreSQL 迁移脚本、审批策略 YAML 与 ADR 0031 决策记录已全部编译嵌入单一零 CGO Go 二进制。",
      statusReady: "已就绪",
      statusLoading: "正在校验 /readyz...",
      statusError: "就绪探针检查失败",
      refreshBtn: "重新校验 /readyz",
      cards: {
        policyTitle: "内嵌审批策略校验",
        policyDesc: "通过 io/fs.FS 加载并强制校验随包 ADR 文档",
        storeTitle: "内嵌 SQLite 元数据存储",
        storeDesc: "零 CGO modernc.org/sqlite 自动执行内嵌迁移建表",
        runtimeTitle: "运行时与节点平面",
        runtimeDesc: "双面隔离与单二进制运行态元数据",
      },
      labels: {
        version: "策略版本",
        adr: "关联 ADR",
        hash: "策略哈希",
        source: "加载来源",
        dialect: "存储方言",
        migrations: "已应用迁移数",
        latestMigration: "最新迁移版本",
        role: "节点角色",
        mode: "运行模式",
        goVersion: "Go 工具链",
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
