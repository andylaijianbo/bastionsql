# Review191：G2 真实性能基线执行规格

日期：2026-10-13。对应03第四节、182完整G2门槛。190由主代理接受后才开始实施；本文件不是G2完成声明。

执行者：新单一 DeepSeek V4.1 Flash。复审者：主代理。不得与190并发修改。

## 完成标准

可复跑Node负载脚本对真实PostgreSQL Store、真实PostgreSQL业务数据源和至少两个正式HTTP实例发起有界并发请求。报告保留原始延迟样本和连接采样，p50/p95能复算；准确区分2xx、预期429、非预期错误；非预期错误、无成功样本、初始化或关闭失败均非零退出。两实例确实都有请求和成功结果。只测试自己建立的隔离schema/本机服务，不调用用户现有服务器，不声明企业容量。

## 修改范围

scripts/perf/cluster-load.js 及窄的辅助脚本、对应tests/perf（CLI参数/统计/失败真实行为的必要覆盖）、docs/perf/2026-10-13-local-baseline.md与原始JSON、docs/issues/2026-10-13-review-191-cluster-load-evidence.md。

若现有datasource缺少安全统计，授权 src/server/datasource/index.js 新增只读poolStats：只返回数据源id及max/total/idle/waiting和关闭/未确认数量，不包含URL、主机、用户名、凭据、SQL；不改变查询路径或生命周期。不改包/lockfile/公共harness/runner/Store/身份/发布业务。

## 脚本要求

- 配置并发、时长、实例数、场景和输出路径，正整数/上限和未知参数严格拒绝。默认小负载；--help不启动资源；支持--embedded使用现有 scripts/lib/postgres-harness，或明确测试PG环境；无配置失败，绝不回退mock或读取正式连接。实例>=2的正式基线。
- isolated random schema、测试数据、消费者/凭据/发布数据全归属本次；参考正式pg-g2-serving测试设置，保留正常权限约束，只建立自己的测试发布。不改用户业务配置。连接凭据只留内存不写报告/日志。
- warmup与测量分开；有界worker保持指定并发，各请求有期限，停止发起后有界drain。记录每样本实例、相对时间、延迟、status、稳定错误类别；解析HTTP正文并核对数据，不把错误正文200算成功。不保存token和SQL/个人数据。
- 至少 normal（额度足够）和 throttled（额度可预测且确实429）两场景。normal有非预期429视作配置/运行失败；throttled要有真实成功和429，Retry-After合法，不把429算意外故障。
- 相同binding跨实例共享，实际数据库额度和响应数量能核对；不靠本地请求配额冒充分布式。若窗口跨界准确记录，不编造严格总额度。
- 每个实例定期读取真实Store、协调池和业务池统计，包含最大/实际总数/等待数和采样时间；若业务池延迟创建，0必须真实解释。不能根据配置假造连接数。另统计自己的PG连接，禁止扫出其他连接细节。
- 原始JSON包含OS/CPU型号与逻辑CPU数/物理内存、Node/PG实际版本、配置/源码hash、时间、样本数、并发、时长、warmup、每实例分布、成功/429/意外错误占比与p50/p95定义。成功延迟和429延迟分开，空样本null不得0。
- 使用同一原始样本计算报告，脚本支持安全复算或导出。禁止只测协调器、mockSQL或浏览器渲染后称HTTP真实基线。
- finally只关闭自己创建HTTP/Store/业务池/管理连接/schema/embeddedPG；任何未确认关闭都失败。Ctrl+C有界收尾。外部测试PG只删除自己确切schema，不删除其DB/目录，不杀未知进程。原始输出完成标记必须等真实收尾成功才写。

## 实际运行要求

Doer至少运行：normal双实例并发4持续3秒、normal双实例并发16持续5秒、throttled双实例并发8持续3秒（可调整必要合理的warmup，全部写明）。不设企业QPS或延迟门槛。本机资源不足报告实际原因，不延长预算掩盖意外失败。原始JSON给可复算引用，文档记录命令/日期/版本/样本/分位/错误率/各池观测/退出和归属收尾。

主代理独立运行脚本和核对样本/哈希，之后G2才做稳定源完整回归与阶段验收。不要自行宣布完整G2或整个Goal完成，不提交/push/部署。

## Root当前环境事实（不是性能通过证据）

2026-10-13T00:40:23.771Z，.cache/review/root-current-runtime-inventory.json：Windows x64 10.0.19045，Intel Core i5-6300HQ（4逻辑CPU），物理内存16570355712 bytes，Node v22.22.1。pg8.23.1/embedded-postgres16.14.0-beta.17/mysql2 3.24.5/ldapts9.0.0/playwright1.61.0均实际可解析入口，包版本从本地package文件读取。package.json被exports限制不能直接require.resolve不等于包不可用；禁止据此缺省mock。真实性能脚本仍须自己的运行日期/实际PGserver版本和负载样本，当前库存不代表基线通过。
