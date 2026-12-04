# Review190：健康探针期限耗尽后仍执行查询

日期：2026-10-13。执行者 DeepSeek V4.1 Flash；复审者主代理。189 完成后处理，禁止重叠修改。

## 完成标准

共同单调期限覆盖健康候选、连接资料读取、DNS、连接等待、查询和结果写入。任何剩余预算为零或取消不得启动新查询；不允许恢复默认预算，超时不得返回 ok:true。默认普通 testConnection 行为、TLS、白名单、DNS pinning、清理归属保持兼容。

## 独立证据

主代理当前 pg-g2-serving 18/18，0 fail/cancel/skip，20083.3946ms，退出0，自有 embedded PG stopped。目标四文件前后 SHA256 相同。该通过不涵盖本缺陷。

受控 factory 是已有内部测试入口，不是真实数据库验证。root 实际调用正式 testConnection，单调期限15ms，factory受控同步占用30ms，再返回正常借连接。结果：expired:true、queries:1、result:{ok:true}、release1/end1，退出0且自有registry关闭。原始记录 .cache/review/root-190-health-probe-expiry.log。

源码已确认：src/server/datasource/index.js 两处 roundBudget(budgets.probe) || budgets.probe 在剩余为0时恢复4000ms；借连接后未检查期限/取消就发 SELECT1；返回success前也未核对。另外 resolvePinned 只接收 connConfig，调用处的第二个resolveTimeoutMs选项未被接收。按id读取的 store.datasources.get 以及正式健康任务的额外 get 没使用本轮期限，仍采用Store较长普通预算。

## 授权和范围

允许 src/server/datasource/index.js、src/server/index.js、cluster/health.js 和 PostgreSQL Store 最小内部有界读取能力（如必要），对应有意义的测试及文档。内存/sqlite/其他业务 get 默认契约不变，不改MySQL adapter、包版本、公共harness、fixture/tools、迁移或发布身份模块。

1. 每次await及每个副作用开始前重新检查同一单调期限/取消。去掉零预算回退。查询等待遵守剩余期限；完成后不报已过期成功。取消真实查询/连接需实际收尾，不能单纯race并丢弃资源。
2. resolvePinned真正接受内部缩短预算，原DNS安全规则不变。get/解密用同一剩余预算；可新增窄的PG Store内部读取方法，不暴露无预算原始client，不通过只race长SQL制造表面超时。去掉重复无预算读可行，但不弱化版本核对。
3. 使用现有受控factory补足确定性期限边界；真实PG覆盖Store池等待/读取的预算耗尽、实际取消和结束，保留18项全部断言。不得为测试延长默认预算、移除失败断言或skip。
4. 写 docs/issues/2026-10-13-review-190-health-probe-budget-evidence.md，区分受控证据与真实PG证据，实际源哈希、日志、数量、自然退出、资源结束。

不提交/push/部署，不清理历史未知资源。完成本修复再交付；性能脚本仍是下个必做包。

## 主代理追加：真实 PG 读取等待诊断

2026-10-13 root实际自有 embedded PG、隔离schema、正式PG Store与testConnection('probe',{deadline})：锁住自己的datasources表，pg_stat_activity确认读取处于active/Lock；本轮50ms，150ms后仍未结束，解除锁后总212.4776ms才返回deadline。日志 .cache/review/root-190-health-store-read-budget.log，自然exit0、自有registry/Store/Pool/Client/schema/PG全部结束。未执行未知资源清理。

这是旧代码读等待未遵守整轮预算的诊断，不是190修复验收：Node加载时 datasource哈希651B...F2A7、Store3D5B...BFE3；执行期间doer已修改Store磁盘文件为72CA...F00，datasource磁盘哈希仍相同。因此不声称整组源码前后固定或新修复失败，实验loaded Store仍是旧实现。期望修复后的新增窄读取实测按预算结束，并确认实际backend不会留长查询。

## 主代理追加：受控探针期限修复独立通过

root194实际重跑原15ms期限/factory同步30ms条件，当前datasource/index.js哈希0640CFFAA7434FB6C04E59C2A9E1CBDB7561F32667078330DEBF9600D62ADD6D前后相同：expired:true、result false/deadline、queries0、connects0、ends1，assert全部通过，自然exit0、自有registry结束。日志 .cache/review/root-194-health-probe-expiry-fixed.log。这只接受受控factory期限边界，不代表真实Store读等待、完整190或整个G2通过。
