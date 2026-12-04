# Review137：同阶段派发107正式迁移与恢复

## 依赖与完成标准

root现有完整默认PG206/206自然181.359秒已通过（136），106服务/CLI/Store接口固定，126只读准备也已接受（133）。135只新增无共享文件的首admin/最后admin竞争验收，未改这些生产接口；因此107可以在同一G1内实施，不再人为等待独立测试完成。阶段G1仍须135和107全部root验收，不能提前进入G2正式集成。

完成标准原107七条及134原生阻塞外层预算全部保留，既有126函数固定复用；恢复必须是正式完整Store与真实服务调用，不拿15项简化表演练替代。

## 所有权与交付

单独DeepSeek V4.1 Flash实施107/134，先读取review09、107、126、133、134、137及现有helper/Store快照接口。仅新增scripts/store-tools、tests/store-tools、tests/integration/pg-store-transfer.test.js，中文操作说明、ADR0026迁移/恢复部分及证据。所有生产服务/config/CLI/Store/crypto/其他模块、135测试、公共harness/备份helper/runner/package/lock/CI冻结；具体公共helper缺口先报告root写MD再扩。

工具缓存已有兼容16.11，不重新下载或安装系统服务，不改PATH。非Windows实际本地工具发现按107跨平台要求实现并明确本机验证边界。新的独立入口不与106 CLI竞争写同文件，也不改135的fixture。

目标连接/密钥只引用严格合法env名称，禁止回显非法值、连接URL、raw credentials或快照数据。SQLite完整只读导出使用固定worker入口有界隔离，数据传输与文件独占/权限有上限；唯一操作deadline与必要自己的close收尾期限明确，超期后不再开始PG导入。

定向store-tools负向和完整真实transfer各一次后冻结交root；新增真实测试自动加入默认PG，最终统一验收时明确包括135与transfer。所有本次资源证明归属后清理，别人的目录/进程/数据库不动。失败历史用独立日志保留，不能覆盖。

## 状态

已书面交独立DeepSeek实施；当前与135最多两位实施者。106/09与G1最终整体验收仍待后续证据，不把“接口稳定可继续实施”写成整个阶段已完成。
