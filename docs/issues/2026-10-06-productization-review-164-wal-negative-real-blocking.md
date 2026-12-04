# Review164：159超时与信号检查不能假定WAL写锁阻塞只读

## root实际证据及完成标准

159主验证初稿对已接受的实时WAL源用另一DatabaseSync BEGIN EXCLUSIVE，然后假定只读export持续阻塞以测试期限/800ms SIGINT。SQLite官方[WAL说明](https://www.sqlite.org/wal.html)明确正常WAL写者不阻塞读者，exclusive事务不等于独占连接locking_mode。

root用自己.cache/review内新临时SQLite做实际试验：journal_mode=wal，第二连接BEGIN EXCLUSIVE，第三readOnly连接实际SELECT count仍成功1行、约0ms。版本sqlite_version=3.51.2；所有连接rollback/close后只删除自己创建的文件与空目录，命令自然exit0。日志root-163-wal-read-exclusive-probe.log。不能让迁移正常完成/先写入目标后才发信号的偶然调度构成通过。

## 修改范围与要求

- 仍原159/135唯一修改main transfer、新私有helpers、164/159证据；shared tool helpers与生产/fixture冻结。
- 正面同/异key实际实时WAL全13内容迁移保持，不改变正式源要求来让负向更容易。
- 期限与取消负向提供真实可证的阻塞或独立严格可控门闩，确认真正export child已开始等待、尚无target副作用，再触发expiry/外部信号。不得仅sleep 800ms假定CLI还在工作，不mock child/close或以单纯人为process.exit当取消。
- 可为原生锁负向使用单独自有且合法的rollback-journal源（全内容离线复制/导入，源key匹配），与实时WAL正面来源和证据明确区分；真实读/导出阻塞可验证，不能假称WAL BEGIN EXCLUSIVE锁住reader。
- 每个用例期限/信号主要错误、child真正关闭、无半导入、源内容不变与锁/holder清理失败可见，原162收尾规则保持。正常成功迁移不是取消测试通过；测试自身超时也不是工具预算拒绝。
- 工具修改161/163与TLS158尚在进行，仍只准备，最终整包等root共同冻结通知后一次新日志。原assert/预算不放宽，不跑全unit/defaultPG/UI。

## 状态

先MD再交159原DeepSeek。G1尚未通过，全部G0–G6范围保持。
