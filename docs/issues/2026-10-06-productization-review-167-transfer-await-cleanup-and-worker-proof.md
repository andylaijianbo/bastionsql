# Review167：正式迁移验证准备态仍缺异步等待、统一收尾与真实 worker 证据

## 实际发现与完成标准

root 读取159/162/164最新三个文件后确认以下问题。当前仅加载检查，不能验收，工具166未冻结，不运行正式整包。

1. `makeSqliteSource` 是 async。main 中 budgetSource/source 两处未 await，随后访问 Promise.file 得到 undefined，`DatabaseSync` 在真正阻塞/取消验证前报错，创建任务仍在后台运行。两处必须等待成功创建，失败也必须纳入自己的资源归属；明确实际 journal_mode=delete。
2. ledger 的 unconfirmed 是只追加的历史数组。root 用真实自有 HTTP server：第一次 close 在实际关闭后报告受控错误，第二次 close 实际成功；自然 exit0 输出 calls=2、actualServerListening=false，但 confirmedAfterSuccessfulRetry=false，unconfirmed仍保留旧失败。这证明成功重试不能解除删除阻止。未确认状态应对应当前仍未关闭资源；历史错误独立保留，不能把成功重试变成无错通过，也不能永久保留已确认资源。新增有意义的真实关闭失败/重试验证。
3. main 仍使用共享 withTestSchema。它在 callback 返回后无条件 DROP SCHEMA，自己创建的 Pool 没有私有 SQL/连接/end 预算。ledger 的 target close 失败只记录、不抛出，callback 可以正常返回，schema 会在 target 未确认关闭时删除。必须在当前私有目录实现统一归属且有界的 schema 管理，关闭未确认时保留 schema，不改共享 helper。任何管理 Pool 也必须实际 end 并显露失败。
4. main 的 after(cleanupTempDirs) 会无条件删除共享 makeTempDir 登记的所有目录；ledger 保留目录的决定被最终 after 绕过。正式包的目录/SQLite 来源改为私有统一归属，或提供严格受控的等效办法；没有真实关闭确认就不得删除。共享 helpers/fixture/生产全部冻结，不通过改共享函数解决。
5. export temp prefix 的目录出现是在实际 spawn 前创建，且扫描整个 OS temp 会接受其它并行 CLI 的目录。它只能证明某个进程准备导出，不能证明本次自有 worker 已开始等待。信号条件必须与本次实际 worker 对应，确认实际 spawn 成功、实际 PID/入口/源匹配，并证明持有的 rollback-journal 锁确实阻塞该只读路径；之后才发真实 SIGINT。可以通过私有 preload 观察并转发真实 child_process.spawn 的结果/事件，给本次私有 gate 写安全确认；不得替代 worker、伪造 close/exit/SQL，或只扩大 sleep。公共 helper 接口仍只读。预算用例同样记录真实 worker 已开始及到期前没有目标副作用。

## 修改范围与交付

仅原135 DeepSeek 修改 tests/integration/pg-store-transfer.test.js、tests/store-transfer-integration/** 和本轮证据。已接受157 fixture、工具166所有文件、生产、共享PG/工具 helpers、runner、package/lock/CI均只读。13集合全字段、同/异key真实解密、实时WAL正向、完整正式PG backup→新空库restore→全新服务真实HTTP与源完整数据不变保持。不得降低要求或放宽预算。

真实失败和主错误身份、所有收尾错误均可见；创建、关闭、schema/DB/目录删除由同一当前归属决定；失败引用可重试。准备完成后报告hash和真实定向收尾验证，新日志不覆盖历史。完整迁移测试仍等root明确工具冻结通知。

## 状态

先本MD，再交原DeepSeek。G1未验收；全部G0–G6可实现范围继续，决策最后。

### root当前快照独立验证：重试状态

新日志.cache/review/root-167-cleanup-retry-probe.log。实际自有HTTP server完成listen；第一次实际close之后受控报告失败，第二次close成功。calls=2、actualServerListening=false、confirmedAfterFailure=false、confirmedAfterSuccessfulRetry=true、historicalErrors=1，命令自然exit0。helpers源前后hash相同7BDF5F799B9223D72B9F30B0B6C0AB8408F1D20AA80343B0E877407CC3C1ED13。证明当前快照已修复第2项成功重试恢复确认并保留历史错误；不证明SQL管理pool、创建失败收尾、worker真实阻塞或正式完整迁移，准备源仍可继续修改。

### 新定向记录与剩余复审项

root实际读取deepseek-167-ledger-cleanup.log：真实PG16.14、2/2通过、0 fail/cancel/skip、572.2763ms、自己的PG停清。读取deepseek-167-targeted-cancel-gate.log：真实公共migrate取消单项1/1通过、0 fail/cancel/skip、3602.8734ms、自己的PG停清；是定向准备记录，不作为最终稳定源整包或完整迁移通过。工具166尚未冻结。

当前私有withAdminPool把end失败记录并抛出，但没有把未确认管理pool登记到ledger；createSchema在withAdminPool返回后才登记，如果CREATE已成功、end报告失败，schema归属会漏记。这仍是上文第3/4项所有自有资源统一归属要求：管理pool end未确认时不能继续DROP或删关联目录，失败引用要能重试；schema应在CREATE真实成功当刻登记。root已提醒原135，不允许改共享helpers或生产。
