# 产品化第十轮：PG 清理测试的隔离与停止安全

**日期**：2026-10-04  
**执行者**：DeepSeek V4.1 Flash（PG分工）；**Reviewer**：主代理。

## I01 — 清理测试错误比较所有进程的临时目录

**证据**：主代理运行 `node --test tests/integration/harness-lifecycle.test.js`：4 tests，2 pass，2 fail，0 skipped。失败在L88/L119：`tempSiblingDirs()`前后全OS临时目录集合不同。

具体diff先显示一个其他目录消失、另一目录出现；下一case该目录又消失。当前多个代理/主代理并发启动各自真实PG，测试将其他进程的生命周期也算入本次清理结果。`listOwnedTempDirs()`的当前进程所有权检查未失败。此证据不能推定本次实例泄漏；测试断言缺少隔离。

**要求**：只检查本次case自己生成的绝对tempDir物理不存在，以及自己的pid/port不存活；其他进程临时目录增加/减少不得影响结果。可为dev harness添加 `onTempDirCreated(path)`测试hook（在完整try保护内，hook失败也清理），用变量保存本次目录并assert exists=false，不靠全系统前后扫描。仍保留owned set检查和真实port关闭，不能删掉资源清理验证或以skip/串行整个开发环境掩盖问题。

**验收**：并行启动两个独立harness生命周期suite（或另一个PG活跃实例），两套都通过且彼此临时目录不被删除；原initdb/startup/probe失败的case仍检查自己的目录删除。新增并发其他实例时的稳定验证。

## I02 — 不能在确认子进程终止之前删除数据目录

`stop()` 当前kill失败后仍继续 `removeTempDir`。要求只有确认自有进程树已退出，或从未启动进程时才删除；若无法终止，保留目录和所有权用于重试，并报cleanup失败。不要遗留无法重试的removed-owned状态。明确初始startup失败子进程的exit检测逻辑，不杀无关进程。

验收可通过注入stop/termination adapter失败验证不删ownDir并保留retry；实际正常/启动错误清理都通过。

## 主代理复审

待修复后独立重跑。前一轮7项PG业务测试成功仍有效，但新增lifecycle测试未通过，R06不能整体关闭。
