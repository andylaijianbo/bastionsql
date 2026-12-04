# Review 66：核心包最后的入口与证据缺口

2026-10-05，承接review61原范围，DeepSeek V4.1 Flash 实现。主代理实际78/78针对性通过；完整unit当前678项、658通过、20失败（新模块中断留下未完成修改，另行定位）。G0未验收。

## 实际复现与必须完成

1. retention任务挂住后，server.close虽在50ms拒绝，但datasources.close和store.close均没有获得收尾尝试。代码仍先await retention.inFlight，再创建其余tasks，违背review60/61“一项hang不能阻止其它收尾”。所有自有资源及HTTP停止须立即获得收尾机会，整体预算严格正整数有限、配置启动时复制；等待中停止新请求和retention重入。测试真实挂住purge后两自有资源被关闭、端口停止接受；失败仍可重试、外部资源不碰。
2. 安全pattern新匹配器已消除复杂回溯，但 `^[\\d]$` 接受字符d、`^.$`不接受a，语义与标准pattern/OpenAPI不一致。只支持明确文档化语法；不支持的class escape/dot必须明确拒绝而非当literal导致错误许可，或正确实现标准语义。定义/propose校验仍未接入安全语法，非法pattern被发布后运行才拒绝。将纯validator放到合适共享模块，由kernel/publication/execute只读共用；不能只在server/execution定义安全校验。
3. INTEGER/NUMERIC/BOOLEAN已拒绝原复现；完整实际execute/HTTP预SQL断言仍需补齐，不能只直接调用validateParamValue。BOOLEAN接受大小写字符串时真实SQL参数统一boolean，不保持'FALSE'原字串；日期/文本等现存支持类型与规范一致，严格约束即使可选参数缺失也在定义阶段拒绝。参数错误不要回显pattern含秘密或输入原文。
4. 当前源码已存在api.debug audit，但代理final及phase0证据仍写缺失；以当前代码和真实测试为准。debug invocation与audit同事务失败撤回；body参数HMAC使用启动时实例解析的paramHashKey（当前debug hmacParamHash不传key，回到process.env默认），验证custom env/两个实例不同key/启动后env变更。审计不得参数明文，debug失败时审计与记录界限明确。
5. Phase0表重新核对当前N9实际16项回归已通过，不能继续写已修的src契约文档问题阻塞。所有“通过”有具体root或代理证据来源，前两轮编号对应实际内容而非模糊归档。只有真实需要G2/G6完整协议项后移，G0最低权限/查询/关闭不可延期。

## 验收

证据表编号复核：第一份`2026-10-03-gemini-mvp-review.md`采用P0-1..8、P1-1..7以及SQL/Execution/HTTP/MCP等章节；第二份`2026-10-04-gemini-fix-review-and-settings-gaps.md`采用A1..4、B1..2、C1..2以及设置/遗留表；第三份才是N1..11/O1..13。当前phase0-evidence把第二份写成第三份编号，且仅列第一份几个片段，不能证明前两份全部问题关闭。按原章节/表行补全清单与具体证据；无独立编号的行用原问题标题定位，真实延期说明最低门槛及后续工作包，禁止笼统“其余通过”。

完整unit复跑日志 `.cache/review/unit-current.log` 更新：678项659pass19fail，18项为中断的auth包（G3负责）；核心 `tests/server/tls-and-retention.test.js:139` 的periodic purge断言 scheduled=false失败，G0也必须诊断并修复，不能把全suite失败全部归给他方。源代码/测试调度证据为准，不放宽timer必须按配置生效的断言。

以上实际复现均修复且有入口级负向测试、危险pattern隔离截止、旧相关针对性与真实PG8自然退出；之后等其它代理结束修改再root全unit/PG/UI验证。继续原core范围，禁止PGStore/newauth/catalog/ops/package/前端修改。无需用户介入或另行许可，全部要求完成后交付，不发部分完成报告。
