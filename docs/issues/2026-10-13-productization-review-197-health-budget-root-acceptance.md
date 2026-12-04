# Review197：190/192–196健康读取部分独立验收

日期2026-10-13，复审root。

## 实际独立验证

node scripts/run-pg-tests.js --embedded tests/integration/pg-g2-serving.test.js tests/integration/pg-store-readiness.test.js，.cache/review/root-196-g2-independent25.log：25/25，0fail/cancel/skip/todo，26653.7553ms，自然exit0，自有embedded PG stopped并临时目录清理。全部src加两测试排序SHA256前后相同（root-196-g2-before/after.json）。

覆盖真实双服务共享限流、发布/回滚/吊销、job锁竞争/接替、源版本/任务归属、期限/取消后不提交、健康候选公平有界、受控pool factory耗期限不发query、实际Store池等待和SELECT active/Lock后server停止、锁仍保持时own backend消失、同一Store backend正向普通读取等待超过旧短轮期限仍成功、readiness实时版本及边界。

关键hash：
- Store 7CB37A32AF8DA1EF615ED7DFFF164669F42AA855B8AF720722F555741535FF41
- datasource 0640CFFAA7434FB6C04E59C2A9E1CBDB7561F32667078330DEBF9600D62ADD6D
- server 1612D56DA82D9287D6B193E6F933A483E36EBB81A2236B7F2CDEC8C9C8AAD898
- g2 test C7972F7A6E448C37E3E6D6BF1F9350D670030CB8520D41E0B45D283994B7A951
- readiness DC6F368647DA34B09A7AE3821EB74CBA8D7C8ED69D4DA4BC44AD359D9F124A8B

## 结论边界

接受190/192–196中健康读取/恢复及已实际测试部分；这不是完整G2或Goal通过。当前20项G2里taskTransaction取消验证证明“不提交”，不直接证明所有任务SQL超时后后台实际停止；完整G2任务/关闭资源审查仍须按182门槛核实。191真实负载和最终稳定源完整回归仍必须。G3–G6保持全范围，企业决策最后。

不提交/push/部署，保留所有先前失败记录，未清理未知资源。

## 交付复核补充

health194 FINAL已收到并立即interrupt。Root读取实际相关日志：PG15/15（5710.9383ms，自有PG停清）及unit26/26（21104.6577ms，0fail/cancel/skip），均为doer定向证据；独立root25才作为本包主要验收证据。194 baseline比对仅Store与G2测试改变，package/lock hash保持，其余原冻结代码未改。证据文档的全机postgres残留0不用于资源归属验收；只采用自有停止日志、隔离schema/确切自有PID及独立锁仍保持时实际结束的证据。

Root实际另证taskTransaction fence超时后仍active/Lock，已198单独规范并新单一DeepSeek task198执行。健康部分通过不代表任务SQL真实取消/完整G2通过，性能191仍必须。
