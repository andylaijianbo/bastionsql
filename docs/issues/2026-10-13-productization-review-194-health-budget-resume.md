# Review194：限流终止后的190/192/193接续

日期2026-10-13。单一新DeepSeek V4.1 Flash执行，主代理复审。

旧182在190/192/193修改中FINAL errored429，已interrupt。不是观察超时，无活root测试session；不撤销旧修改、不宣布完成。

## 接续目标与范围

读取190、192、193及当前源码完成全部要求，189已5/5不重跑。只允许190授权的datasource/index、server/index、Store最小boundedRead/getWithin及对应测试；192 readiness版本断言、193真实等待/归属/收尾验证和证据MD。原18项、全部安全规则/资源归属/真实PG要求保留。191性能下一包，不在本包做。包/lock/CI/harness/fixture/tools/其他领域保持冻结。不要提交/push/部署、不动未知资源。

## 已核实状态与失败

- root189独立旧core18/18，四源码当时稳定，20083.3946ms；不是当前190新源码验收。
- .cache/g2-run190.log 19/20（错误持独立coord池），b/c/d各24/25，自有PG均stopped。必须保留这些失败记录。
- b failure readiness第158行仍期望1、实际5：授权此默认版本断言也用CODE_SCHEMA_VERSION，显式自定义slow/version2不变。当前查看修改情况，已修则不重改。
- c failure未在窗口观察到SQL等待；d已真实观察读取等待但getWithin返回后立刻pg_stat_activity仍有该自有PID，期待0实际1。当前tests第1499行直接assert。

## 必须验证

先确认d属于关闭观察异步传播还是实际持续SQL。如果 socket destroy 后PG后台异步退出，允许对同一确切PID使用短且明确（例如1000ms）有界轮询，锁保持到实际PID结束，再断言0；记录实际等待时间/状态。不得只sleep后忽略、改查coord池、删除结束断言或杀backend冒充自动取消。若真实SQL一直不结束，则修190窄生产路径使自有query/连接真正结束，不改公共Store普通语义。pool等待使用当前Store max1+transaction barrier，但应正向确认holder真正持有连接，不靠固定sleep作为唯一证据。最后Store.close对应自己的实际读PID验证，不吞清理错误。

当前两个新测试：factory耗期限不发SQL、实际Store池等待/锁阻塞/前置取消/解密/结束。不得把前置取消称中途取消；若声称中途则补真实中途证据。测试应保持原18全部通过。

最终运行 pg-g2-serving + pg-store-readiness（当前合25项）及与190生产改动相关的必要datasource/Store定向套件，全部自然退出、实际资源结束。不要反复全unit/全默认PG/UI，那由root稳定源独立执行。所有修订和失败/成功记录、源码hash、命令/实际数量/退出清理分别写190和192 evidence。完成全部交付再FINAL，不用FINAL发送中间进度（会结束turn）。若真正再429将实际状态保留，不自行换模型。
