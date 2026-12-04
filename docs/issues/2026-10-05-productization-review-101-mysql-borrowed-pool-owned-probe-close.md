# Review 101：借用池模式仍须等待自有探测池关闭

## 完成标准

外部注入的池不由 adapter 关闭，但 testConnection 创建的自有探测池仍必须在 close 成功返回前实际结束；同一池仅执行一次 end。失败按已有有界关闭及重试约定保留证据。

## root 实际验证

review100 修订后，专用 adapter 与 selection 共 39/39 通过；两个自有池身份的关闭竞争已修复。另用实际 adapter 入口和受控 driver 验证借用池模式：options.pool 为外部池，mysql.createPool 为 testConnection 建立自有探测池，并在创建时触发 close；自有 end 延迟 20ms。

close 返回时：ended=false，endCalls=0，externalEnds=0，stats.pendingEnds=1，closed=true。随后 testConnection 的 finally 才执行自有 end，最终 ended=true/endCalls=1。此问题是关闭过早报告成功，并非此夹具中永久泄漏。

原因：close 内的 `if (config.pool) return` 跳过所有自有探测池的等待。外部池的所有权不应使自有池免于关闭。

## DeepSeek V4.1 Flash 修改范围

- 延续 review100：统一关闭所有已跟踪自有池，外部注入池始终保持不关闭。
- 增加真实 adapter 入口的借用池加自有 probe 竞争测试。观察 close 完成时的实际 end 状态、end 次数及外部 end=0，不只断言 stats。
- 覆盖探测池 end 失败的有界返回与重试，不吞错报告成功。
- 仅原 MySQL adapter、专用测试及自身证据；其他已验收源码冻结。不改 Store、共享网络、注册入口、package 或运行器生命周期。

root 复测 39 项通过不代表本条通过；真实 TLS 及 SQL 仍需独立复审。此条排队执行，不能将独立模块标为 G4 完成。

root 修订后独立41/41、SQL11/11、TLS6/6、完整unit756/756，全部0失败/跳过/取消，所有本次数据库正常关闭并清理。101具体修复接受；完整复跑证据见`2026-10-05-review-101-102-root-evidence.md`。正式G4接入未完成。
