# Review166：158/161/163未完成工具修订明确移交

## 当前实际状态与完成标准

原107最新FINAL明确因上下文额度耗尽终止，root已interrupt。它报告无活session、私有TLS实验自然结束，自有PG停止，但当前源码不是冻结态：helper5591251B06C44EE5512099A5EC5E24F96D4D7A4C2BF16A2527BD2EF5C46E48A0，helpertest9DEADDB465F27375ADA28C219918E3391C435C8B381800BED6203B25CA0D7019。root160旧28/13绿不证明这些新源。

真实in-flight负向约21.99s失败，pg/lib/client.js:170 timeout expired，尚无权威最终通过。158两次私有5项1通过4失败，第一次log_connections=all不支持已修on；第二次empty password仍需从已存在instance.url合法解析真实密码，而非不存在的handle.password。未发生真实有效证书工具成功验收。原161/163SQL生命周期、152/154准确TLS与158公共真实握手标准全部保持，不能缩到参数capture。

## 新DeepSeek独占授权

- 新建同DeepSeek V4.1 Flash代理接原107已明确停止的工具工作。允许原范围scripts/store-tools/**、tests/store-tools/**、pg-backup-tools helper及tests/pg-backup-tools/**、tests/store-tools-tls/**、原工具手册/ADR0026对应范围与166证据。仅按既有158/161/163精确必要部分修改，不趁交接重写其他已接受功能。
- main pg-store-transfer及tests/store-transfer-integration仍原135/159唯一写；tests/store-transfer-fixture157、生产/公共PGharness/runner/package/locks/CI全部冻结。root先新MD授权才扩冻结范围。
- 先读取原161/163/158、当前源码、真实失败日志及安装版本pg Client代码定位timeout expired根因；不能把未处理error/辅助关闭失败变打印或取消测试，也不能扩大预算/删断言/假close/改用简单mock。
- 修好SQL实际deadline/操作中取消，唯一单调关闭宽限、自己的实际query/backend结束和每个辅助连接真实结束可见，非法/失败不开始新副作用。管理连接策略与主连接TLS一致，只有自己的backend可操作。
- 修好TLS私有fixture合法参数/password、真实require/verify-full成功、verify-ca IP正确区别、wrongCA/hostname拒绝、文件/数据库无半结果与全部关闭。当前sslOptionsForClient把verify-ca/require-with-CA也hostname验证，实际158准确模式如证明不等价可在原154必要mapping范围修，不能退化为弱验证或把更严格称准确支持。
- SQL修订与TLS运行顺序：修改完成后冻结再运行，不在同一次日志里边改源边跑。新SQL场景定向一次、helper相关整包一次及TLS私有整包一次新日志；受新修改影响才重复CLI负向，未变全unit/defaultPG/UI不重复。
- 最终交稳定接口/全部改动hash/实际tests/pass/fail/cancel/skip/自然exit与自己的PG停清。原所有失败日志保留，不覆盖。准备完成通知root，由root质量复审与独立专用；root通知另一159代理开始正式迁移恢复。

## 资源边界

原107把vAPBYn旧目录报告为自己子进程所建但不能当前证明归属；该目录此前150证据已报告递归删除被环境审批拒绝。root不绕过，不以没有进程引用作为删除归属证明；旧其他受保护目录与未知进程同样不动。新代理仅清本次可证明自己的新资源。

root随后实际读取两个当前hash与上述报告一致；查.cache/review未找到原代理所称deepseek-163-*文件，最新21.99s timeout expired是原代理直接stdout报告，不是root已读过的保存日志。新代理必须实际重现并保存新名失败/最终日志，不能把未保存输出写成存在的证据，也不能借此覆写其他原日志。

## 状态

先MD，停止原107后新建同模型干净上下文代理；当前仍最多两实施者，159仍只准备。G1未通过，全部G0–G6保持，真实企业/业务/部署决策最后。

### 新代理实际重现（root已读取）

.cache/review/deepseek-166-helper-before.log 已保存实际真实PG16.14整包：29 tests、28 pass、1 fail、0 cancelled/skipped，44422.021ms，日志确认自己的PG停止并清理。失败是in-flight emptiness项21440.6605ms，pg/lib/client.js:170 timeout expired。此为当前未修复证据，不是最终验收；root已通知166核实锁发生在连接/identity之后，避免仅卡住登录冒充counts等待。主迁移准备另由167继续，仍不得运行或宣称G1完成。
