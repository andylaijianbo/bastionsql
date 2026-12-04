# Review 81：技能脚本绿色但核心断言读取错对象/路径、总期限未接线

root独立运行专用tests17/17自然退出约5.86秒；完整脚本29PASS/0FAIL、退出0。但未接受review76：以下是既有验收明文要求没有被真正验证。

## 确认的缺口

1. Debug Run watched路径是 `isolation.workspace/id/{definition.json,head.json,lock.json}`。实际bundleDir为workspace/apis/id，Definition Files为api.yaml/query.sql/params.yaml/fields.yaml，state在.state。当前before/after hashTree都是空对象，不能证明文件不改。需真实文件集合，缺失/新增/删除也比较，不能仅已有before keys。
2. 保密检查读 `store.audit`，真实Store是auditEvents与invocations。当前undefined fallback[]，catch还把错误设为recordLeak=false；于是完全未读调用记录仍PASS。必须实际读取本次api/consumer的非空invocations，断言成功/Denied/未认证等应记路径及具体记录，paramHash存在但原参数值与rawSecret不在记录；auditEvents也读取真实接口，读取失败FAIL，禁止空数组默认成功。
3. `deadline.signal`从未传给实际HTTP请求或runProcess；多数CLI固定20s，两个步骤用Math.max(1000,remainingMs)，budget过期依旧能启动；main也没有进入步骤前assertAlive。createDeadline的abort无人使用，总期限没有约束完整流程。withServer construction/listen/seed及cleanup也不接总期限。交付的“单一绝对deadline贯穿全部步骤”与代码不符。
4. jsonFetch({signal,timeoutMs})因存在signal时controller=null，timer触发没有任何效果。root真实回环server80ms后响应、timeoutMs5+外部未取消signal仍接受200约百毫秒；不能合并两个预算就把短预算忽略。
5. “错误技能规则/故意失败完整流程资源回收”仅helper测试，未真正让完整脚本产生这种失败；debug未验证他人持锁与默认Denied投影。并发脚本是实际完整运行且有用，继续保留；不因它绿色代替缺失负向路径。

## 实施范围

原DeepSeek V4.1 Flash G3，仅原76脚本/helper/专用tests/issues。core39/fullunit742/PG8/UI24保持已验证，不动CLI/kernel/Store/auth/生产adapter/package/前端。

## 必须修改与验收

- Debug使用真实bundle helper路径或递归受控清单，真实文件前后哈希与文件名集合一致；覆盖无锁及别人持锁、默认不含Denied、指定Denied拒绝。先保证guard里至少有真实Definition Files，state不存在也作为明确存在性值。
- 实际invocations/auditEvents读取及非空证据，正确过滤本次随机fixture；缺接口/读取失败/预期记录为空都FAIL。专用测试注入一条原值泄漏证明保密断言能变红，不修改产品行为；不可吞错误假通过。selfApprove除403还核对SQLAPI_SELF_APPROVAL。
- 总deadline使用单调时间、signal+剩余预算实际贯穿每一步（CLI/fetch含body/construction/listen/seed与工作回调）；进入下一步前拒绝已过期，不用Math.max加回预算。spawn接signal并kill/reap；外部signal与本次timeout组合，二者先到都取消。异常/过期停止后续写入，finally关闭实际服务/Store后才能删目录，cleanup自身明确额外有界预算不能无期限。
- 允许专用脚本测试入口注入deadline/skill读取/fetch或迟到事件，用真实流程验证短总预算不会被多个20s累加，挂起CLI/请求被取消，无晚到写入、端口停止、自有进程回收、本次目录收尾。不能用只helper的race测试代替完整流程失败。参数不暴露在生产src。
- 重新完整脚本29+实际扩充检查与专用test自然退出0，准确证据只写真正断言过的结果。76/81统一交付后root再次独立复审。
