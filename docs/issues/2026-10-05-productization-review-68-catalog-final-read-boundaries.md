# Review 68：目录最终读取的权限与预算

主代理独立31/31通过、自然退出；以下三个实际复现仍失败，review62未验收。DeepSeek V4.1 Flash继续原catalog范围，禁止HTTP/Store/auth/core/package/ops修改。

## 实际复现与修复

1. fixture的repository.resolveBinding返回consumer=app-alpha、environment=prod、apiId=order-history、allowedFields含internal_note。请求customer-balances，当前getEntry仍返回account_id/balance/internal_note。usableBinding未核对请求apiId；初次与最终resolver结果均须核对完整请求标识，不能把别的API绑定用来赋权。
2. 注入now初始1000，cred-alpha.expiresAt为epoch2000；第二次listBindings后把now改为3000。listCatalog仍返回2个entry。最终凭据检查早于后续等待，binding resolver也用等待前时间。最后一次await之后复核期限、所有已选绑定和凭据到期；需要原子可信授权快照或明确最终复核契约，避免无止境重读；配置时间变化负向测试不能靠真实等待偶然覆盖。
3. getActiveRelease返回definition.api.name getter，主代理实际getter执行6次。safeReadFields只保护外层，定义/params/fields/allowlist内部仍直接读取；按descriptor做有界安全快照，任何层accessor拒绝且不执行，不回显原文。核对array索引也不能执行getter。

## 同一原要求的预算缺口

最终recheckRows没有maxBindings检查；allowedFields与definition.fields输入长度未限，限制只对authorized输出生效，巨大被拒字段列表仍遍历。定义深度/节点/输入字节和数组长度先检查，所有读取都使用同一预算。flow目前collect后结束，buildDocument/JSON.stringify/renderDocument不在总期限内；全公共调用包含构造及序列化，超时稳定失败且无未授权输出。仅最终JSON尺寸检查不代替读入预算。

示例仍只替换花括号，冒号路径源码支持但curl原样`:cust_id`；统一已有路径解析语义，准确标注实际示例执行仍待服务接入。

## 验收

三个实际复现均变成明确拒绝；测试错误resolver、最后读期间到期、嵌套及数组getter零执行、第二次大列表、巨大未授权字段/allowlist、全调用预算与冒号路径。原31项保持通过、真实validator有效、自然退出。共享参数validator待core稳定后只读整合，不能修改他方文件。完成上述全部再交付，不重复三遍相同测试代替新负向证据。
