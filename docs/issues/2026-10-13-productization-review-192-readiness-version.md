# Review192：G2 追加迁移后的 readiness 断言

日期：2026-10-13。执行者同单一 DeepSeek V4.1 Flash，190后完成，复审主代理。

## 完成标准

正式默认 registry 当前5，readiness仍实际读取数据库，未来版本拒绝，删除未来记录后回到当前版本。显式自定义迁移的版本测试保留原意。

## 已核实问题与授权

tests/integration/pg-store-readiness.test.js 默认Store在await ready后的两处 readSchemaVersion()==1（第68及82行）与当前 CODE_SCHEMA_VERSION=5不一致。仅此文件授权导入正式 CODE_SCHEMA_VERSION，两处默认版本断言使用此常量。99未来版本和readiness=false断言不变；第二项显式 [MIGRATIONS[0], slow] / codeSchemaVersion:2 /版本2全部不改。不得减少断言/延长时限/skip/修改harness或生产代码。

真实运行该readiness文件，可与190最后的真实PG套件合跑，记录实际结果、哈希、自然退出和自有PG结束到 docs/issues/2026-10-13-review-192-readiness-version-evidence.md。不重复transfer或全unit。所有当前要求均必须保持。
