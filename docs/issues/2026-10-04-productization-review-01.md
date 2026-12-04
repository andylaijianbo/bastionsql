# 产品化第一轮：Phase 0 复审与修复要求

**日期**：2026-10-04  
**基线**：`741e104`；参考 [第三轮审查](2026-10-04-gemini-third-review.md)、[Goal 计划](2026-10-04-productization-goal-plan.md)。  
**执行者**：DeepSeek V4.1 Flash；**Reviewer**：主代理。  
**状态**：修复要求已写，待实现及独立验收。

## 0. 结论与证据

单元基线：182 tests，181 pass，0 fail，1 skipped。Gemini 修复不能据此认定全部完成。

主代理已复现 R01：测试模式创建内存服务器、bootstrap 管理员、把 `auditEvents.create` 替换为抛异常，POST 创建 consumer 返回 HTTP 500，但 `store.consumers.get(id)` 仍返回对象。现有 third-review test 15 只查 HTTP 状态，不查数据是否撤回。

## 1. P0 — R01 管理操作失败后仍保存变更

**位置**：`src/server/http/index.js` 的 `recordAudit` 与所有管理写操作，publication/identity/datasource/store 服务。

**要求**：memory/sqlite 提供统一 `store.transaction(async fn)`，把管理变更与审计放在同一隔离边界；失败全部恢复。SQLite 不可只用同步 `BEGIN` 包住异步 fn 而允许其他请求插入同一事务；并发调用有串行/连接隔离，嵌套调用不死锁。memory 快照须包含所有 Map/array/audit 对象并深拷贝；无锁读不能看到未提交对象。事务应适用于服务直接调用和 HTTP 写路径。不得以“先记录审计再修改”代替共同成功。

**验收**：至少 memory/sqlite 的 consumer create、binding revoke、account disable/token revoke、candidate activate/rollback，在审计抛错时请求失败且对象/active pointer/token/历史全部保持原状；并行成功/失败请求互不回滚；成功一次业务变更仅一条对应审计。测试原来的 HTTP 500 无残留。HTTP 成功响应只能在 COMMIT 后发出，不能在事务回调中 res.end 后才提交；提交本身失败也必须返回失败且不提前显示成功。事务结束后继承的异步上下文不能继续当作有效事务写入。

## 2. P0 — R02 配置接受非法类型，密钥变量未真正贯通

**位置**：`src/server/config.js`、`src/server/index.js`、store/crypto、execution/hmac、CLI。

**要求**：文件与 `options.config` 都经过同一严格类型与范围校验/默认合并；未知键拒绝；整数/有限数字、正数上限、默认值不得大于上限、boolean 不得接受字符串、数组元素/端口/存储类型/TLS 结构逐项校验。允许 retentionDays=0 的语义明确为禁用清理，不可被 `|| default` 覆盖。所有 `secrets.*Env` 贯通实际加密与参数 HMAC，不修改全局 process.env 实现实例配置。设置响应脱敏且只报实际生效值。

**验收**：YAML false 和字符串 false 区分；NaN/负上限/不合法端口/未知 store/config object 均失败；只配置自定义密钥变量时 SQLite 加密写读/HMAC 正常，默认变量不应意外使用；不同实例密钥不互相污染。

## 3. P0 — R03 TLS 声明不能替代真实加密

**位置**：`src/server/index.js` listen，HTTP createServer，CLI 与配置。

**要求**：`listen.tls` 若配置必须创建实际 HTTPS，读取有效 cert/key，失败拒绝启动；返回真实协议 URL。仅 `trustProxy=true` 不等价 TLS 终止，必须显式 `behindTls` 且代理信任范围明确，或明确 `allowInsecureHttp`。dev 旁路只限严格本地、拒绝代理头，正确处理 IPv6 Host；生产不能伪造 Host 或代理头获得免认证。服务监听错误必须 reject 而不是未处理异常。

**验收**：HTTPS 握手请求成功、普通 HTTP 无法认证到 HTTPS 端口；TLS 配置错误启动失败；仅 trustProxy 非回环启动失败；IPv4/IPv6 本地模式、forwarded headers、冒充 Host 的认证测试。

## 4. P1 — R04 清理只在启动调用，关闭未释放资源

**位置**：`src/server/index.js` executeRetentionPurge/listen/close。

**要求**：初始清理与周期清理真实执行，配置校验、记录最后成功/失败；失败不静默吞掉。计时器 unref、不会重叠执行，shutdown 取消并等待在途清理，再关闭 datasource pools/HTTP/自有 Store（注入资源所有权说明）；不监听也可以安全关闭。为后续 PG 单任务互斥保留明确接口，不提前宣称集群安全。

**验收**：使用注入时钟/调度器或明确短测试周期验证第二次清理、失败记录、close 后不再运行、pool/store 不残留。审计失败清理必须撤回。

## 5. P0 — R05 主机校验没有校验 DNS 的实际连接地址

**位置**：`src/server/datasource/index.js` normalization、validateHost、pool creation。

**要求**：拒绝未知驱动连接字段、非法协议/端口/ssl、TLS 禁止关闭证书验证；主机解析和实际连接使用同一经过校验的地址，不可校验后让驱动重新解析。拒绝 IPv4/IPv6 link-local、metadata、mapped IPv4 绕过；明确配置的精确内网白名单允许正常业务库，广泛 wildcard 不可授权 metadata/loopback。DNS TTL/pool 重建重新校验。密码不得进日志。测试 adapter 注入仅测试/显式依赖注入可用，不能隐藏生产假路径。

**验收**：注入 DNS resolver 返回 metadata/mapped/link-local 时拒绝；允许内网精确 host 返回合法私网地址且连接固定到该地址；域名重绑定不能改变已校验 socket 目标；连接查询 options/host 注入仍拒绝；证书验证有效。

## 6. P1 — R06 真实 PG 测试实际上尚不可通过

**位置**：`tests/integration/pg.test.js`、package scripts、CI、新隔离 PG helper。

**证据**：默认白名单为空使注册失败；测试创建 TEMP TABLE 于一个连接，datasource pool 使用另一连接无法看到该表；超时错误期望也需核对真实 driver 行为。

**要求**：隔离随机 schema/table（不要 TEMP TABLE 跨连接使用），精确 localhost 白名单；参数注入、超时、只读写拒绝、maxRows+1 截断、options 注入至少五种真实 PG 断言。清理仅本次随机 schema，不触碰非测试数据。`test:integration` 无环境应失败；普通 unit 不包含 integration，避免普通 unit skipped。可添加 Windows 支持的 embedded-postgres devDependency 用于本地真实 PG，自有 loopback 端口与临时目录，全程实际二进制，不用 pg-mem 代替；CI 可用 PG service，均须严格运行。测试 PostgreSQL 配置不得在 src 出现 DATAAPI_TEST_*。

**验收**：本地主代理可运行自动 PG 入口且真实 suite 0 skipped；未配置环境运行严格 integration 非零退出；CI 文件会启动 PG 并运行 integration。

## 7. P1 — R07 遗留问题逐项核对与工作台验收

**要求**：把第三轮 N1–N11/O1–O13 的已修复/证据/本轮待修/延期列入本文件结果，不遗漏原文中的测试之外要求。核对 SQL tokenizer、查询键白名单、bootstrap 安全输出和密钥先检查、错误脱敏、认证失败限流与审计、reviewer 的团队/API 读取与审批权限、MCP 基本 auth/202。完整 SSE/version/list_changed 明确放 G6，不声称现在已有。

`tests/prd.spec.js` 已有服务器模式场景，必须实际运行，不能重复增加相同测试替代真实验证。若发现其他实际缺陷，先报告主代理，由主代理补书面 review 再修改。

### R07 补充：盘点发现的具体遗漏

- `/manage/settings` 读 `retention.auditDays`，实际配置名为 `auditEventsDays`；tokenTtlDays 恒回退 30 却无生效配置。展示真实字段与值，移除没有执行依据的声明；同步工作台读取字段。
- datasource registry 的 `seedMockTable/getMockTable` 与 `adapter.mockDatabases` 仍保留；按原 N9 移到测试 helper 对象，生产 registry 仅标准 adapter 方法，现有测试改用 helper seed（因此代理 A 可以修改 tests/server 中使用这些方法的测试；不改代理 B 的 integration）。
- `bootstrapAdmin` 缺审计：创建管理员/签发 token/审计同一事务，失败无账号/token 残留，二次 bootstrap 并发仅一次成功。
- MCP initialize 声称 `tools.listChanged:true` 但目前无通知通道：Phase 0 如实关闭声明，G6 实现后再打开。
- 主代理追加复现：`/mcp` 使用无效 `Bearer dapi_invalid` 发 notifications/initialized 返回202。HTTP通知分支吞掉handleMessage认证异常；合法通知202不能代替HTTP认证。先完成消费方认证，再决定通知是否不回复JSON-RPC；invalid/revoked/expired凭据任何MCP请求均401，不能被缺id/nullid/notifications前缀绕过。有效已认证通知继续202，参数协议错误按实际支持版本处理。测试记录无效通知、普通request、合法通知；正式SSE/version仍G6。

## 8. P0 — R08 Reviewer 跨团队审批与正常读取不一致

**位置**：HTTP `isApiVisibleToActor`、candidate approve/request-changes；publication.approve 输入缺team范围。

**主代理复现**：仅 reviewer、team-a 的账号对 ownerTeam=team-b 的候选 GET 返回403，但 POST approve 返回200并实际保存审批。仅检查角色不能代替资源范围，无法读的候选却可以审批。

**要求**：reviewer 可读取本团队 API/candidates/review inbox并按所需角色审批；不能 propose/activate/debug 或看其他团队数据；跨团队 approve/request-changes拒绝且不留下审计以外业务变化。api-admin/platform-admin保持明确平台范围。HTTP向publication传完整可信actor（含team），直接服务调用也使用同一资源授权；兼容旧测试中没有team的内部actor必须显式测试上下文/资源归属，不允许生产默认跨团队。需要业务特殊跨团队审核时未来通过显式授权表达，不能隐含放开。

**验收**：本团队reviewer列表/详情可读及合法审批；跨团队读/approve/request-changes403；developer自审批仍403；reviewer不能发布或debug；真实UI reviewer收件箱有本团队待审项。

## 9. 分工与修改范围

- 实现代理 A：R01–R05/R07/R08 生产代码、相关新增 server/CLI tests、必要 ADR。不要修改 package.json/lock、tests/integration、scripts 测试 harness、CI。
- 实现代理 B：R06 package scripts/lock、tests/integration、scripts 测试 harness、CI 与测试说明；不要改 src、现有 server tests、app.js。
- 生产接口由现有函数演进，双方必要接口说明通过主代理协调。一次只安排一个代理修改同一文件。

## 10. 主代理复审记录

2026-10-04 主代理运行 `node --test tests/server/transaction.test.js`：12 tests，12 pass，0 fail，0 skipped。验证当前HTTP事务与Store基础回滚可用；本轮仍执行中，未整体通过。

R01 尚须复核/补齐：当前 publication/identity/datasource 的直接服务方法尚无本身事务与审计保证，不能仅HTTP调用通过就关闭“服务直接调用”要求；SQLite还需与memory等价覆盖binding revoke/account disable/rollback，及提交失败返回失败的验证。后续同一服务由CLI/任务调用不能绕过审计与失败撤回。根据原§1要求继续补齐，审计事件不能因HTTP与服务双写而重复。

主代理另独立运行PG harness，真实PostgreSQL **16.14** loopback实例ready后成功stop，证明本机可以运行真实PG；业务PG suite尚未独立验收。
