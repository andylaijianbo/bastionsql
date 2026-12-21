# BastionSQL 项目主审报告

2026-12-21 ｜ 基线 `361e136` ｜ 6 项发现，1 项高优先级、3 项中优先级、2 项低优先级

**建议先修正审计结果显示。** 当全量校验失败时，页面可能继续显示先前的“校验通过”。第二步应让发布评审人员知道近 30 天的调用记录是否完整。这两项都会影响人工判断。

本次按当前项目快照抽查，覆盖执行引擎、治理、存储、控制面 HTTP、CLI、工作台及 OpenAPI，未逐文件审计。三个 DeepSeek V4.1 Flash high 子任务均在读取任务前被平台拦截，未产生意见。本文由主代理独立审查，再沿调用链复核。未修改业务代码。

## 行为与可靠性

### 01　高｜全量校验失败后，页面仍可能显示通过

[控制面处理器](../../internal/surface/httpcontrol/observability_views.go#L27) 在链校验失败时仍返回 HTTP 200，并设置 `verified=false` 和 `verifyError`。缺失治理记录的数量是另一个独立结果。[工作台](../../web/src/views/ObservabilityView.tsx#L101) 的徽标只读普通查询，点击[全量核对](../../web/src/views/ObservabilityView.tsx#L342)后只展示缺失数、时间和明细。HTTP 请求成功并不代表校验通过。

**复核场景**　普通查询先返回通过，随后全量查询返回 `verified=false`、缺失列表为空。此时旧徽标与“缺少审计记录 0”可以同时出现，用户看不到此次校验失败。

**修复与验收**　分别显示链校验状态与治理记录缺失数，标明校验范围和时间。为全量响应补上错误字段。用上述两次模拟响应做组件测试，断言全量失败可见，旧状态不会被当作本次结果。再测链通过但有缺失记录的组合。

### 02　中｜候选影响分析未提示 30 天窗口内的记录缺口

[影响分析](../../internal/governance/impact.go#L51) 固定回看 30 天，[查询](../../internal/store/sqlstore/invocation_store.go#L80) 仅返回留存记录中的调用方。[候选卡片](../../web/src/components/governance/CandidateCard.tsx#L195) 将空结果显示为“暂无数据”。若将[保留期](../../internal/config/config.go#L56)设为 7 天并已执行清理，只在 10 天前调用过的应用将从名单中消失。默认保留期为 90 天，正常清理一般不会触发这个例子。

**修复与验收**　复用[趋势查询的完整性检查](../../internal/store/sqlstore/trends.go#L34)，在影响报告、工作台和 [CLI](../../internal/cli/cmd_observe.go#L34) 中传递缺口标志。构造 10 天前和昨天各一个调用方，执行 7 天清理后应显示昨天的调用方并提示记录不完整。无缺口时不提示。

### 03　中｜调用记录刷新可能长时间占用请求

[刷新入口](../../internal/engine/invocation_log.go#L85) 的两秒超时只限制提交请求。工作线程接收后，调用方直接等待 `done`。[工作线程](../../internal/engine/invocation_log.go#L175) 一直处理到队列为空，期间新到的记录也在处理范围内。[趋势接口](../../internal/surface/httpcontrol/workbench.go#L51) 未将请求取消信号传给刷新操作。持续写入且存储偏慢时，队列可能迟迟无法清空。实际等待时长未压测。

**修复与验收**　为每次刷新固定需要处理的记录范围，让提交和等待都响应请求取消，超时后明确标记数据可能滞后。用可阻塞的模拟存储持续入队，验证请求取消后能返回，解除阻塞后后台仍可继续写入。

### 04　中｜Webhook 队列满时静默丢弃事件

[分发器](../../internal/governance/webhook.go#L59) 使用容量 256 的通道和两个工作线程。[入队失败](../../internal/governance/webhook.go#L97)走空的默认分支，未增加计数，也未写日志。[投递登记](../../internal/governance/webhook.go#L213)在出队后才发生，因此该实例的投递记录无法解释这次遗漏。其他副本可能成功送达，不能据此断言整个集群漏发。

**修复与验收**　先增加丢弃计数及限频告警，明确交付保证。若业务要求补投，再设计持久化队列。测试时阻塞两个工作线程并填满队列，额外一条事件应产生一次可观测的丢弃或进入补投流程。

### 05　低｜概览页未翻译拒绝状态

[引擎](../../internal/engine/service.go#L227) 写入的[拒绝值](../../internal/store/invocation.go#L27)是 `denied`。[概览页](../../web/src/views/OverviewView.tsx#L49) 只识别 `deny`，所以中文界面会直接显示 `denied`，且未命中预设的拒绝样式。[可观测性页面](../../web/src/views/ObservabilityView.tsx#L25) 已做转换。

**修复与验收**　提取共享状态映射，使用后端真实返回值测试两页的中英文标签，覆盖允许、拒绝、错误和未知值。

## 规范与契约

### 06　低｜OpenAPI 缺少全量审计查询参数和响应字段

[贡献指南](../../CONTRIBUTING.md#L65) 要求接口说明与实现一致。[审计接口定义](../../api/openapi/control-v1.yaml#L1807) 只列出 `verified`、`count` 和 `items`，未声明 [客户端已使用](../../web/src/api/client.ts#L809)的 `full` 参数，也缺少 `verifiedAt`、`verifyError`、`missingGovernanceAudit`。按规范生成的客户端缺少对应的类型信息。

**修复与验收**　补充布尔查询参数、时间格式、可选错误及缺失项结构，说明各字段的返回条件。用普通查询、全量查询和校验失败三种响应对照规范，显式断言上述字段已声明。

## 复审与验证记录

| 检查 | 结果 |
| --- | --- |
| Windows amd64，Go 1.27.3，`CGO_ENABLED=0`，`go test -p 2 -count=1 ./...` | 38 个包通过，9 个包无测试文件 |
| Node.js 22.23.1，`npm --prefix web run typecheck` | 未报告类型错误 |
| `npm --prefix web test` | 18 个文件、86 个测试全部通过 |

复审时核对了审计接口的 HTTP 状态与业务字段、清理任务写入的缺口记录、刷新超时所在分支，以及 Webhook 登记顺序。另检查了按 Trace ID 查询的顺序，[存储层](../../internal/store/sqlstore/invocation_store.go#L89) 先过滤再限制条数，排除了“只在最近 100 条中查找”的疑点。

上述场景来自静态代码复核，修复建议中的专项测试尚未执行。未运行竞态检测、浏览器端到端、负载测试或独立 PostgreSQL 环境验证。现有测试通过不能证明这些场景已覆盖。
