# Review178：176取消通道初稿仍失败，成功收尾也须共同预算

## 实际观察（进行中，不是最终冻结结果）

root读取deepseek-176-inflight-cancel.log：2项0pass/2fail、0cancel/skip，32201.398ms，自己的PG停清。deadline12880.7147ms报canceling statement due to statement timeout，中途取消19140.3367ms报cancel observation exceeded its deadline。旧0/2与此日志都保留。

当前初稿openCancellationChannel仅发送SQL PREPARE，取消阶段再发SQL EXECUTE。它不是root174实际证明过的完整行为：root用node-postgres命名查询并在锁前真实执行，预热取消与状态查询，随后复用相同查询。不能把PREPARE创建语法等同实际执行后的计划/函数缓存可用。

## 必要修改与验证

1. 根据新日志/自己的probe定位取消执行与观察各自实际等待。参考root174实际API形式（非实现代码）：

```js
const cancel = { name: 'own_cancel_probe', text: 'SELECT pg_cancel_backend($1) AS cancelled', values: [ownPid] };
const observe = { name: 'own_state_probe', text: 'SELECT state, wait_event_type FROM pg_stat_activity WHERE pid = $1', values: [ownPid] };
await admin.query(cancel);
await admin.query(observe);
// 仅在真正自己的查询已active/Lock之后复用同一通道和相同命名查询。
await admin.query(cancel);
await admin.query(observe);
```

root操作始终只针对自己真实pid，锁前main已完成身份查询；不授予操作任何未知pid权限。实现可验证更合适的准备方式，不能猜只有PREPARE就够，不能让取消/观察自己也在catalog上一直等待。预热所有步骤同总预算与取消，TLS保持；原counts SQL转发真实结果/实际query结束与自己的连接end必须证明。

2. 成功路径finally当前先给channel完整closeGraceMs，再给main完整closeGraceMs；失败路径已有共同deadline。两个路径都必须使用单一单调关闭deadline，不重置成功收尾预算。第一个关闭失败仍尝试另一连接的安全end，但只观察真实剩余时间，未知结束如实失败，不增加宽限造通过。
3. openCancellationChannel取剩余预算不能在非法/耗尽时回退大默认值或clamp1开始新副作用；严格错误与未知值仍按原145/156/163处理，不放宽实际操作预算。
4. 原174/176所有SQL真实active/Lock、pg_class边界、完整TLS公共正负路径、明确资源归属和全部错误可见继续。新增backup目录清理失败静态提醒也在176末段，仍同文件范围。

## 范围与调度

仍只有原176 DeepSeek工具实施，原176文件范围不扩大，不改已接受177私有/main、fixture、生产/sharedPG/runner/package/locks/CI。本MD先写再交同代理，允许已有真实probe帮助定位，不能取消负向或换容易mock/删assert/skip/扩大预算。修改固定后运行受影响SQL定向，新失败与最终日志分开，相关helper/TLS最终各一次。

G1未通过，整个G0–G6目标保持，企业和真实部署决策最后。
