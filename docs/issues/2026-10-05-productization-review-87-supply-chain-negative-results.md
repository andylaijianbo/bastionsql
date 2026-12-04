# Review 87：供应链工具实施期间发现的实际误判

root 对 review85 正在实施的实际 helper 复现（尚未交付，及时补入同包）：

- parseAuditOutput(1, JSON.stringify({error:{code:'ENETUNREACH'}})) 返回 status clean / total0。
- parseAuditOutput(0,'{}') 也返回 clean，缺少任何有效漏洞结果。
- satisfiesRange('8.24.0','^8.23.1') 返回 false（合法升级被拒），satisfiesRange('9.0.0','>=10.0.0') 返回 true（字符串比较错误）。不能手写错误SemVer去做锁完整性证明。

## 同85范围继续

仅原G0新增供应链目录/tests/docs/issues，完成85时统一处理87：

- audit须先识别实际error/合法退出码/有效metadata及非负有限整数计数。error/非零且无漏洞依据/空对象/无结果不能clean。npm metadata有total时不再与各严重度相加重复计数，校验计数一致性，安全失败与命令失败分别记录。raw结果同样脱敏再持久化，不能仅stdoutRedacted脱敏却保存raw原秘密。
- 使用已可用且来源明确的真正SemVer解析器，或仅严格核对声明及锁原文并准确明确没有实现range满足性，必要时通过npm只读官方能力验证。不得添加生产依赖/改lock，不用字符比较/去caret变exact。
- 原85要求整lock结构完整性，当前仅遍历顶层dependencies/devDependencies不足：额外锁root声明、必要字段类型、transitive包及工具独立锁边界要明确覆盖/限制。不要声称已证明未检查的层级。
- abort signal实际取消/reap、exclusive输出、全部锁哈希前后一致、网络失败非零等85验收继续补完；上述根复现加入专用负向。未交付的源码可继续修改，不必先声称85已完成再另做87。
