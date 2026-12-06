> [!WARNING]
> **状态：已归档废弃（Superseded by `Spec Rev 1.2`）**  
> 本文件为早期基于 Node.js 原型（`dpat_*` / `dapi_*` / `SQLAPI_*`）编制的发版草案，**不再作为执行依据**。当前仓库唯一生效的全栈重构权威规范请参阅 [`../bastionsql-go-v1-plan.md`](../bastionsql-go-v1-plan.md)（**Spec Rev 1.2**）。

# BastionSQL 开源发布就绪实施计划（Node.js 历史归档草案）

> **历史归档说明**：本文档原为 Node.js 原型分支的发版草案（原内部修订号 `v1.2`），现已由 Go + React 全栈重构规范 [`../bastionsql-go-v1-plan.md`](../bastionsql-go-v1-plan.md)（**Spec Rev 1.2**）正式取代，仅作历史背景留存。  
> **v1.2 修订要点（针对复审全部 5 项发现 + 审批一致性）**：
> 1. 用 Node 22 原生 `stripTypeScriptTypes` 构建 `dist/`，并严格跳过仓库中 20 组同名 `.js` 转发垫片防止覆盖编译结果、增加自循环与直接 `require` 校验；
> 2. 发布包清单补齐 `docs/adr/0031-versioned-approval-policy-and-impact-analysis.md`，并在空目录安装实测随包加载 `config/approval-policy.yaml`；
> 3. Demo 内新增最小权限受限消费端 `demo-orders-reader`（仅授权 `/v1/orders`），用于正反双向验证 `/svc/_openapi` 动态权限裁剪；
> 4. 将 `deploy/docker-compose.demo.yml` 的 `healthy` 探活、工作台访问、OpenAPI 与订单查询直接写入 `.github/workflows/ci.yml` 的 `container` 任务，作为发布强制门禁；
> 5. 阶段 A 全新环境准备补齐 Helm、Python MCP SDK venv 与 Playwright Chromium 全部 CI 前置步骤。

- **项目定位**：面向 AI Agent 与企业应用团队的 **受控 SQL-to-API & MCP 网关**（The Governed SQL-to-API & MCP Gateway for AI Agents）。
- **英文 Slogan**：*Stop giving AI agents raw SQL access to production. Compile one SQL query into a governed HTTP API, OpenAPI 3.1 contract, and MCP tool with field masking, OBO row-level isolation, approval & compatibility gates, and a tamper-evident audit chain.*
- **中文 Slogan**：*别把生产数据库裸连给 AI。一条 SQL 同时编译为受控 HTTP API、OpenAPI 3.1 与 MCP 工具，自带字段脱敏、OBO 行级隔离、审批与相容性门禁及防篡改审计链。*

---

## 一、已确认的关键决策（来自 `/grill-me` 决策收敛）

| 决策项 | 已确认方案 | 说明 |
|---|---|---|
| **正式项目名** | **`BastionSQL`**（CLI / npm 包名：`bastionsql`） | 传达“堡垒机 / 安全要塞”定位，GitHub 与 npm 无头部重名冲突 |
| **目标受众与语言** | 全球开源 + 中英双语 | 双版 README（`README.md` + `README.zh-CN.md`）+ Workbench 内置 `EN / 中文` 一键切换 |
| **默认语言策略** | 跟随浏览器语言自动识别 | 无本地偏好时 `zh*` 显示中文、其余默认英文；登录页与顶栏可一键切换并写入 `localStorage` |
| **开源协议与范围** | 全功能开源 + **`Apache-2.0`** | 企业法务友好、无 Open-Core 人工阉割，最大化早期 Star 与生产采用 |
| **仓库与包坐标** | `bastionsql` + `<your-org>/bastionsql` | 配置可执行 `dist/` npm 包支持 `npx bastionsql demo`，并配置 Docker Demo |
| **原型文件处理** | 归档至 `docs/archive/` | 将 `PRD.md`、`design-qa.md` 移入 `docs/archive/`，保留 git 历史的同时净化根目录 |
| **交付范围** | 完整开源发布就绪包 | 品牌重塑 + Apache-2.0 + 可执行 `dist/` + 随包 ADR + 内置 OpenAPI 校验器 + Docker Demo + CI 验证 + UI 中英 i18n + 双语 README/截图 + Agent 集成指南 |

---

## 二、品牌焕新策略：外显切换 + 内部兼容

```mermaid
flowchart LR
  Ext["对外品牌层（全量切换为 BastionSQL）"] --> E1["README.md / README.zh-CN.md"]
  Ext --> E2["index.html & app.js 顶栏 / 登录页"]
  Ext --> E3["package.json (name: bastionsql, bin: bastionsql + dataapi)"]
  Ext --> E4["src/demo/demo-server.js 启动横幅 & 集成指南"]

  Int["内部稳定兼容层（保持原前缀不变）"] --> I1["环境变量 DATAAPI_*"]
  Int --> I2["错误码前缀 SQLAPI_*"]
  Int --> I3["凭据前缀 dpat_* / dapi_* / wtk_*"]
  Int --> I4["CLI 兼容别名 dataapi & OpenAPI 测试夹具"]
```

需同步更新的旧品牌测试断言：
- `tests/cli/serve.test.js`（150–154 行：校验 `GET /` 返回包含 `BastionSQL` 的 `index.html`）
- `tests/prd.spec.js`（校验服务端登录页标题 `BastionSQL Server 登录`）

---

## 三、分模块改造清单

### 模块 1：协议、可执行 `dist/` 构建、随包策略记录、OpenAPI 校验器与 Docker Demo

#### 1.1 [MODIFY] `LICENSE`
- 从 `ISC` 替换为完整标准 **Apache License, Version 2.0** 文本（`Copyright 2026 BastionSQL Contributors`）。

#### 1.2 [NEW] `scripts/build-dist.js` & [MODIFY] `.gitignore`（彻底解决同名 `.js`/`.ts` 垫片覆盖与编译问题）
- **代码库实测前提（已验证）**：
  - `src/` 共 59 个 `.ts` 文件，其中 **20 组存在同名 `.js` 转发垫片**（如 `src/kernel/bundle.js` 仅含 `module.exports = require("./bundle.ts");`）；
  - `tsconfig.json` 为 `"noEmit": true` 且项目安装的 `typescript@7.0.2` 原生预览版不提供 `ts.transpileModule` API；
  - 本机 Node `v22.22.1` 原生导出 `require("node:module").stripTypeScriptTypes(source, { mode: "strip" })`，与 `erasableSyntaxOnly: true` 完全匹配，无需任何第三方编译器 JS API。
- **精准构建流程**（命令：`npm run build` -> `node scripts/build-dist.js`，并绑定到 `"prepack"`）：
  1. 清空并重建 `dist/`（将 `dist/` 加入 `.gitignore`）；
  2. 扫描 `src/` 全部文件，收集所有 `.ts` 文件去掉扩展名后的相对路径集合 `tsBaseSet`；
  3. 遍历每个 `.ts` 文件：调用 `stripTypeScriptTypes(source, { mode: "strip" })` 剥离类型，将所有相对路径 `.ts` 引用（`./foo.ts`、`../bar.ts`）重写为 `.js`，写入 `dist/<base>.js`；
  4. 遍历每个 `.js` 文件：
     - 若其去后缀路径**命中 `tsBaseSet`**：先断言其内容确为单行 `.ts` 转发垫片（正则 `/^(?:"use strict";\s*)?module\.exports\s*=\s*require\(["']\.\/[^"']+\.ts["']\);\s*$/`），确认后**直接跳过不复制**（防止覆盖已编译生成的真正程序；若出现非垫片的同名 `.js`/`.ts` 冲突则构建报错中止）；
     - 否则：原样读取并重写相对 `.ts` 引用为 `.js`（如 `src/server/http/index.js`），写入 `dist/<rel>`；
  5. 复制 `src/` 下所有非 `.ts`/`.js` 运行时资产到 `dist/`（保留目录深度，使 `dist/cli/bin.js` 向上两级定位 `app.js` / `config/` / `docs/adr/` 完全一致）；
  6. **构建后强制自检**：
     - 断言 `dist/` 下零 `.ts` 文件；
     - 断言 `dist/**/*.js` 中零相对 `.ts` 导入/require 字串；
     - 断言 `dist/**/*.js` 中零 `require("./<自身文件名>.js")` 自循环引用；
     - 在独立子进程执行 `node -e "require('./dist/cli/dataapi.js'); require('./dist/demo/demo-server.js')"` 验证可无错加载。
- 源码开发与仓库内单测/PG/MySQL 测试仍直接运行 `src/`。

#### 1.3 [MODIFY] `src/server/catalog/validator.js` & `package.json`（随包自带 OpenAPI 3.1 校验器）
- 在 `package.json` `"dependencies"` 中加入锁定版本 `"@seriousme/openapi-schema-validator": "2.11.0"`（并更新 `package-lock.json`），让 npm 安装包与 `deploy/Dockerfile`（`npm ci --omit=dev --ignore-scripts`）均默认带齐真实校验器。
- 更新 `src/server/catalog/validator.js`：
  1. 优先尝试 `validatorDir`（默认 `tools/openapi-validator`，完整保留 `tests/server/catalog-validator.test.js` 对隔离工具目录与显式路径的测试）；
  2. 若隔离目录不存在（npm 安装包与容器环境），回退加载主依赖 `require.resolve("@seriousme/openapi-schema-validator/package.json")` 并校验 `EXPECTED_MAJOR === "2"`；
  3. 仅当两者均不可用时抛出 `OPENAPI_VALIDATOR_MISSING`（绝不跳过或伪造校验）。

#### 1.4 [MODIFY] `package.json`（含随包策略决策记录 `docs/adr/0031`）
- `"name": "bastionsql"`
- `"license": "Apache-2.0"`
- `"description": "BastionSQL — The governed SQL-to-API & MCP gateway for AI agents. Compile SQL into versioned HTTP APIs and MCP tools with field masking, OBO row scope, approval gates, and tamper-evident audit chains."`
- `"bin": { "bastionsql": "dist/cli/bin.js", "dataapi": "dist/cli/bin.js" }`
- `"scripts"` 新增 `"build": "node scripts/build-dist.js"`、`"prepack": "npm run build"`
- **`"files"` 发布白名单明确包含 `docs/adr/0031-*.md`**（因为 `config/approval-policy.yaml` 引用 `adr: "0031"`，`src/server/governance/policy.js:32` 加载策略时会强制校验该文档存在）：
  ```json
  "files": [
    "dist/",
    "config/",
    "docs/adr/0031-versioned-approval-policy-and-impact-analysis.md",
    "app.js",
    "styles.css",
    "index.html",
    "studio-server.yaml",
    "LICENSE",
    "README.md",
    "README.zh-CN.md"
  ]
  ```
- 补充 `"repository"` / `"homepage"` / `"bugs"`（`https://github.com/<your-org>/bastionsql`）。

#### 1.5 [MODIFY] `src/demo/demo-server.js`（新增受限消费端 + 容器/宿主机地址友好打印）
- 启动横幅标题切换为 `BastionSQL Interactive Demo`。
- 当绑定地址 `host === "0.0.0.0"` 时，终端输出的访问链接与 curl 示例显示为 `http://127.0.0.1:${port}`。
- **新增第二位最小权限消费端 `demo-orders-reader`**（与拥有 4 个 API 全量授权的 `demo-ai-assistant` 形成真实授权边界对照）：
  - 在 `startDemoServer()` 中额外创建消费端 `demo-orders-reader`、签发凭据并**仅创建 1 条 Access Binding**（授权 `commerce-orders`，不授予 `regional-orders` / `customer-profiles` / `inventory-restock`）；
  - 在启动输出中打印 `Restricted Consumer` 凭据（并在 `startDemoServer()` 返回值与 `--json` 输出中包含 `restrictedConsumerId` 与 `restrictedConsumerSecret`）。

#### 1.6 [NEW] `deploy/docker-compose.demo.yml` & [MODIFY] `.github/workflows/ci.yml`
- **新增 `deploy/docker-compose.demo.yml`**（保持生产 `deploy/Dockerfile` 及 `tests/deploy/dockerfile.test.js` 零变动）：
  - 构建上下文 `..`，Dockerfile 为 `deploy/Dockerfile`；
  - 覆盖入口：`entrypoint: ["node", "src/cli/bin.js", "demo", "--host", "0.0.0.0", "--port", "4174"]`；
  - 映射端口 `4174:4174`；
  - **显式覆盖 `healthcheck` 探活 `/readyz`**（不再调用未挂载 `/etc/dataapi/studio-server.yaml` 的生产 `loadServerConfig`）：
    ```yaml
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:4174/readyz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 10s
      timeout: 5s
      start_period: 10s
      retries: 5
    ```
- **修改 `.github/workflows/ci.yml`（将 Docker Demo 加入 `container` 强制 CI 检查）**：
  - 在现有生产容器测试之后，新增 **Run Docker Demo via Compose and verify live endpoints** 步骤：
    1. 执行 `docker compose -f deploy/docker-compose.demo.yml up -d --build`；
    2. 轮询 `docker inspect` 直到容器 `Health.Status` 变为 **`healthy`**（超时失败直接报错并打印日志）；
    3. 从宿主机请求 `GET http://127.0.0.1:4174/` 断言返回包含 `BastionSQL`；
    4. 从容器日志提取 `Consumer Credential` 与 `Restricted Consumer`，验证：
       - `GET /svc/v1/orders?status=paid` 返回 `200`；
       - 受限凭据请求 `GET /svc/_openapi` 返回 `200`，其中 `paths` **包含 `/v1/orders`** 且 **不包含 `/v1/customers`、`/v1/regional-orders`、`/v1/inventory/restock`**；
    5. 执行 `docker compose -f deploy/docker-compose.demo.yml down -v` 清理。
  - **另在 CI `unit` / `pack` 步骤加入空目录 npm 安装实测**（执行 `npm pack`，装入全新空目录后运行 `npx bastionsql demo` 并验证工作台、订单查询、双消费端 OpenAPI 与策略 ADR 加载）。

---

### 模块 2：Workbench 品牌升级与全量中英双语 i18n

#### 2.1 [MODIFY] `index.html`
- 将 `<title>` 更新为 `BastionSQL`。

#### 2.2 [MODIFY] `app.js`
- **内联零依赖 `I18N` 翻译引擎**（零额外文件与 HTTP 请求，兼容 `deploy/Dockerfile`）：
  - `detectInitialLocale()`：优先 `localStorage.getItem("dataapi_locale")`（`en` / `zh`），否则检测 `navigator.language`（`/^zh/i` -> `"zh"`，其余 `"en"`）。
  - `Store.locale` / `Store.setLocale(next)`：持久化切换、同步 `<html lang>`（`"en"` / `"zh-CN"`）并重绘页面。
  - `t(zhKey, params?)` 全覆盖下列界面模块的产品 UI Chrome 文案（明确保留用户自建 API 名称/描述/SQL/示例值及返回业务数据原文）：
    1. **登录页**：`BastionSQL Server`、Token 输入与显示切换、企业 SSO/LDAP 登录区、CLI 设备码引导；
    2. **顶栏与命令面板**：`Workbench`、`APIs`、`Datasources`、`Consumers`、`Governance`、`Settings`、`Search / Jump`、状态徽标（中文保留 `服务器 · 已验证` / `本地 · 未验证`，英文显示 `Server · Verified` / `Local · Unverified`）、`Sign out`、快捷键提示；
    3. **工作台首页**：欢迎副标题、5 张 KPI 卡片（`SQL APIs`、`Draft`、`In Review`、`Published`、`High Risk`）、三列卡片（`Pending Review`、`Published Services`、`My Locks`、`Recent Releases & Rollbacks`）与空状态/底部链接、协议入口与接入指南；
    4. **API 目录与详情页（Overview / Author / Debug / Review）**：搜索框、状态分段筛选、表格表头、风险/方法/能力芯片、编写工具栏（`Format SQL`、`Infer Params & Fields`、`Validate`、`Submit Candidate` / `Save`）、Agentic 护栏、Keyset 分页与 OBO 行级隔离配置、Schema 探查器、实时消费侧 HTTP/MCP Playground、可重复验收示例、相容性判定（`Backward Compatible`、`Migration Required`、`Parallel Version Required`）、批量写入审批单（`wtk_*`）；
    5. **设置页（全部 7 个子页签）**：Token 折叠抽屉、系统运行状态与生效限制、账号与权限、Token 凭据、数据源 CRUD、消费端与授权 CRUD + 一次性凭据提示条、调用统计与调用记录、管理审计流水、CLI 设备确认；
    6. **状态栏与提示消息**：全部审计动作名、校验提示、Toast 反馈与错误码说明。
- **双端语言切换按钮（`#langToggleBtn`）**：在顶栏右侧与登录卡右上角呈现（英文模式下按钮文本精确显示 `中文`，中文模式下按钮文本精确显示 `EN`，`aria-label="Switch language"`）。

#### 2.3 [MODIFY] `styles.css`
- 新增 `.lang-toggle` 样式并调整英文词长排版，确保 `1280px` 与 `<= 1120px` 均无换行或溢出。

#### 2.4 [MODIFY] `playwright.config.js` & `tests/prd.spec.js` & `tests/cli/serve.test.js`
- `playwright.config.js` 在 `use` 中显式锁定 `locale: "zh-CN"`。
- 同步更新 `tests/cli/serve.test.js` 与 `tests/prd.spec.js` 旧品牌名断言为 `BastionSQL`。
- 在 `tests/prd.spec.js` 新增 **第 37 项 E2E 测试（无歧义英文验收）**：
  - 使用 `locale: "en-US"` 独立上下文启动页面；
  - 单独验证 `#langToggleBtn` 文本在英文模式下为 `"中文"`，切到中文后为 `"EN"`；
  - 翻译零中文检查**仅针对产品 UI Chrome 元素**（顶栏导航按钮排除 `#langToggleBtn`、`.kpi` 标签、`.panel-head h2`、表格表头 `th`、工具栏按钮、设置子页签、状态栏前缀），不覆盖 `#langToggleBtn` 及用户填写的 API 名称/SQL/返回业务数据；
  - 验证点击 `#langToggleBtn` 实时切换中英文并跨 `page.reload()` 持久化。

---

### 模块 3：高转化双语 README 与实机高清截图

1. **[NEW] `docs/assets/`**：从 live Demo 截取 `1280x800` 高清图 `workbench-en.png`、`authoring-en.png`、`workbench-zh.png`。
2. **[MODIFY] `README.md`（英文主版）& [NEW] `README.zh-CN.md`（简体中文版）**：
   - 顶部双语互链（`English | 简体中文`）+ Apache-2.0 / Node >= 22 / MCP / Tests 徽章；
   - 10 秒钩子 + 实机截图 + **竞品对比表**（vs Raw DB MCP / Text-to-SQL / Google `genai-toolbox` / PostgREST）；
   - 三种 60 秒体验命令（`npx bastionsql demo`、`docker compose -f deploy/docker-compose.demo.yml up --build`、源码 `npm run demo`）与 HTTP Keyset / `/svc/_openapi` / OBO / `/mcp` 示例。

---

### 模块 4：主流 AI Agent 集成实战指南（含动态 OBO 令牌防误配规范）

- **[NEW] `docs/guides/integrations.md` & `docs/guides/integrations.zh-CN.md`**：
  1. **Claude Desktop / Claude Code**（`/mcp` 消费凭据 `dapi_*` + `/mcp-author` 研发令牌 `dpat_*`）
  2. **Cursor IDE**（`.cursor/mcp.json` 渐进式工具发现）
  3. **Dify / Coze**：
     - 通过 `/svc/_openapi` 导入按消费端裁切后的 OpenAPI 3.1 契约，并绑定应用级 `Authorization: Bearer dapi_*`；
     - **严禁将某位员工的 `X-Delegated-User-Token`（`dpat_*`）配置为全应用共享的静态变量/全局密钥**；明确给出工作流按请求动态读取当前终端员工令牌并注入 HTTP 头 `X-Delegated-User-Token` 的配置步骤与服务端验证流程。
  4. **LangGraph / OpenAI Agents / 自研后端**：Keyset 游标翻页、结构化错误自愈、动态按请求透传 `X-Delegated-User-Token`，以及 `sql-write` `mode=dry-run` 与 `wtk_*` 审批单调用。

---

### 模块 5：根目录原型文件归档清理

- `PRD.md` -> `docs/archive/PRD.md`
- `design-qa.md` -> `docs/archive/design-qa.md`

---

## 四、发布前完整验收门禁（全部必须达成方允许发布）

### 阶段 A：全新环境准备步骤（完整对齐 `.github/workflows/ci.yml`）
```bash
npm ci
node tools/openapi-validator/install.js
node tools/dockerfile/install.js
node tools/helm/install.js
node tools/ldap-directory/install.js
node tools/mcp-client/install.js
python -m venv tools/mcp-python-client/.venv && tools/mcp-python-client/.venv/bin/pip install --disable-pip-version-check -r tools/mcp-python-client/requirements.txt
npx playwright install --with-deps chromium
```

### 阶段 B：源码与构建全量验证
1. `npm run build` —— 输出可执行 `dist/`，自动校验：零 `.ts` 文件、零相对 `.ts` 引用、零同名自循环 `require`、`dist/cli/dataapi.js` 与 `dist/demo/demo-server.js` 可直接加载。
2. `npm run typecheck` & `npm run check:policy-adr` —— 退出码均为 0。
3. `npm run test:unit` —— 100% 通过（含 `dockerfile.test.js`、`helm-render.test.js`、`catalog-validator.test.js`、`serve.test.js`、`workbench-product-apis.test.js`）。
4. `npm run test:e2e` —— 2/2 通过。
5. `npx playwright test` —— **37/37 通过**（含 `zh-CN` 既有 36 项 + 第 37 项 `en-US` UI Chrome 零中文检查 + `#langToggleBtn` `"中文"`/`"EN"` 切换持久化）。
6. `node scripts/run-pg-tests.js --test-concurrency=2` —— 391/391 PostgreSQL 集成全通过。
7. **MySQL 8.4 集成与 TLS 门禁（对齐 `.github/workflows/ci.yml` `mysql-integration` 任务）**：
   - `node scripts/run-mysql-tests.js --strict-env tests/integration/mysql-datasource-security.test.js` + TLS 校验测试（需连接可用 MySQL 8.4 服务；无本地 MySQL 时交由 CI `mysql-integration` 任务强制把关并在交付说明中明确标注）。
8. `npm run drill:deploy` —— 退出码 0。
9. `npm run supply-chain -- --audit-registry https://registry.npmjs.org/` —— 退出码 0（在全新环境 / CI 执行）。

### 阶段 C：三大高优先级开箱实测与视觉验收
1. **空目录安装 npm 包完整实测**（脱离源码仓库、无 `src/` 与 `tools/`）：
   - 执行 `npm pack` 生成 `bastionsql-1.0.0.tgz`；
   - 在全新空临时目录执行 `npm install <path-to-tgz>`；
   - **策略记录随包加载检查**：在空目录运行 Node 校验加载已安装包的 `config/approval-policy.yaml`（`loadApprovalPolicy`），确认随包 `docs/adr/0031-versioned-approval-policy-and-impact-analysis.md` 存在且校验通过；
   - 在空目录启动 `npx bastionsql demo --port 4188`（或动态端口），验证：
     - `GET /` 返回工作台 HTML（含 `BastionSQL`）；
     - 消费端 `demo-ai-assistant` 调用 `GET /svc/v1/orders?status=paid` 返回 `200`（且 `internal_margin` 隐身）；
     - **受限消费端 `demo-orders-reader` 调用 `GET /svc/_openapi`** 返回 `200` 及合法 OpenAPI 3.1 JSON，确认 `paths` **包含 `/v1/orders`** 且 **不包含 `/v1/customers`、`/v1/regional-orders`、`/v1/inventory/restock`**；
     - **同一消费端分别以 Alice token、Bob token、以及不传 `X-Delegated-User-Token`** 调用 `GET /svc/v1/regional-orders`：Alice 仅得 `sales / cn-east`，Bob 仅得 `finance / us-west`，**不传员工令牌时请求被明确拒绝（401）**。
2. **Docker Compose Demo 容器健康与可用性实测（本地如有 Docker 则现场跑通，且已写入 CI `container` 强制门禁）**：
   - 执行 `docker compose -f deploy/docker-compose.demo.yml up -d --build`；
   - 验证容器状态达到 **`healthy`**；
   - 从宿主机验证工作台可打开（含 `BastionSQL`）、消费端可成功查询 `/svc/v1/orders?status=paid`、受限消费端 `demo-orders-reader` 获取 `/svc/_openapi` 仅含 `/v1/orders` 而不含 `/v1/customers`。
3. **双语实机视觉验收**：重启本地 `npm run demo`，使用真实浏览器验证英文模式与中文模式主页、编写页、设置页并输出 `docs/assets/*.png` 截图。
