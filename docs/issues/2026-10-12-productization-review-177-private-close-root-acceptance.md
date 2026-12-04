# Review177：173/175私有关闭验证独立接受

## 完成标准与实际结果

本范围只接受正式迁移测试的私有资源归属/关闭验证准备；不接受正式工具、完整迁移、全Store恢复或G1阶段。

root先读取实际源码，确认移除无条件finally删目录、checkout在finally释放、确切已断言历史错误与新增最后收尾错误分开；正式main实际管理/检查/rollback-source调用都传本次ledger，原WAL/13集合/实际服务要求保留。helpers恢复固定A73CAB4C…版本的真实Pool.end单一promise观察/未确认不DROP不删目录。

root独立实际命令：

`node scripts/run-pg-tests.js --embedded tests/store-transfer-integration/ledger-cleanup.test.js`

新日志.cache/review/root-175-ledger-independent.log：5 tests、5 pass、0 fail/cancelled/skipped/todo，1914.2405ms，自然exit0；自己PG16.14停止并清理。对应doer新日志deepseek-175-ledger-cleanup.log 5/5、2071.2855ms、自己PG停清保留；旧173 4/4和旧失败日志不覆盖。

实际覆盖真实HTTP关闭后受控错误与重试、真实checkout Pool.end超时pending后释放并等待同一真实end、实际schema存在/保留/确认后删除、主断言在release前失败仍收尾并保留错误身份、新最终收尾错误必被拒绝。未确认时目录保留，确认后仅由ledger删除，不以调用kill/统计字段或假close替代实际结束。

before/after：.cache/review/root-175-private-before.json 与after完全相同，root已实际比对，三文件固定：

| 文件 | SHA256 |
|---|---|
| tests/integration/pg-store-transfer.test.js | 7B5CCE862545A5F7DA43783FF47A172945D3DAE320FF7C0412E98C453BDC10F9 |
| tests/store-transfer-integration/helpers.js | A73CAB4C295A2286838D89013A53416B5749E0BBBC45E2BCBECD96BC2FB0D176 |
| tests/store-transfer-integration/ledger-cleanup.test.js | 56E847960AA611AC56C48C5AE9AFCC353F18172A703842460587F25FA281CA3C |

## 边界与下一步

private/main保持固定只读；main完整实际迁移/恢复尚未运行，待176工具SQL真实deadline/取消和158准确TLS公共路径全部通过root复审/专用验证后才开始。当前工具此前两项0/2失败仍有效；root174三次候选/模式诊断不是实现完成。

当前只有新176单一DeepSeek工具实施者，173已FINAL并interrupt，无173活session。root当前专用session95919自然完成关闭；旧未知进程/早期审批拒绝目录均未触碰，不把全局进程数量作为归属证明。

完整G1最终147所有门槛仍待；G0既有接受保留、G2–G6原目标与真实业务/部署决策最后保持。
