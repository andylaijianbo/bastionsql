# 架构熵治理第二轮（2026-12-17 起）

分支：`arch/entropy-2026-12b`（worktree `../bastionsql-entropy-b`）
基线：`c35657c`，即主仓 `0805b23` 加主工作区当时全部未提交改动（不含 `.claude/`）的快照。
上一轮记录见 [README.md](README.md)。

本轮聚焦快照中新增的工作台能力：工作流 API、晋级与发布批次、授权复核、影响与血缘分析、调用趋势、应用冒烟，以及 CLI 的 project/context/consume/observe 命令。

## 基线验证

| 命令 | 结果 |
| --- | --- |
| `npm ci && npm run typecheck && npm test && npm run build`（web） | 通过，10 个文件、34 个测试 |
| `go build ./...` / `go vet ./...` / `go test -p 2 ./...` | 通过（需先构建 `web/dist`） |
| `gofmt -l cmd internal` | `governance/acceptance.go` 未格式化，已在 `dce60ca` 修正 |

## 批次

| 批次 | 内容 | 状态 | Commit |
| --- | --- | --- | --- |
| 2A | gofmt `acceptance.go` | 完成 | `dce60ca` |
| 2B | 前端环境集合单一来源：`releaseEnvironments`、`EnvironmentOptions`、`isPromotionSource`；删除 `StudioEnv`；Go `environment.All()` 与前端列表跨语言一致性测试；前端架构测试补查询键/错误归一化漏检 | 完成 | `ef931d1` |
| 2C | 调用通道/结果/合成身份收敛到 `store/invocation.go`；三处流量过滤改为两个命名口径（排除编排调试、排除冒烟）；删除从未写入的 `deny`；AST 约束 | 完成 | `4c7850e` |
| 2D | 删除 `SetAPIActiveRelease` 与 4 个无调用 `Can*`；`GrantFingerprint` 用 `hash.SHA256Hex`（输出不变）；`batchItemError` 保留错误详情 | 完成 | `5dc7e79` |
| 2E | 引擎与绑定缓存统一用 `ActiveAt`；授权复核两个 30 天规则命名；`retain/revoke/remind` 常量 | 完成 | `d7b8b0f` |
| 2F | 血缘复用 app 预热的 SQL 分析器；导入规则禁止 surface 依赖 `kernel/sqlast` | 完成 | `db2027e` |
| 2G | 候选、评审决策、访问申请状态常量 `store/states.go`（两组分开）；AST 约束 | 完成 | `b81383e` |
| 2H | 趋势查询键移出 `["invocations"]` 前缀，避免每个事件重算聚合；`PassBadge`；徽标与表头 i18n | 完成 | `bd4622c` |
| 2I | 日期格式化收敛到 `i18n/format.ts`，随语言切换；架构约束禁止散落 `toLocale*` | 完成 | `f2a84cb` |
| 2J | CLI：`parseParamsFlag`（`api debug` 不再丢大整数精度）、`decodeExactJSON`、`defaultServer`、`render` 无表格函数时回退 JSON | 完成 | `ffd4020` |
| 2K | `contract.CompileStored` 替换 9 处「解码+编译」与 `releasedContract` | 完成 | `bc5df9e` |
| 2L | `contract.ParseWorkflowRef` / `WorkflowConfig.Refs`：校验、执行、影响分析共用引用语法 | 完成 | `0e5a8d4` |
| 2M | `Service.requireAny` 替换 12 处权限样板，错误带 `details.required` | 完成 | `1676152` |
| 2N | 前端 `api/promotion.ts`：生产数据源过滤与上游头部解析共用（线上格式不变） | 完成 | `2764244` |
| 2O | 发布批次风险 JSON 由 governance 解释；`GET /release-batches` 经由 governance；`releaseBatch` 去重 | 完成 | `f341b3b` |
| 2P | 续期冲突由存储层映射为 `store.ErrRenewalPending`，governance 不再匹配驱动错误文本 | 完成 | `75848d4` |
| 2Q | 被核对的审计动作、`ReleaseRef`、回滚候选 ID 收敛到 `store/audit_actions.go`；写入方、核对 SQL、`X-Bastion-Expected-Release` 校验共用 | 完成 | `cfa23a4` |
| 2R | 调用日志管线移出 `engine/service.go`（938 → 723 行），声明集合前后一致 | 完成 | `69b44fb` |
| 2S | `DefinitionDiff` 移到 `components/`，消除 components→views 依赖并加约束 | 完成 | `53091c1` |
| 2T | 前端 `apiKinds` 单一来源；Go 测试校验与 `contract.CapabilityKind` 一致 | 完成 | `f0d4d97` |
| 2U | `client.ts` 不再反向导入 `workbench.ts`；约束 `client.ts` 只依赖叶子模块 | 完成 | `c40e997` |
| 2V | `dataPlaneBase`、`releaseRef`、`mcpInvokeCall` 收敛到 `api/releaseRequest.ts` | 完成 | `a701e90` |
| — | ADR 0045：持久化词汇的唯一来源与前端镜像 | 完成 | 见 `docs/adr/0045` |
| 2W | 独立复审修正：`--params` 重新拒绝尾随内容（2J 引入的回归）；`contract.DecodeStored` 收尾 6 处解码；剩余字面量；删除 `CanEditDraft`；架构测试补强（outcome、`smoke-*` 前缀、`=STATE` 查询串、AST 收集 `CapabilityKind`、api 叶子模块）；徽标空格 | 完成 | `72db1f5` |
| 2X | `Notice` 类型替换 14 处内联通知类型（含 `StudioBanner`）；架构约束 | 完成 | `7be2195` |
| 2Y | 前端 `text.ts splitCSV` 替换 5 处逗号切分；架构约束（`BindingsPanel` 输入中保留原样为例外） | 完成 | `72ee5eb` |
| 2Z | `isNumericParamType` / `jsonSchemaType`、`isWorkflowStepCandidate`、`grantExpiryNoticeDays`（与导出的 `governance.GrantExpiryNoticeDays` 跨语言校验） | 完成 | `ab71a01` |
| 2AA | `RunExample`、`DebugRunResult` 由 API 类型派生 | 完成 | `efb6238` |
| 2AB | `api/queries.ts`（`queryOptions`）统一 6 组共享查询的键与请求，替换 24 处；架构约束 | 完成 | `c4e4313` |
| 2AC | `affectedKeys` / `invalidateAreas`：领域事件与 5 处变更后刷新共用命名分组 | 完成 | `a5d54ff` |
| 2AD | 导航分组移到 `components/app/navigation.tsx`；`App.tsx` 422 → 379 行 | 完成 | `3895220` |
| 2AE | 目录页代码片段与 MCP schema 生成移为纯函数 `components/catalog/snippets.ts`；`CatalogView` 403 → 353 行 | 完成 | `155c1c5` |
| 2AF | 前端 `candidateStates` / `accessRequestStates` 类型化状态，`isOpenCandidate`；Go 测试按前缀收集 `store/states.go` 常量比对。同时修复 `ab71a01` 漏掉的 `governance` 导入（该提交上架构测试包无法编译） | 完成 | `b06b9af` |
| 2AG | CLI `context set` / `use` 支持 `-o json/yaml` | 完成 | `f73ca32` |
| 2AH | 删除无调用的 `getCsrfToken`、`api.getReadyz`；`tableQueryDraft` 不再导出 | 完成 | `7ff7977` |
| 2AJ | 页面级面板移到 `views/<area>/`（`GrantReviewPanel`、`ReleaseBatchesPanel`、`InvocationTrendsPanel`，以及扫描漏掉的 `IAMUsersPanel`）；`useBindingPreview` 移到 `hooks/`，`GrantedFields` 独立成文件；ADR 0044 修订；架构测试限定 components 只能按需加载单条详情 | 完成 | 见下一提交 |
| 2AK | 候选提案（单个与批次）的 `candidate.proposed` 审计在 `CreateCandidate` / `CreateReleaseBatch` 的同一事务内写入；`MissingGovernanceAudit` 核对每个候选的提案事件；governance 只发布领域事件 | 完成 | 见下一提交 |
| 2AI | CLI 上下文环境只填充默认值为空的 `--env`（各类 `ls` 过滤）；有自身默认值的命令（`api debug` 默认 dev、`propose` 默认 prod 等）不再被覆盖；`context set` 仅在显式传 `--environment` 时保存环境；全部 `--env` 值在 `applyContextEnv` 统一校验，删除 `consume` 的单独校验 | 完成 | 见下一提交 |

## 独立复审

由未参与改动的代理审查 `c35657c..3d0305c` 全部提交，发现并已修复（2W）：1 处行为回归（`--params` 接受 `{"id":1} {"id":2}`）、2 处迁移不完整、4 处架构测试过弱、1 处 UI 缺空格及若干整理项。保留并已在提交说明披露的 UI 变化：日期不再显示秒；环境下拉按 dev/test/prod 排序。

## 最终验证

| 命令 | 结果 |
| --- | --- |
| `gofmt -l cmd internal` / `go vet ./...` | 无输出 |
| `go test -p 2 -count=1 ./...` | 200 个测试、46 个包通过（截至 `7ff7977`） |
| `CGO_ENABLED=1 go test -race`（engine、governance、store、app、httpcontrol、cli） | 16 个包通过，无数据竞争（gcc 15.2.0） |
| `npm run typecheck` / `npx vitest run` / `npm run build` | 通过；42 个测试、10 个文件（截至 `7ff7977`） |

## 合并说明

2026-12-17 已合并：确认主工作区内容树与快照 `c35657c` 相同（`e6d61c8…`）后，把主工作区改动存入 `stash@{0}`（"backup: main WIP before merging arch/entropy-2026-12b"）作备份，`main` 由 `0805b23` 快进到 `409c91a`。合并后在主仓重跑：`npm ci` / typecheck / 43 个 vitest / 生产构建通过，`gofmt` / `go vet` 无输出，`go test` 202 个测试、46 个包通过。

回退方式：`git reset --hard 0805b23` 后 `git stash pop`。确认无误后可删除该 stash 与 worktree `../bastionsql-entropy-b`。

## 问题池

状态：`待办` / `进行中` / `完成` / `待确认`（需要产品决策）。证据行号以基线为准。

### 后端

1. **[完成 2C] 调用通道/结果词汇跨三层散落，且有真实缺陷**。通道 `http`/`mcp`/`smoke-*`/`workflow-step`/`acceptance-step`/`workflow-debug` 在 engine 写入、sqlstore 与 governance 读取；三处「真实流量」过滤口径不同（`sqlstore/grant_review.go:13` 排除 `smoke-*`，`invocation_store.go:73` 与 `trends.go:17` 只排除 debug/acceptance，`trends.go:18` 另写 `acceptance-runner`）。`trends.go:32` 匹配 `'deny'`，引擎实际写 `denied`。
2. **[评估后保留，见下] 两套契约差异引擎**：`release_flow.go:13 evaluateImpact`（原始定义）与 `impact.go:127 ImpactReport.compare`（编译后 IR）结论不一致；`cli/cmd_api.go:390` 是第三套。
3. **[评估后保留，见下] 法定票数计算两次**：`sqlstore/api_store.go:239-253`（SQL，精确策略哈希，不排除提议人）与 `review_flow.go:102-118`（Go，空策略通配、排除提议人、ChangesRequested 否决）。存储层可能标记 APPROVED 而激活时拒绝。
4. **[完成 2K] 发布 JSON 解码+编译重复 19 处**；`engine.compileRelease`、`releasedContract`、`CompiledCatalog` 已有能力未被复用。
5. **[部分完成 2L：引用语法已统一；「调用 X 的工作流」两处遍历目的不同（血缘按表、影响按契约变更），保留] 工作流引用解析三套**（`contract/workflow.go:72`、`engine/workflow.go:23`、`workflow_impact.go:147` 字符串拼接）；「调用 API X 的工作流」计算两次（`lineage.go:79`、`workflow_impact.go:94`）。
6. **[完成 2Q/2AK] 审计写入三种方式**；`MissingGovernanceAudit` 重新手写 9 个动作名与发布引用格式。
7. **[完成 2O] 存储层解析治理 JSON**：`sqlstore/release_batch.go:52-76` 影子定义 `CandidateRiskBundle` 并生成展示文本；`GET /release-batches` 绕过 governance。
8. **[完成 2F] 第二个 SQL 分析器**：`httpcontrol/workbench.go:17` 新建 `sqlast.NewAnalyzer`，而 `app.Analyzer` 已构建并预热。
9. **[完成 2E] `ActiveAt` 未全面采用**：`engine/service.go:414-419`、`engine/catalog.go:437,446` 内联判断且过期边界相反。
10. **[完成 2P；两处构建语义不同，保留] 访问申请构建两处**（`access_flow.go:17`、`my_apps.go:80`），环境处理不同；`my_apps.go:108` 用错误文本匹配索引名判断冲突。
11. **[完成 2M] 权限检查样板 13 处、4 种文案**；部分检查只在 surface 层。
12. **[完成 2E/2G；变更码随问题 2 处理] 无常量字面量**：候选状态约 18 处（含 SQL）、授权复核决策、变更码、30 天窗口 5 处。
13. **[完成 2D] 绕过规范工具**：`batchItemError` 丢失错误详情；`store.GrantFingerprint` 手写 sha256。
14. **[完成 2D] 死代码**：`Store.SetAPIActiveRelease`（0 调用）、`governance/rbac.go` 中 4 个 `Can*`（0 调用）、`UpdateCandidateState` 不可达分支。
15. **[完成 2R；分派分支保留，见下] 体量**：`engine/service.go` 938 行，`ExecuteConsume` 181 行，工作流分派重复（`service.go:498-503`、`630-644`）。

### 前端与 CLI

16. **[完成 2V] 数据面调用在两处构造**（`CatalogView.tsx:184-250`、`DataPlaneSandbox.tsx:89-118`），`dataPlaneBase` 计算三次。
17. **[完成 2N] 晋级逻辑复制**：`ReleasesPanel.tsx` 与 `ReleaseBatchesPanel.tsx` 的头部 JSON 校验、prod 数据源过滤、`targetUpstream` 构造。
18. **[完成 2H；`OBO`、`Python` 为协议/语言名保留] 新组件中的硬编码英文文案**：`InvocationTrendsPanel`、`DataPlaneSandbox`、`CandidateCard`、`ReleaseBatchesPanel`、`SandboxMock`、`SandboxCaseForm`、`SqlPanel`。
19. **[完成 2I] 日期格式化 12 处内联 `toLocale*`**，9 处忽略 `i18n.language`。
20. **[完成 2U：环已消除；类型整体迁出 `client.ts` 只是搬家，不做] `client.ts` 822 行且与 `workbench.ts` 互相导入**；类型移至 `api/types.ts`。
21. **[完成 2H；`traceInvocations` 为精确查询、代价低，保留在前缀下] `trends`/`traceInvocations` 查询键位于 `["invocations"]` 前缀下**，每个服务端事件都会让趋势面板重算。
22. **[完成 2T] API kind 列表重复**（`client.ts:187`、`studio/types.ts:11`、`CatalogDirectoryRail.tsx:60`、`NewApiPanel.tsx:62-65`）。
23. **[完成 2J] CLI 辅助函数重复**：`--params` 两种解析（数字精度不同）、`UseNumber` 解码重复、默认服务器地址硬编码两处、`render` 无表格函数时崩溃。
24. **[完成 2AI，按确认结论：只覆盖默认值为空的 `--env`] CLI `--env` 默认值与上下文覆盖**：14 个 `--env` 有 5 种默认策略；`context set` 总会保存环境，`selectContext` 会覆盖未显式传入的 `--env`，导致默认 dev 的 `api debug` 实际跑 prod、「不过滤」的 `ls` 变成仅 prod。需要确认上下文环境应覆盖哪些命令。
25. **[完成 2S/2AJ] 组件自取数据**：7 个 components/* 自行 `useQuery`；`CandidateCard` 从 views 导入 `DefinitionDiff`（唯一的 components→views 运行时依赖）。

## 评估后保留（不改）

- **问题 2 两套差异引擎**：`evaluateImpact` 比较原始定义，输出风险等级、审批角色与策略规则命中（SQL、数据源、上游、限额、OBO、行级范围）；`ImpactReport.compare` 比较编译后 IR，输出对调用方的兼容性与权限变化（路由、工具名、参数形状、字段投影）。两者只在字段可见性比较上重叠，目的与输出不同，合并会把策略判定与调用方兼容性耦合。工作流输出字段移除不进 `RemovedFields`，因为工作流变更已由 `RISK_WORKFLOW_CHANGED` 计入风险。CLI `api diff` 比较本地与线上 JSON 文本，是第三种用途。
- **问题 3 法定票数两处计算**：`ReviewCandidate` 在写入投票的事务内计算并推进状态（快速路径）；`validatedCandidate` 在激活时按当前策略、职责分离与否决规则重新校验（权威判定）。两者只在运行中切换 `AllowSelfApproval` 或策略为空时出现差异，差异方向是「标记已批准但激活被拒」，不会放行。保留双重校验。
- **问题 15 工作流分派**：`ExecuteConsume` 与 `ExecuteDebug` 各 4 行的分支，构造的父请求不同，抽取后只是转发层。已把调用日志管线移出 `service.go`（938 → 723 行）。
- **问题 10 访问申请两处构建**：新申请校验字段与限流，续期沿用现有绑定并校验到期时间与归属，语义不同不合并；错误文本匹配已改为存储层哨兵错误（2P）。
- **`OBO`、`Python`、`HTTP`** 等协议/语言名不进 i18n。

## 待确认事项

- ~~问题 24 CLI 上下文环境覆盖范围~~：2026-12-17 确认「只覆盖默认值为空的命令」，已在 2AI 实施。
- ~~问题 6~~：2026-12-17 授权按最合适方式处理，已在 2AK 实施：提案审计改为事务内写入并纳入核对。访问申请的「提交」仍是事务外 best-effort 审计（它的「决定」已在事务内并被核对），未改。原记录：**提案审计是否要求同事务**：激活、回滚、评审、访问决策、吊销、授权复核在业务事务内写审计，并被 `MissingGovernanceAudit` 核对；单个与批次候选提案（`draft_flow.go` 的 `auditPublish`、`release_batch.go:81`）在提交后 best-effort 写审计，`candidate.proposed` 也不在核对集合中。若提案须与其他治理动作同等可追溯，需要让 `CreateCandidate` / `CreateReleaseBatch` 接收审计明细并在事务内写入，同时把提案加入核对。需确认是否提升提案审计等级。
- ~~问题 25~~：2026-12-17 确认按建议处理，已在 2AJ 实施（见 ADR 0044 修订）。原记录：**组件自取数据与 ADR 0044 冲突**：ADR 0044 规定 `components/*` 不发请求，但 `GrantReviewPanel`、`ReleaseBatchesPanel`、`InvocationTrendsPanel`、`ColumnImpact`、`BindingFieldScope`、`SandboxMock`、`CandidateCard` 自行 `useQuery`。两种收敛方式：（a）把页面级面板移到 `views/<area>/`，维持 ADR；（b）修订 ADR，允许「自带数据的功能面板」并约定它们只读自己的查询键。建议（a），但涉及目录调整，需确认。`DefinitionDiff` 的 components→views 依赖已消除（2S）。
