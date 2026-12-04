# Review181：恢复后的真实服务按默认保留期删除测试历史

## 实际失败与根因

180完整main仍5项3pass/2fail，43297.4275ms，自然exit1、自有PG停清。此前对象键序与拒绝提示已越过；新失败是samekey迁移后的真实调用及PG整库恢复后的真实调用，invocations期望122实际2。

root实际读源码：fixture.historyAt固定2026-01-01，120条受控历史都已超过默认保留期。私有openService在helpers.js:388调用createStudioServer({store,allowedHosts})，使用默认保留策略；src/server/index.js就绪后无论retentionIntervalMs是否0都会启动一次initial purge。它正确删除120条过期受控历史，留下原真实调用和恢复后真实调用2条。直接只设interval0不能修正。

这是迁移完整性测试服务配置缺失，不应改变生产保留算法，不应去掉>100历史或改122断言为2。必须先证明全部13集合相同，再在本测试明确禁用保留删除的真实服务上验证新增调用且原历史仍完整。

## 当前最小修改授权

1. 仅解冻tests/store-transfer-integration/helpers.js的openService构造配置，明确本轮迁移/恢复检查服务使用retention.invocationsDays=0、retention.auditEventsDays=0（现有合法配置，0禁用对应删除），retentionIntervalMs=0可同时关闭周期调度。保留真实服务、原consumer授权/SQL、连接白名单/预算/资源归属与关闭规则。
2. 不修改已接受fixture.historyAt、fixture.js、生产retention/index/config/Store/crypto/工具、runner/package/locks/CI；不更换真实数据或绕开调用记录断言。main与180比较规则保持固定，不自行扩大。
3. 按180/181修改后的固定源，再一次完整main新日志；记录所有实际结果与hash、自己的PG结束。无需重复不变unit/UI/工具/私有ledger包；本轮只变化构造测试服务的合法配置，不重新发明收尾框架。
4. 后续仍出现实际失败保留并报告root，禁止自行删断言、skip、放宽预算或改生产。根因和证据写入交付MD。

## 已独立结果

root独立180小型比较包7/7，208.8337ms、0fail/cancel/skip、自然exit0；compare.js/compare.test.js前后hash相同。它证明比较规则，不代替真实密码学；密文实际两key验证仍由完整main与此前fixture承担。

G1未通过，G2–G6原Goal与企业/业务/实际部署决策最后保持。仅原173单一DeepSeek实施；root写MD/复审/独立验收。
