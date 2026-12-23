# 架构熵治理进度（2026-12）

分支：`arch/entropy-2026-12`（隔离 worktree）
基线：`fc947d9`
目标：降低架构熵，统一约定、解耦模块、治理复杂度，使代码库规则化、易理解、易并行开发。

执行原则：扫描 → 定位偏离 → 分析调用方 → 选总复杂度最低方案 → 基线测试 → 整批迁移 → 删除旧实现 → 独立评审 → 验证 → 补回归约束 → 记录并继续。每批独立 commit，不留新旧并存。

最新进展见[第六轮治理](round-6.md)，前序见[第五轮治理](round-5.md)与[第四轮治理及模块所有权](round-4.md)。

## 当前状态

| 批次 | 内容 | 状态 | Commit |
| --- | --- | --- | --- |
| A | 方言/时间格式/迁移状态下沉；密码凭据下沉 `kernel/authn`；`demo`、`ops`、`idempotency` 去具体依赖 | 已完成并验证 | `1d870cc` |
| B | 统一 ID/随机数生成内核包，消除多处 ad-hoc 实现 | 已完成并验证 | `0db6c8a` |
| C | 可执行架构约束测试 + 配置项文档覆盖检查 | 已完成并验证 | `e7cbbfc` |
| D | 超大文件按领域拆分，提升局部性 | 已完成并验证 | `a8ca5d9` |
| E | 角色/权限标识集中到 `kernel/rbac`，并加双向一致性约束 | 已完成并验证 | `3478f8a` |
| F | `FirstNonEmpty` 去重，统一到 `kernel/text` | 已完成并验证 | `175b2b8` |
| G | 前端 `CatalogView`/`IAMView` 特征测试 | 已完成并验证 | `dcc9943` |
| H | 前端 `CatalogView`/`IAMView` 拆分为内聚面板组件 | 已完成并验证 | `23b1655` |
| I | 统一前端错误消息归一化 `errorMessage`，并加架构约束测试 | 已完成并验证 | `c1323d6` |
| J | 前端查询键收敛到 `api/queryKeys.ts` 单一注册表 | 已完成并验证 | `91c1a98` |
| K | `App.tsx` 外壳拆分：错误边界、侧栏、顶栏、命令面板、设备授权 | 已完成并验证 | `b381cf3` |
| L | 删除 `observability` 未使用的 logger 字段与构造函数 | 已完成并验证 | `2be0ace` |
| M | 显式声明 React Query 查询重试策略（行为不变） | 已完成并验证 | `b83b1bf` |
| N | ADR 0044：前端视图与缓存边界 | 已完成 | `docs/adr/0044` |
| O | 提取组件类型去重与无意义 memo 清理 | 已完成并验证 | `0e3b7a7` |
| P | `ConsumersView` 特征测试（消费者/绑定/密钥/MCP 沙箱） | 已完成并验证 | `17997dd` |
| Q | `ConsumersView` 571 → 214，拆出消费者、绑定、数据面沙箱组件 | 已完成并验证 | `b0a1b66` |
| R | `GovernanceView` 特征测试（候选审批、访问申请授权） | 已完成并验证 | `c89ce14` |
| S | `GovernanceView` 522 → 184，拆出队列页签、筛选栏、候选卡、申请卡 | 已完成并验证 | `ccbc32f` |
| T | CSV 列表解析与回退规则收敛到 `kernel/text`，并加架构约束 | 已完成并验证 | `d94aa18` |
| U | `IAMView` 用户/令牌流程下沉 `IAMUsersPanel`，并加 i18n 键一致性约束 | 已完成并验证 | `71b29d2` |
| V | 剩余 UI 文案（表头、必填徽标、审核/绑定标签、无障碍标签）收敛到 i18n | 已完成并验证 | `f543a95` |
| W | CLI 保留结构化 API 错误，删除对错误文本的子串匹配 | 已完成并验证 | `ed811bb` |
| X | `httpcontrol/routes.go` 认证/设备码流程下沉 `auth_handlers.go` | 已完成并验证 | `e0c9b3c` |
| Y | en/zh 语言数据与 i18n 初始化分离，降低并行编辑冲突 | 已完成并验证 | `5858d4a` |
| Z | 全局 API 访问日志（方法/路径/状态/耗时/trace，脱敏查询串与头部） | 已完成并验证 | `2ffc4c3` |
| AA | 危险操作按钮统一为 `btnDangerCls` / `btnDangerSmCls` | 已完成并验证 | `dfeae39` |
| AB | 统一查询失败态 `QueryError`（错误消息、trace ID、重试），接入全部路由视图 | 已完成并验证 | `3a2f8fc` |
| AC | 前端 W3C `traceparent` 透传；重试策略显式化（查询 3、变更 0） | 已完成并验证 | `098ae3d` |
| AD | OTLP 导出失败告警（marshal/请求/发送/非 2xx），不输出端点与载荷 | 已完成并验证 | `8563dc9` |
| AE | 环境维度收敛到 `kernel/environment`，并加环境字面量架构约束 | 已完成并验证 | `d1b7ab0` |
| AF | 发布前控制与日常操作：空库首位管理员引导、写入实际影响行数校验、目录/详情可见范围一致、草稿持久化、keyset 翻页、候选验收快照与零用例门禁、干净部署验收脚本 | 已完成并验证 | 未提交 |

## 已识别问题池

按优先级排序，每项注明证据与状态。

1. **[A][完成] `demo` 反向依赖 `internal/surface/httpcontrol`**：仅为 `HashPassword`。→ 已下沉 `internal/kernel/authn`。
2. **[A][完成] `idempotency` 依赖具体 `sqlstore`**：仅为方言与时间格式。→ 已下沉 `store/sqldialect` 与 `store`。
3. **[A][完成] `ops` 依赖具体 `sqlite` 获取 `MigrationStatus`**：→ 类型移入 `internal/store`。
4. **[B][完成] ID/随机串生成至少 4 套并存**：`httpx.RandomHex`、`governance.newRandomID`、`store.NewEventID`、多处内联 `crypto/rand`。→ 已统一到 `internal/kernel/ids`，旧实现全部删除。
5. **[C][完成] 18 个 `BASTION_*` 环境变量未写入文档**：→ 已补齐部署文档，并新增双向覆盖测试。
6. **[E][完成] 权限/角色字符串字面量重复**：→ 已集中到 `kernel/rbac`，并新增生产代码字面量禁令与目录一致性测试。
7. **[C][完成] 缺少导入边界自动检查**：→ 已新增 `internal/architecture` AST 测试，并约束 `crypto/rand` 使用范围。
8. **[D][完成] 超大文件按领域拆分**：`cli/platform_cmds.go`（2030）→ 配置/认证/API/目录/IAM/工单 6 文件；`sqlstore/store.go`（1525）→ 13 个实体文件；`httpcontrol/routes.go`（1534）→ 核心/工单/目录/消费者/IAM/组件与 Webhook/观测 8 文件；`governance/service.go`（973）→ 核心/草稿/评审/访问申请/发布/验收 6 文件。全部保持同包、零行为变更。
9. **[D][决策] `datasource/registry.go`（817）与 `engine/service.go`（773）不再拆分**：两者分别围绕连接池缓存与执行管线，内聚度高；按 Ousterhout 深模块原则，小于约 800 行的内聚文件拆分收益低于导航成本。
10. **[H][完成] 前端超大视图**：`CatalogView.tsx` 848 → 324，`IAMView.tsx` 703 → 479。拆出 `components/catalog/*`（目录栏、Hero 卡、申请表单、文档页签、绑定/申请活动）与 `components/iam/*`（矩阵、Webhook、策略），状态与查询仍由视图持有，纯展示组件显式传参。
11. **[F][完成] `FirstNonEmpty` 在 CLI 与 httpx 中重复实现**：→ 统一到 `internal/kernel/text`。
12. **[I][完成] 前端错误消息归一化重复 28 处**：`err instanceof Error ? err.message : String(err)` 散落在 10 个文件。→ 收敛到 `api/client.ts` 的 `errorMessage`，并新增 `test/architecture.test.ts` 禁止重复实现。
13. **[J][完成] 前端查询键字面量重复**：`["apis"]`、`["consumers"]`、`["accessRequests"]` 等既用于 `useQuery` 又用于 `invalidateQueries`（约 60 处），跨视图失效靠字符串约定。→ 已收敛到 `api/queryKeys.ts`（静态键 + 参数化键 + `*All` 前缀），并用架构测试禁止裸字面量。
14. **[AA][完成] UI 组件与设计系统**：`components/ui.tsx` 已提供 Badge/Panel/PageHeader/NoticeBanner/EmptyState 与按钮类，但危险操作按钮仍有 12 处手写样式、4 种尺寸变体。→ 新增 `btnDangerCls` 与 `btnDangerSmCls`，迁移 8 个组件；状态横幅、图标按钮与状态色不属危险操作，保持原样。
15. **[AB][完成] 前端查询错误展示**：所有 `useQuery` 均未处理 `isError`，列表请求失败会退化为空态，与「无数据」不可区分。→ 新增共享 `QueryError`：展示首个失败查询的消息与 trace ID，一键重试全部失败查询；接入 Overview/Catalog/Consumers/Datasources/Components/Observability/Studio/Governance/IAM 九个视图。
16. **[AC][完成] 重试策略**：原先依赖 React Query 隐式默认（查询重试 3 次），仅 session 显式 `retry: false`。→ `main.tsx` 显式声明查询 `retry: 3`、变更 `retry: 0`；查询均为幂等 GET，写操作不自动重试。
17. **[AC][完成] 日志与可观测性**：前端仅错误边界 `console.error`；`BastionApiError.traceId` 未展示或上报，客户端未向服务端传递 trace/关联 ID。→ `apiFetch` 为每次调用生成 W3C `traceparent`，后端错误载荷缺失时从响应头回填 `traceId`；`QueryError` 展示 trace ID。后端新增全局访问日志（Z 批）。
18. **[K][完成] `App.tsx`（782 → 379）**：拆出 `components/app/*`：`ViewErrorBoundary`、`Sidebar`、`TopBar`、`CommandPalette`（自有查询与焦点陷阱）、`DeviceAuthCard`（自有授权状态），共享 `NavItem`/`NavGroup` 类型。会话门控、标签路由与缓存失效仍留在 Shell。命令面板焦点陷阱特征测试继续通过。
19. **[L][完成] `observability.Exporter` 死代码**：`logger` 字段从未读取，`NewLogger()` 仅用于填充它。→ 删除字段、构造函数与 `NewExporter` 的 logger 参数，调用方同步更新；构建与全部 141 个 Go 测试通过。
20. **[AD][完成] OTLP 导出失败静默**：`emitBatch` 对 marshal/请求/响应错误直接返回或忽略，导出的批处理失败无日志、无指标。→ 导出保持 best-effort，但对 marshal/请求/发送/非 2xx 统一 `slog.Warn`，不记录端点或载荷；新增拒绝批次测试。
21. **[N][完成] 前端边界缺少成文决策**：批次 H–M 确立了视图/展示组件分工、缓存键注册表与错误归一化约束。→ 新增 `docs/adr/0044-frontend-view-and-cache-boundaries.md`，供并行开发遵循。
22. **[P][Q][完成] `ConsumersView`（571）缺少行为基线且过大**：→ 先补 3 个特征测试（渲染、创建消费者、签发密钥与 MCP 沙箱调用），再拆为 `components/consumers/*`：消费者列表与凭据、绑定管理、数据面沙箱（沙箱状态与请求逻辑内聚，仅 token 受控）。视图降至 214 行。
23. **[R][S][完成] `GovernanceView`（522）缺少行为基线且过大**：→ 先补 3 个特征测试（候选风险/验收渲染、带评论审批、访问申请授权），再拆为 `components/governance/*`：队列页签、筛选/搜索栏、候选卡、申请卡、共享状态徽标与类型。视图降至 184 行，审批副作用仍由视图的 `act` 统一处理。
24. **[T][完成] CSV 列表解析与字符串回退规则重复**：`cli.parseCommaList`（7 个调用方）、`config.splitCSVEnv`、数据面 `fields` 参数、CORS 白名单各自实现「按逗号切分、逐项 trim、丢弃空项」；`engine.defaultStr` 与 `kernel/text.FirstNonEmpty` 语义相同（F 批遗漏）。→ 新增 `text.SplitCSV` 与单元测试，全部调用方迁移并删除本地实现；`defaultStr` 替换为 `FirstNonEmpty`。新增架构测试禁止内联 `strings.Split(x, ",")`，仅允许 `kernel/text` 与两个协议特例（X-Forwarded-For 顺序链、If-None-Match 弱比较）。
25. **[U][完成] `IAMView` 仍承担用户表单与令牌抽屉**：拆分矩阵/Webhook/策略后，视图仍持有 8 个用户表单状态、4 个令牌状态及对应查询/变更（480 行）。→ 新增 `components/iam/IAMUsersPanel`，内聚用户列表、创建/更新、启停、个人令牌签发/吊销；视图保留页签、共享查询与通知。视图降至 216 行。同时新增 en/zh 翻译键一致性测试，防止两种语言键集合漂移。
26. **[V][完成] 面板内仍有硬编码英文文案**：拆分后的 Catalog/IAM/Governance/Overview 面板中，表头（Name、Type、Rule、Field、Policy、Permission、API、Endpoint、Kind、Release）、必填/可选徽标、审核人/绑定/ID 标签以及导航与筛选器的 `aria-label` 未走 i18n，中文界面会残留英文。→ 新增对应 en/zh 键并迁移；协议令牌（Authorization、Idempotency-Key、HTTP 方法、HMAC-SHA256）与示例占位符保持原样。
27. **[W][完成] CLI 用错误文本判断 404**：`apiClient.do` 把结构化错误渲染成字符串，`api diff` 再对 `"BASTION_NOT_FOUND"`/`"HTTP 404"` 做子串匹配，错误契约经字符串往返后退化。→ 新增 `apiError` 保留 status/code/message/hint，`Error()` 输出格式不变；调用方改用 `errors.As` + `berr.CodeNotFound`/`http.StatusNotFound` 判断。
28. **[X][完成] `httpcontrol/routes.go` 混合路由装配与会话认证**：624 行中同时包含 Handler 构建、路由挂载、Bearer/Cookie 认证、登录/登出、设备码授权流程，修改认证逻辑需在路由文件中定位。→ 认证与设备码流程移至 `auth_handlers.go`（276 行），`routes.go` 保留装配与端点包装（360 行），同包零行为变更。
29. **[Y][完成] 单一语言文件 979 行**：英文与中文资源对象在同一文件，双语并行修改必然冲突，初始化逻辑也混在数据中。→ 拆分 `src/i18n/en.ts`、`zh.ts` 与 `index.ts`（52 行初始化）；键一致性测试继续覆盖两个 bundle。
30. **[AE][完成] 环境名归一化分散**：写工单自行校验、`GetOrBuildOpenAPI` 静默回退 `prod`、访问申请接受任意字符串、存储与引擎只把空串回退且不 trim/lower，大小写环境可能查不到同一发布。→ 新增 `kernel/environment`（`Normalize`/`Default`/`Valid` 与常量），迁移 catalog、contract、sqlstore 读写与过滤、governance、HTTP/MCP 入口、策略校验与写工单；新增 AST 约束禁止新的 `env = "prod"` 式字面量默认。
31. **[AF][完成] 干净安装后前端构建失败**：`@types/node` 仅由历史 `node_modules` 偶然提供，`npm ci` 后 `tsc -b` 因 `src/test/architecture.test.ts` 引用 `node:fs`/`node:path`/`process` 报错。→ 将 `@types/node@^22` 加入 devDependencies；在全新目录执行 `npm ci && npm run build` 验证通过。
32. **[AF][完成] 空库没有受控的首位管理员入口**：账号表为空时无人能登录。→ 新增 `BASTION_BOOTSTRAP_ADMIN_*` 一次性引导：仅当账号表为空时创建 `platform-admin`，密码至少 12 位，已有账号时忽略并告警；补充部署文档、单元测试与 `make acceptance` 全链路验收脚本。
33. **[AF][完成] 写入审批只校验估算行数**：执行器按 EXPLAIN 估算值验票，实际 `RowsAffected` 可能远超票据上限。→ `WriteTicketVerifier` 返回票据授权上限；`ExecuteWrite` 在提交前比较实际影响行数与授权上限（无票据时为批量阈值），超限回滚；`UPDATE ... RETURNING` 使用带上限的收集器，避免无界缓冲。
34. **[AF][完成] 目录与详情定义可见范围不一致**：`GET /apis` 对仅 `api:read` 的调用方返回完整 `definition`，详情却脱敏。→ 列表改为 actor 感知，仅 `api:edit/approve/activate` 返回定义与草稿；详情同时清除草稿字段；新增 HTTP 测试覆盖 viewer 与 author 两种视角。
35. **[AF][完成] 草稿保存成功但重开读不回 SQL**：`SaveAPIDraft` 只写元数据，定义未持久化；前端也只从发布版本加载。→ 迁移 `0010` 增加 `apis.draft_definition_json/draft_updated_by/draft_updated_at`，新增 `Store.SaveAPIDraft`，列表/详情返回草稿，前端优先加载草稿并在保存后失效详情缓存。
36. **[AF][完成] 部分列查询无法翻页**：字段护栏移除 `orderBy` 列后，游标从脱敏行提取失败，`truncated` 却无 `nextCursor`。→ 在列安全的前提下回退到原始结果行提取游标；新增引擎测试。
37. **[AF][完成] 候选验收用例未固化且零用例判通过**：候选只保存当前 API 用例，重跑会读取最新草稿；空用例直接 `Passed: true` 并允许激活。→ 迁移 `0010` 增加 `candidates.acceptance_cases_json`，提议时快照；`runAcceptance` 对零用例返回失败与原因；激活要求存在通过的验收报告；新增快照与门禁测试。

## 已裁决事项

原「待确认事项」中的六项均可在既有约束内确定，已全部实施（批次 Z–AE）：

- 危险操作统一两档尺寸（常规 `btnDangerCls`、紧凑 `btnDangerSmCls`），样式集中可改。
- 查询失败展示共享 `QueryError`，包含错误消息、trace ID 与重试；不改变空态语义。
- 前端为每次 `apiFetch` 生成 `traceparent`，错误 trace ID 优先取载荷、否则取响应头。
- OTLP 保持 best-effort，失败仅告警，不重试、不阻塞请求。
- 查询（幂等 GET）重试 3 次，变更（非幂等写）重试 0 次。
- 环境统一 trim + 小写；空值默认 `prod`；策略与写工单继续白名单校验，未知值不再静默当作 `prod`（仅 OpenAPI 构建保留原回退）。

## 本轮收敛结论

后端高价值治理项已收敛：分层依赖、ID/随机数、角色/权限词汇、配置文档、重复字符串与 CSV/回退工具、CLI 结构化错误、五个超大文件均已处理，并由 `internal/architecture` 测试持续约束（导入边界、`crypto/rand`、权限字面量、逗号切分、环境字面量）。前端已完成行为基线、`CatalogView`/`IAMView`/`App`/`ConsumersView`/`GovernanceView` 拆分、错误消息归一化、查询键注册表、IAM 用户/令牌面板下沉、i18n 文案与语言文件分离；全部路由视图已低于 400 行（最大 `ComponentsView` 359），关键视图均具备特征测试。设计系统、查询失败态、重试策略、trace 透传、OTLP 失败告警与 API 访问日志均已落地，环境维度收敛到 `kernel/environment`，不再存在待裁决的高价值治理项。

## 验证记录

| 批次 | 命令 | 结果 |
| --- | --- | --- |
| A | `gofmt -l cmd internal` | 无输出 |
| A | `go build ./...` / `go vet ./...` | 通过 |
| A | `go test ./...` | 全部包通过（app 包需先构建 `web/dist`，已从主仓复制构建产物） |
| A | `CGO_ENABLED=1 go test -race ./internal/store/... ./internal/surface/httpcontrol ./internal/surface/ops` | 通过 |
| B | `go build ./...` / `go vet ./...` | 通过 |
| B | `go test ./internal/governance/... ./internal/store/... ./internal/surface/... ./internal/observability ./internal/kernel/... ./internal/engine ./internal/app ./internal/cli` | 通过 |
| C | `go test ./internal/architecture/` | 3 项约束测试通过 |
| D | `go build ./...` / `go vet ./...` / `go test ./...` | 全部包通过 |
| D | `CGO_ENABLED=1 go test -race ./internal/governance ./internal/store/... ./internal/surface/httpcontrol ./internal/cli ./internal/engine` | 通过 |
| D | 函数数量对比（拆分前后） | `platform_cmds` 31、`httpcontrol` 64、`sqlstore` 135、`governance` 34，均无丢失 |
| E | `go build ./...` / `go vet ./...` / `go test ./...` | 全部包通过 |
| E | `go test ./internal/architecture/ ./internal/governance/` | 权限字面量禁令与目录一致性测试通过 |
| F | `go build ./...` / `go vet ./...` / `go test ./...` | 全部包通过 |
| G | `npx vitest run` | 5 个文件、15 个测试通过 |
| H | `npx tsc --noEmit` / `npx vitest run` | 类型检查通过；15 个测试通过 |
| I | `npx tsc --noEmit` / `npx vitest run` | 类型检查通过；16 个测试通过（含架构约束） |
| J | `npx tsc --noEmit` / `npx vitest run` | 类型检查通过；17 个测试通过（含查询键约束） |
| K | `npx tsc --noEmit` / `npx vitest run` | 类型检查通过；17 个测试通过（含命令面板焦点行为） |
| L | `gofmt -l` / `go build ./...` / `go vet` / `go test ./...` | 无格式问题；141 个测试、45 个包全部通过 |
| M | `npx tsc --noEmit` / `npx vitest run` | 类型检查通过；17 个测试通过 |
| 最终 | `go build ./...` / `go vet ./...` / `go test ./...` / `npm run build` | 141 个测试、45 个包通过；生产前端构建通过 |
| 最终 | `CGO_ENABLED=1 go test -race ./internal/observability ./internal/app` | 8 个测试通过（gcc 15.2.0） |
| P | `npx vitest run src/test/ConsumersView.test.tsx` | 3 个测试通过 |
| Q | `npx tsc --noEmit` / `npx vitest run` / `npm run build` | 类型检查通过；20 个测试通过；生产构建通过 |
| R | `npx vitest run src/test/GovernanceView.test.tsx` | 3 个测试通过 |
| S | `npx tsc --noEmit` / `npx vitest run` / `npm run build` | 类型检查通过；23 个测试通过；生产构建通过 |
| T | `gofmt -l` / `go build ./...` / `go vet ./...` / `go test ./...` | 无格式问题；构建与 vet 通过；154 个测试、45 个包全部通过 |
| U | `npx tsc --noEmit` / `npx vitest run` / `npm run build` | 类型检查通过；25 个测试通过；生产构建通过 |
| V | `npx tsc --noEmit` / `npx vitest run` / `npm run build` | 类型检查通过；25 个测试通过（含 en/zh 键一致性）；生产构建通过 |
| W | `gofmt -l` / `go build ./...` / `go vet ./...` / `go test ./...` | 无格式问题；构建与 vet 通过；154 个测试、45 个包全部通过 |
| X | `gofmt -l` / `go build ./...` / `go vet ./...` / `go test ./...` | 无格式问题；构建与 vet 通过；154 个测试、45 个包全部通过 |
| Y | `npx tsc --noEmit` / `npx vitest run` / `npm run build` | 类型检查通过；25 个测试通过；生产构建通过 |
| 最终 | `gofmt -l cmd internal` / `go build ./...` / `go vet ./...` / `go test ./...` | 无格式问题；构建与 vet 通过；154 个测试、45 个包全部通过 |
| 最终 | `CGO_ENABLED=1 go test -race ./internal/surface/httpcontrol ./internal/cli ./internal/engine ./internal/config ./internal/kernel/text ./internal/architecture` | 34 个测试、6 个包通过（gcc 15.2.0） |
| 最终 | `npx tsc --noEmit` / `npx vitest run` / `npm run build` | 类型检查通过；25 个测试、8 个文件通过；生产构建通过 |
| Z | `go test ./internal/surface/httpx/ ./internal/app/` | 9 个测试通过（访问日志含查询串/凭据脱敏与运维路径跳过） |
| AB/AC | `npx tsc --noEmit` / `npx vitest run` | 类型检查通过；29 个测试、10 个文件通过（含 QueryError 与 traceparent） |
| AD | `go test ./internal/observability/` | 2 个测试通过（含 OTLP 拒绝批次告警） |
| AE | `gofmt -l cmd internal` / `go build ./...` / `go vet ./...` / `go test ./...` | 无格式问题；构建与 vet 通过；161 个测试、46 个包通过 |
| AE | `CGO_ENABLED=1 go test -race ./internal/engine/... ./internal/governance/... ./internal/store/sqlstore ./internal/kernel/environment` | 65 个测试、10 个包通过（gcc 15.2.0） |
| Z/AC | 实际启动 server，请求 `/api/v1/apis?token=...` 并带 `traceparent` | 401 响应回显 `traceparent` 与 `X-Bastion-Trace-Id`；访问日志含方法/路径/状态/耗时/trace_id，查询串与凭据未出现 |
| AF | `gofmt -l cmd internal` / `go build ./...` / `go vet ./...` | 无格式问题；构建与 vet 通过 |
| AF | `CGO_ENABLED=0 go test -p 1 -count=1 ./...` | 166 个测试、46 个包全部通过 |
| AF | `CGO_ENABLED=1 go test -race ./internal/governance/... ./internal/engine/... ./internal/app/... ./internal/surface/httpcontrol/... ./internal/store/...` | 97 个测试、19 个包通过（gcc 15.2.0） |
| AF | 全新目录 `npm ci && npm run build` | 干净安装后 `tsc -b` 与 Vite 生产构建通过 |
| AF | `npm --prefix web run typecheck` / `npm --prefix web test` | 类型检查通过；29 个测试、10 个文件通过 |
| AF | `make acceptance`（脚本：npm ci → build → go build → 空库启动 → `/auth/login` → `/auth/session` → `/api/v1/apis`） | 通过：`authenticated as admin roles: platform-admin` |

## 约束（后续批次必须遵守）

- 新抽象必须同时迁移全部调用方，并删除被替代实现；禁止保留新旧并行路径。
- 每个抽象做删除测试：删掉它是否只是把代码挪回调用点？若是则不引入。
- 不为减少行数牺牲可读性；不合并语义不同的概念；不做无意义的目录搬迁。
