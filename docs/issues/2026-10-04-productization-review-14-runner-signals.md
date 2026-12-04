# 第十四轮：测试入口的启动期退出与并发关闭

2026-10-04。主代理独立执行最新版 harness-lifecycle.test.js：6项全部通过，0失败/跳过，51.6秒。第十轮并发目录误判和未确认进程退出就删除目录的问题已经通过这些测试。

## H04 [P1] runner 在启动 PG 期间尚未注册退出处理

scripts/run-pg-tests.js 当前 signal bridge 在 runNodeTest 内创建，即 await startEmbeddedPostgres 返回后才注册。启动PG期间 SIGINT/SIGTERM 的默认终止可能留下已创建的实例/目录，文档却泛称 parent终止总会清理。把信号范围扩展到 main 初始化之前与完整 finally，支持启动取消或记录请求信号等待有界启动清理；不能用信号处理忽略退出，也不能启动无限等待。测试子进程发信号须限定本测试创建的runner，仅处理拥有资源。Windows不支持相同POSIX信号语义时用可控取消注入验证本地路径并写明平台差异，Linux实际信号测试放CI，不冒称已经执行。

## H05 [P2] 并发 stop 调用必须共用一次清理

stop() 当前仅完成后设置stopped；两个同时调用可能都进入removeTempDir，第二个因目录所有权已移除而失败。同一个句柄 Promise.all([stop(),stop()]) 应两个完成且只清理一次。失败仍保留后续重试，不能缓存永久失败的Promise。加入真实句柄并发关闭测试。

范围：原PG harness代理的 scripts/lib/postgres-harness.js、scripts/run-pg-tests.js、harness tests/说明/CI；其他文件不改。独立6项证据保留；补充测试先失败再修。
