# 第四轮治理 · 2026-12-18

基线 a24456a，分支 codex/governance-1218。接续 [第三轮任务池](round-3.md)。前端先 npm ci、build 再跑 Go，避免 embed 捕获空 dist。Vitest 83 项通过。

## 批次与任务池

- 4A 快照迁至 governance/bundle。CLI、HTTP、双平面测试同步切换。内建角色以 governance.BuiltinRoles 为准，权限集合以 kernel/rbac 为准。保留已有签名、脱敏与校验错误。架构测试检查包本身和子包，禁止 kernel 反向依赖。
- 计划处理代理 IP、消费认证、OpenAPI 缓存与写入头、启动配置重复和 Web 依赖。
- 待确认。IAM 允许点号和 64 字符角色 ID，快照仅允许 63 字符且不含点号。放宽导入或收紧创建均会影响兼容性，保留各自规则。代理信任和 CORS 行为同样不改。
- 4B HTTP 与 MCP 各两个入口共用 AuthorizeConsumer，HTTP 调用保留路由优先和拒绝审计。令牌只到认证层。删除重复缓存投影，畸形 CIDR 在直接令牌调用时也拒绝。架构、引擎、代理与 surface 全部通过。
- 4C 清除 App 的 TabId 中转与 4 条类型回边。Studio 独占的编辑、调试 Hook 随页面维护。TS AST 检查覆盖相对导入、再导出与懒加载，限制共享组件及 Hook 反向依赖。先在 CatalogView 复现循环，再通过 typecheck、build、83 项 Vitest。
- 4D 两个新测试先复现跨域名旧地址、缺工单头。删除成品文档缓存，保留路由与绑定缓存，目录和规范共用实时授权投影。未指定环境时目录查全部、OpenAPI 查生产。读写头契约、HTTP、引擎、架构通过。
- 4E app.Assets 取代 CLI 镜像。app 统一密钥环与数据库构造，CLI 显式 URL 优先，demo 固定 SQLite。运维测试先后验证旧密钥解密、PG 两种拼写和 URL 覆盖，非法 schema 在连接前返回。架构、app、cli 和 cmd 通过。
- 4F kernel/allowlist 统一 IPv4 映射、IPv6、空项和非法条目。已签名快照只校验，控制面写入才清理空项。保留错误文案。内核、快照、引擎、架构和 surface 通过。
- 4G CLI 验收末尾两个 debug 调用显式指定 prod，修复默认 dev 与演示生产数据源冲突。CLI 与 Playwright 共用临时目录、环境清理、回环随机端口、超时和退出清理。静态二进制上两套完整验收通过。
- 4H 官方 Python SDK 2.3.0 在隔离环境验证工具调用、三条邮箱掩码、资源、受限工具错误和身份隔离。修复测试把工具错误当异常的误判。依赖、指南、CI 均已更新。
- 4I layerImports 声明允许的生产依赖，按层检查环路。保留具体存储、SQL AST、消费授权、随机源限制。临时注入 kernel → store 后测试按预期失败，移除后架构包通过。
- 4J CompiledCatalog 统一目录、规范、MCP 工具与资源的绑定筛选和授权字段投影。移除两端未使用的 Store 和 HTTP 刷新入口。环境、授权过期、未授权、未编译路由和连接清理测试通过。
- 4K 响应缓存归目录所有，订阅事件前完成初始化。删除两个事后回调、重复全量清理与服务转发。事件范围测试在迁移前后分别通过，保留绑定、发布、账号、兜底事件的差异。
- 4L 工作台 SSE 真实网络测试先复现 5 秒无首帧。追踪、日志、指标共用 Response，保留 Flush、Unwrap 和实际状态。通过首帧与结束、字节计数、中间件、app 和架构测试。
- 4M server、demo 和 App.Close 共用 StopStreams。两个存储均通过 EventHub 同步订阅，由请求循环直接接收关闭信号，去掉每连接一个额外协程。仅控制面构建管理处理器。真实 SSE、app、cli、控制面和架构测试通过。
- 4N PostgreSQL 跨连接池测试先用独立探针确认通知到达，再只发布一次真实业务事件。去掉固定睡眠。临时 PostgreSQL 18.6 实例上带竞态检测连续通过 10 次。
