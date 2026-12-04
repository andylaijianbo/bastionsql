# Review 48：运维模块实现中的输入与秘密边界

review44权限不变，本包交原G5 DeepSeek。root仅审查与复现，尚不代表模块完成。

## root实际复现

使用新key-ring生成33000个ASCII字符密文，encrypt成功得到长度66065；随后同实例decrypt报KEY_FORMAT_INVALID，因为仅decrypt有65536上限。必须在生成前按UTF8字节和envelope开销限制，成功加密的值应始终可解密；多字节、边界、超限拒绝、reencrypt都验证。对任意非string/超限/未知options给稳定错误，不能默认字符串化版本或泄露提交值。

buildEvent传入 `{message:'password=fixture-secret SQL SELECT 1',hint:'Bearer fixture-token'}`，输出body.data原样包含这些值。当前secret-key正则不能符合review44“任意上游错误/SQL/params/token/connection不得返回”的要求。按明确审计事件字段白名单及类型/长度限制生成body，raw message/hint/任意字段不能复制，稳定code本身也要验证而非任意error.code/name。脱敏必须发生在hash/HMAC之前；测试把秘密放在非secret键的值中，输出/错误/序列化都不能出现。

canonicalJson目前递归与输出无总深度/节点/字节预算，getter也会执行，redactValue对象未限制key数且普通out对象赋值存在__proto__问题。建立实际总预算、拒绝accessor/非JSON对象及危险键、缺口数组/符号自有键等明确规则；不能把cycle/NaN等先默默改null再声称严格拒绝输入。verifyChain/stream也受同一预算和稳定错误约束，不修改调用者。

先添加以上失败用例，再完成修复和原44测试。审计checkpoint与stream仍按44完整实现，不以以上局部修复代替原包。禁止改已有服务/Store/HTTP/package，完成提供真实targeted命令与结果。

## 同次独立复现：保留清理不得信任未验证的中间事件

root生成合法两条链及第二条的签名checkpoint，再把第一条body.status从401改999，不重算bodyHash/HMAC。`planRetention({events:[tampered,e2],checkpoint,hmacKeys:{1:key},retainThrough:1})` 仍成功返回以篡改事件算出的boundary。必须先完整验证待清理链、序列/HMAC/哈希连接与可信导出checkpoint包含的区间，再生成可信接续边界；不能只核对清理目标shape或仅在目标恰等checkpoint.sequence时核对hash。验证删除/乱序/篡改中间/错key/只伪造末条都拒绝且无清理计划。

verifyChain目前只有起始checkpoint，尾删依赖unsigned `expectedHead` 却设 `tailDeletionVerifiable=true`；必须区分可信签名结束checkpoint和仅调用者声明的head，不把未认证head称外部可信证据。createCheckpoint不得为尚未验证的坏链自动背书。提供真正逐条async iterable验证接口，总事件/字节/时间界限明确，而不只全量array上限。

metrics源码仅限制label键被declare、value长度64，却允许traceId/URL/token作为label声明和无限不同value添加series；definitions/series无上限，仍违背44有限白名单。需要固定允许label键及每个label有限允许值（或有明确配置上限的受控分类枚举），拒绝任意trace/token/URL，并限制metric定义数、每metric及全局series数，超限失败而不是无限Map；调用者配置不能把无限自由字符串变成有限白名单。histogram生成的_count/_sum/_bucket命名与其他metric定义碰撞也须拒绝，保留标签le不得让调用者覆盖。测试枚举耗尽、千个不同值、敏感label键、生成名称冲突及调用者对象不变。

logger目前allowFields允许message/hint等任意非敏感键，仍可透传上游秘密；使用固定受控字段集合与字段类型/范围（code/phase/traceId/status/duration等），拒绝调用者将任意raw message加入白名单，稳定错误不回显提交value。redactSecrets自身也不能因键名无敏感词放行URL/Bearer/rawSQL值、getter或__proto__，明确其可保证边界，日志实际sink中敏感标记为零。metrics counter/gauge/histogram累计后也应保持有限有效值，溢出失败时原状态不变，不输出Infinity/NaN或半计数。
