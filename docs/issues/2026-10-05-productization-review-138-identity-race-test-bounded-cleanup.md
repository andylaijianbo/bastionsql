# Review138：135身份竞争测试的真实有界收尾

## 复审与完成标准

135真实三项已自测3/3，源码独立范围正确，但新测试复制了已修过的等待缺口：waitForRaceClose超时后强制close等待catch空处理；runRaceCli把error和close合为先到的settlement，finally将error结果也当结束；gate轮询timer unref；admin Pool无连接/语句期限，pool.end无独立上限，finally清理错误会替换主要错误。

不能只用顶层test.timeout宣称实际自有child/pool已收尾；129已发生过“断言失败后drop无限等待”，本包不能重introduce同类问题。完成标准：实际close独立记录，error只作为失败诊断，不代替stdio关闭；必要等待保持引用并有界；自己的SQL/Pool清理有界失败可见，主要错误保留；未确认自己的child结束不删除其仍使用的gate目录。

## 范围与要求

仅135新增测试和helpers/identity-race-preload.js及证据；全部生产、既有129/126/106/sharedhelper/harness/runner/package/lock冻结，不修改其他代理107文件。

- spawn起分别保存error诊断与真正close Promise。正常/超时/finally都确认kind close；不凭exitCode或已resolve的error拼关闭证明。去掉强制close等待的catch空处理，若关闭也失败与原超时/断言用AggregateError或cause保留。
- gate/ready轮询用有引用有界timer，不依靠PG socket恰好保持事件循环。超时不可继续正常bootstrap并掩盖未达成屏障；父测试明确失败，finally仅收尾自己的child。
- admin Pool连接/SQL/schema删除/最终end有明确期限，store已有关闭预算复用；两个Store关闭都检查。preserve primaryError同时记录cleanupError，不把schema查询失败当不存在，也不删除未确认关闭child的目录。
- 增加必要真实子进程失败观察负向，证明error与close分开且失败可见；选不存在的自有可执行路径或受控真实child，不能模拟生产结果、扩大主应用接口。
- 135原三项功能断言保留，最终专用包一次后冻结交root；原3/3日志保留新名不覆盖。无需重跑unit/整默认PG/UI。

## 状态

先写修订意见，交135同一DeepSeek补齐，107独立实施不受影响。
