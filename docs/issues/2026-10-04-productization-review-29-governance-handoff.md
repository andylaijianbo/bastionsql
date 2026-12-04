# 第二十九轮：独立治理模块交接

2026-10-04。G2独立协调模块经主代理最新复审：41/41单元检查通过；pg-cluster-jobs真实PG16.14 10/10、0跳过、正常退出清理。rate-limit此前真实12/12、对应文件未改。review19的startRunOn COMMIT/关闭边界和review25的JSON凭据遗漏已有针对性验证。模块尚未接入服务，因此G2整阶段未通过。

G2实现代理结束并停止后，可执行review12 C与review06独立政策/影响分析：只新src/server/governance/**、tests/server/governance*.test.js、tests/fixtures/governance/**与ADR0031，不动既有risk/publication/Store/http/config/UI/package。G3提供方代理当前独占package及ldapts依赖。

根据当前src/kernel/risk.js真实合同实现纯模块：以candidate/api/fields/params/analysis与activeRelease.definition、实际bindings为输入，严格策略加载/匹配，输出policyVersion/hash、matchedRules、角色人数要求、准确影响。安全最低要求包含写SQL禁止、Denied字段不暴露；文件不能关闭。默认保持R1..R6现有语义，企业新增审批人数/场景以显式配置示例展示，不编造内控决策。

审批人数不同actor、防自审批、审核者现时有效权限/团队、政策hash变化失效应有纯验证公共接口，为后续集成使用；不要假装仅module已有端到端审批。unknownkey/角色/重复id/非法环境与范围/超大文件/别名或递归YAML/多文档/路径错误明确拒绝。仅使用已有yaml，不添加新依赖或任意表达式执行。影响分析要包含字段新增删除/类型/权限/敏感变化、参数/路由/数据源/限制、真实consumer与binding、环境及base，排除tokenHash/connection等秘密；不依赖伪造fixture冒充实际调用。

验收：新增有意义失败测试先跑再实现；策略hash规范化稳定、不可变输出/入参不被改写；保留现有硬风险、多人多规则/重复actor/自审批/失效角色/团队/政策变化；真实定义与bindings影响准确，非法和极端输入有界。独立单元全通过、ADR描述已准备与未接入。只DeepSeek实现，root复审，禁止修改本轮要求自行放宽完成标准。
