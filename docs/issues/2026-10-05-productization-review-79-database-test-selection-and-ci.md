# Review 79：新增MySQL后数据库测试选择与CI不能交叉漏跑

root只读核对：scripts/run-pg-tests.js defaultTestPatterns为 `tests/integration/**/*.test.js`，新mysql-datasource-security.test.js必被PG默认命令选中，但PGrunner只提供DATAAPI_TEST_PG_URL。MySQL helper无DATAAPI_TEST_MYSQL_URL明确失败。scripts/run-mysql-tests.js默认只跑tests/mysql-harness，反而漏掉新增MySQL adapter集成。CI当前仅unit与PG两job，无MySQL真实服务job。不能用手选文件绿色代替默认入口准确。

## 新增允许范围与协调

原DeepSeek V4.1 Flash G4在72适配器之后/其统一验收前补此项，允许 scripts/run-pg-tests.js、scripts/run-mysql-tests.js（仅默认选择和必要安全可测试导出）、.github/workflows/ci.yml（新增MySQLjob、保持既有PG/validatorjob）、专用 tests/test-runner-selection/**、issues。既有harness生命周期、启动关闭逻辑不得重写，lib/helpers/migrations/package均不改。G1当前75只占Store，不占这两个runner或CI；root明确划分此范围避免抢文件。

## 必须实现

1. 默认PG套件明确选择PG integration和通用PG harness lifecycle/Store契约，包含新pg-store-snapshot，排除MySQL；不能维护脆弱有限名单造成后续新增pg tests静默漏跑。MySQL默认包含MySQL适配器integration+已有harness，严格依赖真MySQL。可以小范围明确命名目录/前缀分组或集中选择manifest，Nodeglob兼容Linux/Windows；真正不匹配时报非零，不能全跳过成功。显式参数仍按用户指定执行，误选其它库应提示环境缺失而非默默跳过。
2. 新CI真实MySQL8.4服务job，官方image有效标签由实现者核对，健康检查、独立测试用户/随机测试库权限、URL仅测试fixture，strict-env运行新adapter安全suite，不下载WindowsZIP在Ubuntu。已有MySQL harness平台特定行为可独立本地跑；不能把平台不支持强行计为绿。无环境即失败，无mock替代。
3. 默认选择专用测试覆盖新增PG/MySQL文件、默认/显式globs、库之间无交叉、遗漏/空匹配失败、用户args保持、安全导出不触发服务启动。必要提取纯selection helper只允许scripts/lib/test-selection.js新文件，不改生产src。
4. root将在72完成后运行真实MySQL适配器和默认选择检查；PG默认套件完整执行需等75快照稳定，明确记录待验收，不谎称远程CI已运行。本地实际PG/MySQL服务证明和CI配置检查分开。

此修订是现有测试门槛的正确接续，不要求用户决定或开启新数据库部署。
