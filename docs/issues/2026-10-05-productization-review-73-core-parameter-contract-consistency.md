# Review 73：参数规范与模式语义的剩余不一致

root独立review69核心98/98自然退出，关闭预算及BOOLEAN绑定已修。以下实际复现仍需关闭，承接69原完整参数定义要求。DeepSeek V4.1 Flash继续原core范围，先完成证据表后处理代码；禁止他方模块。

1. `^\\b$`匹配backspace，标准RegExp同输入为false：class外\b是word boundary而非backspace，未支持则明确拒绝，不能错误赋义；\B同类。\0被isdigit提前拒绝，与“已支持\0”声明不符，选择正确支持或准确声明拒绝，统一类内/类外所支持escape语法。无需支持全部RegExp，只需所有接受语法与标准一致。
2. 新增DATE定义通过，但validateParamValue对garbage、2026-13-42、2026-02-31、true、object全部返回null。DATE必须明确格式/有效日历边界、仅合法标量，不能把类型加入列表就声称支持。INTEGER enum=[1.5]定义也返回[]；enum逐型兼容校验含安全整数/UUID/DATE/STRING，不仅numeric finite与boolean。合法enum实际执行严格匹配与真实SQL绑定保持。
3. review69要求kernel/publication/execute共用validator，目前仅后两处引用；kernel.collectMessages未引用param-schema，CLI validate仍能通过非法参数定义。接入kernel真实定义验证入口，同一非法定义在CLI、propose、execute保持一致；默认生成的source大小写/现有字段兼容准确处理。

以上实际负向测试包含标准语义对照（简单有界pattern）、DATE真实execute/HTTP在SQL前拒绝、合法闰年、INTEGER enum拒绝、CLI validate非法pattern/type/constraints；保持98相关及kernel/CLI针对性、真实PG8。不要只直接调用helper证明完整入口。

证据表复核补充：S7多环境隔离不是实例process.env开发旁路，完整dev/test/prod能力仍在G4，当前只记录现有metadata/安全最低边界；S9备份目前root15项工具简化表演练，正式Store恢复仍review09，不用retention通过代替备份通过。P0-4引用third-review test16实际是非回环TLS，不是manage CORS；改成真正对应的CORS测试标题。R2 skill原文root已读符合规则，未验收的是检查脚本隔离/规则断言，由review74负责，不能仍写技能文本尚未修。结尾“其余均通过”改成准确未整体验收状态，保留最新73实际参数缺口与root完整unit/UI尚待复跑；补上述只改证据表，不扩大代码范围。

pattern标准对照追加实际复现：`a^b`对`a^b`、`^a$b$`对`a$b`，现compiler均接受并匹配true，标准RegExp均false。非首/末位置的未转义anchor不能当literal；接受正确标准语义或明确拒绝。逃逸的\^/\$作为literal可支持，类内caret/dollar仍按字符类语义。针对有限受支持语法建立有界标准对照矩阵，未支持者明确拒绝；不只修一两个已列字符串留下同类anchor问题。所有对照用简单安全pattern避免重新引入危险回溯。
