# Review 91：默认 PG 完整回归的两项快照失败

root运行默认 `node scripts/run-pg-tests.js --embedded`：真实PG16.14，172 tests、170 pass、2 fail、0skip/cancelled，147.17秒自然退出，正常停库与本次目录清理。日志 `.cache/review/default-pg-after-interrupted82.log`。

失败均在新deadline-contract PostgreSQL组：import waits/export overrun，unhandledRejection `PostgreSQL store is closed`，withSerializedTransaction约696行。不能接受G0默认入口或82包；较早113绿不代表这个新状态。

root随后只运行 `pg-store-snapshot.test.js`：24/24、0skip/cancelled，27.32秒自然退出并正常停库清理（`.cache/review/pg-snapshot-focused-interrupted82.log`）。这进一步证明不能拿窄包绿替代默认入口；错误与测试并行负载/同步条件有关，不能忽略或删除。export测试即使自然读13表已超过60ms而绿，也没有证明管理lock真的阻塞读取。

## 确认测试设计缺口

- blocker Promise在try内定义，assertion失败直接finally关闭Store，从未finally等待blocker；400ms handler返回后尝试COMMIT触发未处理拒绝，原断言错误也被混淆。应立即观察并在finally有界收尾，不删除必要断言。
- 固定sleep30不证明事务/锁已进入，尤其默认全套同时启动很多真实schemas。必须有实际获得锁/handler进入的ready信号后再启动计时操作，不能靠延长sleep碰运气。
- PG exportSnapshot是独立REPEATABLE READ READ ONLY事务，不拿管理advisory lock。当前blockStore管理事务不会阻塞MVCC导出读取；不能为通过错误测试给导出增加无需求的管理锁。export负向应用真实AccessExclusive表锁或受控checkout/查询阻塞，确保实际被测阶段确实等待并受同一deadline。memory/sqlite自身串行队列可以用各自正确阻塞器，不强行同一机制。

## 原G1范围继续

服务恢复后 DeepSeek V4.1 Flash 原G1按82/91一起完成，仍仅Store/snapshot/helper/专用tests与证据，不碰正式09/config/CLI/HTTP/迁移/package。

- 先定位原始业务断言与晚到拒绝，修正确同步/观察/收尾，禁止删test或宽松成不检验deadline/目标空。
- 82实际实例key、budget、全部队列/checkout/lock/语句/提交前检查等原要求继续，nested transaction如支持须明确外部commit边界；不宣称收到COMMIT应答丢失还能保证数据库未提交。错误key读失败稳定错误不返回空连接。
- 精确PGsnapshot+39 memory/sqlite、完整默认PG、旧unit自然退出且0失败/跳过；配真实表锁/慢insert已存在测试一起验证，不只mock performance.now证明运行期。
- 目前root仍审查，实施被429中断不等于代码交付完成，证据注明实际172/170/2状态。正式09仍等待G0。
