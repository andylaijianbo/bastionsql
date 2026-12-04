# Review 69：第66轮仍未完成的原要求

主代理独立核心67/67通过，retention scheduled已修。但review66第1/2/3项尚有明确遗漏，G0不验收。DeepSeek V4.1 Flash仍原core范围；不改PG/auth/catalog/ops/package/UI。

1. closeTimeoutMs=Infinity仍允许构造，close产生TimeoutOverflowWarning；close每次直接读options，启动后修改会改变预算。构造最早阶段严格校验有限正整数、合理上限并复制；不要在已建立Store/启动初始purge之后才校验。其他strict options同样在资源创建前校验。
2. 实际执行cleanParams只有integer/numeric转换，BOOLEAN 'FALSE'继续原字符串。原review66要求真实execute/HTTP预SQL入口验证及boolean规范化未实现/无证据。用注入adapter捕获真实SQL绑定值；不只直接测validateParamValue。
3. 参数定义校验未完成：optional type=BOGUS和min='bad'缺值时validateParamValue直接null；propose仅新增字符串pattern检查，不验证type/constraint或非字符串pattern。共享纯参数定义validator由kernel定义校验、publication、execution共用；规范对DATE等现存类型的支持准确一致，maxLength非负整数、数值上下限有限及顺序、enum/type、required/source严格检查，可选缺值不能逃过无效定义。
4. 参数不匹配仍回显pattern（实际“^secret-value$”），enum错误同样全列表原文；稳定消息不得输出定义约束原文或输入秘密。pattern '^\\n$'实际匹配字母n，仍与标准语义不符；对于\n/\t/\r/\u/\x/\b等，正确支持或明确拒绝，未知字母escape不能当literal。只保留文档列明的逃逸字面符号；添加正反语义测试，不用自制实现断言当标准证明。

全部属于既有review66范围，不是新增产品要求。一次完成全文再交付，报告准确逐项对应；尚缺项不得声称“全部实现”。原核心/实际PG安全8保持通过，最终全unit/UI由root在所有相关修改稳定后运行。

5. 证据表新增表仍错误映射原编号，旧错误段未移除。第一轮P0-2实际为请求体冒充身份而非authorizeApiAction，P0-3为管理角色而非allowlist，P0-8为不实Pilot证据而非默认密钥；P1-4为定义hash而非路由冲突。第二轮A3实际模糊角色匹配、B1默认内存未接SQLite、B2公开默认密钥、C1生产Mock、C2跳过PG，新增表却填完全不同问题。必须实际逐行阅读三份原审查文本，原题目完整保留，关联真正对应测试；旧“第二轮N/O”错误段删除或更正，不再追加一张仍错误的新表。无完整证据写未覆盖/待root验收，禁止靠换标题标通过。
