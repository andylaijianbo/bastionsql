# 第二十三轮：并行测试实例的进程所有权

2026-10-04，交原 harness DeepSeek，仅修改其 scripts/harness/tests/文档范围。

## H08 [P1] 全局 childObservers 会把别的实例进程记为自己所有

主代理真实复现：同一 Node 进程 `Promise.all([startEmbeddedPostgres(),startEmbeddedPostgres()])` 创建两个PG，二者PID均存活；只 await 第一个句柄.stop() 后，第二个PID也被杀（`otherStillAlive:false`）。两个根代理自建测试实例均已清理，无真实业务实例。

原因：每个 observeChild 无条件加入 ownedChildren，patchSpawnLike 对每次嵌入PG spawn通知所有 observer。正在同时启动时，每个实例都收到其他实例的 initdb/postgres child。现有“先完成一个，再失败另一个”的测试不能覆盖。

要求：依据异步调用上下文或 child 参数中的本次唯一 databaseDir 严格归属，仅保存当前实例真正创建的句柄；捕获 initdb/helper 时也不得扩展到其他实例。并发启动的成功/失败/取消互不干扰，stop任一只清理自身；真实两个并行实例测试停止A后B仍可连接/SELECT，最后各自关闭。不能通过禁止测试并发掩盖所有权问题。

## H09 [P1] 按命令行 marker 扫描不是可靠退出证明

当前 PowerShell scanner 的命令文本自身含有 marker，可能把扫描器本身计入结果；枚举错误用 catch返回[] 又把“无法确认”视为“没有活进程”。须限定PG二进制/精确参数/父子关系，排除当前进程及scanner，枚举失败拒绝删除并保留重试。优先可靠句柄避免全局进程扫描；Windows需隐藏辅助窗口。禁止凭任意命令行子串终止进程。

## H10 [P1] 测试全部输出后 Node 仍未退出

主代理本次 lifecycle 运行输出14项后（第12项失败），数分钟仍在运行；只剩父Node3592和测试Node23828，未发现它们的PG子进程。须定位期限取消后遗留的定时器/连接/库内初始化Promise，不用强制process.exit掩盖泄漏。测试子进程整体等待也须有合理上限与本次拥有资源清理；成功/失败都自然退出且退出码准确。最终交接前用独立子进程复跑整个harness测试验证自然结束。
