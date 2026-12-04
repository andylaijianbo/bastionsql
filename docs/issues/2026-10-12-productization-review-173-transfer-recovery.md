# Review173：恢复中断的G1迁移验证，保留全部验收要求

## 当前状态与完成标准

2026-10-12 root重新检查：collaboration仅root运行，无旧135/169活agent；最新文档仍172，未见后续完成证据。当前main仅部分管理调用传ledger，两处rollback-journal源以及末尾negative数据库创建/管理调用仍未接入。私有ledger-cleanup.test.js缺失，不能用删除验证文件当修复完成。

当前目标仍为整个G0–G6可实现部分，不缩减到这一个包。G0既有验收保留，G1尚未通过，后续正式阶段不得跳过门槛。

## 当前包（单一实施者）

1. 先读170/171和当前私有helpers/main，恢复tests/store-transfer-integration/ledger-cleanup.test.js。验证真实server关闭后受控错误与成功重试、真实checkout让Pool.end pending→超时保留→release→同一end确认、管理Pool未结束时schema真实存在和确认后真正删除。测试结束也有finally归属收尾，新的任何错误必须失败。
2. 已真实断言的预期历史错误用准确对象/集合记录，最终新增错误不忽略；主断言失败身份保持，附上所有收尾失败。不靠isConfirmed忽略DB/schema/目录操作错误，不把expected历史错误一律抛出。
3. main所有createDatabase/businessRows/userObjectInventory/tableNames/withAdminPool/createRollbackJournalSource调用真正传本次ledger；逐项核对实际调用，不止修改helper签名或正面路径。SQLite Store/quiesce在创建当刻登记，失败同时保留主错误与关闭错误。
4. 不改已接受157 fixture和任何工具；保持正式实时WAL同key/异key全13字段、实际解密、真实worker取消/期限、正式PG backup→新空库restore→新服务真正HTTP调用、完整源数据不变。不要降低为计数或测试加载通过。
5. 固定私有源后，受影响ledger包一次新名真实PG日志与hash；准确报告tests/pass/fail/cancel/skip、自然exit及自己的PG真正停止。完整main仍等待root确认工具固定，不运行全unit/defaultPG/UI。
6. 缺失测试必须补回，既有断言不得删除/skip，预算不放宽；旧失败日志保留。未知进程与旧审批拒绝目录不可动，不安装global runtime/service，无commit/push/deploy。

## 修改范围

唯一允许：tests/integration/pg-store-transfer.test.js、tests/store-transfer-integration/**、本包证据。原工具169、接受fixture/shared PGhelpers/harness、全部生产、runner、package/locks、CI均冻结。root只评审/写MD/独立验证，实现延续DeepSeek V4.1 Flash。因为此前429，只一个实施者，不另spawn。

## 工具失败仍未解除

root已核对10月6日实际root-169-inflight-current.log：两项0通过2失败、0取消/跳过、50890.256ms、自有PG停清、自然exit1；分别25678.6202ms与24961.7939ms，cancel request exceeded its deadline。前后helper/test hash相同DEAC5529…/D4383754…，不是源变动导致，不能以此前28项或参数检查绿覆盖。工具保持冻结，另文记录后续修订；本包不能提前正式迁移验收。

## 状态

先本MD，再由新单一DeepSeek实施，root复审。G1未通过，所有后续可实现范围保持，企业/业务/真实部署决策最后。
