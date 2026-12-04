# Review114：G1监听失败与CLI关闭失败

## 完成标准和实际证据

本包补106原失败收尾要求；106/112尚未接受，不开始107。

root最终源码独立真实PG启动11/11，自然10.291秒且自己的测试库清理；日志`.cache/review/root-pg-startup-after112.log`。完整unit756项755通过1失败，另交115，不能宣称完整回归绿。

root实际占用127.0.0.1随机端口，再构造拥有memory Store的真实服务并listen：EADDRINUSE后自有Store.close调用0次、retentionStillScheduled=true。finally由root手动close并释放自己的占用服务，无资源残留；日志`.cache/review/root-g1-listen-failure-after112.log`。原因是readyPromise.then的拒绝回调只处理ready拒绝，成功回调内listen失败不会进入该回调。

root通过运行时包装真实createStudioServer，在真实close完成后抛fixture-close-failure，再调用实际CLI main bootstrap显式memory：observedCloseFailure=true而exitCode=0。CLI finally吞掉close异常，输出成功。日志`.cache/review/root-g1-bootstrap-close-after112.log`，含本次瞬时memory fixture的一次性token，无真实账号/持久库；后续证据勿复制token值。

## 范围和要求

仅106既定src/server/index.js、src/cli/dataapi.js及对应测试、证据。其他冻结范围不变。

1. listen所有失败路径（包括实际EADDRINUSE、非loopback配置拒绝、同步app.listen抛错、ready失败）均尝试关闭自有资源并停retention；保持原启动错误，不泄驱动秘密。注入资源不关闭，关闭失败真实记录/可重试，不静默假成功。
2. 关闭期间等待初始化的listen不得晚绑定；重复close安全。不要捕获后又提前绑定；listener需正确移除，不能累积错误监听。
3. bootstrap关闭失败必须非零并安全报关闭失败；不得finally吞异常后exit0。start初始化/listen失败关闭异常也需明确表达收尾未确认；保留原错误并不回显URL/key/token。成功token本来已输出不能撤回，文档说明操作成功但关闭未确认的区别。
4. 加真实占用端口失败测试，核对实际自有PG池为空/retention停止及端口释放；受控关闭异常测试证明bootstrap非零，注入资源保护与close retry保持。测试负向不要放宽授权或吞失败。
5. 只针对性复跑变更包一次，稳定冻结交root；完整unit/默认PG/UI由root最终独立运行。证据不得把之前755/756写绿。

## 同包补充：初始化期间的信号

root实际CLI main配合运行时服务fixture，让首管理员accounts.list等待独立barrier：资源已创建但SIGINT/SIGTERM新增handler数量均0，等listen成功才注册；日志`.cache/review/root-g1-startup-signals-before114.log`。没有向别人的进程发信号，fixture由root释放并在结束时关闭。

106的信号收尾要求也须覆盖初始化/等待ready阶段：在资源创建后、首次异步初始化前注册受控关闭handler，信号取消后不允许晚到bootstrap/listen成功或端口绑定；finally移除自己的handler，不能删其他调用者handler。bootstrap命令同样保护已经创建的自有资源。加barrier受控初始化中信号负向测试，证明实际close被调用、晚到listen被拒绝、非零/取消状态明确，自然结束。不得新增测试专用生产分支或process.exit掩盖收尾。
