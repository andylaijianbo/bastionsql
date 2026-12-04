# Review169：工具代理空终态后的继续实施

## 权威状态与目标

166子代理收到FINAL_ANSWER但payload为空；root立即interrupt，返回completed:null。这是已确认终态，不是等待观察超时；没有交付或成功证据。root不推断它已经完成，也不推断具体停止原因。Goal继续，G1不通过。

root重读当前helper hash：3800BDEB702C841E063731A5F5CC167EBEA7A19F2EB097183AE99E4098CD4D80；helpertest 9DEADDB465F27375ADA28C219918E3391C435C8B381800BED6203B25CA0D7019。helper的endClient已局部改为到期仍请求end并如实报告未确认；此修改未验证，不能用160旧绿或166-before绿覆盖。

当前仅保存deepseek-166-helper-before.log：真实PG16.14，29项28通过1失败，44422.021ms，in-flight负向timeout expired约21440.6605ms，自己的PG停清。TLS fixture仍未修instance.url密码解析，原158日志失败保持。当前没有root活测试session。禁止触碰旧保留目录/未知进程，禁止把无日志的结果写成通过。

## 实施范围与具体下一步

承接166原独占范围和全部158/161/163标准。仅工具/helper、它们的私有测试、原手册/ADR0026必要说明和本轮证据；main transfer/tests/store-transfer-integration仍135唯一写，接受fixture/shared PGharness/生产/runner/package/lock/CI只读。

1. 先准确修复真实in-flight测试安排：当前LOCK pg_class早于helper连接，可能只锁住连接认证/登录。锁应在真实helper身份SQL成功之后才取得，使实际counts SQL进入active/Lock。可参考root161实际identity返回门闩，必须转发真实SQL结果，不mock查询或关闭。只针对自有独立PG，不锁住共享服务器。
2. 工具必须在真实counts运行期间响应shouldCancel，而不是只在步骤前检查后等待全部operation期限。增加真实操作中取消与期限两个场景，观察自己的backend不再active、原SQL promise实际结束、管理连接和主连接真实end，共用单调关闭grace，所有失败附在主失败且可见。到期不得新发副作用；end请求不等于关闭确认。不得降低为mock/仅连接取消测试。
3. 一次新名定向实际重现→修复→冻结→相关helper整包，失败日志保留。未通过不启动正式main。调整源后旧结果失效。
4. 原158 TLS：从instance.url解析合法真实用户名/密码；正确CA真实require/verify-full公共backup→新空库restore→实际内容，verify-ca IP成功而verify-full IP失败，真实wrongCA失败无产物/半结构；内部Node检查与native pg tools相同模式。保留自己PG/目录/连接关闭实际证据。不能只capture参数或把证书缺失当wrongCA证明。
5. 最终稳定源/hash、实际计数、自然exit和自己PG停清交root，root独立核验后才通知135正式整包。未完成时必须说明已改文件、真实失败、活session及停止原因，避免空FINAL。

## 调度

本MD先写；原166已停止，由干净上下文的新DeepSeek V4.1 Flash继续。最多两个实施者，另一位135仍在167修订。新子代理不以短观察超时为停止理由，不开启全unit/defaultPG/UI。全部G0–G6范围不缩减，真实企业/业务/部署决策最后。

### root进行中源码复审提醒（仍原161/163要求）

新startGuardedQuery已有运行中取消轮询与raw promise记录，尚未验证。当前settleBudget=Math.max(50,graceLeft())在grace已耗尽后额外等待，违反唯一共同期限；应以真实剩余时间为准，到期不再增加余量。新增withBlockedEmptiness finally仍吞ROLLBACK失败，且observer/blocker end失败在已有主失败时丢失；原161/163明确要求所有辅助关闭失败附主错误、继续处理其余自有资源与停库，不用finally覆盖主错误。

真实SQL用例需要明确观察自己的counts已active/Lock再触发取消；仅在query函数被调用后250ms计时并不能独立证明SQL进入等待。pg_proc锁与新管理连接取消SQL是否实际可行，按真实输出判断，不据代码注释断言成功。原所有预算保护、TLS与完整main要求保持；工具仍在准备，不作最终验收。
