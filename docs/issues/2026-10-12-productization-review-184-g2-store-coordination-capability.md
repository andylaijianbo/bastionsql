# Review184：授权正式PG Store协调池能力与追加迁移

## 实际缺口与决策

182实施者完成只读调查，尚未改源/运行测试，无活session。root确认createPostgresStore只公开安全describe/poolStats，不公开连接配置；已有双服务/启动及迁移fixture通过明确host配置注入PG Store，没有DATAAPI_STORE_PG_URL。正式PG不能因注入方式退成单实例限流。

| 选项 | 优点 | 代价 |
|---|---|---|
| A：Store内部创建独立协调池（采用） | 同一正式PG规则适用于配置创建和注入Store；复用实际已解析连接/TLS，不需改fixture注入URL | 为PG Store追加一个受信任的内部能力，须明确池归属和预算 |
| B：修改fixture及调用方另注入URL/池 | 保持Store文件不变 | 需要修改多处已接受fixture，每个调用方重复连接配置；容易误把注入PG当本地 |

采用A，属于用户已授权路线图内的内部实现选择，不需要用户再次决策。

## 当前最小扩展范围

1. 解冻src/server/store/postgres.js，仅追加内部createCoordinationPool（或等价窄能力）：用现有最终解析连接设置创建独立pg.Pool，严格正整数/上限校验并仅允许协调预算覆盖项；继承实际host/URL/CA/hostname/clientcert/timeout策略，不重读DATAAPI_TEST_*，不能从测试环境找连接。禁止新URL/host/密码任意覆盖、不能公开原Store池或加入HTTP可序列化连接诊断。只服务可信server集成，settings/log/error只给安全统计，原Store/secret/transaction/13集合语义不修改。
2. 新池明确由server拥有并关闭，Store注入仍不关闭原Store；Store进入closing/closed后不得再创建新池。创建/初始化中途失败也登记归属，关闭用现有真实end/期限语义，未知结束不得假成功。不要为了新池暴露原URL或原池、复用原Store池打破独立预算。
3. root读取cluster/migrations.js确认它使用同一Store migration runner/版本表，生产设计本来就是统一registry；不能把隔离helper直接在已有Store schema重放版本1/2。授权解冻src/server/store/migrations/index.js，保留0001_initial与runner完全不变，仅追加连续cluster迁移版本及必要新增健康状态迁移（在182允许cluster范围）。复用createClusterMigrations，registry/code version实际随追加更新，listen前Store.ready/版本验证完成，不在请求中DDL。更新ADR0027说明统一版本与协调池能力。
4. 严格保留已有版本1描述符checksum/name/SQL与未来版本拒绝；真实旧版1升级、新版并发启动一人迁移、失败DDL/version撤回需要有实际测试。生产必须不修改旧版本描述符来增加健康表；追加新版本。
5. 允许受影响的已有PG迁移/就绪/启动测试仅在准确体现追加版本所必需处更新：已应用版本数组应真实等于全部registry版本而不是只期望最后一个；未来版本用CODE_SCHEMA_VERSION之后的版本，原自定义1→2迁移/失败用例保留原含义。新增工厂同TLS/连接及独立预算/归属关闭/关闭后拒绝测试。不能去掉未来/rollback/并发断言或放宽预算。

## 冻结与继续执行

其它Store实现/crypto/identity/publication/MySQL、0001_initial、migration runner、G1 fixture/private/main迁移工具及公共harness/runner/package/locks/CI保持冻结；若真实新版本使某个冻结测试前提必须更新，明确报告实际最小位置，由root新MD授权。不自行改全部测试或整体迁移实现。

现授权原单一DeepSeek182继续182/184完整实现，保持同一模型与上下文，无新子代理。182全部业务/认证失败共享限流、保留/真实健康任务、状态/配置/关闭/真实双HTTP要求不变；health写入的版本/指纹保护需实际并发保证，不能只无保护地读后写。auditor当前G3尚未正式接入，当前只实际已有platform-admin权限，预留G3能力不得虚构角色。

受影响定向真实包与新日志固定后交root，真实失败/资源状态如实报告；不自行反复完整unit/defaultPG/UI。03实测负载报告仍必需。G1既有接受保留，新G2修改需再次证明原G1行为不倒退；G2–G6未完成，企业/业务/实际部署决策最后。

## 当前工厂关闭初稿的具体核对

root读取endCoordinationPool：endPromise拒绝分支仍record.ended=true并从coordinationPools删除。拒绝不是实际结束的证据，这会让stats显示没有自己的未确认池，和184“未知结束不假成功”的要求冲突。失败应保留归属/未确认状态及错误；仅真正结束确认后移除。pending的实际end仍只能观察同一promise，不能重复触发native end。关闭期限观察也应有引用的计时器，不能在没有其它handle时让等待悄悄自然退出而未报告失败。请在最终工厂验证里覆盖真实checkout/pending/释放后完成，以及受控end失败保持未确认，避免用计数归零作结束证明。
