# Review123：CLI测试只接受真实close记录

## 完成标准与复审结果

121定向20/20不能替代整包回归。root检查最终源码发现waitForExit的raw ChildProcess兼容分支仍以exitCode/signalCode拼出kind:close，违反121明确要求：exit或exitCode不能替代stdio全部关闭的close。末尾兼容测试也只验证exitCode，不能证明真实close。root此前Windows继承输出试验未复现exit早于close，不把该试验写成复现证据；本次依据是实际源码与已写验收标准直接冲突。

完成标准：只能复用spawn开始注册的真实close/error记录；未观察的raw ChildProcess明确拒绝，不凭退出字段补造close。迟到等待和多个等待者仍返回同一真实结果；有界超时失败不宣称资源已回收。

## 范围与修订要求

仅tests/integration/pg-server-startup.test.js及106证据MD；生产源码、其他测试、共享harness、runner、package和lock全部冻结。122独立修改任务测试，不接触它。

- 推荐删除raw兼容分支，要求runCli返回的已观察handle；无有效handle立即明确报错。若保留兼容，只允许spawn时已有真实close观察记录的对象，不能从exitCode/signalCode推断。
- 原真实child先close再等待、并发等待断言保留；增加未观察raw ChildProcess拒绝断言，证明不会捏造结束结果。自己的真实child仍等待已注册close收尾。
- 修改注释及证据，撤回“所有路径都未使用exitCode替代close”的不实说明；原121及204/198/2/4失败历史保留。
- 新负向和真实启动包各验证一次后冻结。root在122也结束后统一跑完整默认PG，成功前不验收106，不派107。

## 状态

已写修订要求，交原DeepSeek V4.1 Flash实施；root只复审。
