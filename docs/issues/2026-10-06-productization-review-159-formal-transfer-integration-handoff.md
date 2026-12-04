# Review159：原143主迁移恢复验证明确移交

## 依据与完成标准

原107在最新FINAL明确确认释放tests/integration/pg-store-transfer.test.js，文件仍原8:22旧稿且未运行，当前无活session；root已interrupt终态。原150/153/155由root157独立7/7接受、接口冻结。正式完整业务迁移恢复原107/143/147门槛全部保持，不用fixture合法替代迁移成功。

## 独占与顺序

- 交原135/150 DeepSeek V4.1 Flash，仅修改tests/integration/pg-store-transfer.test.js、必要新增tests/store-transfer-integration/私有helpers及159证据。生产、已接受tests/store-transfer-fixture、public runner/PGhelpers/其余tests/package/locks冻结。
- scripts/store-tools、tests/store-tools（包括共用helpers/store-tools.js）、公共pg-backup-tools及其tests仍原107唯一写；新TLS158也原107独占。此包只能只读引用，不改任何共享文件。
- 可立即完成主验证实现。正式运行须等待原107的158真实TLS验证及相关缺口修订、helper/tools最终统一冻结，再由root明确通知，不能在变化源上提前生成不可信验收日志。无须重跑fixture私有包或全unit/defaultPG/UI。

## 完整检查（原143保持）

1. 真实SQLite正式源保持WAL，用已接受fixture形成13集合合法服务对象、完整>100 audit/invocation历史。实际公共migrate新目标同key与不同key，保留源db/WAL内容；目标完整13集合逐字段比较，仅实际解密一致的重加密ciphertext允许差异，包括datasource不能遗漏。迁移后全新真实服务使用原消费凭据实际HTTP SQL调用，结果与源一致、实际调用新增历史记录，不能读完数据就算可用。
2. 真实正式PG fixture作为source完整Store，用公共backup产出真实custom dump→全新空DB公共restore（Store构造前）→新服务完整内容比较及实际业务HTTP SQL调用。源完整数据不变，source key恢复配置与内存token不落日志。
3. 原错key/未来schema/目标非空/已有备份/坏dump/取消/总期限等负向继续保留真实路径，不删断言/skip/预算扩大造绿；拒绝后无半导入/半恢复，源保持，真正new service完整关系可读。
4. 所有自有HTTP、Store、SQL连接、child/临时文件有界结束，真正确认关闭后删除资源；主要错误与清理错误同时可见，不空catch，不拿kill调用/exit字段代替close。管理SQL连接/语句/锁预算取既有规范。
5. 原工具实际缺口只报告root，由root新MD交107，不越权直接改工具来让测试通过。内容比较错误不可放宽到数量或强转类型。

## 交付

主验证实现后先报告ready并等待root的工具冻结通知；通知后一次新名真实专用整包，自然exit0、0fail/cancel/skip、自有PG停清，源码hash固定、完整证据。旧失败保留。G1未通过，全部G0–G6保持。
