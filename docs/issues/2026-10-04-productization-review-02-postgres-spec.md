# 产品化第二轮要求：PostgreSQL 正式 Store

**日期**：2026-10-04  
**状态**：独立Store模块可以预备实现；G0 主代理验收前不修改启动/CLI以替换现有正式存储，不宣称Phase 1通过。  
**执行**：DeepSeek V4.1 Flash 实现，主代理复审。依据 [Goal](2026-10-04-productization-goal-plan.md) G1 和路线图 Phase 1。

## 1. 决策与文件边界

先写 ADR-0026 并在 ADR-0025 标注修订，正式部署用 PostgreSQL；开发/单机试点仍可明确选择 SQLite，memory 仅测试/显式临时模式。不得编造企业数据库地址或密码。

新增 `src/server/store/postgres.js` 与版本化迁移模块；对应 shared contract 与 PG integration tests。先完成独立 store，再由单一集成代理修改 `src/server/store/index.js` exports、config、server factory、CLI，不能与 G0 同时修改这些文件。独立实现者仅拥有新增postgres/migrations、`tests/store-contract/`、`tests/integration/pg-store*.test.js`、ADR-0026与ADR-0025修订，不修改G0代理文件；共享crypto通过注入provider或现有接口使用，接口兼容由主代理协调。迁移/备份CLI工具由后续集成工作包实现，不能因尚未接入而声称G1整体完成。

`createPostgresStore(config)` 接收 pg pool 配置（生产 URL 从明确环境变量或受保护配置获得，settings 从不返回 URL/密码）、可选 schema（严格标识符校验，默认 public）、连接预算与 crypto provider。可使用同步返回带 `ready` Promise 的 Store 以保留 `createStudioServer` 同步构造接口；所有 store 方法/启动/listen 必须等待 migrations ready。init 失败不监听，readyz 不泄露详情，close 可重复且释放 pool。关键接口/初始化方式记录到 ADR。

## 2. 数据一致性与完整接口

覆盖现有 Store 的 apis/candidates/approvals/releases/activations/consumers/credentials/bindings/invocations/datasources/accounts/authorTokens/auditEvents 的全部方法，filter/limit/order/缺失值结果统一。禁止把大量表导入内存后模拟 Store；参数 SQL，索引/唯一约束真实生效。JSONB 可用于业务结构，身份/引用/去重/筛选字段必须数据库约束或索引。连接配置只能加密保存；list/HTTP 无秘密。

包括 `transaction(async fn)`、`kind=postgres`、`schemaVersion`、`isMigrated()`、`close()`；事务使用专用 client 与 AsyncLocalStorage，嵌套复用或 savepoint，不能把未提交连接泄露给其他请求。store方法必须使用当前事务client。数据库驱动错误映射稳定，unique/stale激活返回409业务错误。

管理事务跨实例隔离：bootstrap、最后管理员保护、propose幂等、approve、activate、rollback与审计同成同败。可先使用单个 transaction advisory lock 序列化管理事务以保证正确性，明确吞吐限制；后续细化资源锁但不能牺牲边界。激活重复/并发不同候选不得生成重复 releaseNo 或覆盖他人的 active pointer。rollback后新发布的 releaseNo 需单调递增，不能使用 activeReleaseNo+1 覆盖旧历史；memory/sqlite同样契约。

发布记录 database 禁止 UPDATE/DELETE（只允许有文档说明的隔离测试 schema 清理）。audit_events/invocations普通UPDATE/DELETE禁止；受控保留清理在transaction明确授权，不能允许配置任意请求就开启删除。schema owner/数据库超级用户的权限边界在部署文档中说明。

## 3. 迁移

有序不可修改 migrations 与数据库version表，同一 PG/schema 并发启动只有一套迁移执行，pg advisory lock 持有至结束且释放。比代码新的版本拒绝启动；迁移错误撤回version与DDL。已存在版本不能重写成功版本；测试migration可以注入人为失败版本以验证，不把DATAAPI_TEST_*分支写进src。

PG 16+ 必须真实运行：空库初始化，上一版本升级，未来version拒绝，故意migration失败后结构/version未变，同时初始化两 store不重复建表。readyz核对运行时schema版本，不能仅返回常量true。

## 4. 迁移工具与备份

SQLite→PG：只读打开源（不能隐式升级真实源），按类型导出完整业务历史与token哈希、ciphertext；JSON 导出包含 secrets 时默认敏感权限与提示，不在stdout输出秘密。默认只允许空目标，校验版本/数量/引用，整批事务，失败无半导入；幂等/重复策略明确。不同密钥迁移必须明确提供原/目标密钥或拒绝，不能静默丢凭据。新增CLI `store migrate` 或独立script，参数及示例有文档。

备份：`pg_dump` 和恢复script（shell跨平台可Node驱动），校验程序存在与退出码，禁止在命令行/日志泄露密码。只对隔离测试PG随机database/schema演练，恢复后服务发布/凭据/调用记录可读取；不覆盖已有非空目标。

## 5. 必须验收

1. 同一套 contracts 对 memory/sqlite/postgres 跑，至少完整生命周期、deep-copy不修改存储、重复id/release不覆盖、filters/order、token吊销、凭据加密、事务回滚/嵌套/读隔离。
2. 真实PG的双服务器：A发布B读取/调用；两个候选并发激活一成功另409；跨实例审计失败不保存变化。
3. rollback再发布不覆盖已存在release，历史连续可读。
4. 并发迁移/未来版本/失败回滚、release原生SQL改删拒绝、普通audit改删拒绝而受控保留可执行。
5. CLI使用PG真实start/bootstrap/status、restart持久化；factory兼容原 memory/sqlite 测试。
6. SQLite真实fixture迁移后所有对象等价且原库字节不变；错误密钥拒绝；导入失败整个目标不变。
7. 独立backup/restore测试成功，关闭后无pool/child-process残留。

主代理运行 `npm run test:unit`、`npm run test:postgres`、新store-contract与双实例integration、`npx playwright test`。实际通过数量、版本与schema记录到本文后再标记G1完成。
