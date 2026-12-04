# Playwright E2E 验证报告（2026-10-18）

本文件记录本轮在 `codex/productization-goal` 工作树上运行 Playwright 端到端套件的真实环境、命令、逐项结果与**未执行边界**。所有数字来自本次运行的日志 `.cache/review/playwright-e2e.log`（460 行，含服务端结构化请求日志），不是转述。

## 一、结论

| 项 | 结果 |
| --- | --- |
| 套件 | `tests/prd.spec.js`（`playwright.config.js` 的 `testMatch` 只匹配此文件） |
| 用例数 | **31** |
| 通过 | **31** |
| 失败 / flaky / skip / todo | **0 / 0 / 0 / 0**（`retries` 未配置，即 0；日志中 `not ok`、`flaky` 计数为 0） |
| 总耗时 | **53.1s**（Playwright 汇总行；1 worker 串行） |
| 退出码 | **0**（日志末行 `EXIT=0`） |
| 复跑次数 | 1 次（未为「跑绿」而重试） |
| 判定 | **PASS**，边界见第七节 |

运行结束时间：2026-10-18 15:35（本机时间，UTC+8）；服务端日志时间戳为 UTC（末条 `07:35:33Z`）。

## 二、被验证的对象

- 仓库：`E:/evework/dataapi-studio-prototype`
- 分支：`codex/productization-goal`，HEAD `741e104`（基线提交未变）
- 工作树：**未提交**，`git status --porcelain` 共 **447** 条改动（15 项 code review 修复 + `/simplify` 清理后的状态）
- 本次 E2E 与同一工作树 13:42 的全量单元测试（`923/923`，`.cache/review/unit-after-simplify.log`）互为补充：单元测试覆盖协议/安全拒绝路径，E2E 覆盖工作台行为与服务端模式的真实 HTTP 界面。
- **未提交、未 push、未部署**；本次运行没有对外发送任何通知，没有触碰仓库外的已有进程或资源。

需要直说的一点：**E2E 不直接覆盖本批 15 项 code review 修复**（LDAP 空口令、OAuth code 重放、binding 过期、激活审批团队复核等）。那些修复的证据是单元套件；E2E 验证的是这些改动落地后工作台与 Studio Server 的界面行为没有回归。

## 三、环境

| 项 | 值 |
| --- | --- |
| 操作系统 | Windows 10 Education 10.0.19045（win32） |
| Shell | bash（Git Bash） |
| Node.js | v22.22.1 |
| Playwright | 1.61.0（`package.json` 声明 `^1.61.0`） |
| 浏览器 | Chromium build **1228**（`%LOCALAPPDATA%/ms-playwright/chromium-1228`），headless 默认模式 |
| 视口 | 1440 × 1024 |
| 并发 | `workers: 1`，`fullyParallel: false` |
| 单用例超时 | 30 000 ms |
| baseURL | `http://127.0.0.1:4179` |
| webServer | `node tests/helpers/playwright-workspace.js`，`reuseExistingServer: false` |

### 两种被测运行形态

1. **本地 serve 工作区（9 个顶层用例）**：webServer 用 `fs.mkdtempSync(os.tmpdir()/dataapi-pw-*)` 建临时目录，把仓库的 `studio.yaml` 与 `apis/` 复制进去，再以 `node src/cli/bin.js serve --port 4179 --workspace <临时目录>` 启动。**被测仓库文件只读**，写操作落在临时目录。
2. **Studio Server 进程内实例（4 个 describe 共 22 个用例）**：用例内 `createStudioServer({ ephemeral: true })` 监听 `127.0.0.1:0`（临时端口、内存 Store），bootstrap `admin-root`，播种 `dev-alice`（`team-alpha`，developer-owner）、`alpha-api`（team-alpha）、`beta-api`（team-beta），并用 32+ 字节的测试密钥设置 `DATAAPI_SECRET_KEY` / `DATAAPI_PARAM_HASH_KEY`。用于验证登录、团队隔离、403、角色路径与会话竞态。

## 四、执行命令

```bash
npx --no-install playwright test --reporter=list
```

实际执行时输出重定向到 `.cache/review/playwright-e2e.log` 并追加退出码：

```bash
npx --no-install playwright test --reporter=list > .cache/review/playwright-e2e.log 2>&1; echo "EXIT=$?" >> .cache/review/playwright-e2e.log
```

日志中的关键行：

```
Running 31 tests using 1 worker
  31 passed (53.1s)
EXIT=0
```

运行期间只有两类噪声，均未影响结果：`UNDICI-EHPA Warning: EnvHttpProxyAgent is experimental`（Node 代理环境变量导致）与 `ExperimentalWarning: SQLite is an experimental feature`（本机 Node 22 对内置 SQLite 的提示）。

## 五、逐项结果

### 5.1 顶层用例：本地 serve 工作区（9）

| # | 用例（`tests/prd.spec.js` 行号） | 耗时 |
| --- | --- | --- |
| 1 | 首屏是工作台：三列待办、未获取任何编辑锁（25） | 2.1s |
| 2 | 中文界面支持 API 新建、编辑、搜索和筛选（44） | 1.3s |
| 3 | 验证会把未保存修改写入磁盘（71） | 1.1s |
| 4 | 参数、回传字段、权限和 SQL 高亮会更新（87） | 940ms |
| 5 | 调试运行在调试页签中按允许字段生成示例结果（107） | 672ms |
| 6 | 发布评审显示版本差异，并支持审批、发布、审计和回滚（120） | 1.6s |
| 7 | 治理目录只读，并标注未执行的条目（153） | 425ms |
| 8 | 数据模型暴露稳定行为且差异计算可用（164） | 636ms |
| 9 | 第二操作者无法保存已锁定的 API（202） | 1.3s |

### 5.2 Section 6 Test 17：Studio Server 登录、团队隔离、403 与本地模式（5）

| # | 用例 | 耗时 |
| --- | --- | --- |
| 10 | ① 首屏展示登录卡片，developer 登录后仅可见本团队 API | 527ms |
| 11 | ①-b 会话 Cookie 登录：无 token 直接进入已验证工作台，退出后回到登录卡片 | 367ms |
| 12 | ①-c 已配置的 LDAP 提供方展示企业登录表单，未配置则不展示 | 274ms |
| 13 | ②/③ developer 打开设置显示 403 无权限警告；platform-admin 看到全部设置标签 | 996ms |
| 14 | ④ 本地 serve 模式无服务器标签，不发出 `/manage/*` 请求 | 367ms |

### 5.3 Section 30：工作台真实设置、reviewer 范围与转义（13）

| # | 用例 | 耗时 |
| --- | --- | --- |
| 15 | ④ 全角色主要路径与横向隔离（developer/reviewer/api-admin/platform-admin/auditor） | 3.4s |
| 16 | ⑤ 系统设置显示真实生效值与来源，不伪造 TTL/存储 | 577ms |
| 17 | ⑥ 设置加载失败区分 5xx/401 与真实空结果 | 812ms |
| 18 | ⑦ reviewer 只见本团队待审项、可合法审批，不能发布/调试 | 790ms |
| 19 | ⑧ 审计与配置文本按文本转义，不执行注入脚本 | 692ms |
| 20 | ⑨ 无效 token 停留在 401 登录页，不回退本地模式 | 347ms |
| 21 | ⑩ 待审项与审计读取失败显示错误状态并可重试（route stub 模拟） | 723ms |
| 22 | ⑪ 设置布尔与 TTL 按字段是否存在显示，缺失不是 false（route stub） | 847ms |
| 23 | ⑫ 消费端页面 bindings 失败按该资源重试并恢复（route stub） | 858ms |
| 24 | ⑬ 退出或切换账号后迟到的旧请求不能写回旧团队数据 | 1.8s |
| 25 | ⑭ 审批记录读取失败时显示失败并禁用审批，重试后恢复（route stub） | 659ms |
| 26 | ⑮ 旧会话迟到的 401 不会踢掉新登录的会话（route stub） | 3.7s |
| 27 | ⑯ 旧会话迟到的 500 不会污染新会话的数据状态（route stub） | 3.6s |

### 5.4 Section 6 Test 18：版本差异以候选的真实基线 release 为准（2）

| # | 用例 | 耗时 |
| --- | --- | --- |
| 28 | ① 版本差异列的是候选的基线 release，变化项按真实基线计算 | 704ms |
| 29 | ② 没有上一版本时不声称已比较 | 641ms |

### 5.5 Section 6 Test 19：调用统计按 API / 消费者 / 结果聚合（2）

| # | 用例 | 耗时 |
| --- | --- | --- |
| 30 | ① 显示窗口、读取条数，并按 API/消费者/结果列出真实计数 | 655ms |
| 31 | ② 统计读取失败时不显示为窗口内没有调用 | 662ms |

## 六、服务端真实流量证据

日志中被测服务端的结构化请求行共 **399** 条：

| HTTP 状态 | 条数 | 含义 |
| --- | --- | --- |
| 200 | 347 | 正常读取/写入（`/manage/*`、`/app.js`、`/auth/providers` 等） |
| 401 | 28 | 未认证/无效 token/退出后的会话探测被真实拒绝 |
| 403 | 24 | 跨团队与越权角色（developer 读审计、reviewer 发布等）被真实拒绝 |
| 5xx | **0** | 运行期间没有未处理异常泄漏到响应 |
| 429 | 0 | 本套件不覆盖限流（见第七节） |

这说明登录、团队隔离与 403 的断言建立在**服务端真实拒绝**之上，而不只是前端隐藏按钮。

需要区分的是：第 21、22、23、25、26、27 号用例主动用 `page.route` 模拟后端失败（用例标题也标注了「route stub」），它们验证的是**界面在失败/竞态下的行为**（显示错误、可重试、不写回旧团队、不被迟到响应污染），不是真实后端故障注入。其余用例走真实 HTTP。

## 七、未执行与边界（如实记录）

本轮**只**运行了上表的 Playwright 套件。以下内容未在本次运行中执行：

| 未执行项 | 说明 |
| --- | --- |
| Firefox / WebKit | 配置只启用 Chromium；未安装、未运行其他引擎 |
| 移动端/平板视口 | 只跑 1440×1024；未做 `preview_resize` 式视口矩阵 |
| 并发/多 worker | `workers: 1`；未验证多 worker 下的端口与工作区隔离 |
| `tests/` 下其他 spec | `testMatch: "prd.spec.js"`；其他测试文件不属于本 E2E 范围 |
| PostgreSQL 后端的 E2E | Studio Server 用例使用 `ephemeral: true` 内存 Store；未在真实 PG 上跑 UI 套件 |
| 真实 LDAP / OIDC 登录 | 用例 ①-c 只断言登录卡片按配置展示表单；未连接真实目录或 IdP |
| 真实 SMTP / 外部通知 | 未配置渠道，未对外发送 |
| Docker / Compose / Helm 部署 | 未 `docker build`、未 `helm install`；相关校验由别的套件覆盖 |
| 限流与 429 路径 | 本套件未施压触发限流 |
| 性能与可访问性扫描 | 未做 Lighthouse/axe 或负载测试 |
| CI | 本轮全部在本机执行，未触发 GitHub Actions |

同批的其他验证也**没有**在本次运行中重跑：`npm run test:unit`（同工作树 923/923，13:42 日志）、embedded PG、deploy-drill、supply-chain、policy-ADR 的最近证据仍停留在 2026-10-17/18 各自日志，不能据本报告推断它们的结果。

## 八、非阻塞观察

1. **临时工作区未清理**：`tests/helpers/playwright-workspace.js` 用 `mkdtempSync` 建目录，但进程退出时只 kill 子进程，不删除目录。本机 `%TEMP%/dataapi-pw-*` 已累积 **77** 个。不影响正确性（每次新建独立目录，互不污染），但长期会占用磁盘。建议后续在子进程退出后递归删除该目录，或改用 Playwright 的 fixture teardown；本次未改动，因为清理时机与「服务端仍持有文件句柄」的竞态需要单独验证。
2. **端口固定**：`reuseExistingServer: false` 且端口写死 4179。若本机已有进程占用，套件会快速失败而不是复用它——这是刻意的（避免测到旧进程），但并行开发时会出现「E2E 无法启动」而非「用例失败」，值得在排障文档里写明。
3. 控制台有两类 Node 警告（`UNDICI-EHPA`、SQLite experimental），与本套件无关，未处理。

## 九、复现步骤

前置：Node 22.x、已 `npm ci`、已安装 Chromium（`npx playwright install chromium`）。

```bash
npx --no-install playwright test --reporter=list
```

只跑某一节（示例）：

```bash
npx --no-install playwright test --reporter=list -g "Section 30"
```

日志与证据：`.cache/review/playwright-e2e.log`（`.cache/` 已被 `.gitignore` 忽略，不随仓库提交）。
