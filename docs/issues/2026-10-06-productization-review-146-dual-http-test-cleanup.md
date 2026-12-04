# Review146：G1双HTTP服务验收的真实失败收尾

## 实际缺口与完成标准

原02/09要求真实双实例发布、调用、并发409及审计撤回。root检查pg-store-cluster.test.js确认已有两个真实listen、B真实fetch、真实PG事务，正常覆盖充分；但withTwoInstances finally serverA/serverB.close.catch空吞，与当前G1正式关闭失败可见要求不一致。closeStore先失败再重试，若后来成功原失败未记录；Promise.all任一拒绝会提前结束等待，另一Store可能仍收尾，随后外层DROP。不能以正常三项绿证明失败路径已经关闭。

完成标准：四个自己的资源按server先、Store后全都完成观察，无空catch；主要断言失败与收尾失败共同保留；所有关闭有界，第一次失败/重试事实可见且不凭统计证明关闭。既有发布/调用/409/审计撤回断言不删不松，不更改生产事务/发布/HTTP。

## 授权与验证

仅tests/integration/pg-store-cluster.test.js与新本包证据。公共PG helper、所有生产、107迁移/备份helper/package/CI/135冻结。复用实际server/Store既有预算，对应外层有界余量说明，不能放大现有test门槛。关闭失败可使用真实对象包装在实际close完成后返回一次受控拒绝，以测试清理错误传递；不得mock真实发布/SQL/HTTP成功结果或模拟close事件。必要一项验证主要错误保留且其他资源仍完成，不人为等待长超时。

最终定向真实双HTTP整包一次，新日志，冻结交root；无需全unit/defaultPG/UI重复，root最终G1默认统一。若其他文件确有缺口先报告root而非扩范围。旧136默认206绿色保留，本包补具体失败清理，不否定真实正常覆盖；G1仍待107最终验收。

## 状态

先写本MD，交已结束135同一DeepSeek作为独立无共享文件测试包，与107最多两位实施者。已接受144的135测试不再修改。
