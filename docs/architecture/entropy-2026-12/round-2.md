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

## 问题池

状态：`待办` / `进行中` / `完成` / `待确认`（需要产品决策）。证据行号以基线为准。

### 后端

1. **[待办] 调用通道/结果词汇跨三层散落，且有真实缺陷**。通道 `http`/`mcp`/`smoke-*`/`workflow-step`/`acceptance-step`/`workflow-debug` 在 engine 写入、sqlstore 与 governance 读取；三处「真实流量」过滤口径不同（`sqlstore/grant_review.go:13` 排除 `smoke-*`，`invocation_store.go:73` 与 `trends.go:17` 只排除 debug/acceptance，`trends.go:18` 另写 `acceptance-runner`）。`trends.go:32` 匹配 `'deny'`，引擎实际写 `denied`。
2. **[待办] 两套契约差异引擎**：`release_flow.go:13 evaluateImpact`（原始定义）与 `impact.go:127 ImpactReport.compare`（编译后 IR）结论不一致；`cli/cmd_api.go:390` 是第三套。
3. **[待办] 法定票数计算两次**：`sqlstore/api_store.go:239-253`（SQL，精确策略哈希，不排除提议人）与 `review_flow.go:102-118`（Go，空策略通配、排除提议人、ChangesRequested 否决）。存储层可能标记 APPROVED 而激活时拒绝。
4. **[待办] 发布 JSON 解码+编译重复 19 处**；`engine.compileRelease`、`releasedContract`、`CompiledCatalog` 已有能力未被复用。
5. **[待办] 工作流引用解析三套**（`contract/workflow.go:72`、`engine/workflow.go:23`、`workflow_impact.go:147` 字符串拼接）；「调用 API X 的工作流」计算两次（`lineage.go:79`、`workflow_impact.go:94`）。
6. **[待办] 审计写入三种方式**；`MissingGovernanceAudit` 重新手写 9 个动作名与发布引用格式。
7. **[待办] 存储层解析治理 JSON**：`sqlstore/release_batch.go:52-76` 影子定义 `CandidateRiskBundle` 并生成展示文本；`GET /release-batches` 绕过 governance。
8. **[待办] 第二个 SQL 分析器**：`httpcontrol/workbench.go:17` 新建 `sqlast.NewAnalyzer`，而 `app.Analyzer` 已构建并预热。
9. **[待办] `ActiveAt` 未全面采用**：`engine/service.go:414-419`、`engine/catalog.go:437,446` 内联判断且过期边界相反。
10. **[待办] 访问申请构建两处**（`access_flow.go:17`、`my_apps.go:80`），环境处理不同；`my_apps.go:108` 用错误文本匹配索引名判断冲突。
11. **[待办] 权限检查样板 13 处、4 种文案**；部分检查只在 surface 层。
12. **[待办] 无常量字面量**：候选状态约 18 处（含 SQL）、授权复核决策、变更码、30 天窗口 5 处。
13. **[待办] 绕过规范工具**：`batchItemError` 丢失错误详情；`store.GrantFingerprint` 手写 sha256。
14. **[待办] 死代码**：`Store.SetAPIActiveRelease`（0 调用）、`governance/rbac.go` 中 4 个 `Can*`（0 调用）、`UpdateCandidateState` 不可达分支。
15. **[待办] 体量**：`engine/service.go` 938 行，`ExecuteConsume` 181 行，工作流分派重复（`service.go:498-503`、`630-644`）。

### 前端与 CLI

16. **[待办] 数据面调用在两处构造**（`CatalogView.tsx:184-250`、`DataPlaneSandbox.tsx:89-118`），`dataPlaneBase` 计算三次。
17. **[待办] 晋级逻辑复制**：`ReleasesPanel.tsx` 与 `ReleaseBatchesPanel.tsx` 的头部 JSON 校验、prod 数据源过滤、`targetUpstream` 构造。
18. **[待办] 新组件中的硬编码英文文案**：`InvocationTrendsPanel`、`DataPlaneSandbox`、`CandidateCard`、`ReleaseBatchesPanel`、`SandboxMock`、`SandboxCaseForm`、`SqlPanel`。
19. **[待办] 日期格式化 12 处内联 `toLocale*`**，9 处忽略 `i18n.language`。
20. **[待办] `client.ts` 822 行且与 `workbench.ts` 互相导入**；类型移至 `api/types.ts`。
21. **[待办] `trends`/`traceInvocations` 查询键位于 `["invocations"]` 前缀下**，每个服务端事件都会让趋势面板重算。
22. **[待办] API kind 列表重复**（`client.ts:187`、`studio/types.ts:11`、`CatalogDirectoryRail.tsx:60`、`NewApiPanel.tsx:62-65`）。
23. **[待办] CLI 辅助函数重复**：`--params` 两种解析（数字精度不同）、`UseNumber` 解码重复、默认服务器地址硬编码两处、`render` 无表格函数时崩溃。
24. **[待确认] CLI `--env` 默认值与上下文覆盖**：14 个 `--env` 有 5 种默认策略；`context set` 总会保存环境，`selectContext` 会覆盖未显式传入的 `--env`，导致默认 dev 的 `api debug` 实际跑 prod、「不过滤」的 `ls` 变成仅 prod。需要确认上下文环境应覆盖哪些命令。
25. **[待办] 组件自取数据**：7 个 components/* 自行 `useQuery`；`CandidateCard` 从 views 导入 `DefinitionDiff`（唯一的 components→views 运行时依赖）。

## 待确认事项

- 问题 24：CLI 上下文环境的覆盖范围。
