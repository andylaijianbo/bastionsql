# 第十九轮：退出过程中尚未完成的资源申请

日期：2026-10-04。主代理对第十四、十六轮修改后的源文件继续复审。范围分别交给原 harness 与 cluster 实现代理，不互改文件。

## H06 [P1] 启动取消仍等待无上限的启动步骤

`startEmbeddedPostgres` 只在步骤之间调用 `checkCancel`，`cluster.initialise/start/createDatabase` 与默认 `Client.connect/query` 本身没有总启动期限。步骤卡住时，已收到 SIGTERM 的 runner 仍无法进入清理；第十四轮要求“不能启动无限等待”尚未满足。

要求：为完整启动和探测提供合理、可配置、严格校验的有限期限。期限到达必须先取消/停止本次拥有的初始化子进程与服务器，确认退出后才删目录；不能仅 Promise.race 后删目录而让后台初始化继续写入。无法确认退出时保留拥有的目录并明确失败。默认探测应有连接和查询期限并关闭 client。增加可控卡住步骤和取消期间期限测试；本机取消注入与 Linux 实际信号分别记录。第二次信号强制退出如保留，文档明确不保证强制路径清理，不能把所有终止都算作已保证清理。

## K05 [P1] 等待连接期间 close 已完成，迟到连接仍能执行工作

`runOnce` 在等待 `connectBounded` 前预留 active；`close({timeoutMs:0})` 可以将该记录 abort 并返回，但连接随后交付时，当前代码继续设置 lockClient、取锁并调用 handler。close 遍历时该连接尚不存在，不能视为已关闭。正在 handler 中关闭也把 lockClient 设为 null，后续 finalize/unlock 必须避免未处理的异常或记录永不退休。

要求：每个异步边界后重新检查关闭/取消；迟到连接只能归还/销毁，不能新取锁或调用 handler；所有结束路径必须移除记录并完成 finished，重复 close 结果准确。已经取消的 handler 应协作退出并能安全记失败，不能成功记为 ran。写确定性“连接被 gate 延迟→close→交付连接”和“handler 等待→close→handler结束”测试，证明无新工作、无泄漏、无未处理拒绝。

复审补充：executeRun 的初始检查不能覆盖随后 await startRunOn（BEGIN/INSERT/COMMIT）。此过程中close发生、提交Promise随后完成时，在调用handler前仍需重新检查controller/record状态；事务已经记running但没有执行handler的情况须记录取消/失败，不能留下永久running。增加gate在startRunOn最后COMMIT边界的测试，验证已完成close不调用handler。

## K06 [P1] 服务端 statement_timeout 不覆盖网络无响应

cluster 提供方接受外部 Pool，目前只执行 SQL SET statement_timeout。TCP 不返回查询结果时，数据库期限无法使 Node Promise 结束。要求实际的客户端查询期限或强制验证外部 Pool 的 query_timeout，并在期限发生时销毁不可信连接；不可将仍在执行的查询所用连接归还健康池。适用 limiter、jobs 状态读取与 finalize/unlock；有界连接之外，状态查询和关闭必须能结束。受控查询挂起测试证明请求有限失败和关闭可重试。已有数据库端 statement/lock timeout 保留。

## 已验证证据补充

主代理通过官方 npm registry 执行 `npm audit --json --registry=https://registry.npmjs.org`，退出码 0，已知漏洞 0（31 项依赖）。默认镜像的审计端点不支持审计，不能把此前失败当成通过。该结果只对应当前锁文件与当时数据库，后续新增依赖须重新核验。
