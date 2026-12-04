# 产品化第九轮要求：PG 接入、迁移与备份

**状态**：2026-10-05 G0与独立PG Store已由root验收；106生产启动接口已冻结，root现有默认PG206/206接受136；135补真实身份竞争验收、107/134迁移与正式恢复按137同G1内并行实施。G1尚未阶段验收，G2正式接入未派。  
**执行者**：DeepSeek V4.1 Flash；**Reviewer**：主代理。补齐 [review-02](2026-10-04-productization-review-02-postgres-spec.md) 的集成部分，不能省略验收。

## 1. 接入启动

修改store exports、strict config、createStudioServer、CLI start/bootstrap；正式默认postgres需明确连接配置，缺连接不能静默落SQLite/memory。配置 store.type/sqlitepath/PG环境引用/池预算严格区分，密码/URL不在settings和启动log返回。server构造仍兼容既有同步调用：Store ready promise在listen前完成，所有HTTP readiness真实查询migrationversion（async await），error被稳定映射。

G0每实例crypto/HMAC provider传给PG，不经process.env全局覆盖；server ownStore和注入Store所有权明确，初始化失败也释放自有pool。CLI SIGINT/SIGTERM graceful close，启动失败非零exit，bootstrap交易审计且多进程唯一首admin。

## 2. 数据迁移

新增受控CLI或script，从SQLite只读导出（禁止隐式升级原库）到空PG目标，保持id、timestamps、release/approval/hash/token摘要、invocation/audit和encrypted datasource connections。确认密钥相同或明确source/target keys做重加密，错密钥拒绝；不把ciphertext解密失败当空字符串。

生成中间JSON涉及秘密不能默认打印stdout；文件exclusive创建、0600/Windows访问说明，参数schema校验，不信任任意collection名生成SQL。默认目标非空拒绝；校验完整性后整批事务导入，失败不留下半导入。目标数据库范围由配置控制，不删除已有数据。

契约如果当前Store缺完整历史导出接口，可新增 `exportSnapshot/importSnapshot`，包含version和有序tables的内部规范，memory/sqlite/postgres皆实现；不能透过只返回最近100条的list当全量导出。audit/invocation数量大时需要有界批次及snapshot一致性；批次导入依然不能半提交。审计链将来迁移与checkpoint边界明确。

## 3. 备份恢复

提供Node脚本跨平台调用pg_dump/pg_restore（发现可执行程序并记录版本），argv不含密码，PGPASSWORD仅子进程env且不打印。备份文件exclusive写、防止覆盖；仅指定库/schema，用可验证完整格式。恢复默认空目标，拒绝任意现有库覆盖，错误非零exit。凭据密钥不混在同份明文dump，恢复文档必须有独立key/checkpoint恢复步骤。

本地嵌入PG已可用16.14，可把pg_dump工具路径从devbinary package发现，测试不得要求用户手工补全可自动获得的工具。备份→隔离新库恢复→服务读取release/binding/credential/invocation/audit→调用真实业务测试表，原库保持完整。故意破坏dump不能显示成功。

主代理实际盘点：当前 @embedded-postgres/windows-x64/native/bin 只有 initdb.exe/pg_ctl.exe/postgres.exe，没有pg_dump/pg_restore。不得假定该依赖内含客户端工具。实现者可从PostgreSQL官方Windows下载页链接的EDB binary ZIP取得同大版本客户端工具，保存在workspace明确忽略的工具缓存目录，不安装系统服务、不改系统PATH。下载/解压限定该目录，有界失败与版本验证；记录官方来源、真实版本和实际SHA256（本地计算摘要不是供应商已签名证据）。来源 https://www.postgresql.org/download/windows/ 、https://www.enterprisedb.com/download-postgresql-binaries 。2026-10-04官方页当前16系列为16.15；备份工具可用兼容16.x，不要求与测试16.14小版本完全相同。无需用户手动准备此可自动取得依赖；下载或网络真失败才按实际限制报告。

## 4. 兼容与历史安全

独立PG contract发现 memory/sqlite duplicate/create overwrite、deep-copy或filter差异时，先列具体失败测试写review补充，再修公共Store。releaseNo按历史max+1，rollback后的新发布不覆盖旧release。API route conflict/候选stale/最后管理员的跨实例竞争统一在事务边界，不只本进程锁。

旧测试缺team的actors尽量明确补fixture归属，不能放松新授权；旧配置默认SQLite需要显式迁移说明或测试设置SQLite，生产不能靠NODE_ENV/test绕过真实默认。

## 5. 主代理验收

memory/sqlite/PG全Store契约；真实PG双实例发布/并发409/审计rollback/未来schema拒绝；CLI PG start/bootstrap/restart；SQLite迁移原文件hash不变/数量与内容完整/错误密钥无残留；dump/restore再调用；旧unit+Playwright全部通过。未有完整命令、数量、真实版本和可复跑fixture证据不能标G1完成。
