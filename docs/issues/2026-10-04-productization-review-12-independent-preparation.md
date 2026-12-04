# 第十二轮：可独立准备的产品模块

2026-10-04。依 Goal 的“能先做的先做好”，准备独立模块不代表前阶段已验收，不提前接入生产启动。

## A：G2 PostgreSQL 共享协调

执行 review-03 中 limiter/jobs 的实现与独立真实PG测试。范围仅 src/server/cluster/**、tests/server/cluster*.test.js、tests/integration/pg-cluster*.test.js、ADR-0027。不得改 server/index/http/config/execution、store/**、package/harness、其他人的测试。

构造器显式接收 pg Pool/schema（标识校验），不依赖 Store 私有连接。DDL 放本模块导出的迁移描述中，后续统一版本化导入 Store migrations；生产请求不得建表。独立集成测试可在隔离 schema 中显式应用这些迁移。真实PG的并发额度与锁连接失败测试必须运行，不能 mock pg 然后宣称集群通过。后续集成阶段另写审查文档。

## B：G3 企业身份提供方

执行 review-05 的 LDAP/AD、飞书、企业微信提供方及角色映射的独立模块准备。范围仅 src/server/auth/providers/**、src/server/auth/role-map.js、tests/server/auth-providers*.test.js、tests/fixtures/auth/**、ADR-0028/0029（须明确仅提供方已准备）。不得改现有 identity/store/http/config/CLI/app 或 package。

核对当前官方资料，记录确切 endpoints/权限/参数与来源。LDAP 使用 ldapts 的 Client，通过构造注入允许无依赖协议测试；请提出依赖版本，根代理协调 package 维护者安装，禁止生产模拟账号。提供方输出稳定 identity/provider/tenant/groups/status，权限缺失与网络失败不能假装有效空组，日志错误禁止包含password/code/token。OAuth state 一次性流程属于后续会话接入，本轮 provider 不得自行信任 body identity 或角色。新增模块未接入前不能宣称登录已实现。模拟传输与LDAP Client验证详实；真实企业租户仍最后验收。

主代理资料核对：LDAPts 官方 releases 当前为9.0.0（2026-07-11，Node>=22，Filter.escape 改静态方法），支持require入口与Client.startTLS。来源 https://github.com/ldapts/ldapts/releases 、https://github.com/ldapts/ldapts/blob/main/package.json 。可精确锁定9.0.0，但安装者需再次核实npm来源与兼容性。飞书 get-user-access-token/contact-v3/user/get 官方页在web抽取中没有正文；企业微信98152/91023页面抽取失败，这些URL可作为待核对入口，不作为已验证endpoint参数的证据。执行者用官方SDK源码或可访问官方页面核对，禁止用第三方博客替代权威协议定义。

## C：G4 文件化审批策略与变更分析

执行 review-06 的版本化策略文件加载/严格验证、匹配、多规则审批要求、变更影响分析的独立模块准备。范围仅 src/server/governance/**、tests/server/governance*.test.js、tests/fixtures/governance/**、ADR-0031。不得改现有 kernel/risk/publication/store/http/config 或其他人的文件。

明确公共接口与策略版本摘要；支持静态安全约束不能由文件关闭，不允许写SQL/Denied字段被策略降级。未知字段/角色/重复规则/非法范围拒绝；注入/路径/极端输入有边界。变更分析必须基于真实定义与binding而非占位。根据当前 risk 合同兼容输出，但集成另开审查。策略示例不得规定用户未选择的企业内控要求，默认保留现有安全语义。

## 通用要求

仅 DeepSeek V4.1 Flash 实施；首轮失败测试在实现前，完成时报告实际命令/数量/未接入事项。子代理不得再自行分派。发现须修改范围外代码时向主代理说明，由主代理写下一轮MD。主代理复审模块后才授权整合。不得提交/推送或宣称远程CI通过。
