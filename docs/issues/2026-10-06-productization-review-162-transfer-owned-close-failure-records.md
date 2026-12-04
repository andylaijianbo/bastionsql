# Review162：159主迁移检查初稿的失败收尾

## root实际源码依据与完成标准

159仍在实现，root读取main与新私有helpers：三处target try/finally把close失败推入局部errors，随后在finally之外才判断errors；当实际主断言/SQL失败时，后续判断不会执行，清理失败不可见。createLedger只登记source fixture，target未登记；局部target关闭未确认后ledger仍能DROP数据库WITH FORCE并删目录。openService若listen失败，自己新建的server在调用者拿到引用前未关闭。兩SQLite holder ROLLBACK空catch仍存在。

这些是初稿实际分支缺口，不说已经运行159失败；最终测试仍须等161/158工具稳定通知。原预算不可扩大以造绿。

## 修改要求与范围

- 原159/135唯一修改main transfer、新私有helpers、162/159证据；其他工具、公共helpers、已接受fixture和生产冻结。
- target服务/Store建立当刻登记自己的真实归属。主要失败与局部清理失败汇入同一可见结果，不能在finally之后才判断失效。实际server→Store结束确认后再drop database/schema/delete files；任何局部未确认必须影响ledger整体保留决定。不能强制DROP替代未知客户端真实结束。
- 记录不得splice/清空未成功closer，保留重试信息，确实关闭成功才清空引用。主要Error身份保留、所有清理失败附加并可观察。后续DROP/WITH FORCE只清自己的资源，不能掩盖客户端未结束。
- openService构造server后listen失败也有界关闭自己创建的server，主要listen失败与close失败并存，调用者未拿到返回值不能漏资源。
- SQLite holder rollback/close的每个异常可见，保证一个失败不阻止另一个实际close，主要业务错误不能被清理覆盖。不能空catch以“锁可能没了”为通过。
- 已恢复对象全内容比较先保持；若为了调用恢复的业务库重新指向数据源，使用既有合法接口并明确测试与手册的这一步，不把额外修数据说成恢复原内容本身已可调用。确认原关系和原凭据真实有效，source不变。
- 必要收尾验证只加有意义场景（真实主要失败并受控一次实际close后异常，实际资源结束后观察记录），不mock SQL成功/close事件。可静态准备，正式包仍等待root共同冻结通知；不提前跑全unit/defaultPG/UI，不改其他测试预算。

## 状态

先MD再交159原DeepSeek修初稿。原143完整迁移/恢复要求保持，G1未验收，所有阶段保持。

### 负向结构证据边界

root读私有objectCount目前仅relations(r/p/v/m/S/f)，主用例却称无partial structure。原143空库/半恢复证明必须包含用户schema/functions/enums/types/extension等工具实际拒绝非空的对象，不能只数表，默认系统对象需准确排除。对坏dump/错误TLS等现有负向比较目标操作前后完整用户结构或采用等价完整空库判断；不要求为每个对象机械新增镜像测试，不删原断言。source不变也包括完整13内容与实际业务表数据，不把行数相同当内容一样。
