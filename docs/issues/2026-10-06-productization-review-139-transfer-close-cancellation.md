# Review139：正式迁移工具中断、关闭与错误输出

## 当前源码证据与完成标准

复审107恢复时已经保存的 scripts/store-tools/lib/isolated-export.js、support.js、commands.js、store-tools.js。当前实现尚未提交验收，以下是具体源码缺口，不能以已有helper测试替代本入口保证。

1. runIsolatedExport await settlement 没有最终期限；watchdog void terminate只杀进程，失败不解除等待，也没有接收terminate拒绝。settlement将error与close先到者合并，随后waitForClose临时监听可能错过真实close，并用exitCode/stdio状态代替真实事件。terminateOwnedChild使用taskkill /t且killer error/close混淆、超时不确认killer关闭；timeout循环可能重复启动killer。完成标准：从spawn分别记录error与真实close，有引用的统一operation截止及单一有界close grace；终止单次、等待双方真实关闭，失败可见，无无限await，不凭exitCode编造关闭。只终止归属明确的导出child；如需要辅助进程也必须确认实际收尾，不扩大进程树删除。
2. exported.cleanup仅成功返回后可调用，超时、cancel、worker非零/summary失败均直接throw，已关闭child的私有目录泄漏；cleanup自身失败返回值被忽略。完成标准：所有失败均在finally处理本次目录，真实child未确认close则保留且明确返回清理失败；确认close才删除。原错误和清理错误同时可见，不能吞没。只删除mkdtemp自身目录并验证绝对归属。
3. ctx.shouldCancel只在export轮询和部分backup helper使用；migrate在导出后、密钥转换后、目标构造前、store.ready后、import前未逐一检查。取消在这些窗口到达仍可能创建目标或导入。完成标准：每个新副作用前确认取消和剩余operation budget，已开始/提交操作边界真实说明；取消后不得新开始导入。同步源hash整文件read及快照处理也不能宣称可中断的硬总期限，需按134隔离或在说明中准确限定，真实短预算阻塞测试覆盖公共入口而非仅helper。
4. prepareToolsBounded超时返回hardExit，用process.exit覆盖无法取消的第三方preparePromise，可能使其尚在使用的缓存/锁/自己的子进程残留。这不满足107收尾要求。版本toolVersions两次执行各重用原remaining，不能据此声称共享总deadline。完成标准：固定自有隔离worker或其他有证明的有界准备方式，统一deadline包含准备/版本/dump/restore，必要close grace单独计入。不可扩大公共helper冻结范围，确有缺口先报告root；不得用process.exit掩盖未完成收尾。
5. parseFlags错误直接打印任意位置参数及未知flag名，runCommand也直接打印任意未知command；这些字符串可能是误粘URL/密码/raw token，secrets此时未注册。完成标准：未知/非法输入错误只给安全类别或可信选项名，不反射任意输入。真实CLI非法参数携带固定测试敏感标记，不出现在stdout/stderr，仍非零。既有合法flag重复/不适用规则保留。

## 范围与验证

仅107已授权新增scripts/store-tools、tests/store-tools、pg-store-transfer新测试、操作文档/ADR0026本部分/证据，全部生产/public helpers/其他代理138/package/locks/CI仍冻结。先处理上述实际缺口再进行最终定向包，旧失败与日志保留不同文件。原107完整13collection真实迁移及全Store备份恢复、新服务真实SQL调用要求全部保留，不降低验收。采用真实child/SQLite锁/CLI负向，不以模拟生产成功作为证据；覆盖超时与cancel、不开始目标导入、资源真实关闭和敏感输入不回显。

## 状态

本文件先写，交原107 DeepSeek V4.1 Flash继续实现。不是G1阶段验收，不提前派发G2。

## root实际公共入口复现

2026-10-06：`node scripts/store-tools/store-tools.js migrate --review139_TEST_SECRET_MARKER=value --json` 退出1，stdout JSON message实际包含 `Unknown option '--review139_TEST_SECRET_MARKER'`。这是固定无真实秘密的测试标记，确认非法flag名在尚未注册secrets阶段原样反射。修复后应保持非零但所有输出无该标记。此次不触碰数据库或运行导出worker。

## root当前入口修正观察（未冻结、不作整体验收）

2026-10-06重新执行同一无数据库非法flag命令，exit1，stdout message仅列可信accepted选项，不含review139_TEST_SECRET_MARKER；139最初反射已消失。文件仍在实施，此单一观察不替代完整负向/迁移/备份恢复验收，不宣称所有敏感输入场景已覆盖。

root另执行 `node scripts/store-tools/store-tools.js review150_TEST_SECRET_MARKER --json`，自然exit1，JSON command=null、message仅列支持命令，不含原未知命令标记。未知flag与未知command两项当前公共入口观察均脱敏，完整负向仍待固定源最终验收；本次未运行数据库/worker，不新建review150问题。
