# Review 61：54/56/57/59/60 声称完整但仍未完整

本次审查只要求完成已授权要求，不增加新特性。DeepSeek V4.1 Flash G0核心原范围继续；必须依照前文实际实现和负向验证，不以新增少数黑名单和单一测试替代。

## Reviewer 实际复现

`^(a|aa)+$` +64个a及!，隔离子进程500ms超时；INTEGER值true、NUMERIC值[1]、INTEGER约束min='garbage'全部被接受。自有store.close受控抛错，server.close仍成功。输出：`{alternationPatternTimedOut:true,integerBooleanAccepted:true,numericArrayAccepted:true,invalidConstraintAccepted:true}` 和 `{storeCloseFailed:true,serverReportedSuccess:true}`。

## 已授权但遗漏的要求

1. review57明确禁止仅危险模式黑名单，明确要求复杂分支例子 `(a|aa)+`。当前isSafePattern仅少数正则黑名单，仍会同步阻塞。真正解析并只接受有限安全语法：最简单可靠方案拒绝所有group/alternation/backref/lookaround以及未证明安全的量词组合，有限字符类/字面量和固定有界重复。必须防多个相邻重叠量词造成指数/多项式回溯；优先自行有限语法匹配而非最终仍调用一般RegExp。在definition校验/propose和execution两层接入，而非仅执行端；真实HTTP并发验证不阻塞。
2. review56明确拒绝布尔/数组/对象数值转换，约束有限严格，未知类型不得绕过；当前仍Number(val)隐式转换、Number(min)默默NaN、UNKNOWN不校验。枚举值与BOOLEAN转换规则一致，合法数字字符串在执行阶段正确转换：`1e2`不能validator接受100却parseInt执行1。需测试真实execute和HTTP，不只validator。
3. review60明确store关闭失败、整体等待有限、retention/close永不resolve、外部所有权与CLI错误，目前仍catch{} store，整体无deadline，只有datasource失败重试测试。实现所有资源收尾的真实整体预算，不因一个资源hang而不执行其他关闭。稳定聚合错误不原样抛可能泄密KernelError，重复close成功/失败契约明确。
4. review54证据文档不是“列个他方负责所以后续”的表。G0 N10真实PG已实际运行，N11 root24/24已验收，不是PG/front代理负责就可推迟G0；引用已有真实证据并注明待整套复验。O4包括datasource.test/debug/bootstrap/account.disable，不只是失败登录。O13目前写通过却无独立断言，补测试。前两轮全部未闭问题必须逐编号对照（不能仅一段泛称已补齐），每项状态区分代理通过、root独立通过、尚未覆盖。

## 完成标准

完整完成以上既有要求与对应真实用例、证据。危险pattern隔离子进程测试必须由test自身500ms截止且断言没超时，避免一个失败正则卡死整个测试；非有限和隐式类型以及非法约束实际SQL执行之前拒绝。serverhang测试预算小且所有资源均获得收尾尝试。原66项及真实PG8项自然退出；没有实现过的要求不在final声称全部完成。无需额外许可继续工作。
