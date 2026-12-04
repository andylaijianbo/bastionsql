# Review 77：字符类转义与范围语义

root review73六测试文件36/36通过自然退出，真实kernel/CLI/HTTP入口已证明参数定义与DATE安全拒绝。进一步独立比对接受的字符类语法，仍有明确标准语义差异，不能因新增测试绿色而忽略。

## 实际复现

通过 compileSafePattern + safePatternMatches 与 new RegExp 在 ASCII0..127逐项比对（仅测试参考使用RegExp）：

- `^[\\x61-z]$` 当前接受，却拒绝b..y并错误允许`-`；标准应为a..z范围。
- `^[\\]]$` 当前接受，却不匹配`]`；当前用indexOf找到转义的`]`作为类结束。
- `^[^\\]]$` 当前接受却无法按标准匹配除`]`之外字符。

上述均可以选择显式拒绝不支持语法，而不能静默接受不同语义；不要求扩大支持范围。有限语法安全上限保持，不把用户输入交给RegExp。

## 允许范围

DeepSeek V4.1 Flash只改 src/kernel/safe-pattern.js、专用 tests/server/review77-pattern-classes.test.js、issues证据/phase0证据。Store当前归G1，技能脚本归G3，MySQL归G4。不得改这些或package/HTTP/CLI。

## 修改与验收

1. 字符类使用真正识别转义的token/结束边界，或在不支持时拒绝。解析range前识别端点：转义字面量/hex/unicode若支持范围则按解码后的字符；不支持的混合范围明确拒绝，禁止当独立`-`字面量而接受。
2. 覆盖 escaped-close-bracket、negated escaped-close-bracket、hex/unicode端点、转义连字符和普通range、非法降序、类内多字符集合参与range。不接受非法或不同标准语义的pattern。
3. 对所有接受的专用样例用独立标准RegExp比对0..127与边界字符串；拒绝的样例断言null。用户pattern运行仍有限有界算法，固定内部常量正则不属于用户pattern执行。
4. 复跑review73+69+61+runtime+execution36项及新tests自然退出，准确记录root36项通过但此次语义负向未关闭之前G0未验收。修复不扩大到全平台重写，不为unsupported主动添加复杂正则特性。

## root 独立复审结果

2026-10-05：七测试文件共39/39通过、0失败/跳过，自然退出约1.68秒；原差分的类结束与范围端点问题已修。`npm run test:unit`完整742/742通过、0失败/跳过，自然退出约34.65秒，日志 `.cache/review/unit-after-review77.log`。core本包接受并冻结；技能76仍待独立复审，G0整体仍未验收。真实PG数据源与Playwright完整回归已启动，结果未出不提前记通过。
