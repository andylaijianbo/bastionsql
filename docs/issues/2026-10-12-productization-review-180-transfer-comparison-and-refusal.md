# Review180：完整迁移首次真实运行的两个失败

## 实际结果与根因

179完整固定main日志deepseek-179-full-transfer.log：5项3pass/2fail、0cancel/skip，32737.9154ms，自然exit1，自有PG停止清理。错误不能改写为成功。

1. 同key SQLite→PG迁移在13集合全字段比较失败。实际差异内容是candidates/releases的definition/analysis/risk对象键顺序；值、数组及键集相同，PG JSONB重排对象键。root读取tests/store-transfer-fixture/compare.js，sameValue直接JSON.stringify两对象，错误地把对象键插入顺序当数据差异。此前157fixture自比较未跨SQLite/PG实际迁移，因此没有发现。生产迁移不得为了测试比较保留JSONB对象键顺序。
2. 已存在备份拒绝测试要求旧文字“refusing to overwrite existing backup”，真实公共CLI已稳定返回“STORE_TOOL_REFUSED: refusing to overwrite the existing file given by --out”。实际拒绝成立，但正文匹配不一致，中止完整恢复用例。不得改生产错误以迎合旧测试，也不得去掉原dump SHA256不变断言。

## 当前授权修改（先MD后原单一DeepSeek实施）

- 仅解冻tests/store-transfer-fixture/compare.js的对象内容比较及新增独立tests/store-transfer-fixture/compare.test.js；fixture.js与transfer-fixture.test.js及关闭/业务数据建造仍冻结。对象递归比较不依赖键顺序，但必须保留键集、所有值、数组顺序/长度、类型区别、缺失与额外字段差异。不要字符串化强制类型、忽略数组差异、删字段或把差异当通过；datasources密文规则仍只在实际两key解密同内容时接受。
- tests/integration/pg-store-transfer.test.js仅修改已存在dump拒绝文案断言以匹配当前真实CLI稳定拒绝；保留非零退出及原文件逐字节hash不变检查。私有helpers/ledger/gates全冻结。
- 新比较回归必须证明：嵌套对象键顺序改变相等；真实值改变、数字与字符串、数组重排/增删、嵌套键缺失/额外、13集合其他字段差异仍拒绝。使用小型确定性JSON样本，不再创建大fixture或新资源收尾框架，不修改生产。
- 修后先独立比较测试，再一次完整真实main；全新日志，before/after hash与本轮实际修改文件清单，所有自有资源正常结束。不得skip/删既有断言/放宽预算；新实际失败报告root，不擅自扩文件范围。

全部工具176/179、生产/sharedPG/harness/runner/package/locks/CI固定；无global install/commit/push/deploy。只有原173一个实施者。root复审与独立最终默认PG包含完整main后才接受G1。

### 对比较规则的精确补充

本轮仅修对象键序，不授权把undefined在每一层递归转成null。这会把原来不同的嵌套`{x:undefined}`和`{x:null}`变相等。JSON实际字段不存在也不能等同存在且值为null；compareSnapshots比较顶层每个expected字段时需检查actual拥有该字段，缺失必须拒绝，不仅比较读出的值。新增小型用例涵盖显式null字段缺失与嵌套undefined/null区别；不需要重新设计完整fixture。

## 其他已确认结果

root当前生产与unit测试154文件逐路径hash比较相同（rg文件枚举顺序不稳定，不能直接JSON字符串顺序比较）：unit756/756、0fail/cancel/skip、38030.4115ms自然exit0；工作台24/24、37.9s自然exit0。日志root-g1-final-unit.log与root-g1-final-ui.log。这些不替代迁移失败；若本轮只改上述测试比较，不无原因重跑不变生产unit/UI。

G1未通过；G2–G6全部原范围保留，企业/业务/实际部署决策最后。
