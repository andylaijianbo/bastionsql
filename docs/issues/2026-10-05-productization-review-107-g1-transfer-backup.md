# Review 107：G1正式接入第二包——迁移、备份与恢复

## 状态与完成标准

review09原范围的第二包，待106启动包源码及接口稳定后派发。未派发，不提前宣称G1通过。

2026-10-05更新：root现有完整206/206已通过136，生产接口稳定，137允许同G1内并行派发本包；原“未派发”保留历史，当前已交独立DeepSeek。135独立身份测试与本包全部验收前仍不标G1通过。

126是本包只读SQLite入口预算补充，派发时必须一并读取；root实际非法参数被接受及先读完后统计已写证据，按126明确范围修改，不用此次发现任意扩改其他Store。先通过106/123/125后的root完整默认PG再派本包。

126/131/132已作为独立准备由root验收（133），函数冻结。134要求正式迁移对原生同步阻塞使用真实有界外层隔离与close观察；派发时一并读取，不用同步函数10项绿当作CLI全程硬预算已实现。

完成标准：用户可以通过明确命令把只读SQLite完整迁入空PG，或备份正式Store并在全新库恢复；恢复后的真实服务可读取发布/绑定/凭据/审计/调用历史并调用真实业务表。失败原库不变、目标没有半导入、已有备份不覆盖，秘密不进argv/日志。

## 现有可复用能力

src/server/store/sqlite.js已export exportSqliteSnapshotReadOnly，直接DatabaseSync(readOnly:true)，不用createSqliteStore打开源触发升级。三个Store的snapshot已完成实例密钥、总预算/完整导入原子性与密文验证。scripts/lib/pg-backup-tools.js已有preparePgBackupTools/dumpDatabase/restoreDatabase，有界子进程、目标空检查、独占文件及整批恢复；当前实际工具16.11与PG16.14同大版本，缓存可复用，不重复下载。旧15项备份演练为简化表，不能代替本包正式Store证据。

## 文件边界

新增scripts/store-tools/（或一个明确独立Node入口，避免与106 CLI共同修改）、tests/store-tools/、tests/integration/pg-store-transfer.test.js；中文操作说明、ADR0026迁移/恢复部分及本包证据。复用现有helper与Store，冻结106服务/config/CLI与其他生产模块。共用helper真有缺口先报告root写新MD，不自行扩改。

## 要求

1. 明确migrate/backup/restore命令，严格参数schema、未知参数/重复参数/非法预算拒绝，连接和key只来自明确环境变量引用；启动输出只显示安全操作摘要。目标PG限定明确连接库/schema，不删除现有业务库。所有Store/SQL/child资源finally有界关闭，SIGINT/SIGTERM取消当前操作后收尾，非零退出不假成功。
2. migrate先只读完整SQLite快照，保留id/timestamp/审批/全部历史/凭据摘要与密文；源只读事务一致性与完整schema核验复用已接受接口；目标非空拒绝，整批importSnapshot复用。支持明确source/target环境key重加密；错key拒绝，不能吞解密失败为空内容。
3. 中间JSON默认不写stdout；如用户选择保存须exclusive、0600、已存在拒绝，保留Windows权限限制说明。文件大小/记录数与操作总预算有界，不信任任意collection名生成SQL。只清理自己临时文件且核对归属，保留原文件。
4. backup/restore复用已接受pg工具，实际记录版本，密码只子进程PGPASSWORD；备份恢复在新空数据库/明确schema范围，已存在拒绝覆盖。不能在restore之前创建Store导致迁移占满目标；restore完成再创建服务验证。备份中包括正式全部Store数据/版本，密钥独立恢复，checkpoint边界据当前功能说明，不能编造G5审计链已接入。
5. 真实测试：SQLite正式fixture所有对象及超过默认list限制历史迁移完整，原db及存在的WAL/hash不变、失败错key/目标非空/版本错误/取消等原库不变；迁移成功后真实服务读取并调用。正式PG源由服务发布API/消费凭据/绑定/审计/调用记录构造，dump→全新库restore→服务重启读取与真实SQL调用成功；源数据未变。损坏dump失败且目标无部分结构，目标非空拒绝，已有备份不覆盖。
6. 与106共用已有测试fixture/服务API，不用简化同名表替代正式Store。必要独立业务数据源用自有真实PG测试表；已接受HTTP授权要求不能放宽。所有schema/database/temp只清理本次创建者，不操作别人的进程或数据库。
7. 中文文档提供可复跑命令、配置/env变量说明、备份与key分离恢复步骤、默认拒绝覆盖和失败处理；证据列真实版本、数量、内容校验、退出与收尾，不宣称实际生产部署/试点/合规已完成。

## 验收

实施者针对性入口负向+完整真实transfer各一次，稳定后交root。root独立复跑并核对完整G1 02/09/106/107要求，再完整回归。不得因为107通过单独标Phase1通过。
