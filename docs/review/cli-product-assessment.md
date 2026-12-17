# BastionSQL 原生 CLI 产品评估

2026-12-09 · 本地提交 `0805b23` · 面向用 Git 和 CI 维护数据 API 的团队

**建议让开发者在终端测试和提审 SQL 契约，将其发布为 HTTP API 和 MCP 工具，再让消费者用自己的身份发现和调用。** 开源项目 Data API builder 也提供 CLI、REST 和 MCP。BastionSQL 可以用一次独立审核过的 SQL 变更，展示不同消费者如何得到各自获准的数据。[项目定位](../../CONTEXT.md) · [Data API builder](https://github.com/Azure/data-api-builder#readme)

## 当前已经走通的链路

在隔离的 Windows / SQLite Demo 中，我创建了一个未预置的只读 API，通过控制面 HTTP 提交定义和一个验收用例。这个用例的 HTTP、MCP 两个通道均通过。随后切换审核人，用 CLI 批准并激活候选，再由管理员建立访问绑定。读者通过数据面 HTTP 获得三行数据，字段只有授权的 `id`、`status`。候选与发布版本的定义哈希一致。这说明补齐原生 CLI 可以沿用现有控制面和执行引擎。[候选与用例](../../internal/governance/draft_flow.go) · [激活流程](../../internal/governance/review_flow.go) · [消费路由](../../internal/surface/httpconsumer/routes.go)

## 下一次公开发行前应补齐

| 用户任务 | 实测或源码证据 | 建议与验收条件 |
| --- | --- | --- |
| 调试和提审刚保存的 SQL | 给现有查询加上 `AND 1=0`，`api apply` 已保存，`api debug` 仍返回三行。不带 `-f` 的 `api propose` 取了旧发布定义，带文件才取到新 SQL。全新 API 没有历史版本时，无文件提议直接失败。[CLI 实现](../../internal/cli/cmd_api.go) · [调试的版本选择](../../internal/engine/service.go) · [入门示例](../../examples/gitops-starter/README.md) | 让调试和提审支持同一份文件或已保存草稿，并显示内容来源、目标环境和定义哈希。把重用历史发布版本设为显式操作。首次发布与更新都应测到本次 SQL，能证明调试过的内容进入了候选。 |
| 用 CI 拦住验收失败 | 用 CLI 提交含 `definition` 和一个 `acceptanceCases` 用例的文件，新候选收到零个用例。`review acceptance` 输出 `passed=false`，退出码却是 0。已有用例真正断言失败时也退出 0。服务端激活会检查验收结果。[文件与提议载荷](../../internal/cli/cmd_api.go) · [CLI 验收](../../internal/cli/cmd_catalog.go) · [激活检查](../../internal/governance/review_flow.go) | 将用例纳入文件契约，保存及提议时完整传递，随候选冻结。成功返回 0，失败返回非零并保留逐用例的 JSON 报告。让同一文件从 CLI 和 HTTP 提交得到相同的用例数和判定。 |
| 在合并前看清定义变化 | 只改弃用标记和下线时间，`api diff --exit-code` 显示 `UNCHANGED`、退出 0。改 SQL 与指定不存在的文件都退出 1。静态比对还显示缓存、Python 转换和 HTTP 上游配置未纳入比较。[差异实现](../../internal/cli/cmd_api.go) · [契约字段](../../internal/contract/types.go) | 对完整的规范化定义做差异检查，展示变化字段。给 CI 提供稳定的三种结果，例如 0 一致、2 有变化、1 执行错误，并说明旧脚本如何迁移。decK 已提供这种约定和可解析的差异报告。[decK diff](https://developer.konghq.com/deck/gateway/diff/) |
| 查到正确环境的服务 | Demo 有四个 API，各自在 dev、prod 都有 v1。作者的 `catalog ls --env dev` 显示四项，prod 却是零项。读者的 prod 数据面目录有两项，订单查询正常。控制面在按环境过滤前，先按 API ID 合并了发布记录。[种子数据](../../internal/demo/demo.go) · [控制面目录](../../internal/surface/httpcontrol/catalog_views.go) · [目录命令](../../internal/cli/cmd_catalog.go) | 按 API 和环境定位生效版本，再生成列表。测试同一 API 在两环境版本号相同和不同的情况，分别检查作者目录、消费者获准目录与实际可调用路由。 |
| 从空白机器安装并运行示例 | 已配置 Linux、macOS、Windows 的 amd64/arm64 构建及校验和。评估当天公开 GitHub Releases 列表为空，中文快速入门从构建前端和 Go 源码开始。`init` 生成的 CI 在 checkout 后直接调用 CLI，缺少安装步骤。[打包配置](../../.goreleaser.yaml) · [脚手架](../../internal/cli/cmd_auth.go) · [中文快速入门](../../README.zh-CN.md) · [公开发行记录](https://github.com/andylaijianbo/bastionsql/releases) | 先提供可下载、可校验、可固定版本的发行包。用干净 runner 安装该版本并执行脚手架生成的工作流。README 首例发布一个全新 API，把预置的 Demo 留作快速体验。 |

## 第一批值得新增的能力

1. **消费者的终端入口。** 建议先提供按消费者身份查看契约和调用业务 API 的命令，例如 `describe` 和 `call`。接入现有的 `/svc/_catalog`、`/svc/_openapi` 和数据面执行路径，让读者能看到有效参数、可读字段、分页游标，并拿到调用的 trace ID。验收时用不同绑定调用同一 API，结果应分别符合各自权限。若用户开始频繁调用固定业务操作，再考虑根据契约生成专用子命令。[数据面目录与执行](../../internal/surface/httpconsumer/routes.go) · [已存在的 MCP 发现、描述和调用](../../internal/surface/mcpconsumer/handler.go)
2. **项目级 GitOps 和环境切换。** `init` 已写出含 `contracts`、`components` 的 `bastionsql.yaml`。日常操作仍要按文件分别提交。让同一份清单驱动项目级校验、变更预览和草稿提交，支持命名上下文，将服务地址、身份和环境一起选定。验收时使用含两个 API、一个组件的仓库，能一次预览目标和变更，重复执行能识别已同步的内容。[项目配置](../../internal/cli/platform_cmds.go) · [脚手架](../../internal/cli/cmd_auth.go) · [GitOps 示例](../../examples/gitops-starter/README.md)
3. **审核时解释下游影响，发布后能定位调用。** 在 PR 或候选详情中分列兼容性和权限风险。例如新增必填参数可能使旧客户端失败，放宽字段权限则需要审核数据暴露。用访问绑定标明可能受影响的消费者，用调用记录标明有近期使用证据的消费者。获准排障的人员应能按 trace ID 查到 API、环境、发布版本和结果。标准 HTTP 契约可接入 oasdiff，BastionSQL 负责补充字段权限和 MCP 工具形状的变化。[已有风险比较](../../internal/governance/release_flow.go) · [绑定与调用记录](../../internal/store/store.go) · [可观测性入口](../../internal/surface/httpcontrol/observability_views.go) · [oasdiff](https://www.oasdiff.com/docs/)

## 可以延后的范围

边缘 WAF 和复杂流量代理可交给前置网关，多语言 SDK 可优先沿用 OpenAPI 工具链。GraphQL、插件市场和商业计费等到出现具体消费方或运营需求再投入。首个对外宣称“CLI 原生”的版本应通过一次完整演练。团队在干净环境安装固定版本，创建一个新 API，在 CI 捕获一次故意写错的断言，修正后由另一人审核发布，再由低权限消费者从终端查到并成功调用。[现有产品边界](../../README.zh-CN.md) · [消费方 OpenAPI](../../internal/contract/openapi.go)

本次从源码用 Go 1.27.3 构建，运行了上述本地流程及 `go test ./internal/cli -count=1`。CLI 包测试通过。跨平台安装、公开发布流程和生产负载未在本次评估中实测。
