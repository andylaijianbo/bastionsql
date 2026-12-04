# 批次证据：G3 企业身份与会话正式接入（review-202）

日期 2026-10-13。实施者 DeepSeek V4.1 Flash。本文件记录本批次**真实执行的命令、原始结果与边界**，不替代主代理独立验收。所有“完成”均指已实做并有本次真实测试记录。

## 1. 本批次范围与新增代码

| 组件 | 文件 | 说明 |
| --- | --- | --- |
| Sessions / OneTimeStore（memory） | `src/server/store/memory-session.js`、`src/server/store/index.js` | 以 store 单序列 `mutate` 保证 CAS/一次性消费/容量预留原子性 |
| Sessions / OneTimeStore（SQLite + PostgreSQL） | `src/server/store/sql-session.js`、`src/server/store/sqlite.js`、`src/server/store/postgres.js` | 同一套逻辑，仅占位符/JSON 参数/时钟表达式按方言区分 |
| PostgreSQL 迁移 0006 | `src/server/store/migrations/0006_sessions.js`、`migrations/index.js` | `sessions`、`one_time_records` 两表；schema 版本 5 → 6 |
| 身份运行时 | `src/server/auth/runtime.js` | 会话管理器、CLI 设备码流程、JIT 账号绑定与角色重算、按配置构造 IdP |
| HTTP 接入 | `src/server/http/index.js` | `/auth/*` 公开与鉴权端点、`/manage/auth/session|renew|logout`、会话 Cookie 认证、CSRF、auditor 只读、会话错误码→HTTP 状态 |
| 服务装配 | `src/server/index.js` | 注入 auth 运行时、`auth` 暴露面、`identity-sync` 协调任务 |
| CLI | `src/cli/dataapi.js` | `dataapi login/logout/whoami`，令牌 0600 落盘 |
| 角色 | `src/kernel/roles.js` | 新增 `auditor`（只读） |
| 配置 | `src/server/config.js` | 新增顶层 `identity`/`session`（schema 由 runtime 严格校验） |

## 2. 语义对齐说明（不是“新增契约”）

Sessions/OneTimeStore 的方法集与语义严格对齐 `src/server/auth/session/REPOSITORY-CONTRACT.md`，
并逐条对齐既有测试固件的判定（`put/putBounded/putBatch` 注入 `status=pending/attempts=0/polls=0/consumedAt=null`；
`bump` 建桶 `status=active`；`prune` 清理过期或已消费；`update` 不隐含“未消费”，`consume` 隐含且仅一次）。

关键实现决策（有测试覆盖，非放宽）：

- **提交时时钟**：SQL 方言的 `now` 表达式（SQLite `julianday`/`strftime`，PostgreSQL `now()`）在事务内评估，避免排队事务用过期的调用方时间戳接受已过期记录。
- **SQLite 存储类**：`sessions` 的截止列是 ISO 文本，SQLite 中 INTEGER 永远排在 TEXT 之前，因此会话截止比较使用**文本时钟** `strftime('%Y-%m-%dT%H:%M:%fZ','now')`，与 `toISOString()` 同格式。
- **SQLite 占位符**：`?` 按文本出现顺序绑定，`renew` 的最后一个截止条件使用独立占位符；`prune` 先建谓词再分配 `LIMIT` 占位符。
- **scope 编码**：登录流程的 scope 键为 `providerId + "\u0000" + tenant`。NUL 不能作为 PostgreSQL 文本参数，故 scope 列统一存 `JSON.stringify(scope)`（确定性、可逆、写入与查询两侧一致）。`one_time_records.data` 用 `text` 而非 `jsonb`，因为 jsonb 拒绝 `\u0000` 转义。

## 3. 真实执行记录

### 3.1 单元与集成（默认 store）

```
node --test "tests/kernel/**/*.test.js" "tests/cli/**/*.test.js" "tests/server/**/*.test.js"
# tests 792  # pass 792  # fail 0  # cancelled 0  # skipped 0  # todo 0
```
日志：`.cache/review/deepseek-g3-unit-full2.log`

### 3.2 全量 PostgreSQL（embedded 真实 PG）

```
node scripts/run-pg-tests.js
# tests 264  # suites 10  # pass 264  # fail 0  # cancelled 0  # skipped 0  # todo 0
# duration_ms 235947.849
[pg-test] embedded PostgreSQL stopped and temporary data removed
```
日志：`.cache/review/deepseek-g3-pg-full.log`（自然 exit 0；自有 embedded PG 已停止并清理临时目录）

### 3.3 PostgreSQL 存储/迁移/就绪/会话定向

```
node scripts/run-pg-tests.js tests/integration/pg-store.test.js tests/integration/pg-store-migrations.test.js \
  tests/integration/pg-store-readiness.test.js tests/integration/pg-session-store.test.js
# tests 37  # pass 37  # fail 0
```

### 3.4 HTTP 身份与会话（memory store）

`tests/server/auth-http-session.test.js`：`/auth/providers` 公开且不含秘密；设备码 start→approve→token；
重复 claim 为 409；会话 Bearer/Cookie 均可读 `/manage/auth/session`；Cookie 写操作缺 CSRF 为 403、正确 CSRF 续期成功；logout 后会话失效；
`auditor` 可读 audit/settings/system.jobs/system.health，不能读写账户与数据源（403）。

### 3.5 CLI 端到端（真实 server + 子进程）

`tests/cli/auth-login.test.js`：`dataapi login`在 stderr 打印待批准码、人工批准后落盘 0600 令牌、`whoami` 输出账号与角色、`logout` 删除令牌并使 `whoami` 失败。

## 4. 未完成 / 明确边界

| 项 | 状态 | 原因 |
| --- | --- | --- |
| 工作台前端登录页与会话化改造 | 未做 | 需改 `index.html`/`app.js`，本批次未触及；后端接口已就绪 |
| LDAP/AD 对容器化 OpenLDAP 的真实 bind | 未在本批次重跑 | 既有 `tests/server/auth-providers-ldap-flow.test.js` 使用内置 TLS 目录夹具；真实 AD 目录待企业环境 |
| 飞书/企业微信真实网络换码 | 未做 | 需企业应用凭据、回调域名、出口策略（用户待决策） |
| 设备码流程与上游 IdP 的连接 | 部分 | 设备码已用于**会话签发**；IdP 登录当前提供 LDAP 口令表单与飞书/企业微信授权码两条路径 |

## 5. 纪律

未提交/push/部署；未安装全局依赖；未操作未知进程或资源；测试资源均为本进程自有（临时 e2e schema 与临时目录已清理，embedded PG 自然退出）。
