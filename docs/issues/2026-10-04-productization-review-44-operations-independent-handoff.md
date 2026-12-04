# Review 44：G5 独立运维模块预备实现

依goal允许先准备无依赖模块，不提前宣称G5完成。实施者空闲后明确交DeepSeek；root只review。基于review07，本包仅新增 `src/server/operations/**`、`tests/server/operations-*.test.js`、`tests/fixtures/operations/**`、ADR0033/0034/0035。禁止编辑任何已有store/crypto/config/HTTP/CLI/support/publication/auth/cluster/governance/frontend/package。使用node:crypto和既有依赖即可。

## 本包要交付的独立能力

1. Versioned key provider/secret box。activeVersion与只读旧版本读取，版本化AES256GCM envelope把版本绑定AAD；严格enc格式、IV/tag/ciphertext长度与编码，错/缺key/损坏/未知version稳定失败。兼容当前 `enc:iv:tag:hex` 需要显式legacyVersion，不自动猜key或吞失败为plaintext。普通未加密值是否接受必须调用方显式migration选项，生产decrypt默认拒绝。配置不是process.env全局覆盖，返回结果不暴露rawkey，实例隔离。可重加密纯函数验证old/new混用，实际Store批量轮换工具后续接入，不谎称本包已实现批量CLI。
2. Audit chain纯函数。严格JSON canonical序列化（同key顺序同hash，拒绝cycle/NaN/Infinity/BigInt/undefined非JSON/原型风险），脱敏在hash之前且输出不能返回任意上游错误/SQL/params/token/connection。event sequence/prevHash/bodyHash/HMAC、keyVersion，外部checkpoint签名绑定边界/head/count/时间/version，验证修改/删中间/乱序/重放/尾删；无可信外部checkpoint不能证明数据库整链重写或尾删，验证结果清楚表达边界，不能把数据库内head称外部证据。校验可流式/有界，不改caller对象不deepFreeze其引用。保留清理应能从受信任已导出边界接续，旧审计只建立明示迁移起点，不能虚称历史已防篡改。真实多实例序列事务与Store接入后续另包。
3. Metrics registry/structured logging独立helper。实际counter/histogram/gauge和Prometheus文本输出，有限白名单labels而非任意URL/token/traceId；拒绝无界label/key枚举，未知data不得假零；escape及合法metricname、time单位与bucket计数正确。请求一次结束计数helper支持success/failure/abort不重复，但HTTP接入/metrics鉴权后续另包。日志只明确白名单字段/stablecode/phase/有界traceId，任意raw message不可直接被透传；秘密标记为零。生成/验证traceId有明确上限且拒绝控制字符。

## 完成标准

先失败用例再实现；新旧key、版本/AAD篡改/格式/缺key/实例隔离；canonical/链更改/中间删除/尾删与checkpoint有无/清理接续/key轮换；指标bucket边界/累积counter/gauge/abort一次/label上限/脱敏/格式。具体命令与实际结果，自然退出，模块未接服务状态如实写ADR；不新增开发环境假密钥作为生产兜底。

正式保留年限、checkpoint保存位置、Vault/KMS供应商、企业告警/监控部署属于最终决策，本包先提供受控接口与准确本地验证，不要求用户补这些信息才能做纯模块。
