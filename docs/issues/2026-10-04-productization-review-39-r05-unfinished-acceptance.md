# Review 39：R05 仍未通过，完成剩余验收

执行人 DeepSeek core，原授权范围不变。review35 已要求的内容尚未完成，没有用户决策阻碍；本轮必须完成以下剩余项并验证，不将其转为需要用户确认。

1. 当前 testConnection 在 resolvePinned 后依旧对 pinned IP 调用 normalizeAndValidateConnection，这一步再次白名单比对只配置域名会失败。register/test/execute 的域名正向真实 PG 用例是必须项，不能只改持久化后宣称修复。
2. executeQuery 依旧 pool.connect 和全部 client.query 直接 await。实现客户端截止时间、超时销毁、迟到 checkout 释放、关闭竞态防护，BEGIN/SET/SELECT/COMMIT/ROLLBACK 都覆盖。testConnection 超时后 pending connect 也必须 late release，临时池跟踪且 close 时清理；不能 finally tempPool.end 无期限抵消调用截止时间。
3. retirePool 仍吞 pool.end 拒绝，close 清空map后只能靠 Promise 完成判定，不能等同确实清理。显式跟踪 owned clients/pools，error listener、closed guard 要在异步等待之后再次验证，确保 close 期间任务不能创建新池。close 失败可重试，不能因吞错误让下次假成功。
4. net resolvePinned 目前向外拼 err.message，DNS resolver 可能回显 secrets；稳定类别不能再次包装原始错误文本。raw sentinel 输出为零。
5. 真实 PG domain-only whitelist、原域名保留、多次可控 DNS 解析、地址变更池切换、旧健康池遇非法新解析仍拒绝，真实网络黑洞/迟到/关闭资源证据，按review35要求补齐。可用现有安全集成文件与PG连接环境，两个loopback可控目标或真实proxy提供目标差异，不编辑harness。相关针对性unit也应增加，而非依旧只有五个旧用例。

完成标准就是 review35全部R05验收通过、D01/D02仍绿色且自然退出。R05通过后 reviewer 才移交 A06/O4/R07。不要跑整个仍在并行TDD的单位套件来代替本包验证，报告自己范围具体结果。当前全单位失败的治理模块属于另一代理实施中，不是本包阻碍。
