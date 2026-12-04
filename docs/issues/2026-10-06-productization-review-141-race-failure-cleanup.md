# Review141：140最终源码的剩余失败路径收尾

## 独立验证及实际源码缺口

root独立 `node scripts/run-pg-tests.js --embedded tests/integration/pg-identity-races.test.js` 4/4，0失败/取消/跳过，2295.97ms自然exit0、自有PG停清。日志`.cache/review/root-140-identity-races.log`，运行前后test AF0E83E0…B9007、preload BE37C11B…AB1E2一致。正常路径绿色保留，以下失败路径仍与138要求不一致，因此暂不接受完整收尾范围。

1. 新ENOENT负向的finally无条件 `if exists gate.remove()`，即error/close等待抛错后未确认真实close仍删目录。改为严格handle.hasClosed后才清理，未知关闭保留并记录失败；正常路径原四项断言保留。
2. CLI race finally如果notClosed非空，整个adminPool.end也被放在notClosed.length===0内跳过，导致父进程自身已有admin连接未收尾。未确认child时应保留gate/schema，仍关闭父进程自己adminPool；不能因别人child未确认close留下自己的独立pool。失败诊断同时保留。
3. preload gate超时直接process.exit(42)，掩盖已构造Store的真实关闭，绕过106 CLI初始化失败清理。应抛明确Error让实际CLI失败finally执行Store.close，标记gate-timeout保留，不能继续bootstrap；不使用process.exit伪造资源完成。
4. CLI race顶层test.timeout从135原180000升至300000，138未授权加预算。恢复原180000，或先提出实际必须调整依据给root，不得自行通过放大外层造绿。Storeclose外层45s已解释其既有40s内限，保留，不改生产自身预算。

## 范围、完成标准及验证

仅135新增test/preload与证据。全部生产/107/公共helper/package/lock仍冻结。正常四项真实功能保留，针对真实gate失败可增加必要短门槛测试，确认非零、无账号/凭据/成功审计、实际CLI自然close，并真正走106失败关闭；不用等60s固定长预算，允许测试自身参数化gate值但不改生产。目录只有自己的且真实childclose后才删，父pool各失败路径都关闭。

最终定向真实包一次新日志后冻结交root，旧4/4及失败历史不得覆盖。G1尚未阶段通过，原Goal全范围保持。
