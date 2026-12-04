# Review157：150/153/155真实业务测试准备独立验收

## 完成标准及root证据

原150仅负责可复用真实正式业务源、全13集合内容比较、加密例外与有界自有收尾，不执行migrate/restore。root复审私有源码、155失败修订与交付接口后，对已冻结三文件独立运行：

`node scripts/run-pg-tests.js --embedded tests/store-transfer-fixture/transfer-fixture.test.js`

真实PG16.14，7/7，0fail/cancel/skip，自然7604.3978ms，exit0，自有PG停清。新日志`.cache/review/root-155-transfer-fixture-independent.log`，前后hash分别`root-155-fixture-before.json`/`root-155-fixture-after.json`，三文件完全一致并吻合实施者冻结基准。

| 文件 | SHA256 |
|---|---|
| fixture.js | 57AE8556D32CC437E8652EB8FD9D6BAD050EC1E8BC655FF47FC231C794EA5E37 |
| compare.js | 45BB4C638F714AB706DE63CD779EB0BB20E45BE144098419111D75E4C1940ADC |
| transfer-fixture.test.js | EAAAD4B590B048C8886E89FB3904CC1475F2D28F1E8229DA0A94099D9CDC3C7D |

## 本包结论与边界

- PG/SQLite真实服务通过发布、审批、消费凭据、绑定和实际HTTP SQL调用形成合法数据，13集合非空，两种历史>100，SQLite实际WAL保持连接。业务numeric返回字符串，预期保留同类型，未强转实际响应。
- 全13集合逐内容比对及变更检出；只有数据源ciphertext重加密差异允许且必须真实解密一致，错key/缺key拒绝。不能只计数或只比两表。
- build/with/close统一自有归属；实际关闭确认后清空，主要失败不被清理失败取代；一次受控关闭失败后真实重试、重新管理pool、实际查schema消失及目录删除。重复close通过。
- root检查HTTP共同期限覆盖body并主动abort的源码；七项没有挂起body专用试验，不能扩大成任意网络故障恢复已验证。
- 150原DeepSeek交付终态已interrupt。生产、107工具/helper/主transfer与公共runner/package冻结未由此包修改。
- 旧150/153失败全部保留。实施者报告早期两个自有临时目录递归清理被环境策略拒绝：dataapi-pg-test-vAPBYn、dataapi-transfer-fixture-2VBOHk；root不绕过删除。本轮root自己的PG正常停清。

## 下一工作仍是原范围

接受150/153/155本独立准备范围。原107继续按143引入已固定fixture接口，必须证明SQLite完整迁移→新服务实际调用，以及PG全Store dump→新空DB restore→新服务实际调用与所有负向。152/154/156工具仍待原实施者修订与独立验收。G1未阶段通过，全部G0–G6目标保持。
