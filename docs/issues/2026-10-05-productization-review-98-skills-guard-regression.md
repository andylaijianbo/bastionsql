# Review 98：92 修改时遗漏了真实文件保护断言

root 当前实际运行 `node scripts/e2e-verify-skills.js`：32 PASS / 0 FAIL，自然6.19秒，日志`.cache/review/skills-normal-review92.log`。原本33 PASS中的真实工作目录hash保护结果消失。

源码仍 `const before = guardSnapshot()`，但提取端口探测helper后的main中已经没有after快照、guardDiff与 `real workspace files unchanged (sha256 guard, added/removed/changed)` record。正常全流程绿色不能证明受保护的真实文件没有新增/删除/变化。

原G3 DeepSeek按88/92继续，恢复原84已接受的实际前后hash比较与非空差异FAIL，不仅保留unused before或只测guardDiff helper；此前保护的真实.state/YAML/SQL范围不缩减。端口helper及其负向保持，补实际入口注入差异拒绝的证据或使用已有实际流程验证，正常脚本恢复该PASS结果。仅原脚本/helper/专用tests/自己的证据文件，不修改真实业务文件或生产接口。

这是原84要求的退化修复，不增加产品范围。完成后统一交root专用+normal复跑，不以32绿色替代被删除的断言。

## root 独立验收

98交付后完整专用26/26（0失败/跳过/取消），自然118.88秒；正常脚本33PASS/0FAIL，自然5.92秒。日志分别`.cache/review/skills-review92-98.log`与`.cache/review/skills-normal-after98.log`。真实before/after比较恢复，synthetic drift实际入口FAIL、真实文件未修改；端口超时/成功连接/其它错误不假绿，seed/work/request/close故障与进程停止后清理全部由实际流程验证。88/92/98脚本包接受，R2关闭；正式身份接入、真实Store/企业/试点均不在本包验收范围。auth总期限单元的99是另一个包，不能据其失败撤回本包实际结果，也不能据本包绿忽略完整unit失败。
