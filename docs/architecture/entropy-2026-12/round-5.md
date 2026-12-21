# 第五轮治理 · 2026-12-21

隔离分支 codex/governance-1221 从 afc8a1c 开始。前端构建成功，Go 290 项、Vitest 83 项通过。沿用[第四轮地图](round-4.md)和 internal/architecture 的依赖约束。决策见 [ADR 0047](../../adr/0047-execution-ownership.md)。

## 依赖与状态所有权

- CLI 和 React 工作台通过控制面管理定义、组件和发布。HTTP 与 MCP 消费入口共用 engine 服务的认证、绑定、限流、投影与审计。发布快照由治理层生成，元数据和写入账本由 store 持久化。
- app 组装执行器，engine → executor → datasource。执行器选择表随实例创建，数据源连接、缓存与熔断状态归 datasource。Python 沙箱仅处理已经通过只读校验的查询结果。HTTP 上游独立维护网络策略和熔断器。
- Web 的查询缓存与表单草稿分开管理。契约由 contract 定义，跨语言常量通过 internal/architecture 校验。配置加载、日志、部署和验证入口沿用前轮清单。

## 任务池

优先核查执行器运行期写入、只读 SQL 与转换的重复逻辑、数据源探针回收、CLI/HTTP/Web 组件契约。保留前轮待确认的身份标识兼容、代理信任和密钥故障策略。

## 验证与迁移记录

- 5A 复核 ADR 0038 及所有构造点，删除无调用方的动态注册。旧实现和新实现均通过分派契约，executor 和 app 通过。
- 5B 新用例先在旧实现通过。复核写入估算、调试收紧、错误顺序和截断行为。contract、engine 全部子包、app 及架构测试通过。
- 5C 旧实现和新实现均通过不可用数据源测试。检查缓存命中、首次加载和并发等待路径，移除重复状态判断、六返回值和重复结果结构。datasource、executor、engine 通过。
- 5D [ADR 0048](../../adr/0048-component-contract.md) 统一组件提交字段、种类、显示顺序与小写 ID 格式。CLI、bundle、HTTP、架构及 SQLite 往返测试通过。Web 类型检查与 20 项定向测试通过。
- 5E [ADR 0049](../../adr/0049-review-queues.md) 在旧代码上复现同 ID 草稿串用和并发审批提前解锁。分队列维护评论与进行中集合，验证两个请求依次结束。前端类型、构建及 85 项测试通过。
- 5F 真实 CLI 客户端和 HTTP 控制面复现 spec 为 null 时应用后仍返回 CHANGED。提取请求默认值规则并删除旧函数，复测为 UNCHANGED，cli、app、httpcontrol 通过。
- 5G 以 webhook 地址校验用例对照旧实现。HTTP 和 MCP 的数据源接口分别收窄，删除网络策略 getter。架构、两个入口、数据源、治理及应用组装测试通过。
- 5H 四个编辑面板共用 ComponentPicker，删除透传布局层 OrchestrationPanel，统一 DraftUpdater。新用例对照旧界面，逐项验证筛选、草稿变更和复位。类型检查、生产构建和 Vitest 85 项通过。
