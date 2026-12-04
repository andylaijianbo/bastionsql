# Review189：G2 迁移追加后的未知版本拒绝验证

日期：2026-10-13。执行者 DeepSeek V4.1 Flash，复审者主代理。

## 完成标准

G1 的未知未来版本拒绝要求继续有效；真实迁移工具遇到高于当前构建的版本时必须拒绝，目标不得出现半导入。不得降低拒绝条件、移除断言或修改公共工具及 fixture。

## 已核实的问题

当前迁移 registry 为版本 5，但 tests/integration/pg-store-transfer.test.js 第 509 行仍写入固定版本 2 并要求 newer than this build。这个值已不是未来版本。该断言与新 registry 不一致，必须精确修订。

## 授权修改

仅上述 transfer 测试：从正式 registry 导入 CODE_SCHEMA_VERSION，未来版本记录参数使用 CODE_SCHEMA_VERSION + 1，保留全部实际拒绝、目标表集合、资源归属和回滚断言。不要修改其他 transfer fixture/private helpers/脚本/生产源码。写 docs/issues/2026-10-13-review-189-transfer-version-evidence.md，记录实际 diff、哈希、验证结果与退出清理。

先检查现有导入和参数使用，最小修改。执行当前正式 transfer 测试，必须自然退出且自有 PostgreSQL 确认结束。不提交、不 push、不部署，不终止未知进程、不删除历史未知目录。
