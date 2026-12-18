# 第四轮治理 · 2026-12-18

基线 a24456a，分支 codex/governance-1218。接续 [第三轮任务池](round-3.md)。前端先 npm ci、build 再跑 Go，避免 embed 捕获空 dist。Vitest 83 项通过。

## 系统与责任归属

本轮扫描 Git 跟踪的 250 个 Go 文件、47 个包，及 web/src 下 92 个生产文件和 20 个测试或测试支持文件。对照[运行部署图](../../architecture.md)、ADR 0018–0045 与前三轮记录，复核当前调用方。跨层规则由 [Go 层图](../../../internal/architecture/imports_test.go) 维护，前端导入图由 [TypeScript AST 测试](../../../web/src/test/architecture.test.ts) 构造。下图只画主要依赖，箭头指向被依赖方。

```mermaid
flowchart TD
  binary[cmd/bastionsql] --> cli --> app
  cli --> demo --> governance
  app --> config
  app --> surface
  app --> adapters[sqlite / postgres]
  surface --> governance
  surface --> engine
  surface --> observability
  governance --> contract
  engine --> contract
  engine --> store
  governance --> store
  adapters --> sqlstore --> store
  contract --> kernel
  store --> kernel
  config --> kernel
  observability --> kernel
  shell[React App] --> views
  views --> components
  views --> queries[queries / queryKeys]
  queries --> client[api/client]
  client -. HTTP / SSE .-> surface
```

完整 Go 包边可以在仓库根执行 `go list -f '{{.ImportPath}} -> {{join .Imports " "}}' ./...` 获取。前端检查在 web 目录执行 `npm test`。CI 对构建后的嵌入资源运行 Go 套件，架构测试随两套测试自动执行。

| 修改对象 | 权威来源和状态所有者 | 协作与验证 |
| --- | --- | --- |
| 发布、候选、审批、锁、授权、快照 | governance 和 governance/policy 决策，governance/bundle 签名校验、脱敏与导入，store 持久化 | 变更规则先查 ADR 0019、0020、0031。用双平面、回滚及快照往返测试验证 |
| API 结构、参数、字段与 SQL 风险 | contract 编译 CapabilityIR，kernel/params 处理参数，kernel/sqlast 分析 SQL，ProjectEffectiveFields 裁剪字段 | 控制面规范与路由双向测试，消费端 OpenAPI 与 MCP 共享授权投影。保留独立传输格式 |
| 消费请求与数据访问 | engine.ExecutionService 认证、绑定、OBO、限流和执行。executor 管执行器，datasource 管连接和出站限制 | 写入核对审批阈值、幂等账本和审计，工作流子请求保留父请求身份 |
| 缓存与失效 | CompiledCatalog 持有快照、令牌哈希、授权、委托身份与结果。版本序列、事件和时间控制有效期。响应另按契约 TTL 管理 | 绑定事件清相应授权与指定 API 结果，发布变更重建快照，未知事件全清。字段或身份变更要跑隔离测试 |
| 身份与权限 | kernel/authn 和 rbac 管凭据、权限词汇，governance 管内建角色及审批。httpcontrol 管会话和 CSRF，MCP 入口各自映射认证错误 | 委托令牌、消费凭据、作者令牌和浏览器会话有不同入口。网络白名单归 kernel/allowlist，代理链归 httpx |
| 元数据与环境 | config 读取环境与派生密钥，app 装配资源，sqlite/postgres 共用 sqlstore。SQLite 默认嵌入，双平面共享 PG | CLI 的 PG URL 优先级和 demo 内存隔离有不同语义。迁移与密钥变更需真实库测试 |
| 错误、日志与重试 | kernel/errors 维护错误码，httpx 和 mcptransport 映射协议，observability 负责追踪与响应记录，ops 聚合指标 | 日志保留原因，5xx 不回传底层文本。Webhook、数据库监听、前端查询的重试语义独立，写请求不加自动重试 |
| UI 与状态 | components/app/route 拥有 TabId 和 URL，App 组装视图和会话。Studio 管草稿和调试。React Query 保存服务端状态，api/queryKeys 和 queries 约束读写 | 共享组件、hooks 不得引用 views。样式用 index.css、theme 和公共组件，文案与格式归 i18n。main.tsx 设查询重试 3 次、mutation 0 次 |
| 构建与工具 | cmd 嵌入 Web、迁移和策略。Makefile、GitHub Actions、GoReleaser 各管本地、CI、发布 | 先构建 Web。scripts/acceptance/demo_server.py 为 CLI、浏览器和 Python MCP 提供独立临时服务。部署与镜像健康检查继续验证真实端口 |

## 迁移记录

每个批次保留原始契约或说明行为修正。设计选择和替代方案见 [ADR 0046](../../adr/0046-consumer-catalog-and-lifecycle.md)。

- 4A 05700d7 · 快照迁至 governance/bundle。CLI、HTTP、双平面测试同步切换。内建角色以 governance.BuiltinRoles 为准，权限集合以 kernel/rbac 为准。保留已有签名、脱敏与校验错误。架构测试检查包本身和子包，禁止 kernel 反向依赖。
- 4B 5c88bd7 · HTTP 与 MCP 各两个入口共用 AuthorizeConsumer，HTTP 调用保留路由优先和拒绝审计。令牌只到认证层。删除重复缓存投影，畸形 CIDR 在直接令牌调用时也拒绝。架构、引擎、代理与 surface 全部通过。
- 4C 7ae22ab · 清除 App 的 TabId 中转与 4 条类型回边。Studio 独占的编辑、调试 Hook 随页面维护。TS AST 检查覆盖相对导入、再导出与懒加载，限制共享组件及 Hook 反向依赖。先在 CatalogView 复现循环，再通过 typecheck、build、83 项 Vitest。
- 4D 4cd1237 · 两个新测试先复现跨域名旧地址、缺工单头。删除成品文档缓存，保留路由与绑定缓存，目录和规范共用实时授权投影。未指定环境时目录查全部、OpenAPI 查生产。读写头契约、HTTP、引擎、架构通过。
- 4E 7033528 · app.Assets 取代 CLI 镜像。app 统一密钥环与数据库构造，CLI 显式 URL 优先，demo 固定 SQLite。运维测试先后验证旧密钥解密、PG 两种拼写和 URL 覆盖，非法 schema 在连接前返回。架构、app、cli 和 cmd 通过。
- 4F e4e4ad4 · kernel/allowlist 统一 IPv4 映射、IPv6、空项和非法条目。已签名快照只校验，控制面写入才清理空项。保留错误文案。内核、快照、引擎、架构和 surface 通过。
- 4G 5fe9724 · CLI 验收末尾两个 debug 调用显式指定 prod，修复默认 dev 与演示生产数据源冲突。CLI 与 Playwright 共用临时目录、环境清理、回环随机端口、超时和退出清理。静态二进制上两套完整验收通过。
- 4H 64ac1bf · 官方 Python SDK 2.3.0 在隔离环境验证工具调用、三条邮箱掩码、资源、受限工具错误和身份隔离。修复测试把工具错误当异常的误判。依赖、指南、CI 均已更新。
- 4I 6bcc752 · layerImports 声明允许的生产依赖，按层检查环路。保留具体存储、SQL AST、消费授权、随机源限制。临时注入 kernel → store 后测试按预期失败，移除后架构包通过。
- 4J 614c2b8 · CompiledCatalog 统一目录、规范、MCP 工具与资源的绑定筛选和授权字段投影。移除两端未使用的 Store 和 HTTP 刷新入口。环境、授权过期、未授权、未编译路由和连接清理测试通过。
- 4K f710923 · 响应缓存归目录所有，订阅事件前完成初始化。删除两个事后回调、重复全量清理与服务转发。事件范围测试在迁移前后分别通过，保留绑定、发布、账号、兜底事件的差异。
- 4L b750e2a · 工作台 SSE 真实网络测试先复现 5 秒无首帧。追踪、日志、指标共用 Response，保留 Flush、Unwrap 和实际状态。通过首帧与结束、字节计数、中间件、app 和架构测试。
- 4M f07462f · server、demo 和 App.Close 共用 StopStreams。两个存储均通过 EventHub 同步订阅，由请求循环直接接收关闭信号，去掉每连接一个额外协程。仅控制面构建管理处理器。真实 SSE、app、cli、控制面和架构测试通过。
- 4N 0a1d4d2 · PostgreSQL 跨连接池测试先用独立探针确认通知到达，再只发布一次真实业务事件。去掉固定睡眠。临时 PostgreSQL 18.6 实例上带竞态检测连续通过 10 次。

## 复审与验证

- 分批重新检查差异与反向引用。第二次检查发现 HTTP 和 MCP 的绑定过滤仍有副本，随后完成 4J。缓存订阅先于回调注册的问题在 4K 处理。真实网络测试暴露的 SSE 首帧阻塞在 4L、4M 处理。
- `npm ci`、`npm run typecheck`、`npm run build`、Vitest 18 个文件 83 项通过。先复现 App 类型循环，再检查完整生产导入图。
- `CGO_ENABLED=0 go test -p 3 -count=1 -json ./...` 记录 290 项通过、11 项环境跳过，38 包有用例、9 包无用例。`go vet ./...`、gofmt 和 git diff 检查通过。`go test -race -p 3 ./...` 通过。
- 补跑 8 组 PostgreSQL 测试，覆盖迁移、加密、审计、通知、治理事务、趋势、异常写入、幂等与 Webhook。使用隔离回环 PostgreSQL 18.6，结束后停止并清理。4N 仅修改测试，另以 `-race -count=10` 复验。
- 在同一份最终 Go 二进制上分别启动干净 demo，CLI 工作流、Python MCP SDK 和完整 Playwright 工作台验收通过。CI YAML 本地解析通过。未运行远端 Actions、发布或部署。

## 剩余任务池

| 状态 | 事项 | 继续条件 |
| --- | --- | --- |
| 待确认 | IAM 允许点号和 64 字符角色 ID，快照最长 63 字符且不含点号 | 明确旧版本导入兼容目标，决定放宽快照或限制新增角色 |
| 待确认 | 代理协议头信任、CORS 暴露头、作者令牌格式与失效响应 | 确认反向代理拓扑、浏览器调用方和客户端错误码契约 |
| 待确认 | 旧密钥注册失败沿用原行为，未改为阻止启动 | 需要运维明确密钥轮换失败时的可用性要求 |
| 环境验证 | PG 16、MySQL 8.4、Linux 内存和文件限制、容器大小及部署 | 本机为 Windows，只有 PG 18.6。对应 CI 环境验证 |
| 观察 | OpenAPI 按请求生成的开销 | 对大目录采样延迟与分配，若需优化同时验证请求来源和授权到期 |
| 低优先级 | 其余测试夹具、发布工具版本和部署脚本 | 保留版本不同步发布和独立存储故障注入能力，只在确定相同生命周期后合并 |
