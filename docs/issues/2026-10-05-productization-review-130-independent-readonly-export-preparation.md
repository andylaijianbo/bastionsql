# Review130：独立准备126，不提前验收或派发107

## 依赖复核与完成标准

106生产接口已冻结且root完整入口启动21项通过，现仅129另一jobs测试并发时序/收尾未接受。126只读SQLite入口及独立测试与129无文件或业务依赖，按用户“能先做的先做好”可独立准备，不必等待107派发。130修订126原排队时点，仅允许126独立准备；107正式迁移/恢复仍等106整体回归后派发。

完成标准及范围全部沿用126，新增结果以专用证据记录，不能把独立helper绿当G1通过。root不写实现代码，独立DeepSeek V4.1 Flash实施。

## 并行规则

本代理仅src/server/store/sqlite.js的只读export函数、tests/store-snapshot独立只读导出测试及证据；严格126边界。不能碰129 jobs、106服务/CLI、其他Store/crypto/sharedhelper/harness/runner/package/lock。

针对性SQLite快照及新只读包各一次后冻结交root。129的完整默认PG等待本包源码冻结，避免并行修改使全量证据失真；root最终按生产改动重跑完整unit及相关SQLite快照，再默认PG。没有新增生产迁移工具，不改G1阶段完成框。

## 状态

已书面允许独立准备，派DeepSeek；正式107/126联动要求后续继续适用。
