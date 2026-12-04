# Review176：真实取消与准确TLS工具修复实施交接

## 当前状态与完成标准

175私有修订已FINAL并interrupt，main所有ledger接入与缺失检查文件保留；root已审源并开始固定三文件私有5项独立验证（session95919），这不等于完整迁移或G1通过。该目录与main从此包只读。

工具真实SQL当前0/2失败，174已经保存稳定源前后hash、真实失败、root候选通道诊断与TLS模式诊断。必须阅读174全文（含新增三段实际证据）、当前工具/helper/test/TLS私有源，不只读旧166/169说明。

## 必须实现并验证

1. 修复assertEmptyTarget真实operation deadline和运行中shouldCancel，实际自己counts query必须在共同关闭grace内结束，原promise settle/自己backend结束/两个自己连接实际end均可证。操作到期不继续新副作用，不补50ms或重新给grace，任何辅助失败附主错误。原取消机制必须真正能在catalog锁下工作，不是仅socket close/请求kill。
2. root174已经实际证明锁前建立、准备自有管理通道可在pg_proc锁及严格证书TLS的pg_class锁下取消自己的查询，SQL57014且后台idle。可以据此验证最小修复；所有准备步骤纳入同一总期限/取消/资源登记，主/辅助连接同一TLS策略与预算，初始化失败也close。不得因候选成功便假定生产helper已验证；不得操作未知pid/别的backend。
3. 真实两个SQL场景分别观察自己的counts已active/Lock后触发deadline或取消，原SQL真实结果转发；保留pg_class受锁边界，辅助本身受阻必须有界失败且原SQL/自己连接真正结束。所有observer/blocker rollback/end/stop失败保留主错误并继续收尾，不吞catch或只在没有主失败时记录。
4. TLS fixture从instance.url合法解析真实用户名/密码，不再用不存在的handle.password。每个fixture创建的Client/cluster/数据库/目录在创建时归属，失败路径实际关闭未确认不能删资源或DROP；管理pool预算/关闭与所有错误可见。公共PGharness、已有证书文件只读，自有新目录可复制。
5. 准确实现verify-ca的CA链校验与verify-full的CA+hostname校验，require+显式CA按原154语义；不降为rejectUnauthorized=false来造verify-ca成功。174真实证据现有verify-ca IP错报hostname，而正确CA链控制成功且无关CA失败。保持client cert/key参数与秘密不回显、SSL环境不污染、非法/duplicate参数拒绝。
6. 私有TLS正面require/verify-full真实公共backup→新空DBrestore→实际恢复内容必须成功；verify-ca正确CA/IP的backup和restore都真实exit0、真实行一致。当前允许restore失败也通过的断言必须修正，不能写差异备注冒充完成。wrongCA/verify-full-IP继续真实拒绝且无artifact/半结构；非表用户对象也计入失败前后保护。没有clientAuth EKU的server证书不能当合法client证书。
7. 新源固定后实际SQL两项定向一次，新日志保留历史；通过后相关helper整包一次和TLS私有整包一次。影响到CLI行为再负向包一次；未改的全unit/defaultPG/UI不重复。失败准确记录，不删assert/skip/扩大预算/换容易mock。
8. 最终固定hash、真实结果/时长/自然exit、所有自己的PG及连接结束、活session明示。root独立复审/实际验证后再通知main整包运行；不能把简化工具表或私有5项当正式Store恢复通过。

## 明确修改边界与调度

单一DeepSeek V4.1 Flash工具实施者，允许原工具范围scripts/store-tools/**、tests/store-tools/**、scripts/lib/pg-backup-tools.js、tests/pg-backup-tools/**、tests/store-tools-tls/**、原工具说明/ADR0026必要对应范围和176证据。

main tests/integration/pg-store-transfer.test.js、tests/store-transfer-integration/**、接受157fixture、所有生产、共享PGhelpers/harness、runner/package/locks/CI冻结。确需改冻结文件必须先报实际问题由root新MD授权。不另spawn，不装global运行环境/service，无commit/push/deploy。旧审批拒绝目录及未知Node/PG/MySQL不动，只清本次可证明自己的资源。

## 状态

先本MD，再新单一DeepSeek承接174。root私有验证与工具实施没有文件重叠；整个G0–G6目标不缩减，G1未通过，真实企业/业务/部署决策最后。

## 同一工具范围的静态收尾复审

root读当前backupDatabase finally：自己的privateDir已确认child关闭后，assertOwnedDirWithin或fs.rmSync异常全部空catch；原主失败/已发布结果中没有清理失败记录。原139/145要求清理失败可见与未知归属保留，不能把权限拒绝、目录被替换、真实remove失败当已经完成。此为源码发现，未声称实际该负向已运行。

请在176允许的同helper/对应test/工具输出范围修正：保留原失败身份并附每个清理失败；已成功写出dump后若临时目录清理失败，明确表示已发布与未确认清理，不删除合法dump也不悄悄返回全成功。归属不明确仍保留不删，但错误可见且类别安全，不回显URL/密码/key/snapshot或任意误贴输入。必要的新负向采用真实自有文件/实际dump和明确受控清理故障，不fake child close/exit；原exclusive/nooverwrite/损坏恢复原子/目录所有权断言保持。只在相关源固定后随受影响包最终一次，不重复无关入口。无需扩大冻结范围或另spawn。
