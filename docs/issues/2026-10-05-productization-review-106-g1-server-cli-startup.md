# Review 106：G1正式接入第一包——服务启动与CLI

## 状态及完成标准

按review09拆分验收，保持原G1范围。G0的105已由root独立验收（review108，完整默认PG185/185），2026-10-05本包已派发deepseek_g1_startup106（DeepSeek V4.1 Flash）。当前独立PostgreSQL Store已接受；本包完成不代表G1全部完成，SQLite迁移和实际Store备份恢复仍另包。

完成标准：正式默认PostgreSQL且缺连接拒绝；服务构造兼容同步调用，监听前等待ready与真实版本；CLI启动/bootstrap/信号关闭实际使用相同Store；拥有资源失败也回收，注入资源不擅自关闭；现有memory/SQLite用显式选择保持可用。真实PG双服务与CLI验证，并保留旧功能测试。

## root源码事实

2026-10-05：config默认sqlite且仅接受sqlite/memory；createStoreFromConfig只分memory/SQLite；server在NODE_ENV=test且无显式store时隐式memory；listen未await ready。CLI bootstrap强制sqlite，start自建后作为注入store使server不拥有，失败直接process.exit且无信号释放；bootstrap的process.exit早于finally异步close。store index未export createPostgresStore。独立PG模块ready/close/isMigrated真实方法已经存在，不重写它们。

## 文件范围

src/server/config.js、src/server/index.js、src/server/store/index.js（只exports）、src/server/http/index.js（仅readyz/settings相关）、src/cli/dataapi.js、必要CLI参数帮助文件；对应tests/server/tests/cli与新tests/integration/pg-server-startup.test.js；docs/adr/0025、0026、启动说明与本包证据。测试旧fixture可显式设memory/sqlite，不改变权限、断言或隐藏失败。

冻结Postgres Store实现/migrations、auth/session、cluster、identity/publication、datasource、MCP、operations、供应链、PG/MySQL harness/runner、package及locks。跨范围确有失败先报告并由root写新MD，不自行修。

## 实现要求

1. config正式默认postgres，明确urlEnv默认DATAAPI_STORE_PG_URL（仅变量名进入配置/settings）；支持schema/max/connect/query/idleTransaction/close预算，严格类型/范围/未知键。各type不适用键拒绝，SQLite显式path可用，memory显式临时使用。缺少PG URL不能回退、不能依赖NODE_ENV绕过。保持配置解析与资源创建分开：纯解析不要求环境连接，创建阶段必须校验。
2. 通过传入env读取URL和实例secretKey，给PG传实例createSecretBox，而非PG urlEnv触发process.env读取；不改全局env。URL/密码不进入错误、启动日志、settings和readyz。PG自己的严格配置及映射复用，不写第二套Pool。
3. 同步createStudioServer返回对象，listen先await ready且核对isMigrated真实结果；失败不占监听端口，释放自有Store/datasources/timer，不关闭外部注入的资源。初次/周期retention只在ready后执行，不让失败初始化继续调度。启动期间close不得晚到listen；重复关闭安全且失败可重试。不要为本包重构全部服务。
4. readyz await真实isMigrated，不把Promise当true，不泄driver信息；settings准确postgres/type/schemaVersion及单实例状态，不能提前宣称cluster已接入。
5. CLI server start与bootstrap尊重配置、不强制SQLite，--db明确SQLite选择（记兼容规则），--ephemeral显式memory。start的资源所有权明确，初始化/监听失败都await关闭后设置非零退出；SIGINT/SIGTERM有界关闭，不进程提前退出掩盖未完成收尾；bootstrap全部处理完成并await close再结束。成功输出一次性bootstrap token规则保持，错误不泄URL/key/token。首管理员并发唯一性使用既有identity/PG事务，若实际失败请报告root，不修改冻结identity。
6. 新测试真实PG：双服务同schema，A修改账号/发布后B读取并真实调用；正确密钥重启可读；未来版本拒绝监听；初始化失败无自有pool/计时器残留；两个实例不同env密钥不污染；CLI start/bootstrap/restart/信号自然结束。保留注入资源不关闭测试；缺URL/非法预算/隐式fallback负向。测试只创建自己随机schema/账号/业务fixture，不操作真实业务库。
7. 更新中文启动说明和ADR实际接入状态，写完整复跑命令、版本、数量、清理结果。不得先声明Phase1通过。

## 验收顺序

实施者先针对性unit及新真实PG包，各一次，有失败按事实修；root复核源码并独立针对性，再完整unit/默认PG/工作台。不要每个微改都循环跑全套；测试和源码稳定交root后禁止继续修改。本包通过后再派G1迁移/备份包。
## 106配置示例边界补充

root实际读取根目录studio-server.yaml：标题为Production Configuration但仍type: sqlite/path: dataapi.sqlite。本包允许并要求修改该明确现有示例为postgres与DATAAPI_STORE_PG_URL环境引用，其他已生效安全配置保持语义；中文说明另给显式SQLite单机试点示例。该文件是本包配置说明的一部分，不需要额外业务决策。不得写真实URL/密码或秘密。其余冻结范围不变。