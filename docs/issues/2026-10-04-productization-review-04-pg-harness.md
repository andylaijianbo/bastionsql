# 产品化第四轮：真实 PG 测试工具复审

**日期**：2026-10-04  
**范围**：R06 实现过程中的 `scripts/lib/postgres-harness.js`、`scripts/run-pg-tests.js`、integration helper。  
**执行者**：DeepSeek V4.1 Flash（PG 分工）；主代理复审。

## H01 — 启动失败的清理必须覆盖完整生命周期

当前 `startEmbeddedPostgres()` 在 tempDir 创建后、try/finally 前动态import及构造cluster；启动后 version probe不在启动catch内。import/constructor/version probe失败可能遗留临时目录或已运行的PG。

要求：从创建临时目录开始到最终return全程有失败清理；只有成功返回handle才把清理责任移给调用者。`stop` 出错不能先标已停止而彻底禁止后续再清理，应明确重试/降级；杀进程与移除目录的顺序必须安全。只准清理本次生成的root，不允许把“OS临时目录任意后代”当作充分删除授权；拒绝tmp root本身、其他临时目录、前缀相同但未由本次持有的目录。

验收：注入startup/probe失败后child退出、临时目录移除；unsafe target删除拒绝。不需要人为破坏真实安装二进制。

## H02 — 测试进程异常结束也必须停止PG

runner只向child转发SIGINT/SIGTERM；若parent自身被终止、child启动error等，释放责任需明确。signal handlers不得无限累积，removeListeners只移除自己注册的回调。通过有界finally清理并保持失败exitcode。

integration `withTestSchema` 在createSchema失败时也需释放自有pool，不能因createSchema写在try外而泄漏；dropSchema失败应报告或聚合到原错误，不能吞掉后宣称清理成功。

## H03 — 固定测试依赖与证据

embedded-postgres选定版本记录真实server_version。CI的embedded Linux若root启动需要明确支持，不允许失败后skip/改mock。依赖使用准确版本（尤其beta）避免工具随环境漂移；CI服务与本地自动入口覆盖同一suite。

完成后报告 `npm run test:postgres` 的真实输出（server version、tests/pass/fail/skipped）与严格缺变量入口非零退出。当前生产模块正在R01重写，中途临时require错误不应通过修改tests掩盖；等模块完整后重跑。

## 主代理验证记录

2026-10-04 独立运行 `npm run test:postgres -- tests/integration/pg.test.js`：真实 PostgreSQL **16.14**，7 tests / 7 pass / 0 fail / 0 skipped。覆盖真实版本、参数注入、超时、只读拒绝写、截断、连接选项注入与白名单拒绝；测试进程退出后PG停止且临时目录移除。

主代理另运行 `npm run test:integration`（不配置测试连接）：按要求以exit code 1退出，未skip、未启动替代服务，严格入口验证通过。H01/H02异常清理仍待实现者补齐与复审；远程CI配置尚未在远端执行，不能声称CI已经通过。
