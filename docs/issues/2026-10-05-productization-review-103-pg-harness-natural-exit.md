# Review 103：PG 完整测试的生命周期进程未自然退出

## 完成标准

实际 PG 启动、停止、取消、探测失败后，拥有的子进程及管道可靠回收，生命周期 probe 自然结束且打印 beforeExit 标记。不能调用 process.exit、仅 unref 未回收资源、延长180秒或删掉测试来制造通过。

## 实际失败依据

G1 review96 已交付，其一次默认真实 PG16.14 完整运行为178项、177通过、1失败、0跳过。日志 `.cache/review/deepseek-g1-default-pg-after-96.log`。原 snapshot/network 两项失败已通过，但 `tests/integration/harness-lifecycle.test.js:421` 180022ms 超时。

子进程输出 PROBE_RESULTS start-stop,cancel:true,probe:true，PROBE_ACTIVE 包含4个PipeWrap和1个ProcessWrap，没有自然退出的 PROBE_BEFORE_EXIT。即时非空资源列表本身不等于永久泄漏；实际180秒仍不结束才是此条失败证据。不得仅凭此前单次绿色归为环境并关闭。

## DeepSeek V4.1 Flash 修改范围

- 仅 `scripts/lib/postgres-harness.js`、`scripts/lib/pg-lifecycle-probe.js`、PG生命周期专用tests/fixtures及自身证据。runner若需修改先说明真实调用边界；不得修改已交付Store、snapshot、cluster、HTTP、CLI或package。
- 定位每个阶段的自有child/pipes/exit/close等待与失败收尾，采用有界实际回收。保留子进程错误及非零结果，不能通过全局结束/取消外部程序规避问题。
- 增加与实际故障对应的受控负向及真实生命周期验证，保证负向坏实现有界失败。退出判定必须等待close/reap，不只PID不存活或目录删除。
- 保留同时两个实例互不影响、initdb取消/期限、probe挂起、失败重试等原验收。不得删除或扩大其预算掩盖退出问题。
- 独立专用验证后运行一次完整默认PG，记录全部结果、版本、耗时与本次目录清理。仍失败则如实给证据，不重跑至偶然绿。

root 正独立复测 review96 的30项 snapshot/network；正式G1 review09仍待完整G0门槛。保持两个实施者，本条书面排队，空槽再启动原DeepSeek。

源码核对提示（待定位，并非已证实本次根因）：forceKillProcessTree 的 Windows 分支 await taskkill close/error，没有给该 await 设置 timeoutMs；这个参数只用于随后 waitForPidExit。既有“有界收尾”要求同样适用于终止助手，不能在 taskkill 自身停滞时无限等候。按实际自有进程边界验证，不能杀外部进程。performStop 在 PID已退出后还须确认它拥有的 child 管道及close完成，而不是仅完成目录清理。

另查已安装 embedded-postgres/dist/index.js 的 stop：Windows内部 spawn taskkill，未保存助手引用、未消费默认stdout/stderr、仅等待postgres exit再将process置undefined。harness现有stop默认委托该方法；修订应核对该真实调用路径的自有助手回收，不只修harness备用forceKill分支。不得修改node_modules或新增对外部程序的全局杀进程行为。

## 实施中 root 受控实际 Node22 观察

恢复的harness导出 isChildClosed/waitForChildClose 后，root启动本次自有 Node空程序（stdio ignore），await其真实close，再调用这两个入口。exitCode=0，_closesGot=1/_closesNeeded=1，但child._closed不存在；isChildClosed=false，waitForChildClose(child,25)=false、约29ms。当前 `_closed===true` 不能识别已关闭child，且已经发生的close不会再次触发。该观察不代表完整包已交付，而是原close/reap要求的具体边界。

在创建时记录真实close事件或以可靠自有状态跟踪，须支持close在开始等待之前已经发生的情况；不依赖不保证存在的内部字段，不用exitCode代替管道close。加实际Node子程序已close后再次等待的负向对照，以及自有PGinitdb/server重复停止，保持互不影响。

实施中后续root再次运行同一真实Node已close入口：exitCode=0、isChildClosed=true、waitForChildClose(child,25)=true，0ms返回。该具体已close边界已修；整个103仍须实际PG生命周期、助手失败收尾及默认完整验收。
