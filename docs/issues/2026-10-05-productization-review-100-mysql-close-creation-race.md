# Review 100：MySQL close 与排队建池竞争会假成功

root 当前专用MySQL/selection35/35通过，仍按83/89复审关闭边界。以下仅实际adapter入口配受控driver故障fixture，不连接真实业务库，不修改源码。

## root 实际复现

同adapter同时执行两个只读查询，密码不同，因此两个pool身份。fixture在首次createPool后通过queueMicrotask触发adapter.close；driver的end立即标记已关闭，此后getConnection按真实关闭语义拒绝。第二请求已在poolLock队列内。

实际结果：首请求rejected，第二请求fulfilled；首pool endCalls=1，第二pool endCalls=0/ended=false；关闭开始后仍执行4条查询；adapter.stats却返回pools=0/pendingEnds=0/closeFailures=0/closed=true，close已经成功返回。

源码：poolFor/acquireProbePool在await previous后不重新检查closed；close先快照targets，队列中的新创建可以发生在快照以后。最终pools.clear把尚未end的第二pool引用也清掉，造成真实资源未关闭却报告全部关闭。testConnection经acquireProbePool同样存在排队窗口，不能只修executeQuery单分支。

## 原G4 DeepSeek V4.1 Flash 一并83/86/89/95/97/100

- closed开始后，排队建池/借池/probe在恢复执行时必须拒绝，不能在close快照以后再创建无法追踪的自有pool或启动新操作。池创建与关闭的所有权和串行边界统一，不依赖driver偶然报closed弥补adapter漏洞。
- close成功必须表示所有本次拥有的pool已实际end，不能仅clear容器；失败继续保留可验证引用、按已有有界重试约定处理。外部注入pool所有权仍保持，不为修race关闭外部pool。
- 补上述实际入口并发负向：两种不同pool身份、首建池触发关闭，排队第二请求拒绝；所有已创建pool end被观察，关闭后0条新查询，stats与真实结束状态一致；probe/execute竞态同边界覆盖。不能仅断言closed=true或pools.size=0。
- 不碰共享net/registry/Store/kernel/config/package/harness；保留真实TLS、SQL、selector验收要求。此为原关闭要求的具体失败，不另起产品范围。

root是reviewer，源文件由原DeepSeek实现。本机仍未运行远端CI，闭合此race也不代替TLS真实握手验收。

## root 交付后复审

adapter 与 selector 独立39/39通过，真实 MySQL SQL11/11通过、自然退出并清理。原受控两身份竞争重复：两个请求均拒绝，只创建一个自有池，endCalls=1，关闭后0条新查询，真实结束状态与stats一致。该具体竞争修复接受。

另一借用外部池加自有probe边界仍close过早返回，详见review101；真实TLS正向测试地址不符，详见review102。整个MySQL预备包及G4尚未验收，不将本条具体修复等同于整体完成。
