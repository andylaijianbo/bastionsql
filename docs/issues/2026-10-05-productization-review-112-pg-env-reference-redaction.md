# Review 112：PG环境引用错误不得打印连接密码

## 完成标准

延续106原“严格配置、URL/密码不进入启动日志”，不添加业务功能。环境引用字段必须是变量名；无效引用的错误不能包含输入值。任何失败仍在资源创建前拒绝。

## root实际复现

新createStudioServer配置store.type=postgres、store.urlEnv='postgresql://fixture-user:fixture-password@127.0.0.1:5432/fixture'，传入仅合法fixture密钥的env，retentionIntervalMs=0。当前配置解析将URL当非空变量名接受，随后缺变量错误原样打印该urlEnv；root布尔证据errorContainsFakeUrl=true、errorContainsFakePassword=true。未创建PG pool或真实业务资源，不含真实密码。

这不是有效企业连接失败，也不是正常配置缺URL应该放行：常见将URL误填到引用字段时，CLI catch会把错误原样打印到stderr，违背106明确不泄URL/密码要求。

## 原DeepSeek修订

只106原config/server/CLI相关测试与证据范围，不改PG Store/crypto/auth等冻结模块。

- 对store.urlEnv及相同配置里secrets.*Env采用明确变量名校验（标准跨平台标识符、合理长度）；非法只报字段名及安全原因，不echo值。正常自定义变量名和实例env注入保持可用，不读全局env。
- URL缺失时正常安全错误仍明确，但变量名只有已通过校验的名字可显示；外部直接调用createStoreFromConfig的传入配置也不能绕过校验泄值。不得依靠日志末尾regex遮蔽来代替字段验证。
- root上述实际构造负向及CLI错误输出负向，断言错误不含fixture URL/password；正常合法自定义变量继续可用、错误发生前不创建pool。
- 维持106已有真实PG9/9与unit756/756事实，修后只跑对应配置/CLI负向和相关包，不继续默认全套，由root最后独立验收。中文文档记录变量名规则。本包通过仍非G1全部完成。