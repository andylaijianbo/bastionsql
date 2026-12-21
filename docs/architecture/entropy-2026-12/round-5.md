# 第五轮治理 · 2026-12-21

隔离分支 codex/governance-1221 从 afc8a1c 开始。前端构建成功，Go 290 项、Vitest 83 项通过。沿用[第四轮地图](round-4.md)和 internal/architecture 的依赖约束。决策见 [ADR 0047](../../adr/0047-execution-ownership.md)。

## 依赖与状态所有权

- CLI 和 React 工作台通过控制面管理定义、组件和发布。HTTP 与 MCP 消费入口共用 engine 服务的认证、绑定、限流、投影与审计。发布快照由治理层生成，元数据和写入账本由 store 持久化。
- app 组装执行器，engine → executor → datasource。执行器选择表随实例创建，数据源连接、缓存与熔断状态归 datasource。Python 沙箱仅处理已经通过只读校验的查询结果。HTTP 上游独立维护网络策略和熔断器。
- Web 的查询缓存与表单草稿分开管理。契约由 contract 定义，跨语言常量通过 internal/architecture 校验。配置加载、日志、部署和验证入口沿用前轮清单。

仓库跟踪 253 个 Go 文件。本轮扫描 internal 下的 145 个生产 Go 文件和 web/src 下 92 个生产 TS/TSX 文件。完整层图、技术栈、配置、审计和构建责任沿用[前轮清单](round-4.md)，生产层间边与 [layerImports](../../../internal/architecture/imports_test.go) 一致。本轮细化图中的箭头指向被依赖方。

~~~mermaid
flowchart TD
  HTTP[HTTP 作者端] --> Admin[连接管理和结构读取]
  MCP[MCP 作者端] --> Schema[结构读取]
  Admin --> DS[datasource.Registry]
  Schema --> DS
  Service[ExecutionService] --> Registry[executor.Registry]
  Registry --> Python[Python 转换]
  Registry --> Read[SQL 只读执行器]
  Python --> Read
  Python --> Sandbox[Python 沙箱]
  Read --> DS
  Registry --> Write[SQL 写入执行器]
  Write --> DS
  Registry --> Upstream[HTTP 上游]
  CLI --> Spec[contract.ComponentSpec]
  HTTP --> Spec
  Test[跨语言契约测试] --> Kinds[contract.ComponentKinds]
  Test --> Web[Web componentKinds]
  Picker[Studio ComponentPicker] --> Kind[Web ComponentKind]
  Kind --> Web
  App[React App] --> Queries[queries / queryKeys]
  Reviews[GovernanceView] --> Queries
~~~

## 任务池

| 复查项 | 处置及继续条件 |
| --- | --- |
| 已收敛 | 注册表、查询和转换、数据源状态与熔断、组件契约和选择器、审批队列、会话清理、作者入口。按下列批次追踪 |
| 保留差异 | HTTP 绑定请求排除持久化记录的审批人、撤销时间和创建时间。读取、写入的事务、估算和错误归类各自保留。审批卡片的确认条件和默认拒绝原因不同 |
| 待确认 | 控制面与消费端生成 OpenAPI 时对转发协议头的信任不同。与 CORS、作者令牌失效响应、旧密钥失败策略、快照角色 ID 兼容一起沿用[前轮任务池](round-4.md) |
| 观察 | IAM 表格和目录侧栏有相同布局片段，交互与权限不同。等待出现共同交互需求再考虑合并。缓存收益结合真实请求量评估 |
| 环境 | PostgreSQL 16、MySQL 8.4、Linux 资源限制和容器部署由对应环境复验 |

## 验证与迁移记录

- 5A 复核 ADR 0038 及所有构造点，删除无调用方的动态注册。旧实现和新实现均通过分派契约，executor 和 app 通过。
- 5B 新用例先在旧实现通过。复核写入估算、调试收紧、错误顺序和截断行为。contract、engine 全部子包、app 及架构测试通过。
- 5C 旧实现和新实现均通过不可用数据源测试。检查缓存命中、首次加载和并发等待路径，移除重复状态判断、六返回值和重复结果结构。datasource、executor、engine 通过。
- 5D [ADR 0048](../../adr/0048-component-contract.md) 统一组件提交字段、种类、显示顺序与小写 ID 格式。CLI、bundle、HTTP、架构及 SQLite 往返测试通过。Web 类型检查与 20 项定向测试通过。
- 5E [ADR 0049](../../adr/0049-review-queues.md) 在旧代码上复现同 ID 草稿串用和并发审批提前解锁。分队列维护评论与进行中集合，验证两个请求依次结束。前端类型、构建及 85 项测试通过。
- 5F 真实 CLI 客户端和 HTTP 控制面复现 spec 为 null 时应用后仍返回 CHANGED。提取请求默认值规则并删除旧函数，复测为 UNCHANGED，cli、app、httpcontrol 通过。
- 5G 以 webhook 地址校验用例对照旧实现。HTTP 和 MCP 的数据源接口分别收窄，删除网络策略 getter。架构、两个入口、数据源、治理及应用组装测试通过。
- 5H 四个编辑面板共用 ComponentPicker，删除透传布局层 OrchestrationPanel，统一 DraftUpdater。新用例对照旧界面，逐项验证筛选、草稿变更和复位。类型检查、生产构建和 Vitest 85 项通过。
- 5I 浏览器复现退出时两条访问申请查询返回 401。用未完成的响应验证退出前取消，旧实现失败。统一两类申请查询、候选查询的信号传播和会话清理，补共享查询约束。保留端到端脚本原有零错误断言，修复后连续两次通过。

## 收尾复核

对照 afc8a1c，生产代码增加 462 行、删除 558 行，测试净增 295 行。复查真实构造点、网络与权限边界、事务提交前审批检查、前端草稿和服务端缓存的所有权。未改数据库迁移、依赖锁文件、生产部署或外部协议。低收益的外观重复和需要产品决策的事项保留在任务池。

- Go 47 个包，普通与竞态测试均报告 302 项通过。go vet、gofmt 与 git diff --check 通过。
- Web 类型检查、构建与 18 个文件中的 86 项 Vitest 通过。构建后的资源重新嵌入 CGO 关闭的二进制。
- 独立临时 PostgreSQL 18.6 通过迁移、事件、治理事务、幂等、真实查询、组件往返、趋势、批量发布和 webhook 去重测试。临时实例已关闭并删除。MySQL 用例因缺少实例跳过。
- CLI 工作流、Playwright 工作台和官方 Python MCP SDK 2.3.0 的消费及作者端互操作通过。
