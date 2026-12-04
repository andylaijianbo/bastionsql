# Review196：boundedRead恢复设置仍须同一整轮期限

日期2026-10-13。同单一health194执行，root复审，属于190整轮预算要求，不扩大领域。

## 当前证据

root读.cache/g2-run194-25.log：25/25，0fail/cancel/skip/todo，23308.0551ms，自有PG stopped。这是doer实际结果，root尚未独立整包。

当前boundedRead已经设置本次server statement_timeout且成功后恢复普通预算，方向正确；但恢复调用显式{timeoutMs:budgets.statementTimeout}，绕过共同deadline，restore成功后也没有assertAlive。这是代码明确的范围缺口：恢复阶段遇到不响应的PG时仍可等待普通30秒；或者恢复后才超时却返回成功。190要求每await和最终结果都在同一预算。

## 精确修订

仅Store boundedRead成功恢复路径及必要定向验证：恢复SQL等待使用原snapshotDeadline限制，不用固定完整statementTimeout作为本次客户端等待预算；发送前/返回后检查同一deadline和取消。写入的恢复配置值仍是普通budgets.statementTimeout，不将普通连接预算永久缩短。若已耗尽就销毁lease并拒绝，无须发送恢复SQL，不能把恢复失败当成功或默默复用未恢复连接。正常get/defaulttransaction不改。

getWithin的结果解密后/返回前也重新核对传入deadline（若存在），避免同步解密期间消耗期限后返回成功。维持当前25项及真实SQL/backend结束断言，不放宽时限/skip。补正向验证短getWithin成功后普通读取预算确已恢复，不能仅按源码猜测。实际需要时用有意义的真实网络边界；不要为简单数值改动写只镜像源码的测试。

190/192证据保留原失败和此次25成功，最终固定source定向回归自然exit0、确切自有资源结束才完整交付。性能191仍后续，root会独立整包。
