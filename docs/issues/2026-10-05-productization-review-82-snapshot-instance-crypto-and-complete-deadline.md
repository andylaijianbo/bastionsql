# Review 82：快照实例密钥与出口预算/事务期限仍未完成

root真实PG+Store/snapshot113/113、0失败/跳过，17.10秒测试自然退出、停库清理通过。输入捕获、索引getter、安全整数及单调helper已有进展。但原75/78/80关键要求仍缺，不能接受整个快照包。

## 实际复现

1. source=createMemoryStore({secretKey:'same-instance-key'})创建加密datasource，export后同secretKey的新target.importSnapshot拒绝，SQLAPI_VALIDATION_FAILED。import默认targetCrypto是模块全局encrypt/decrypt，不是本Store.secretBox；SQLite同样全局，PG是defaultCrypto而非实际secretCrypto。正常实例密钥未参与快照验证，当前test全用process.env碰巧通过。
2. 不同实例key的source→target，加import options.crypto={encryptSecret:x=>x,decryptSecret:x=>x}直接导入成功。不是显式source→实际target重加密，而是用伪provider绕过目标校验，原80明确禁止。现.datasources.get把解密/JSON失败吞掉返回{}，此后无法使用真实连接。
3. connectionEnc='enc:not-real-ciphertext'默认导入接受；legacy decryptSecret对parts不符合直接原样返回，assertSnapshotCiphertexts只startsWith+不throw导致畸形密文入库。必须导入前严验加密格式和实际目标可解、JSON连接形状，不改crypto.js全局旧接口。
4. memory.exportSnapshot({maxBytes:Infinity})、{maxTotalRecords:null}、{batchSize:1e100}均实际接受。export readOptions仅白名单，预算不走normalizeBudgets；其他出口也??默认/裸budgets，原80“四项严格预算”未闭环。
5. 源码原80操作总期限仍仅import入口assertAlive；PG每条insert/empty SELECT用q默认Store语句/checkout预算、withSerializedTransaction最终COMMIT未接snapshot.deadline；SQLiteinsertSnapshotRows后COMMIT未check；memory最终状态换入前未check。PG导出先13表Promise.all全部readAllRows收集，然后COMMIT，再counter计总字节/记录；不是“读取阶段共同总计数”。readAllRows每表独立maxTotal、boundedQuery不接remaining。helper注释和交付声称完整覆盖不代表实际接线。

## 原范围继续

DeepSeek V4.1 Flash G1仅原75/78/80 Store/snapshot私有helper/专用tests/issues，禁止改crypto.js/config/CLI/正式默认/他方文件。core整体unit742、PG数据源8、UI24已独立通过；R2技能81与默认测试79仍待G0gate。快照本包未接受，正式09仍等待。

## 必须补完（既有要求，无新产品功能）

- 三backend默认实际实例crypto，import不可覆盖目标key。sourceCrypto仅显式reencrypt源解密依赖，输出须用目标实例encrypt并再以实际目标decrypt校验。不支持crypto override可明确拒绝并更新专用tests/契约；正确相同key自动成功、不同key无显式rekey拒绝、explicit rekey保留目标可用性。
- 严格enc格式/可解/连接JSON；畸形enc与返回原字符串/错误key任何backend无半导入。数据源读失败不得假空连接，明确稳定脱敏错误；此属既有原75错误key不是空连接要求，三backend一致。
- export/import所有允许预算统一严格归一化，null/Infinity/unsafe/hardlimit拒绝；每backend真实入口测试，不只helper。非预算provider依赖分开schema安全捕获。
- 真正把同一deadline传入排队/checkout/锁/事务每句/逐条/COMMIT前并rollback：剩余预算限制各阶段，不能完整走默认5s才超时；超时之后不能继续提交。memory/sqlite提交前同样检查，导出每批跨所有表共用总record/byte/node预算，超限立即停止读取/rollback，不能读完整表以后计数。
- 真实PG锁等待/慢语句及控制连接stall、SQLite锁等待/大量插入deadline、memory提交前deadline负向：时间有界且目标0对象。必须测试运行阶段与commit前，不能只输入capture1ms失败来替代。数据库实际测试自然退出、全部source/key值不入日志。
- 更新75/78/80/82统一证据，逐项写实际入口测试。上一交付“全范围完成”撤回到尚未验收，不写未实现的全操作有界/实际目标key声明。
