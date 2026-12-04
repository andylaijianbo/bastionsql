# Review170：167真实管理Pool关闭重试失败继续修复

## 实际证据

root读取deepseek-167-ledger-cleanup-run2.log：真实PG16.14，4 tests、2 pass、2 fail、0 cancel/skip，840.798ms，自己的PG停止并清理。失败是Pool重试实际calls仅1而非3，以及schema管理Pool重试后仍未确认。旧2/2不能证明新增加的管理Pool路径。

root独立执行安装的真实pg Pool：新建Pool、不连接外部库，第一次await end成功，第二次await end拒绝 `Called end on pool more than once`，命令自然exit0。新测试包反复调用已成功end的realEnd；不能把pg Pool当成重复end可成功的server。

## 修改要求（原167范围）

1. 自有Pool保留实际end请求与promise。等待超时后真实end若仍进行，重试观察同一个实际操作；不要重新end同一Pool，也不要靠pool.ended字段假定连接已经退出。实际失败/未确认与历史错误分开，真实确认后允许清理。受控测试报告错误与实际close必须明确区分，可以缓存真实end操作再在测试层报告一次受控错误，不能伪造关闭结果或删除失败断言。
2. root当前源发现只有createSchema pool登记。独立withAdminPool以及DROP schema新建管理Pool仍不登记；DROP end失败后仍可继续DROP DB/删目录。所有本包管理Pool在创建当刻登记，end未确认必须阻止后续删除，保留可重试句柄；CREATE成功与管理Pool关闭失败不丢schema归属。原167已要求这一点，不改共享helper/生产。
3. rollback-journal来源的SQLite Store及quiesce连接也必须在创建当刻记录；seed与close/rollback同时失败不能被finally替换主错误，关闭未确认不能删来源目录。不得把管理资源之外的原167统一归属要求遗漏。
4. 新schema测试用tableNames==[]并不能证明schema存在（不存在也返回[]）。用实际pg_namespace查询证明CREATE后存在、未确认时保留、确认重试后不存在；控制失败测试里的真实SQL结果不mock。
5. 失败断言也执行finally收尾，每个新私有测试目录/自有server/pool/schema都能准确归属，关闭未确认保留并报告，不能依赖测试成功之后才执行清理。旧run2失败日志与已创建资源不隐瞒，不用广泛glob删除补救。

仅原135改main transfer、新私有helpers/tests及证据，接受fixture/全部工具169/sharedPG/生产/runner/package/locks/CI冻结。修改后运行受影响的私有管理Pool定向一次新名日志，source固定后再相关整包；正式完整迁移仍等工具共同冻结通知。原全13集合、实时WAL正面/真实worker取消、正式backup→新空库restore→新服务真实调用全部保持，预算不放宽。未验证不宣称G1通过。

## 状态

先MD，再交原DeepSeek。原Goal全部G0–G6保持，业务决策最后。

### 进行中源码复审提醒

root随后读取当前closePool，出现pool.ending && (pool.ended || pool.totalCount===0)直接删除引用并返回true，且每次仍重新调用pool.end。该路径违背第1项，实际关闭promise没有确认时不能据统计字段放行删除。DROP新管理Pool和独立withAdminPool仍未统一登记；第2项保持，不以createSchema单点登记代替全部资源。此为未冻结准备源的纠正提醒，不作完成结论。

### root真实在途Pool关闭试验

新日志.cache/review/root-170-real-pool-pending-end.log。root用自有真实嵌入PG创建Pool，真实checkout client并SELECT 1，调用一次end后100ms观察still pending/实际end未settle。释放自己的checkout client后，同一个end promise真实resolve。无第二次end，无虚假close/结果；全部自有资源收尾，自有PG.stop成功，命令自然exit0。

建议新增/修订的真实重试测试采用这一可证场景：握有真实client让end暂不完成，私有严格关闭预算报未确认并保留目录/schema；然后实际release，重试观察同一个实际end完成，才允许清理。这样证明原生真实pending结束与重试，不依赖人为在已完成end之后反复抛错并期待SDK可重复end。仍必须保留历史错误与所有失败，原断言的保护目标不删，不能按ending/totalCount字段假定完成。
