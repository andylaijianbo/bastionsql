# Review171：私有关闭验证不能忽略全部收尾错误

## 实际证据与完成标准

root读取deepseek-170-ledger-cleanup.log：4项1pass/3fail、2777.3183ms，自己的PG停清，失败为runWithCleanup把测试预期的历史错误当新收尾失败。随后run2为4/4、0fail/cancel/skip、2761.2193ms，自己的PG停清。

但新runWithCleanup在无主错误时只检查ledger.isConfirmed，不处理cleanupErrors；isConfirmed只覆盖未关闭连接/服务/自定义资源，不覆盖schema/DB/目录删除失败。它会忽略真实新增cleanup错误，不能把run2绿色当作关闭验证完整验收。预期历史受控错误与真实新收尾错误需要准确分开，不是全部忽略，也不是全部一律失败。

## 修改要求与边界

- 仅原135修改tests/store-transfer-integration私有测试及必要helper/证据；170与正式main接入全部要求保持。169工具/shared/fixture/生产/runner/package/locks/CI冻结。
- 私有用例明确记录哪些历史错误是本次预期且已经实际断言的受控错误/超时，例如断言后记录其对象引用或准确集合。最终cleanup出现新的任何错误都必须使测试失败；不能用笼统message匹配、总个数或isConfirmed忽略错误。
- schema/DB/目录操作失败同样可见，即使所有连接已经关闭。失败资源记录仍留待重试。主断言失败保持身份，同时附上全部新收尾失败，不能被finally覆盖。
- meaningful验证最终收尾真正失败不能通过：使用实际自有资源/动作，必要的一次受控失败应在真实关闭/操作前后明确区分；不得fake close事件、删除断言或用skip。正常历史错误验证仍能通过且历史留存。
- 先固定相关源后运行受影响私有包一次新名日志，旧170首跑和run2失败/绿色历史都保留。正式完整迁移仍等root通知工具共同冻结；当前4/4只为新私有路径准备证据，不是G1通过。

## 状态

先本MD，再交原DeepSeek。全部G0–G6目标不缩减，企业和真实部署决策最后。
