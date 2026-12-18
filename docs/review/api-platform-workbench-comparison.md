# BastionSQL 与开源 API 平台的功能和交互对比

**实施进展（2026 年 12 月 9 日）**　本地工作台已支持从指定的 dev 或 test 发布版本生成 prod 候选。开发者可在 Studio 的发布历史选择来源版本，核对生产数据源和契约差异，再提交生产审批。下文保留优化前的对比和验收条件。[控制面接口](../../api/openapi/control-v1.yaml) · [工作台端到端用例](../../tests/e2e-go/workbench.spec.mjs)

评估日期为 2026 年 12 月 9 日。优先级按内部数据 API 团队的开发、发布和接入流程估计。本项目依据当前工作区源码，并在本地演示中用审核员、查看者账号走查。竞品依据各自的官方文档，其中 Hasura 采用 GraphQL Engine v2 的资料。

## 当前工作台的操作入口

| 任务 | 入口和行为 |
| --- | --- |
| 把相互依赖的 API 一起发到 prod | 在「治理 → 批量发布」选择 2–50 个 API 的 dev 或 test 发布版本，并核对生产数据源映射。每个候选单独验收、审批。全部通过后一次激活，中途失败时整个批次回滚。同批首次上线的编排和子 API 可以互相配合完成验收。 |
| 改表前查找受影响的团队 | 在「数据源」展开表结构，从表或字段打开「查看下游依赖」。结果包含已发布 API、依赖它的编排、API 负责人和已授权应用的团队。列名直接引用、通配符和无法确认的引用各有标记。 |
| 复核授权并提醒负责人 | 在「治理 → 授权复核」按 30 天内到期、至少 30 天无成功调用或可见敏感字段筛选，一次可保留、提醒或撤销最多 100 条授权。负责人在「我的应用」收取复核消息。控制面每日检查临期授权，同一授权的同一到期时间只提醒一次。 |
| 排查调用量、失败率和延迟变化 | 在「可观测性 → 调用趋势」选择环境、API、应用和近 7 或 30 天。按 UTC 自然日统计已记录的调用，列出拒绝原因。区间 P95 使用全期样本计算，零样本日显示调用数 0、耗时空值。 |
| 串联多个查询并合并结果 | 在「Studio → 新建草稿」选择「跨 API 编排」。可顺序调用 1–16 个同环境的已发布只读子 API，按输入或前面步骤的首行字段判断条件、传递参数。选择一个步骤作为行集，再映射输出字段。实际调用逐步检查应用授权和委托身份，合并已执行字段权限与脱敏的结果。 |

集成用例覆盖批次中途写入失败的回滚、编排子接口授权撤销、临期提醒去重，以及超过 100 条调用时的 P95。浏览器用例覆盖上述五个入口。[后端集成用例](../../internal/app/workbench_test.go) · [浏览器用例](../../tests/e2e-go/workbench.spec.mjs)

## 浏览器中复现的三个交互问题

| 操作 | 实际结果 | 建议的验收条件 |
| --- | --- | --- |
| 审核员在沙箱调用要求委托用户身份的区域订单接口，留空委托凭据 | MCP 返回 `result.isError=true` 和 `BASTION_OBO_REQUIRED`，沙箱仍用绿色显示 `HTTP 200`。 | 主状态显示「调用失败」，说明要补哪项凭据，并保留 HTTP 状态用于排查。补齐有效凭据、工具成功返回数据后显示成功。[沙箱](../../web/src/components/consumers/DataPlaneSandbox.tsx) · [MCP 错误结果](../../internal/surface/mcptransport/transport.go) |
| 查看者打开 dev 库存接口，把地址复制到同一登录会话的新标签 | 地址只有 `#catalog`，新标签打开 prod 的订单接口。 | 复制链接、刷新和新标签打开均定位到同一 API 和环境。访问指定版本时也保留版本号。[导航实现](../../web/src/App.tsx) |
| 查看者用 Ctrl+K 搜索库存接口，选中结果 | 进入 `#studio`。 | 默认打开有权查看的接口详情，接入者可直接申请或试调。有编辑权限时额外提供「编辑」。[全局搜索](../../web/src/components/app/CommandPalette.tsx) |

## 功能优先级与验收建议

### 1. 从指定版本晋级，并在审批时看清影响

WSO2 的命令行发布流程支持将 API 项目导入目标环境，并单独设置生产端点等环境参数。BastionSQL 的 Studio 提交当前编辑器定义，CLI 的 `--release` 从目标环境选版。现有审批卡展示风险和双通道验收，后端还可列出各授权受到的具体影响，以及近 30 天实际调用过该 API 的消费方。[WSO2 跨环境交付](https://github.com/wso2/docs-apim/blob/master/en/docs/apiops/cli/cicd-using-cli.md) · [WSO2 环境参数](https://github.com/wso2/docs-apim/blob/master/en/docs/apiops/cli/advanced-topics/configuring-environment-specific-parameters.md) · [Studio 提交](../../web/src/views/studio/useDraftEditor.ts) · [CLI 选版](../../internal/cli/contract_file.go) · [影响分析](../../internal/governance/impact.go) · [审批卡](../../web/src/components/governance/CandidateCard.tsx)

**验收例子**　选中 dev v7，指定 prod 数据源，对照 prod 当前版的 SQL、字段权限和参数差异，然后提交生产审批。即使开发者随后又修改草稿，候选的 SQL 和字段仍取自 v7。审批人能看到来源版本、生产配置差异、受影响的已授权消费方、近期调用方和验收结果。候选通过生产审批与验收后才能激活。

### 2. 把一次试调保存为下次发版的回归用例

Bruno 支持在请求上保存断言，用 CLI 重跑整个请求集合。BastionSQL 已能用 HTTP 和 MCP 验收行数、必需字段和禁止返回的字段。工作台沙箱主要靠 JSON 传参，Studio 切换 API 或环境时会重置调试输入，还缺少从试调结果保存用例的入口。[Bruno 请求断言](https://docs.usebruno.com/testing/tests/assertions) · [Bruno CLI](https://github.com/usebruno/bruno/blob/main/packages/bruno-cli/readme.md) · [调试输入](../../web/src/views/studio/useDebugRun.ts) · [验收实现](../../internal/governance/acceptance.go)

**验收例子**　在表单里选地区，试调成功后点击「存为验收用例」，勾选「至少一行」「必须有订单号」「禁止返回手机号」。下一候选版自动跑两个通道，审核卡能指出哪个通道、哪条断言失败。请求样例只保存参数和预期，凭据在运行时提供。写接口可另提供显式的「预演影响行数」入口，复用已有 dry-run 能力。[写接口预演](../../internal/engine/executor/sql_write.go)

### 3. 从数据源选表、选列，直接生成只读 API 草稿

Hasura v2 能从表或已编写的 GraphiQL 操作创建 REST 端点。magic-api 的在线编辑器提供代码、参数和错误提示。BastionSQL 已有表结构浏览和 SQL 编辑器，但新建查询仍以 `SELECT 1 AS ok` 和空的参数、字段列表起步。编辑器按方言初始化，未接入所选数据源的表列元数据。[Hasura 创建 REST 端点](https://hasura.io/docs/2.0/restified/create/) · [magic-api 编辑器能力](https://github.com/ssssssss-team/magic-api#特性) · [表结构浏览](../../web/src/views/DatasourcesView.tsx) · [新建草稿](../../web/src/views/StudioView.tsx) · [SQL 编辑器](../../web/src/components/SqlEditor.tsx)

**验收例子**　在 dev 数据源选择订单表的订单号和状态，点「创建查询 API」。草稿带入正确数据源、明确列名的 SELECT 和返回字段。把状态设为过滤条件后生成对应参数，允许继续编辑 SQL、设置脱敏并试跑。生成草稿沿用现有发布流程。

### 4. 给消费团队一个「我的应用」入口

WSO2 开发者门户围绕应用组织 API 订阅和凭据。BastionSQL 已可申请接入、筛选有效授权、预览脱敏和签发凭据。申请记录按接口查看，消费方管理和实时沙箱在另一个页面。按应用归集这些信息后，接入团队可以自己回答「哪个接口能用、哪些字段可见、什么时候到期」。[WSO2 应用订阅](https://github.com/wso2/docs-apim/blob/master/en/docs/api-developer-portal/manage-subscription/subscribe-to-an-api.md) · [WSO2 应用密钥](https://github.com/wso2/docs-apim/blob/master/en/docs/api-developer-portal/manage-application/generate-keys/generate-api-keys.md) · [目录中的授权和申请记录](../../web/src/components/catalog/CatalogActivityPanels.tsx) · [消费方工作台](../../web/src/views/ConsumersView.tsx)

**验收例子**　团队成员选择自己有权管理或查看的消费应用和环境，能看到待审批、已开通及即将到期的接口，展开后查看字段和额度，直接试调或发起续期。授权管理沿用角色权限，并明确应用与团队之间的归属。

### 5. 从失败调用直接进入诊断

Apache APISIX 用请求 ID 关联请求和日志，并输出状态码、延迟直方图等指标。BastionSQL 的 CLI 已能按 Trace ID 精确查调用记录。工作台观测页只在最近 100 条样本中搜索，空样本显示为 100% 放行。源码中拒绝筛选使用 `deny`，执行器记录的部分拒绝结果为 `denied`，筛选会漏掉它们。[APISIX 请求 ID](https://github.com/apache/apisix/blob/master/docs/en/latest/plugins/request-id.md) · [APISIX 指标](https://apisix.apache.org/docs/apisix/plugins/prometheus/) · [Trace 查询](../../internal/cli/cmd_observe.go) · [前端查询](../../web/src/api/client.ts) · [观测页](../../web/src/views/ObservabilityView.tsx) · [执行结果记录](../../internal/engine/service.go)

**验收例子**　有权限的用户从沙箱失败结果点「查看调用记录」，按实际 Trace ID 查询到 API、环境、版本、消费方和错误码。拒绝筛选包含对应记录，零样本显示「暂无调用」。需要看趋势时，再按时间范围展示调用量、拒绝原因和 P95 耗时。

### 6. 有前后端并行联调需求时，补契约 Mock

YApi 支持按请求条件返回预设的 Mock 结果。BastionSQL 目录已有 OpenAPI 导出、请求示例和真实沙箱，可以让同一契约再提供可重复的模拟场景，供调用方在数据源就绪前联调。[YApi Mock 期望](https://github.com/YMFE/yapi#特性) · [目录文档](../../web/src/components/catalog/CatalogDocumentation.tsx) · [调用沙箱](../../web/src/components/consumers/DataPlaneSandbox.tsx)

**验收例子**　消费方选择「模拟响应」，可以分别得到含脱敏字段的正常结果、空结果和额度耗尽示例。界面明确标出模拟模式，数据来自合成样例，真实数据库调用数保持为零。
