# Review121：真实CLI测试及时观察结束

## 完成标准与实际结果

106/112/114/118/119源码冻结后root完整unit756/756（34.300秒）、新真实PG启动19/19（16.940秒，自有库停清）、UI24/24（37.4秒）。但完整默认PG204项198通过2失败4取消，196.784秒自然退出且自有库清理；日志`.cache/review/root-default-pg-after119.log`。因此不接受正式启动包，不派107。

其中`pg-server-startup.test.js:800`正常运行后信号清理用例cancelledByParent：Promise仍pending而事件循环已结束；后三项随之取消。runCli在spawn后只注册输出观察，waitForExit在等待日志之后才注册close且deadline unref。短命child可先close，再等close的调用者永久错过通知。单包19绿不能关闭这个真实整包失败。

另一个cluster job故障转移失败单列122，不在本包扩大生产范围。

完成标准：spawn开始即观察并保留真实child close/error结果，之后任意时刻等待结束都能获得原code/signal；exit事件或exitCode不替代stdio全部关闭的close。等待预算真实生效，无待处理Promise因无ref而被取消；失败只收尾自己的child。

## 修改范围和要求

仅tests/integration/pg-server-startup.test.js及必要同目录测试helper、证据；冻结106全部生产源码及其他模块/harness/runner/package/locks。不改500ms信号或延长预算掩盖丢通知。

- runCli即时注册close/error，保存settlement Promise或WeakMap状态，waitForExit复用；可等待多个调用者且已close后仍返回原close结果。
- 超时观察是有界真实等待，不能unref导致漏close时假取消；超时如终止自己的child，要等待真实close/收尾并失败，不能仅kill后当作已回收。
- 增加child先close、稍后调用waitForExit的受控真实子进程负向；保持自然退出/code/signal/外部handler保护断言，不能跳过后续四项。
- 定向新观察测试及真实启动包各一次，稳定冻结交root；最终完整默认PG由root统一复跑。保持原204/198/2/4历史，不能用窄包绿替代全入口。
