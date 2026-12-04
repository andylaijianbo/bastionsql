# Review163：161取消辅助连接必须同宽限且失败不可藏

## root实际源码依据

161实施中的cancelOwnBackend使用Date.now新deadline，admin连接/取消/查询以left() clamp到1ms；到期仍可能开始query。其finally中endClient失败仅console.error且只在没有failure时打印，try已return ended:true仍能返回成功；原查询已失败时辅助close错误不附加。assertEmptyTarget随后另给原client完整closeGrace，取消辅助和目标结束重置宽限。新增pid lookup又client.query先求值再step，重引156已列的过期后SQL启动问题。

这是读到的初稿，不替代最终实际验证；原161要求单调共同宽限、全部失败可见、先期限检查已明确。

## 修改要求与范围

- 仍原107在161授权helper/必要tests与证据范围；main159/162及所有已接受fixture冻结。
- 取消辅助、实际query结束确认、辅助连接结束、原client结束使用一个单调绝对close deadline；过期不能clamp1后继续新connect/query。关闭尝试可以安全进行，但不得reset宽限或宣称完成未知结束。
- 任何辅助end失败必须影响returned ended/closed，并与主错误一同附加可见，不仅打印、不仅主流程绿时打印；不要在try成功return后finally藏掉失败。
- pid lookup及所有adminSQL先取严格剩余预算/检查再创建query promise，原操作取消在途能主动响应，不能只between steps。
- 实际自己backend取消/结束只针对本次还可证明归属的backend，观察state/before/after清楚，目标socket关闭与服务器语句结束区分。不可全局kill别的backend或假close。
- 原root161身份完成后pg_class真实锁导致counts阻塞的验证仍应保留；若取消辅助连接自己受相同锁阻挡，必须可见地有界失败并由真实server语句预算/原query生命周期保证结束，不能用更容易的假场景替代。全部故障日志保留。
- 最终定向真实新场景及helper/TLS各相关整包新名日志；原159最终仍等root统一冻结通知，不同时改源并跑验收。

## 状态

root先写后交原107，原161完整要求不变，G1未通过。
