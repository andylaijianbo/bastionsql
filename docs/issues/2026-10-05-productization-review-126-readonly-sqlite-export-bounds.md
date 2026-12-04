# Review126：正式迁移前补只读SQLite导出预算

## 完成标准与实际发现

107迁移要求完整导出同时限制记录数、字节数与整个操作时间，不触发源升级。root只读源代码发现exportSqliteSnapshotReadOnly先readAllCollections无hooks，再COMMIT，之后才统计预算，deadline是空assertAlive；当前正式store.exportSnapshot已在读取时挂counter/deadline，该只读入口没有复用。

root实际自有空SQLite调用：totalTimeoutMs=0、Infinity、未知参数unknownOption、maxTotalRecords=0全部接受并返回13个集合。日志`.cache/review/root-readonly-export-budget-gap.log`，fixture `.cache/review/root-readonly-export-KVqtN7`。日志JSON把Infinity编码成null，实际输入为Infinity，不能把它写成null复现。

完成标准：只读公共入口严格拒绝非法/未知预算，读取时即执行共享记录/字节/总deadline检查，超预算或失败不返回快照、回滚并关闭只读连接，源db及存在WAL不变。同步SQLite边界如实说明，不宣称能中断任意原生单次语句。

## 文件范围与要求

作为107正式迁移包的书面补充，待106整包接受后与107同一DeepSeek实施，当前未派发。允许修改src/server/store/sqlite.js仅exportSqliteSnapshotReadOnly函数及必要现有内部helper调用，tests/store-snapshot/sqlite.test.js或独立只读导出测试；冻结其他Store/crypto/服务/CLI/harness/runner/package/lock。

- 复用readOptions/EXPORT_OPTION_KEYS、normalizeBudgets、createSnapshotDeadline、createExportCounter，或等价明确严格接口。非法数值null/0/非整数/Infinity/超硬上限、未知参数在打开源前拒绝；不要新增env绕过或测试后门。
- 将counter.add和deadline.assertAlive传入现有readAllCollections流式hook，在每条记录读入时计数；全部集合共享预算，不能读完再检测。事务前、schema核验、提交前都检查同一总deadline；失败finally关闭，不启动源迁移。
- 保持原13个集合完整、历史超过100条仍全部导出，不改密文或token摘要。只读一致事务内核验schema；限制锁等待与总预算，错误要准确区分失败与超时。
- 实际只读fixture验证非法参数/版本、记录和字节超限、多个集合共享上限、真实时间预算、成功完整内容、成功失败源db/WAL hash未变。使用必要真实负向，避免镜像实现的测试或不稳定墙钟紧阈值；超时不能直接放宽预算。
- 107迁移入口将剩余总预算传给只读导出；后续PG导入共用总期限，不将各步骤默认预算叠加当作全程预算。

## 状态

书面排队，107派发时一并读取。G1仍未阶段通过；不影响已冻结106生产源码或正在root完整回归前的123/125测试。

130复核后允许本helper独立准备，与129无共享文件；107正式工具仍待106最终完整验收。按130协调全量测试前冻结源码，原126全部完成标准不变。
