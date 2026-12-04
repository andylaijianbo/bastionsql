# Review142：107跨平台客户端发现与准备worker边界

## 实际源码与原要求

原09第3节、107第4/7条、137明确要求跨平台调用与非Windows本地可执行工具发现。当前prepare-worker无条件调用 preparePgBackupTools；冻结helper源码550–552明确非win32立即抛错，返回的缓存路径为Windows EDB build。当前正式入口只有cache-dir、没有本地pg_dump/pg_restore选择，故此实现尚不满足跨平台工具发现。不能用“本机Windows验证”代替跨平台入口，也不要求本机伪装Linux测试。

同一worker隔离只证明worker真实close，不能证明它已启动的版本/extract子进程结束。冻结helper runCommand超时分支目前 terminateChild后settle且注释明确不等待close；taskkill带/t并将error与close混合。这是具体公共边界，准备worker的说明“终止只留下原样cache”目前无证据，prepare可正在持lock/下载part/extract目录。父只kill worker并不自动证明其内部自有资源清理完成。

## 当前授权与完成标准

- 仍在107新工具范围内实现明确本地客户端发现/配置路径，使用平台正确后缀、真实pg_dump与pg_restore版本检查，两者同大版本且匹配服务器约束；不得安装系统服务或改全局PATH。Windows自动缓存功能保留。本机只验证实际Windows，其他平台实现与验证边界如实说明。已有helper直接工具路径支持如足够则复用。
- worker内每个自有子进程必须真实观察close且有共同预算；取消或操作期限到达后先请求worker有界清理再父最终关闭，内部child也要可证明归属和关闭。缓存锁/part清理仅本次资源，既有完整缓存不得删除。强制终止的未知缓存残留要如实报失败，不能说原样。
- 当前不授权改公共helper。若现有helper不能达成真实close证明，请列出需要改的具体函数/调用点、原测试影响及新增必要负向，root另写扩范围MD后实施。不能继续假设历史helper测试自动证明正式入口有界收尾。
- 原107全Store迁移/备份恢复/实际新服务调用要求保留。负向覆盖错误客户端/版本不符/超时取消；不靠mock平台冒充实际系统验证。

## 状态

先写本复审补充，交107 DeepSeek检查实际复用缺口并继续新工具范围。G1尚未通过，不派G2。
