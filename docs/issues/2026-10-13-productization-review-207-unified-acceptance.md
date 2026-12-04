# Review207：完整交付后的统一评审与独立验收

状态：本轮统一评审完成，19项问题整批交 DeepSeek 修订，尚未最终验收。实施者完整交付并停止后，主代理集中核查原要求、实际源码与独立运行证据。此文档保存本轮全部意见，不以局部通过替代 G0–G6 完成。

## 完成标准与证据范围

- 对照原产品化路线图、前三份 Gemini 审查、review03/05/06/07/08，以及31/67/128/165等补充要求，逐条检查实际运行入口、权限与数据边界、迁移和失败路径。
- 全部可实现要求有对应当前源码和覆盖该要求的实际证据；企业目录/网络/真实凭据、真实收件人、业务容量/合规/试点及确实不可用的环境单独记录，不替代通用实现。
- 复核原 G0/G1 已验收能力是否受当前改动影响；正式 PG、自有真实 MySQL、协议客户端、浏览器、部署/恢复、密钥与审计、供应链及性能证据按实际覆盖判断。
- 完整意见收齐后仅通过这一份 MD 交 DeepSeek 整批修订、自测，再独立验收。主代理不修改产品实现来掩盖问题。

## 当前独立验证记录

- 稳定源码快照：`.cache/review/root-207-unified-before.json`，310个源码/测试/脚本/部署与主配置文件；开始于实施者完整交付并停止之后。最终需比对后快照，补充工具与策略文件范围。
- `npm run test:unit`：817/817，0 fail/cancel/skip/todo，自然 exit0，39343.5006ms；日志 `.cache/review/root-207-unit.log`。
- `node scripts/run-pg-tests.js --embedded`：383/383，0 fail/cancel/skip/todo，276809.7609ms，自然exit0；自有PG停止并清理，日志 `.cache/review/root-207-pg.log`。
- `npx --no-install playwright test`：27 passed，34.0s，exit0；日志 `.cache/review/root-207-playwright.log`。
- `node scripts/run-mysql-tests.js --embedded`：31项中30通过、1 Windows真实POSIX SIGTERM用例skip、0 fail，148121.4611ms，exit0；自有MySQL graceful停止、目录清理。此skip不计通过，真实SQL11项通过，TLS另行实际执行见下一条；日志`.cache/review/root-207-mysql.log`。
- 单元全通过只证明已有测试通过，不证明下述运行入口缺口已满足。
- 自有隔离真实MySQL TLS：6/6，0 fail/skip，883.83ms，exit0；日志`.cache/review/root-207-mysql-tls.log`。自身mysqld PID19368已确认退出，证据目录`.cache/review/root-207-tls-KuxkBA`保留。
- 当前源码真实双实例负载：normal c4测量462请求全2xx，p50/p95=25/38ms；normal c16测量573请求全2xx，p50/p95=136/228ms；throttled c8整轮成功60恰等配额、测量45成功/277限流/0意外，成功p50/p95=86/282ms。三份原始JSON在`.cache/review/root-207-{normal-c4,normal-c16,throttled-c8}.json`，各轮自然exit0且自有PG关闭；只为本机证据，不构成企业SLO。
- 当前三轮及历史四份原始性能JSON复算summary/checks逐字段一致；日志`.cache/review/root-207-perf-recompute-all.log`，当前c16另行逐字段复算。池观测与所有样本保留。
- 全工具供应链：`node scripts/supply-chain/run.js --audit-registry https://registry.npmjs.org/`自然exit0；主包37、MCP工具95、OpenAPI工具9组件锁一致，官方audit均clean0，锁未改变；报告`.cache/supply-chain/2026-10-13T10-58-43-015Z-e03cf1/report.md`。
- 现有deploy-drill exit0、2606ms，日志`.cache/review/root-207-deploy-drill.log`。只证明现有启动/管理账号/备份/同版本重启/恢复，不证明完整升级发布调用门槛（R207-10）。
- G0生产test依赖检查：`rg -n 'tests/|DATAAPI_TEST_' src`无匹配（rg exit1为正常无匹配）。
- 前后源码310文件hash一致：`.cache/review/root-207-unified-before.json` / `root-207-unified-after.json`。验证期间未改产品源码/测试/脚本/配置，独立诊断仅写`.cache/review`；全部测试会话自然结束。

## 本轮集中修订清单

### R207-01：身份同步调用不存在的提供方方法

原要求：review05 §3、路线图3.1/Phase3，定时同步需要重新计算角色/团队和停用账号；未知状态须有有限验证窗口。

当前源码 `src/server/auth/runtime.js` 的 `syncIdentities` 仅在提供方有 `syncAccounts` 方法时处理，否则直接continue。仓库 LDAP/飞书/企业微信提供方实际提供 `fetchGroups/isActive/refreshIdentity`，没有 `syncAccounts`；因此正式配置提供方的同步任务可以返回成功但没有检查任何现有外部账号。账号也没有持久保存可供提供方刷新使用的完整外部关联；角色相同但团队变化不会更新，未知提供方状态没有验证窗口。不得把定时任务接入和模块单测当作离职/降权生效的证据。

需要：接入实际提供方契约与持久外部关联，有限过期拒绝、角色和团队重算、停用吊销、跨实例生效、失败如实返回；覆盖真实运行入口和事务失败回滚。`safeAudit` 当前吞掉 JIT/角色/停用审计失败，应与对应变更原子化，避免权限变更成功却无记录。

### R207-02：人员仍可无限期使用静态 token

原要求：review05 §1/§2、路线图3.1，人员与服务账号显式区分，静态dpat限服务账号；历史人员token仅有限迁移窗口，日期/来源边界必须强制。

当前 `src/server/identity/index.js` 创建账号没有服务账号kind约束，`issueAuthorToken` 对任意active账号签发；日期直接接受调用值，`authenticateAuthor` 对非法日期的NaN比较不会拒绝，没有强制有限迁移期限或来源限制。工作台保留token表单不等于已实现有限迁移路径。

需要：完整账号类型/服务token合同、有限且可关闭的历史迁移、严格未来期限和IP规则、实际认证与签发路径测试，保留有效bootstrap/应急恢复入口。

### R207-03：正式激活计入历史审批，未复核当前审批人

原要求：review06 §2，审批人当前角色/团队/停用必须重查；策略变化应使旧候选/审批失效。

当前 publication.activate 只按已存的 `satisfiedRules`/reviewer去重计数，不读取当前账号的状态、角色或团队；`governance/approval.js` 虽有当前目录验证器，但正式入口没有使用。审批与激活还接受缺policyHash记录；要求集来自提案时 `candidate.risk.requiredApprovals`，需要验证提案后换策略再新批旧候选能否绕过新增规则。

需要：正式approve/activate统一当前策略与当前审批人验证，缺绑定信息明确迁移/拒绝，保留不同人员人数和自审拒绝；用正式HTTP+真实Store验证停用、降权、换团队、策略更新及缺hash。

### R207-04：跨环境回滚与当前策略检查不完整

原要求：review06 §1/§2，环境不可互借；回滚按当前安全/审批政策强制。

当前 publication.rollback 选择调用方传入environment但没有要求目标release.environment与之相等，可把dev版本写进prod指针；风险评估只调用内建 `evaluateRisk`，没有当前版本化policy。需独立复现并覆盖三种Store、实际HTTP、回滚后调用与历史不变。

### R207-05：正式审计保留清理没有签名边界

原要求：review07 §2，受控清理保存签名checkpoint/范围并保持后续可验，旧记录迁移起点如实记录。

SQLite/PG `auditEvents.purgeOlderThan` 直接按时间删除，未保存或使用链边界；链verify默认从sequence1/genesis开始，因此合法清理后会报hole，全部清空后新链还可能重用sequence。独立链模块提供checkpoint不等于正式保留任务已接入。需要正式保留任务/CLI验证、跨实例append、失败原子回滚、旧未链记录边界与无外部checkpoint能力说明。

### R207-06：通知地址边界与成功判断不足，原邮件/未使用提醒待核查

原要求：review06 §3，目的地白名单、秘密引用/脱敏、超时、幂等/重试/死信；飞书/企业微信/邮件和长期未使用提醒通用能力可实现，实际收件人留最后。

当前 `createWebhookChannel` 在allowedHosts为空时放行任意HTTPS目标，默认fetch会跟随重定向，URL初始白名单不能证明最终目的地被限制；没有拒绝URLuserinfo。机器人只看HTTP2xx即判投递成功，未检查平台业务错误响应。源码显式拒绝email且无长期未使用提醒生产器；这些不是企业收件人决策。继续核查相关配置、凭据展示和DNS边界后统一给出完整要求。

### R207-07：现代 MCP 未按目标协议实现，真实客户端覆盖不足

原要求：review08/31/67，2026-07-28每请求metadata/headers与订阅，两个官方语言客户端真实list/call/error/通知/取消/关闭；旧会话分支明确版本。

独立HTTP诊断 `.cache/review/root-207-http-diagnostics.log` 确认：现代缺meta和header/body方法不一致仍HTTP200；不可信Origin仍200；subscriptions/listen返回200+method-not-found；2025-11-25初始化宣称listChanged但未建立会话。这不是完整协议实现。`SESSION_BASED_VERSIONS`遗漏2025-11-25；当前GET stream没有在已建立流期间重取凭据和关闭吊销流，session只记consumer而非实际credential身份；需进一步覆盖同consumer不同凭据及过期状态。

SDK测试只有1.32.1官方JS initialize/list/call，未验证通知/错误/关闭资源；Python是手写标准库客户端，不是review67要求的官方Python SDK现代路径。不可把支持版本常量和3/3简单互通当全部协议门槛。

当前官方依据：[2026-07-28传输](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)、[2025-11-25传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)，主代理本轮重新读取。前者要求POST metadata一致校验、独立订阅流及断开取消，旧会话需按后者保持实际可验证能力。修订需同时补跨实例通知、Origin、资源有界与反向代理禁缓冲，不能降级目标。

### R207-08：OpenAPI仍未接入实际服务，旧catalog过滤不完整

原要求：review08 §3、路线图Phase6，consumer认证、可信environment、实际binding/field交集、真实文档校验与可运行示例。

`src/server/catalog/index.js`明确仍是未HTTP接入foundation；server/index/http未装配该生成器，只提供旧`/svc/_catalog` JSON数组。旧catalog仅过滤revokedAt，不检查binding期限/状态，直接暴露allowedFields，未与release Allowed字段取交集。已有模块validator通过不能证明消费端能取到真实OpenAPI。需正式HTTP端点+真实验证器+独立消费者/环境/过期权限/Denied过滤+示例实际执行，并补清单状态。

### R207-09：工作台仍缺环境与审批政策真实状态

原要求：review06/08，环境选择、审批人数/状态、服务强制政策只读、实际变更对比与调用分析，登录切换清空旧状态。

app.js未见environment选择/编辑传递，审批策略界面仍标“参考·本版本未执行”；评审摘要按risk High二分推断“按默认策略无需审批”，没有呈现当前文件策略的角色/人数/hash。现有Playwright27并不覆盖环境切换和多人政策完整路径。需要按实际服务状态呈现、可操作环境选择与真实角色路径；补401/403/5xx traceId及退出/换环境清理，不能只断言影响分析面板标题存在。

### R207-10：SQLite运行版本与完整部署演练要求未满足

原要求：review165与review07 §4，检查实际native SQLite修复版本/写入checkpoint模型；干净环境实际bootstrap、发布/调用、升级旧schema、恢复后重新调用。

本轮实际Node v22.22.1、SQLite3.51.2。供应链仅补版本数字，部署手册仍称>=3.51.2可支持，未落实165要求的官方修复信息/最低已修复runtime与项目内验证。CLI/server可同时打开同一文件并写，不能用“每进程单连接”证明无跨进程writer/checkpoint。官方[WAL说明](https://www.sqlite.org/wal.html)本轮已重新读取；没有观察到损坏，不据此虚构事故。需可行项目内安全runtime与支持边界，不能安装/替换全局Node或删SQLite试点需求。

deploy-drill仅bootstrap后GET管理账号，再用同版本重启称upgrade，没有发布/调用、真实旧schema升级、应用回滚兼容限制与恢复后消费调用，无法覆盖原完整演练。容器引擎缺失是环境限制，可执行脚本范围仍必须补齐。Compose/CI秘密占位及bootstrap/只读rootFS/临时目录/PG路径也需按实际命令校对。

### R207-11：身份和会话配置没有严格校验

config将identity/session原样透传；runtime读取已知字段但没有顶层严格schema校验。独立诊断确认未知identity/session配置键均被接受。配置自称由runtime严格校验不成立。需unknown/type/range/duplicate provider/id/secret互斥、默认与禁用语义、无效配置启动失败；会话密钥当前硬读DATAAPI_SECRET_KEY，需核对secrets.secretKeyEnv自定义名称的一致性。

### R207-12：审批策略ADR校验与环境ADR缺失

review06要求仓库策略变更有有效ADR引用并测试检测；当前policy顶层仅version/rules，无ADR引用/仓库校验入口，CI也没有相应检查；ADR0030环境模型未写。需实现变更检查与完整决策文档，统一0033/0034实际编号和路线图/源码注释/手册对应，不重复占号或虚称已有。

### R207-13：错误响应与请求日志不是同一traceId

review07/08要求错误、日志和响应关联同一traceId。handler为请求生成requestTraceId，sendError对非Kernel异常另生成8位traceId，Kernel异常toJSON也未绑定当前请求。需独立正式HTTP失败诊断并修正关联，不输出敏感自由文本。

### R207-14：密钥轮换的并发比较不是原子比较更新

review07 §3要求竞争更新不能覆盖新connection PATCH。`operations/key-rotation.js`在list中比较ciphertextFingerprint后再单独调用datasources.update，两者之间没有同一事务/行锁/条件UPDATE；读取旧connection、检查fingerprint之后发生新PATCH时，轮换仍可把旧connection写回。现有CLI演练覆盖重启和损坏行，没有覆盖这一竞争窗口。需要Store级条件重加密或在同一锁事务中重新读取/比较/写入；三后端、两服务实例/旧新key共同运行、中断后恢复与残留检查、审计同事务均按原要求验证。

### R207-15：SQLite新增结构仍未增加版本化迁移

review06 §1、G1迁移门槛要求新结构有有序版本/失败回滚/高于代码拒绝启动。当前SQLite CURRENT_SCHEMA_VERSION仍1，新增sessions/outbox/audit/environment结构靠create及多段ALTER+catch忽略错误；旧代码和新代码看到同样user_version1，不能识别不兼容升级，错误ALTER仍可被掩盖。需要保留原v1 migration历史，追加明确版本化步骤和旧数据prod迁移、审计起点；新版失败全部回滚、旧代码拒绝更高版本、snapshot迁移/备份恢复合同同步，实际旧库和三Store环境契约验证。

R207-04补充：datasources.update允许改变environment，而execution未查实际数据源environment；提案时检查不足以阻止发布后变更数据源所属环境。getActive也未核对指针目标release的environment。需调用/激活/回滚/更新全路径共同约束，不能仅凭候选测试宣称环境隔离完成。

### R207-16：正式企业登录绕过一次性state流程，失败限流只覆盖/manage

review05要求OAuth state绑定原浏览器/CLI且一次性、code重复拒绝、共享认证失败限流。`POST /auth/login/:providerId` 调用 `auth.loginCode`，直接 provider.authenticate({code,state,clientBinding})，没有 `oauthFlow.consume`；只有GET callback才消费服务端state。与正确callback并存的POST路径仍可绕过服务端state验证，不能靠平台code一次性消费代替防登录CSRF。

HTTP中的authFailureLimiter.check只出现在/manage认证失败路径，LDAP密码/授权码换取在更早/auth路径直接调用provider，没有同样共享失败门槛和安全审计。需要所有正式登录入口统一state/code/企业范围/失败限流与脱敏；正式提供方HTTP回放验证，不只测独立flow模块。

### R207-17：CLI设备确认没有工作台入口，cookie认证写操作缺同一保护

`dataapi login`提示“Open the Studio workbench and approve code”，但app.js没有userCode/device确认页面或调用。当前测试通过author token程序化批准，不能证明人员能从工作台实际确认CLI登录。需要真实浏览器已登录账号确认、清楚展示确认对象、拒绝错误/过期/已消费码，并将此主要路径纳入Playwright。

`POST /auth/device/approve`和`POST /auth/logout`位于/manage CSRF验证之前，接受cookie身份但没有相同Origin/CSRF检查；Bearer服务账号还可桥接成人员会话确认设备码。需统一cookie写操作保护和人员/服务账号边界，不能只给/manage写入加CSRF。

### R207-18：关键新增能力缺少真实Store与正式服务的验收覆盖

环境隔离测试仅内存+模拟数据源，未验证PG/SQLite正式迁移后跨环境并发发布/回滚/调用；审计链新增测试没有正式双实例并发append、合法retention后的验证；MySQL真实11项仅直接adapter测试，没有正式registry/HTTP消费/方言分析路径。原要求不是仅独立模块单测通过。修订需补对应正式入口真实三Store/数据库验证，纳入强制测试选择与CI；容器化OpenLDAP必须准备真实bind CI能力，不能把手写LDAP协议fixture当已有OpenLDAP CI（本机无容器如实未执行即可）。同步任务要用实际提供方契约，通过两实例真实账号验证，不能再以不存在syncAccounts的模拟collaborator凑通过。

补统一authorize(action,resource)授权表与当前角色/团队/零角色边界要求；API管理员范围如确为全局须有明确ADR与契约，不能让界面文案自行扩大。保留原G0全部权限、SQL、脱敏、上限和取消断言。

### R207-19：审计验证/导出会把有限前缀当完整结果，坏checkpoint不拒绝

`GET /manage/audit/verify|export|checkpoint`只读取limit条，没有探测下一条/总head/分页完成标记。超过默认20000或调用方limit时，后续被篡改记录没有检查，却返回valid/verified=true或签发前缀checkpoint；CLI默认limit1000更加明显。提供外部checkpoint签名错误时checkpoint.valid=false，但顶层valid仍可true，CLI按顶层valid报告成功；当前仅比较headSequence，不验证可信checkpoint和实际链同位置的hash一致。

需要有界分页/稳定snapshot或明确incomplete失败，验证涵盖完整实际链与签名checkpoint边界；坏checkpoint、超预算、截断、旧记录未链前缀均如实拒绝/标明未验证，不能报告全链通过。补超过页大小、坏签名、合法增长、尾删、retention后边界测试及CLI真实退出码。

## 本轮核查结束与修订范围

本次续行：MySQL会话43705、PG会话52370和浏览器会话27053均已自然exit0；无上述测试待续句柄。

MySQL/TLS、当前源码真实性能及原始JSON复算、全工具供应链、原安全要求、密钥轮换竞争和审计/身份/协议正式边界与源码一致性已核查。本轮19项意见合并为唯一修订批次，不分项派发；原G0–G6全部范围继续，发现其它原要求尚未满足由实施者自行完成并如实补清单。

## 独立复现记录

`.cache/review/root-207-diagnostics.js` 仅操作自身创建的内存Store和模拟通知响应，没有外部网络/发送、产品源码修改或持久企业数据；自然exit0，原始输出 `.cache/review/root-207-diagnostics.log`。exit0代表诊断执行完成，并不代表被诊断功能正确。

- R207-02：为普通developer账号签发 `expiresAt=invalid-date`，返回issued=true，随后authenticateAuthor仍返回有效账号。
- R207-03：正式publication.approve后把当前reviewer停用并清空角色，publication.activate仍成功releaseNo1。
- R207-03：策略A提案后换成R2 requiredCount2的策略B，同一旧候选在B下仅一人审批后仍成功激活；当前政策要求2人被绕过。
- R207-04：先发布dev release1，再指定environment=prod回滚到release1，回滚成功，指针同时dev1/prod1，getActive(prod)实际返回environment=dev。
- R207-06：企业微信机器人HTTP200但body errcode40014，通知channel.send仍返回ok=true。
- R207-05：`.cache/review/root-207-audit-trace-diagnostics.log`，自身SQLite内存库清理1条过期记录，清理前valid=true，合法清理后valid=false/reason=hole。
- R207-13：同一日志的正式HTTP500，响应header和日志为root-diagnostic-fixed-trace，错误body却另为fcf59e13，sameTrace=false；自有服务正常关闭。
- R207-14：`.cache/review/root-207-rotation-diagnostic.log`，自身SQLite真实Store和registry完成新PATCH后再继续轮换，database从concurrent-new被覆盖回old；rotated成功、failed空，preservedConcurrentWrite=false。自身证据目录`.cache/review/root-207-rotation-lWFpLo`保留，无外部DB访问。
- R207-19：`.cache/review/root-207-audit-trace-diagnostics2.log`，checkpoint签名改为全零后HTTP200，checkpoint.valid=false但顶层valid=true。

G0原安全回归、G1迁移/三Store/备份恢复、G2取消/负载原始数字、身份会话与提供方真实契约、全部环境与并发、策略ADR检查、通知渠道、审计/轮换、部署及SQLite165、MCP最新协议与两个真实客户端通知/吊销、OpenAPI真实校验/示例、所有角色与环境工作台。此列表不是缩小范围，仍以全部原要求为准。

## 原阶段统一判定与整批验收要求

| 阶段 | 实际覆盖与必须修订范围 |
| --- | --- |
| G0 | 原前三份审查回归通过，但新增身份审计/静态token/认证入口违反原安全边界；R01/02/16/17，保留全部原权限/SQL/上限/脱敏/启动断言 |
| G1 | 正式PG/迁移/Store/导入导出/备份工具回归通过；新增SQLite版本未推进，R15，三Store新结构/旧库升级/失败回滚/高版本拒绝/恢复完整数据 |
| G2 | 真实共享限流/任务/取消/健康与本机负载已执行；同步/通知/链写入保持原事务fence/预算/失败状态，R01/05/06/07/18/19；128/168/191等原门槛不变 |
| G3 | 提供方/session/CLI基础存在；同步/有限旧token/OAuth state/失败限流/人员浏览器设备确认不完整，R01/02/11/16/17/18 |
| G4 | 部分环境/政策/影响/期限/MySQL adapter有效；回滚环境/当前审批人和策略/通知安全与邮件和未使用/UI/ADR/正式真实门槛不完整，R03/04/06/09/12/15/18 |
| G5 | 指标/日志/供应链/链/轮换基础有测试；合法链清理/完整可信验证/并发轮换/trace/完整升级恢复/安全runtime不成立，R05/10/13/14/15/19；可选trace adapter接口/全配置参考/离线步骤按原要求自校验 |
| G6 | 旧SDK基础list/call和部分SSE通过；现代协议/官方Python/完整通知取消/正式OpenAPI/环境政策工作台不完整，R07/08/09/17/18；31/67全部目标保持 |

本轮结论：不能验收全部可实现范围。19项是单一修订批次，实施者按依赖连续实现、自测；不要求每项修复后主代理评审，不将代码问题冒充用户决策。全部原要求逐项自校验，清单不能以“已有模块/历史完成/测试数量”代替当前正式入口证据。

完整修订交付包含：每项R207对应改动和真实失败前后证据；全部原阶段要求映射（源码/实际入口/命令/结果/日志hash/资源归属）；完整单元/PG/真实MySQL及TLS/两官方客户端/OpenAPI/主要角色与环境UI/部署升级恢复/轮换竞争/审计保留验收；源码变化后受影响性能与供应链更新。企业及环境真实限制单列最后。不得弱化断言、删必测、延长预算凑过、把skip当通过或虚构CI/企业验收。

缺容器引擎可如实保留Docker/OpenLDAP实际CI未执行；可执行配置/脚本和协议准备必须完成。真实目录/应用凭据、真实通知发送/收件人、容量/合规/试点、生产部署与渗透才是外部事项。常规选型自行决定，不提前询问，不真实外发。

唯一DeepSeek V4.1 Flash完成全部修订、修复自测和文档后统一FINAL；主代理期间不提前审查、不重复自测，完整交付后再独立验收。不提交/push/正式部署/全局安装，不操作未知资源或绕过拒绝清理。
