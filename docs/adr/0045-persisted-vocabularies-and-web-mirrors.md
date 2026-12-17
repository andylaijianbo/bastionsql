# ADR 0045: 持久化词汇的唯一来源与前端镜像

- 状态：已接受
- 日期：2026-12-17
- 背景批次：`docs/architecture/entropy-2026-12/round-2.md` 批次 2B–2Q

## 背景

工作台能力（工作流、晋级与批次、授权复核、调用趋势、应用冒烟）上线后，多个写入方与读取方各自拼写同一批持久化字符串：

- 调用通道 `smoke-*`、`workflow-debug` 由 engine 写入，sqlstore 与 governance 以三种不同口径过滤；
- 候选、评审、访问申请状态在 governance 状态转换与 sqlstore SQL 守卫中约 30 处字面量；
- 审计核对 SQL 重新手写动作名、回滚标记与 `api@env#vN` 发布引用；
- 前端在 9 处列举环境、4 处列举 API 类型。

拼写一旦漂移，读取方会静默漏数或误判，且没有编译错误。

## 决策

1. **持久化词汇归数据定义所在包。** 值写进表的字符串，常量放在拥有该记录类型的 `internal/store`：
   - `store/invocation.go`：调用通道、结果、合成身份；
   - `store/states.go`：候选状态、评审决策、访问申请状态（两组生命周期分开，拼写相同也不合并）；
   - `store/audit_actions.go`：被核对的审计动作、`ReleaseRef`、回滚候选 ID。
   SQL 文本通过字符串拼接引用这些常量。

2. **契约词汇归 contract / kernel。** 环境在 `kernel/environment`（`All()`），API 类型在 `contract.CapabilityKind`。持久化定义的解码与编译统一经 `contract.CompileStored`，工作流引用语法统一经 `contract.ParseWorkflowRef`。

3. **前端只镜像一次。** `web/src/api/client.ts` 以 `as const` 数组声明 `releaseEnvironments`、`apiKinds`，类型由数组派生；其他文件只引用派生类型与辅助函数（`isReleaseEnvironment`、`isPromotionSource`、`EnvironmentOptions`）。

4. **领域事件类型是另一份契约。** `DomainEvent.Type`（前端按前缀订阅）与审计动作拼写相同，但不共用常量，避免改一处牵动另一处。

5. **可执行约束。**
   - `internal/architecture/invocation_literals_test.go`、`state_literals_test.go`：上述字面量只能出现在各自的 owner 文件；
   - `internal/architecture/web_contract_test.go`：前端 `releaseEnvironments`、`apiKinds` 与 Go 侧集合相等；
   - `web/src/test/architecture.test.ts`：禁止环境字面量、散落的 `toLocale*`、components 导入 views、`client.ts` 反向依赖其他 api 模块。

## 后果

- 新增通道、状态或环境时只改 owner 文件；漏改前端镜像会被跨语言测试拦下。
- `"http"`、`"mcp"` 等通用词也是 URL scheme，未纳入字面量禁令，仍需评审把关。
- 前端镜像依赖正则解析 `client.ts` 的声明形式；改写声明格式时需同步测试。
