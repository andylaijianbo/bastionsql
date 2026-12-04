# Review160：156b固定工具独立结果与待补证明

## root实际结果

原107终态交付后固定6文件，root依次独立运行专用helper与CLI负向；158代理只新增私有TLS验证，159代理只修改主transfer，冻结工具无共享写文件。

| 实际命令 | 结果 | 新日志 |
|---|---|---|
| node scripts/run-pg-tests.js --embedded tests/pg-backup-tools/pg-backup-tools.test.js | 28/28，0fail/cancel/skip，自然21211.9155ms | .cache/review/root-156b-backup-helper.log |
| node scripts/run-pg-tests.js --embedded tests/store-tools/store-tools-negatives.test.js | 13/13，0fail/cancel/skip，自然31981.7516ms | .cache/review/root-156b-store-tools-negatives.log |

总命令自然exit0，两次PG16.14各自停止并清理。before/after root-156b-tools-before.json/root-156b-tools-after.json，6文件完全一致且吻合原107交付hash。原root helper23/24、CLI12/13及此前全部失败保留。

## 已有证明与范围

真正目标child/辅助killer结束、超时取消及cache锁/校验查找等helper当前28项；公共CLI非法参数/未来版本/错key/非空目标/取消/共享期限/输出脱敏/本地客户端模式与真实无TLS require拒绝等13项通过。root实际1ms超时复现已由正常返回改成明确throw，不能再被普通负向吃掉。此结果覆盖当前41项，不称覆盖任意故障。

## 尚未完成（不能提前接受正式工具/G1）

- 152/154准确TLS模式、合法证书真实成功、错误CA/主机名真实拒绝，等158自有真实TLS PG验证；目前模式参数test capture与无TLS拒绝不能代替。
- 156新增关闭检查包含never-connected Client及连接拒绝/预取消，未覆盖真实正在阻塞SQL的取消/期限与实际backend结束。源码目前statement_timeout为connectBudget乘4，endClient结束与server在途结束需要进一步真实核验，不能靠本28绿称任意SQL故障已证明。
- 原143完整正式SQLite同/异key迁移、新服务实际调用与完整PG Store dump→新空库restore、新服务实际调用，已明确159交另一位原DeepSeek准备，等待最终工具冻结通知后运行。
- 原147 G1完整默认新枚举/unit/UI等阶段统一验收未执行。G1未通过，全部G0–G6原Goal保持。

本MD记录实际结果与证据边界，不要求修改实现；新真实复现发现问题需先新MD再交原107，当前工具仍冻结。
