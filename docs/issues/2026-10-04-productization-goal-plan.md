# DataAPI Studio 产品化 Goal 执行计划

> 执行方式（2026-10-13更新）：DeepSeek V4.1 Flash 连续完成全部当前可实现部分的实现、自测和文档后，主代理再统一 review 与独立验收。问题汇总成一份 Markdown，交 DeepSeek 整批修订；实现期间不逐项往返。用户最新指示优先于此前过程记录。

**Goal**：按照产品路线图完成全部目前可实现且不依赖用户决策的 G0–G6 工作。DeepSeek V4.1 Flash 完成实现、自测和完整交付后，主代理再统一 review 和独立验收；验收问题汇总成一份修订 Markdown，整批交回处理。企业配置、业务选择与真实部署决策集中留到最后，保留原阶段标准与既有成果。

**日期**：2026-10-04  
**路线图**：[产品化路线图](../superpowers/specs/2026-10-04-productization-roadmap.md)  
**基线**：`741e104`（Gemini 第三轮修复）；工作分支 `codex/productization-goal`。  
**技术约束**：Node.js / CommonJS，现有 HTTP、CLI、工作台继续可用；PostgreSQL 为正式存储，SQLite 保留开发与单机试点。业务消费身份与人员身份分离。

## 1. 完成标准与工作规则
### 2026-10-13 执行已启动（execution201）

用户明确「执行」。新执行方式已登记为active Goal：DeepSeek连续完成全部当前可实现工作后，主代理统一review；中途不审查初稿、不逐项反馈。原task198报告198/199/191自测完成，G3–G6未完成，该报告仅作为自测交接，不等同主代理验收。旧turn已interrupt，现已followup恢复同一DeepSeek完成G2剩余自测及G3–G6完整正式接入、验证、修复和文档，完整交付后再集中验收。详情见 [execution201](2026-10-13-productization-execution-201-remaining-batch.md)。此前已接受成果保留，全部阶段范围和最终待决策事项不变。

### 2026-10-13 用户最新执行规则（review200，优先于以下历史规则）

DeepSeek 完成全部当前可实现工作和自测后统一交付，主代理此后才 review。实现中不审查初稿、不逐项追加修改、不重复运行进行中测试；普通问题由 DeepSeek 自行修复。阶段门槛由 DeepSeek 先自测满足，最终主代理逐阶段复核。一次review的所有问题写成一份MD，整批修订后再交付。198/199、191及G3–G6的原完整范围均保留，之前的“只做当前包、后续禁止”分派限制解除。详情见 [review200](2026-10-13-productization-review-200-batch-delivery-workflow.md)。历史阶段记录保留，但不得用历史往返规则覆盖本条。


### 2026-10-13 当前状态（review189–199；优先于历史记录）

- 199 root另实际健康write400ms：INSERT active/Lock，650ms函数仍pending、确切自有PID active/Lock；测试解除自己的锁后738.3538ms才deadline，旧unhealthy未改变；health833...DBC/shared6FB...84C前后相同，诊断自然exit0、自有资源全结束。是health.record写/错误rollback等待路径，不撤回197 getWithin健康读取通过；199先MD交同一task198一起修共享实际取消/剩余server预算/错误收尾，保持全部fencing和25要求。root无活session，G2未完整验收，191性能及G3–G6仍必需。


- 197接受190/192–196健康读取部分：root独立25/25、26653.7553ms、0fail/cancel/skip、全部src+两测试hash前后相同、自然exit0、自有PG停清；health194完整FINAL已interrupt。其doer相关PG15/unit26真实日志已读；baseline只有Store/G2 test改、包版本没变。只采纳自有PID/own stop，不采全机postgres0作归属证据。
- 198 root实际另证稳定Store7CB...F41 taskTransaction fence400ms返回403.9342ms、handler未进入；650ms仍active/Lock，自己的锁还持有，诊断自然exit0、全部自有资源结束。198先MD新单一DeepSeek task198实施任务实际SQL取消/总预算/不提交/普通预算保持。无root活session，191真实性能未开始，G2未整阶段通过，G3–G6仍必需，决策最后。


- health194当前真实25/25、0fail/cancel/skip/todo、23308.0551ms、自有PG停清（.cache/g2-run194-25.log），root读日志与新server预算源码；只doer定向结果，不是root完整验收。196先MD同代理修restore使用完整普通等待预算绕过整轮期限/缺返回重查，恢复配置值仍须保持普通值，getWithin解密后检查。190/192/193/195/196尚未完整交付，191性能仍后续，G2未通过。


- 195 root真实own PG：SELECT active/Lock与确切PID；round400ms，650ms时调用已deadline但后台仍1，assert失败，自然exit1、OWN_CLUSTER_STOPPED和所有自有收尾。不是新源通过或立即观察；未输出前后hash不虚称固定。先MD同单一health194要求窄boundedRead真实server期限/实际取消结束、不污染普通Store预算，保留全部锁和归属断言。无root活测试session。G2未验收，191性能和G3–G6继续必需。


- 182后续FINAL errored429已interrupt，194先MD新单一DeepSeek health194接续190/192/193；最新d实际24/25、22433.5985ms、自有PG停清，读等待观察后立刻后台数1不是0，需准确区分异步实际结束或持续SQL。root当前受控factory期限修复已独立通过：0640...DD6D前后相同、超时后connect/query均0、end1自然exit0；仅该边界，不认完整G2。191已写但未派发。全部G0–G6范围和决策最后不变。


- 189 doer正式transfer5/5、48369.6703ms、0fail/cancel/skip、自然exit0、自有PG停清；root读实际log/hash和最小差异，待G2稳定源完整PG独立回归。190 first20项19pass/1fail、20329.8372ms、自有PG停清；错误的测试持coord池却读取Store池，PID也属于coord，193先MD同182修真实读连接归属/锁等待/实际结束与所有收尾错误。192先MD允许readiness默认两处version1改正式CODE_SCHEMA_VERSION，显式slow/code2保持。当前单一182继续190/192/193，191性能尚未派发，整个G2未通过。


- G1保持183已验收。182交付G2 core后已interrupt，root独立18/18、0fail/cancel/skip、20083.3946ms、自然exit0及自有PG停清，四目标源码hash前后相同；baseline比对修改均在授权范围。该结果仅G2 core当前18项，完整G2尚未通过。
- 189先MD同182修正式transfer测试固定未来版本2与当前registry5不一致的问题，保留全部拒绝和半导入断言。
- 190 root受控factory实际期限15ms/factory30ms：expired:true仍query1/oktrue；已MD要求同182修零预算回退、借连接后/查询前检查、实际DNS短预算和Store连接资料读取同轮预算。受控诊断不是PG验证，18绿不覆盖此缺陷。
- 191已经写明下一包真实性能规格，待190接受后新单一DeepSeek实施；仍为G2必需门槛。G3–G6和全部无需用户决策的工作继续保留，未缩减目标、未标完成。
### 2026-10-12 当前状态（review173–188；优先于历史记录）

- 188 root实际7F69...6B8F health.record传真实signal/deadline，INSERT active/Lock期间Abort后才释放，仍recorded=true/get healthy；源码hash相同，自然诊断exit0、自有PG/Pool/Client结束。先MD同182修连接/每await/提交前取消与同一单调预算、查询获取后重取剩余、taskTransaction guard预算。进行中源码已见taskTransaction、有界candidate/pg-g2-serving新测试，但完整包尚未交付/G2未验收。

- 187复审正式index初稿：retention丢弃ctx/普通删除事务，health全量读取后slice、首批固定、await后clamp1起新probe与record无总期限/signal。先MD同182修真实任务取消/fencing/有界公平读取与整轮期限，授权若必要最小PG内部任务事务能力，原普通transaction/13集合/旧迁移保持。184追加当前工厂end拒绝仍标已关/移除归属的具体修订；G2尚未接受，原03实测基线与G3–G6目标保持。

- 当前health 4E730...DF79的job元数据部分root独立实际通过：INSERT实际等健康行时接替更新真实被job行锁阻塞；旧run/已结束/失败run拒绝，新running run正向成功，hash相同、自然exit0、自有PG结束，日志root-186-health-job-fence-fixed.log。只部分边界，实际advisory lease/关闭/完整182及性能仍待。已观察182在授权config/index/HTTP/execution/auth/cluster/Store工厂与registry范围修改，未据初稿通过G2。

- 本turn重新确认182 running，186 root实际96B...C00的health job fence仍允许新run先提交后旧run写healthy；先MD交同代理继续修。185源版本部分root在4E730...DF79独立实际等待FOR SHARE后更新提交、旧写拒绝、当前正向/停用/删除视图均正确，源码hash相同、自然exit0、自有PG结束；仅部分证据，不是完整任务/真实租约/G2。当前只有原182实施，无root活session。

- 185 root对182初稿health.js E7626...7DB实际隔离PG复现MVCC旧版本写入：INSERT active/Lock等待期间修改DS并提交，解除等待仍recorded=true/get healthy旧fingerprint；源码hash相同、实验自然exit0与全部自有资源结束，诊断不算通过。先MD后同182修真实源版本线性化/当前读取过滤及任务归属fencing，仍同范围、不暂停其它授权实施，G2未通过。

- 182新单一DeepSeek只读确认注入PG Store没有正式URL且Store不公开连接配置，FINAL后已interrupt；184先MD后同代理继续，采用内部窄协调池工厂，并授权migrations/index追加统一cluster/健康版本。旧0001/runner/fixture/tools/其它领域冻结，协调Pool由server拥有、真实预算/TLS/关闭保持，不因注入退本地、不读取DATAAPI_TEST_连接。必要迁移测试准确体现连续版本，G2尚未验收，03性能基线仍必需。

- 183正式接受G1全部当前门槛：root当前默认PG19文件217/217、0fail/cancel/skip/todo、191923.5727ms自然exit0、自有PG停清；包含完整迁移5项、管理员竞争、双服务与三个Store契约。完整源排序hash前后相同，unit756/UI24及工具31/TLS5/CLI14、小型compare7结果保留。正式允许按182整合03/128/168实施G2，真实性能报告仍必须；G2–G6未阶段通过，全部目标与决策最后保持。

- 181记录180完整main仍3/5、43297.4275ms、自有PG停清；两正常路径已完成比较/真实调用，但默认initial retention正确删去2026-01-01的120条过期历史，期望122实际2。先MD后同173只修openService测试合法retention配置两个days=0，保留全部>100历史与122断言，不改生产/fixture历史。root小型compare7/7自然208.8337ms、前后hash相同。G1未通过。

- 180记录179完整main真实5项3pass/2fail、32737.9154ms、自然exit1、自有PG停清：JSONB对象键序误判与旧backup拒绝正文断言。先MD再交原173，只解冻compare.js/新小型compare.test.js及main一处文案；全部真实数据/数组类型/键集/原备份hash要求保留，其余冻结。root unit756/756（38030.4115ms）、UI24/24（37.9s）自然通过，154源/test逐路径hash相同（rg枚举顺序差异不算文件变化）。G1仍未通过，不重复不变unit/UI。

- 179 root接受176工具范围：独立helper31/31（49596.222ms）、TLS5/5（46379.8047ms）、CLI14/14（33792.9904ms），均自然exit0、0fail/cancel/skip；9文件before/after hash相同。额外实际assertEmptyTarget自有pg_class锁deadline829ms、中途active/Lock触发取消205ms，真实backend消失、所有关闭错误为空、自有PG停清。main/private177固定hash相同；179先MD再交原173单一DeepSeek运行完整main，禁止自行修改源码，失败先报告root写MD。G1仍未阶段通过，全G0–G6范围及决策最后保持。

- root读取176进行中SQL定向0/2、32201.398ms、自己的PG停清：SQL PREPARE后实际cancel/observe仍超时；178先MD再交原176，说明root174命名查询真实预执行/复用与仅PREPARE差别，成功路径两连接关闭也不得重置grace、无非法/过期默认回退。此前177私有5/5接受保持，main冻结，G1未通过。

- 177接受173/175私有关闭准备：root固定3文件实际5/5，0fail/cancel/skip、1914.2405ms、自然exit0、自有PG停清、before/after hash完全相同。真实失败时release/同end重试/schema/目录保护及新的最后收尾错误拒绝得到证明，正式main全部ledger调用已补。仅私有范围，不是完整迁移/恢复/G1。当前176单一工具DeepSeek实施，main/private固定等工具验收。

- 175 FINAL已interrupt，5/5实际2071.2855ms、自己的PG停清，root审源并独立固定源私有验证session95919；不等于正式迁移。176先MD后新单一工具DeepSeek接174取消与TLS准确实现；root另实际verify-ca映射IP拒绝hostname，chain正确CA控制TLS1.3成功、wrongCA拒绝，自己的PG/目录收尾exit0，已记174。私有TLS原允许restore失败算通过必须修正。main/private冻结，工具独占，G1未验收。

- 173 FINAL已interrupt，root读取私有4/4、8370.1637ms、自有PG停清及正式main所有ledger调用补齐；但四用例finally无条件删目录绕过未确认保留，checkout失败路径无release兜底，resource blanket允许新错误，175先MD后原173继续修真实失败收尾与错误身份验证。173绿未独立接受，不改写历史，工具174仍排队，G1未通过。

- root174补充自有真实TLS1.3/correctCA/localhost严格verify诊断：pg_class实际锁下own SQL active/Lock，预热prepared取消true、SQL57014、backend idle、3ms，所有自己的连接/PG/新cert目录收尾，自然exit0。仅候选通道证明，不称现有失败helper或公共TLS备份恢复通过；173仍单一实施。

- root174新增自有真实PG诊断：预先建立/预热命名取消通道，实际pg_proc锁下观察own SQL active/Lock后取消true，原promise 57014，后台idle，11ms；全部自己的连接和PG自然结束exit0。仅可行候选机制证据，不是正式helper/TLS/完整迁移验收；记录174，当前仅173单一实施者。

- 174记录root完整实际SQL期限/中途取消0/2通过及稳定前后hash，两个cancel request超时未解除；后续工具修订排队，保留真实catalog锁/实际backend结束、TLS全正负验证与所有关闭错误要求。当前只新173同确切DeepSeek模型单一实施main/private，避免模型429并发；未开始正式完整迁移/后续阶段。

- root重新核对当前仅root活agent；原135/169已停止，ledger-cleanup测试仍缺失、main仅部分调用传ledger。173先MD后恢复单一实施者，补170/171真实验证和全部实际调用保护；工具保持冻结，完整main等工具固定。root已读取此前独立SQL定向0/2通过、50890.256ms、自然exit1、前后hash相同、自有PG停清；取消请求自己超时，不能据旧绿通过G1。全部G0–G6目标与决策最后保持。


### 2026-10-06 当前状态（review138–172；以下记录优先）

- 两位135/169实际429 errored FINAL均interrupt。172先MD后降低到一位恢复原135完成170/171及正式main全部ledger接入；私有ledger测试改写中断当前缺失，不算修好。原169工具停止/root已启动自己session47891真实in-flight定向，新源码hash固定后再判定。已改源保留，不因模型限流变更实现者或缩减目标；G1未通过。

- root实际读取170私有首跑4/1pass/3fail，修后run2 4/4、0cancel/skip、2761.2193ms且自己PG停清；但新runWithCleanup忽略全部cleanupErrors，仅连接isConfirmed放行，171先MD再交原135精确区分已断言历史错误和最终新收尾失败。当前main尚未传ledger新接口，不据helper绿认定完整路径通过；169工具仍在实施，G1未验收。

- root实际读取167管理Pool新增run2：4项2pass2fail、0cancel/skip、840.798ms、自己PG停清；root真实Pool第二次end拒绝Called end on pool more than once，自然exit0。170先MD再交原135，补实际end同操作重试/全部管理Pool与negativeSQLite统一归属/CREATE后真实schema存在/失败断言收尾。之前2/2仅旧两项，不据此宣称新整包通过；169工具仍独占另一位，G1未通过。

- 166空FINAL已确认终态并interrupt，未成功交付；helper当前3800BDEB…局部end请求修订未验证、test仍9DEADDB4…，实际before日志28/29且真实SQL项失败。169先MD后干净上下文新DeepSeek承接158/161/163，明确真实SQL阶段门闩与操作中取消、TLS公共正负路径保持。135仍167唯一主迁移写者，root不跑不稳定源整包。G1未通过，全阶段范围不缩减。

- root逐项重新对照原Phase2发现03/128把数据源健康检查只留未来接口，168补书面同阶段实际健康任务、共享唯一运行/有界探针/真实状态/版本变化保护与G3同步注册契约；未派发，仍等G1全部通过，不把保留清理单项缩作G2完成，也不遗漏真实性能基线。

- 135提交159/162/164准备态FINAL，root已interrupt，未运行完整迁移。复审确认两处async source漏await、shared schema/after目录清理绕过关闭确认、export目录不证明本次worker已等待；真实自有HTTP关闭失败后成功重试仍unconfirmed的root试验自然exit0。167先MD后交原135修，166工具仍单独处理，G1未通过。全部G0–G6范围保持。

- 原107因上下文额度耗尽FINAL，root已interrupt，无活session。新SQL负向约21.99s timeout expired失败未验收，helper当前5591251B…/test9DEADDB4…非160旧冻结hash；TLS私有仍password fixture缺口，未完整验证。166先写交接MD后新spawn deepseek_store_tools166，明确model=opencode-go/deepseek-v4.1-flash、high、fork none，承接原工具独占与158/161/163；main159/162/164仍原135唯一写。两个实施者，root不以旧绿证明新源，不因单次预算终态把Goal缩减或阻塞；全部阶段保持，G1未通过。

- 162先写后交159主transfer失败记录/target真实归属/openService初始化失败/SQLite rollback可见；163先写后交原107取消辅助共同单调grace及全部end失败可见、新pid SQL先检查。164 root真实WAL BEGIN EXCLUSIVE不阻塞reader（约0ms成功），先MD再交159修真实阻塞/信号门闩，不能用800ms睡眠假定尚未导入。165书面排队原G5原生运行环境审查：本机实际SQLite3.51.2，官方WAL-reset适用/修复与多write/checkpoint条件需核验；npm已知0不代替native清单，不擅改宿主或global runtime。两位仍G1实施，G1未通过。

- 160记录root固定6文件独立helper28/28自然21211.9155ms与CLI13/13自然31981.7516ms，0fail/cancel/skip、自然exit0，两自有PG停清、前后hash相同。随后161实际新隔离PG在途SQL实验：identity真实完成后锁自己pg_class，原counts实际等待；400ms预算约414ms拒绝/endFailure=false，却pg_stat_activity backend active/Lock/relation且100ms后仍在途。自身管理Client及PG已真实结束，先161 MD再交原107修SQL在途生命周期与乘4预算；不能拿绿覆盖缺口。158准确TLS私有验证仍107，159完整主transfer仅另位准备、最终运行待共同源冻结。G1未通过。

- 原107最新FINAL交付156b helper28/28自然20977.8779ms与负向13/13自然32121.55ms，0fail/cancel/skip、自有PG停清，并明确释放main transfer文件，root已interrupt。158先写私有真实TLS验证，159先写主完整迁移恢复移交，随后同模型原107只做TLS私有检查、原135/150只做main transfer整合；tools/helper与已接受fixture冻结，两位无共享写文件。main正式运行等待TLS缺口及最终工具冻结root通知。root正在固定6文件独立helper→CLI负向串行验收，未阶段通过。

- 156实施中helper28/28自然21175.2056ms、自有PG停清；root复现runStoreTools超时1ms正常返回timedOut=true/code1/closeConfirmed=true，原错误仍可能被负向测试视为通过，已先在156补实际证据再交原107修。其helper真实killer结束/共同宽限、SQL副作用前期限和实际语句预算、154准确TLS模式仍待验收。不能拿28绿提前通过。已询问原107是否释放主transfer文件给原150代理并行整合；尚无确认前不分配同文件。

- 157接受150/153/155独立正式业务fixture：root冻结源专用真实7/7，0fail/cancel/skip，自然7604.3978ms、exit0、自有PG停清，三文件前后hash一致。原150终态已interrupt；接口和全13内容比较交原107按143引入主transfer。152/154/156仍原107实施，G1未阶段通过。两个早期自有目录递归删除被环境策略拒绝，保留不绕过；本轮root自身临时PG正常清理。

- root核对152 helper26/26自然20907.5739ms、CLI13项12通过1失败自然29695.873ms，0取消/跳过、自有PG停清；CLI新空库检查误计pg_toast。156先写再交原107，限定扩空库检查共同期限/取消/实际Client结束，root实际Client.prototype.destroy不存在；新TLS测试/runStoreTools收尾仍待修。154原任意参数名标记中途复现已不回显，require不存在CA已拒绝，仅直接函数变化，不代替公共CLI/真实TLS握手/正式transfer验收。

- root核对153专用新日志7项5通过2失败，0取消/跳过，自然7349.0474ms、自有PG停清；真实numeric返回字符串而预期数字。155先写再交150原DeepSeek，另补测试finally空catch/无预算fallback与公开close重试漏清保留业务schema。fixture仍未验收，未独立运行未冻结源；152/154另位仍实施。上一轮实际新增MD与参数复现为进展，本轮依据权威agents状态两位running继续原任务，未因观察超时重启。

- 153复审150初稿：公开build/with/close归属记录缺口、HTTP body未纳入共同取消期限、关闭未确认时仍删除资源；先MD再交150原DeepSeek。当前final2日志实际有undefined server清理失败，尚无自然整包通过证明。154复审152初稿：root实际未知/重复URL参数名回显秘密标记，require忽略显式CA/client cert/key；先MD再交107原DeepSeek。两位仍分别独占私有fixture与工具/helper，G1未验收，不缩减后续阶段。

- 107/151实施者交付helper24/24自然20831.78ms与CLI负向11/11自然19893.78ms，自有PG停清，原root23/24失败保留；终态已interrupt，随后同模型继续152。root实际参数捕获require/verify-full均未传工具SSL策略，先写152修正式安全URL不得降级，生产/harness仍冻结。150正式fixture仍独立准备，主transfer原143待接口冻结后由107引入；G1未接受整包。
- 历史root独立helper24项23通过1失败，0取消/跳过，自然20613.39ms exit1、自有PG停清，source/test before/after hash一致。timeout目标close抢先结算导致termination=null，未确认辅助killerclose；151先写实际竞态再交原107修，不能optional掉断言。实施者24绿保留，helper尚未接受。
- 150独立真实业务fixture准备已交第二位DeepSeek，仅新tests/store-transfer-fixture私有目录与证据；107仍独占既有工具/helper/主transfer测试，不需等待未确认的同文件移交。fixture最终接口冻结后由107引入143正式迁移/恢复验收，不能把fixture合法当迁移已成功。当前最多两实施者，G1未通过。
- 149记录145首轮helper24项17通过7失败、0取消/跳过、自然10067.90ms、自有PG停清：stdout字段及新增测试入口缺口、错误的ENOENT不应真实close断言。修订先写MD后交原107；旧日志保留，helper/正式transfer尚未接受。
- 148接受146双真实HTTP检查：root4/4自然3075.82ms、0失败/取消/跳过，自有PG停清、hash固定；原3功能及新增主要失败/实际关闭记录通过。146已冻结，DeepSeek终态interrupt；只107/145仍实施，G1尚未通过。
- 历史145基于实际备份helper源码限定扩范围：真正child close、共同deadline/checksum取消、自己的锁/part/staging清理；仍原107 DeepSeek单一写文件，全部生产冻结。146双真实HTTP测试关闭空catch及并行提前拒绝缺口交原135 DeepSeek修，仅pg-store-cluster测试和证据；已接受144的5项冻结。当前最多两位实施者，G1最终回归等两包固定。
- 144接受135/138/140/141独立管理员竞争与失败收尾：root最终真实5/5，自然4566.97ms，0失败/取消/跳过，自有PG停清、hash一致。生产未改，终态DeepSeek已interrupt。此包已冻结；原默认206不含本5项，G1最终须统一纳入迁移/恢复107，尚未阶段通过。
- 历史root独立135/138/140专用包4/4自然2295.97ms、0失败/取消/跳过，自有PG停清、源码hash一致。失败路径仍未确认close删除gate/跳过父Pool.end/preload强制exit，先写141后交原DeepSeek修，不以4绿提前接受。142补107实际Windows-only准备与内部child关闭边界；公共helper仍冻结，实际扩改先书面批准范围。
- 147最终核对表逐项保留原02/09/106/107全部门槛。原Goal全部G0–G6保持。G0已接受；G1尚待107/134/139/142/143/145正式迁移、完整Store备份恢复独立验收。当前完整默认PG206/206证明旧枚举，不含后来新增两包；不能提前称G1通过。G2正式接入128仍书面排队。
- 历史135曾3/3但收尾未接受；138/140/141已在144关闭，此历史不作为当前待办。
- 107代理429终止已interrupt，核对其保存的scripts/store-tools及tests/store-tools后恢复原代理；最多两位DeepSeek实施。139补当前源码实际关闭/取消/清理缺口及非法flag敏感标记回显的公共入口复现。全部生产冻结；公共备份helper仅145明确范围由原107修改，其余冻结。新建议先写MD再实施。
- 所有企业/业务/部署决策继续最后。旧失败日志、无法证明归属的进程及受审批保护的旧目录保留不动。

### 2026-10-05 历史状态（review82–137；仅记录当时事实，当前状态以上为准）

- root最终现有默认PG206/206自然181.359秒，0失败/取消/跳过，自有库停清，jobs测试及SQLite源hash前后固定（136）。此枚举未含正在新增135，不能称G1阶段通过。137据接口稳定允许同G1内交第二位DeepSeek实施107/134迁移/正式Store备份恢复，135与其无共享文件；G2真实集成仍未派。

- 129实施者最终完整默认PG206/206，0失败/取消/跳过，自然184.783秒，自己的库停清；root现在固定现有默认枚举独立复跑，135独立新测试仍实施。这个结果不替代root验收，不称已覆盖135或迁移/恢复107。

- root接受126/131/132独立只读准备（133）：最终10/10自然18.929秒，源码与测试前后hash固定；原快照39/39、unit756/756。同步native锁等待不能精确中断，134补107外层实际子进程隔离/真实close/总期限要求，正式工具仍待派发。
- 129已定向10/10冻结，现在固定旧枚举上跑默认PG；135补原09缺少的真实多CLI首admin唯一及最后管理员跨实例竞争测试，仅独立新测试，无生产变动，root最终默认回归再统一包含它。所有阶段原范围保持。

- 130允许126只读导出预算作为无依赖准备先交第二位DeepSeek；129任务测试代理同时修具体失败，但其完整默认PG必须等126冻结。模型两者均实际opencode-go/deepseek-v4.1-flash。107正式迁移工具仍未派，最多两个实施者。

- 最新root默认PG206项204通过2失败，0取消/跳过，432.227秒exit1，自有库最终停清。jobs文件因另一子用例one-instance竞争失败后未收尾卡住>6分钟，root核实本轮13840→9120→25480归属后仅终止卡住测试child；该运行不称全部测试自然退出。startup21项完整入口通过，106仍不验收。新129交原jobs DeepSeek定位修订，107/126继续等待，G1–G6不提前通过。

- root最终启动21/21自然18.380秒、jobs10/10自然23.897秒，自己的PG均停清；完整默认PG123/125后正在运行，尚未验收106。只读SQLite迁移入口实际忽略非法时间/记录预算和未知参数，写126作为107补充，107/126仍未派发。128为G1整体验收后的G2真实服务接入书面排队，未提前集成后续阶段。

- root接受116/120独立工具依赖扫描准备范围（124）：45/45，自然23.618秒；真实官方源main37/tool9各audit已知0、exit0，默认镜像两目标未知exit3，4份依赖文件哈希未变。缺锁真实完整入口exit3，tools根junction拒绝且无外部hash，真实版本exit7只跑一次child后exit3且无产物。G5尚未阶段通过。
- 121交付20项自测，但raw child分支仍exitCode拼close，root写123修真实结束要求；122交付handler-start屏障及10项自测，但finally吞两个close错误，root写125修收尾失败。仅测试调整，生产106/112/114/118/119冻结，原完整默认PG204/198/2/4失败保留；107尚未派发。

- 最终本轮默认PG204项198通过2失败4取消，196.784秒自然退出、自己的库停清；失败为cluster jobs未等handler开始即断连接，以及CLI waitForExit迟注册错过close导致4取消，分别写122/121。新启动单包19绿、unit756绿、UI24绿均保留，不接受启动包、不派107。121交原G1代理，122书面排队。

- 106/112/114/118/119已最终交付冻结；root完整unit756/756自然34.300秒、新真实PG启动19/19自然16.940秒且自有库清理。完整默认PG正在运行，工作台仍待本轮回归；107仍等待启动包独立验收。
- 116已交付40项自测，但root实际完整范围缺工具锁仍0、tools根junction越界仍纳入读取、仅版本命令失败仍0；新120交原DeepSeek修。116未接受，113旧主应用范围结论保留。

- 供应链93/94/109/110/111准备包由root接受（113）：32/32，自然11.643秒；最终官方源37项SBOM/audit已知0，默认镜像准确失败total未知，两次锁未变。单独SBOM关闭观察缺失真实入口exit5且不继续audit、不写产物。G5尚未完成。
- 106/112已交付冻结，root真实PG启动11/11，自然10.291秒；完整unit755/756，唯一审计清理墙钟断言99.67ms不满足95ms，另写115。实际监听端口冲突不关自有资源、bootstrap关闭异常被吞写114，正式G1尚未接受，107仍待启动接口稳定。
- 114另含实际初始化期间尚无信号handler的缺口，118补实际取消后空账号列表仍新启动bootstrap分支，交原DeepSeek；115已由root独立17/17接受（117），全unit仍待114冻结后统一回归。116独立工具依赖扫描已派原供应链DeepSeek；保持最多两个实施者，不把113主应用范围验收当完整供应链验收。

- G0已由root接受当前安全底线范围（review108）：完整unit756/756，最终真实默认PG185/185，工作台24/24，skills专用26/26与normal33PASS，均自然结束；真实PG本次库停并清理。G1–G6尚未阶段验收，原Goal范围保持。
- 103/104/105退出与删除前检查闭环；root最新PG194.80秒，日志.cache/review/root-default-pg-after105.log；受控真实枚举helper14/14。旧22/21/1失败与181绿均保留历史。未知归属的PG辅助进程不能凭时间窗口停止，也不能声称没有文件/stdio句柄，见108。
- 正式G1 review09按106启动/CLI和107迁移/备份拆包，106已派发deepseek_g1_startup106，107待接口稳定。独立PG Store/快照96已接受，不能替代正式服务接入。
- DeepSeek PG105及115已结束并interrupt；当前实施者为G1 106/112/114/118与供应链116，模型均明确DeepSeek V4.1 Flash。
- MySQL100/101/102准备包独立41/41、真实SQL11/11、TLS6/6，自有库停并清理，正式G4接入尚未完成；历史完整unit756/756（33.64秒）保留，最新完整结果为前述755/756。
- 供应链旧8项/25项与SBOM37结果、110前仅SBOM关闭丢失假成功均保留于113引用的旧日志。最终113已接受主应用范围，116补独立工具范围，G5未完成。
- 所有企业、业务容量、保留年限、试点、真实部署选择继续集中最后；既有受审批保护的目录与未知归属进程不动。

### 本轮前复审记录（保留原运行事实，当前状态以上述记录为准）

- 全部 G0–G6 仍在原 Goal 内，未缩减为独立模块交付。G0 尚未整体验收，正式 G1 接入规格 review09 尚未派发；各阶段完成框保持未选。
- DeepSeek 服务曾因 429 中断，已恢复原模型，并将实施并发降为两个。目前 G1 处理96，G4处理 MySQL/测试选择83/86/89/95/97/100；G3的99会话测试修正书面排队。skills88/92/98已由root验收，供应链93/94仍待实施。用户决策仍集中留在最后。
- root 最新完整 unit：749 项，748 通过、1 失败、0 跳过；失败为 MySQL pool 身份测试。默认真实 PG：172 项，170 通过、2 失败、0 跳过，自然退出并停库、清理本次目录。两项失败涉及快照等待测试的同步与失败收尾，已写 review91；精确 PG snapshot 24/24、memory/SQLite snapshot 39/39 不能替代完整默认入口。
- 82/91 交付后 root 最新默认 PG：173 项，171 通过、2 失败、0 跳过，自然168.53秒并清理。本次快照 import 的 checkout 总期限错误契约与 network 测试准备期200ms超时写96；不是旧晚到 COMMIT 问题。memory/SQLite39/39独立复跑自然19.23秒。实施者单次173绿仍如实保留，不代替root本次失败。
- root 最新 skills 专用：24 项，21 通过、3 失败；正常完整脚本 33 PASS / 0 FAIL。故障阶段输出未被父进程转发、端口探测超时误报关闭，已写 review92，R2 尚未关闭。
- G3 88/92 已交付专用25/25（实施者结果），真实端口探测负向已加入；root 最新normal32PASS/0FAIL自然6.19秒。实际发现移动端口helper时删除了before/after文件hash保护断言，写98恢复原84要求；尚未接受25项包，修复稳定后root独立复跑。
- 88/92/98最新root独立：完整专用26/26、0失败/跳过/取消，自然118.88秒；normal33PASS/0FAIL自然5.92秒，含真实文件hash保护、实际端口拒绝及本次目录清理。R2脚本包接受；不代表正式企业、生产Store或真实试点验证。
- 最新完整unit750项、749通过、1失败、0跳过，自然34.47秒。MySQL旧pool身份失败已消失，唯一失败为会话总预算测试75ms不严格小于75ms，TIMEOUT类型正确；99要求可靠序列证明，保留真实超时，不能直接放宽断言。MySQL+selector专用35/35自然1.34秒；TLS整体仍待交付。
- root 最新 MySQL 实际 SQL：11/11；既有默认入口 31 项、30 通过、1 个 Windows 信号特定跳过。TLS 和 pool 修改仍未接受，review89 要求在实际登录连接上进行证书核验，并使用可移植的真实驱动测试。
- MySQL 未交付文件的 root 实际复现：`ssl:true` 归一化后实际驱动构造报boolean类型错误；TLS测试移目录后的imports错误使入口0/1。CI启动参数与准备时序写95，实际驱动/测试入口缺口写97；不把准备期失败算证书拒绝证明。
- `ssl:true` 最新已被实际mysql2驱动接受并关闭空pool；TLS真实握手仍待交付。root受控实际adapter并发发现关闭后排队第二身份pool未end、仍4条新SQL、stats却全0且close成功，写100补原关闭要求。专用35绿不能代替该实际race关闭。
- root 供应链专用 8/8；本次显式使用官方 registry 的完整入口生成真实 SBOM 37 项、audit 已知漏洞 0、退出 0，锁文件未变。默认镜像不提供 audit 服务，退出 3、漏洞状态未知。取消处理、全部输出脱敏、版本/锁哈希依据和显式源选项仍待 93/94，不标 G5 完成。

### 较早复审记录（保留历史结果，不作为当前验收）

- DeepSeek已恢复交付G0供应链90并interrupt；root8/8与完整入口官方npm registry：真实SBOM37、audit已知漏洞0、exit0、未改锁。但实际abort被忽略、SBOM fixture秘密未脱敏、npm版本null/哈希依据未保存等94未关闭；93显式registry仍待实现。模型当前仅G1恢复处理82/91，G3的88/92与G4的83/86/89已排书面队列。

- DeepSeek四个实施代理曾429终止，root已interrupt终止状态，仅恢复G0供应链90，降低并发并继续独立验证。不是Goal完成或范围缩减。Store memory/sqlite最新39/39；默认PG172/170pass/2fail（0skip）自然147.17秒并清理，单独PGsnapshot24/24自然27.32秒。测试同步/收尾及默认负载缺口写91；未用窄包绿替代默认入口。
- 最新完整unit749/748pass/1fail、0skip，自然34.22秒；唯一失败为未交付MySQL83 pool身份测试。MySQL单元/selector30/29pass/1fail；TLS-on-connect preflight不符合MySQL握手且Windows-only默认测试/诊断假绿问题写89，83/86/89未接受。供应链8/6pass/2fail未定义satisfiesRange，90继续原85/87要求。88 skills追加测试root仍运行中。

- root review84专用22/22自然40.998秒、完整32PASS/0FAIL；人工完整运行故障真实进入work挂起，5秒操作+500ms收尾预算，supervisor kill/reap后删除目录，8.88秒退出1符合预期。主体接受，原84剩余seed/真实请求挂起及阶段证据按88小包继续，R2不提前关闭。

- review85已派DeepSeek独立准备G5依赖清单、锁文件检查、真实漏洞扫描与威胁模型；仅新增专属scripts/tests/docs，不修改生产依赖或CI，不提前宣称G5完成。
- review86补充实际复现：显式有效测试+不存在测试时，后者被丢弃。79默认选择及真实默认MySQL结果仍有效，但显式多参数须86修正后接受，已交原G4处理。

- root 已独立复跑默认 MySQL：31 tests / 30 pass / 0 fail / 1 既有 Windows 信号特定 skip，169.89 秒自然退出，正常停库与本次目录清理。review79 的测试选择与 CI 文件修改接受，远端 CI 未运行。
- MySQL 模块尚未接受：实际 mysql2 不读取 ssl.servername、证书域名核验未启用；两次不同密码实际入口仍只建一个 pool。review83 已书面交 DeepSeek 修正 TLS、pool 身份及完整期限，不扩大测试账户权限。
- skills 专用20/20、完整脚本29PASS/0FAIL，但源码还有与交付声明不符的 self-approval、Debug 锁/投影、construction/seed/cleanup 时限要求。review84 已书面交 DeepSeek 完成原76/81要求，R2未关闭。
- Store快照113/113绿色但实例密钥、出口预算、事务整个期限未接受，review82仍实施。G0完整默认PG回归待其稳定；正式G1 review09以及G2–G6接入尚未启动，所有阶段完成框保持未选。

- 每个工作包都先有本目录下的书面要求；发现新的修改意见，先写 review MD，再交 DeepSeek 修改。主代理不以实现者口头声明代替验收。
- 每个工作包按“实现 → 需求复审 → 质量复审 → 独立测试 → 更新证据”循环，未通过不得标记完成。
- 先完成 Phase 0 再替换正式存储。Phase 0 仍必须修改并修复现有 SQLite，不能把“不切换方案”解释为“不修改存储”。按用户“能先做的先做好”，后续无依赖的独立模块、测试、工具和文档可以先准备，但不能提前集成或声称整阶段通过；文件所有权必须分开。
- 审查问题按编号闭环，不只计数 50 个末尾清单条目。第三轮 N1–N11、O1–O13 必须逐项列明；MCP 的安全/基本 HTTP 行为在 Phase 0，完整传输与互通在 Phase 6。
- 新结构性决策先写 ADR。沿用用户已确认的路线方向；尚无企业条件的参数使用显式配置，缺少必要配置则拒绝启动或禁用该能力，不能编造企业答案。
- 管理变更与审计必须共同成功或共同撤回；普通业务路径不能改删审计/调用历史，保留清理由受控路径执行。后续完整性校验必须说明清理、备份恢复和外部可信校验凭据的边界。
- 不保存明文秘密、不记录参数明文；必要账号资料、凭据摘要与加密连接信息按照明确规则保存。用户组移除、账号停用、会话续期都必须有权限收回边界。
- 测试缺依赖不能假装通过。真实数据库验证与模拟协议验证分别记录；真实租户、真实 AD、实际容量/SLA、正式部署和试点仍需最终验收。
- 保护既有改动；不合并、不推送、不发布、不修改真实业务数据。仅使用新建的隔离测试库与测试目录。

## 2. 初始验证记录

2026-10-04 主代理运行 `npm run test:unit`：182 tests，181 pass，0 fail，1 skipped（缺 PostgreSQL 测试环境）。另运行 `npx playwright test`：12 passed（14.6s），包含第三轮服务器模式、团队隔离、设置权限和本地模式路径。这仍不能证明 Phase 0 的遗漏全部修复。

后续主代理独立运行 `npm run test:postgres -- tests/integration/pg.test.js`：真实PostgreSQL16.14，7 tests / 7 pass / 0 fail / 0 skipped；启动/退出清理成功。`node --test tests/server/transaction.test.js`：12/12通过、0跳过，现有HTTP审计失败撤回基础验证通过，直接服务与剩余要求仍待复审。

初步审查已发现：审计失败只使 HTTP 请求失败，先前创建的业务对象可能仍被保存；数值/布尔配置没有充分校验；声明 TLS 并不代表实际使用 HTTPS；保留清理只有启动时调用，尚无定时执行。这些由review-01逐项复现、修复、验证，不因部分测试通过而整体关闭。

## 3. 工作包与验收

### G0 — 第三轮复审与安全底线

**状态**：2026-10-05 root独立接受当前G0范围，见review108；正式G1现可派发。  
**文件**：`src/server/{config,index}.js`、`src/server/{http,identity,publication,datasource,store}/`、`src/cli/dataapi.js`、相关 server/CLI/UI tests；修改范围按下一轮 review 细分。

- [x] 建立第三轮 N/O 项和前两轮未关闭项的“要求—代码—测试—证据”表。
- [x] 补失败时无残留的事务保证、严格配置校验、实际 TLS/代理边界、真实生效的密钥变量、定时清理与安全停机。
- [x] 核对 DNS 地址校验与连接绑定、实际超时/只读/截断、SQL 字面量/注释处理、跨团队访问及工作台错误处理。
- [x] 真实 PostgreSQL 集成测试不跳过；添加自动创建隔离测试数据库的本地入口和 CI PostgreSQL 服务。
- [x] 主代理独立运行单元、数据库及工作台角色路径测试；旧问题不能靠删测试或放松权限关闭。

**命令**：`npm run test:unit`、`npm run test:integration`、新增 `npm run test:postgres`、`npx playwright test`。单元测试与真实数据库测试拆分；严格入口缺服务直接失败。

### G1 — PostgreSQL 正式存储与迁移

**状态**：2026-10-12 root按147完整独立验收通过，见183。正式存储、完整迁移恢复及当前全部回归通过；企业容量与正式部署仍待最后实际环境验证。  
**文件**：`src/server/store/postgres.js`、`src/server/store/migrations/`、Store 与启动配置、CLI、`tests/store-contract/`、`tests/integration/`、ADR-0026、迁移/备份文档和脚本。

- [x] ADR-0026 修订 ADR-0025，明确正式与开发部署。
- [x] 全部现有 Store 对象实现，连接秘密加密保存；migration lock、版本检查、readyz、不可变 release、事务内审计。
- [x] memory/sqlite/postgres 同一行为契约；并发操作隔离，双实例同时激活仅一成功。
- [x] SQLite→PG 导出/导入：保留标识、审批、凭据摘要与历史；加密密钥要求、重复导入、失败撤回写清楚。
- [x] 本地隔离 PG 上验证重启、升级、失败回滚、并发迁移与备份恢复；不得以 in-memory PG 替代真实数据库。

### G2 — 集群安全

**状态**：G1已在183验收通过；正式按182（整合03/128/168）接入服务共享协调、健康任务，真实负载基线仍为必选门槛。  
**文件**：共享限流、任务协调和会话仓储模块，执行与启动接入，集成测试、ADR-0027、`docs/perf/`。

- [ ] PG 共享限流、单实例执行的定时工作、任务状态查询。
- [ ] 不把会话或发布状态固定在某个实例；删除/发布/回滚及时生效。
- [ ] 有界连接池、停止接收新请求、等待在途请求、关闭资源。
- [ ] 双实例、故障切换、任务互斥、共享限流真实测试。
- [ ] 提供可复跑负载脚本并记录本机真实结果；企业最低 QPS/延迟目标留在决策清单，不能据本机结果宣称正式容量达标。

### G3 — 企业身份基础与可配置接入

**状态**：独立提供方与角色映射实现中；端到端接入待 G2 验收。  
**文件**：`src/server/identity/` 下提供方、角色映射、会话、同步、登录回调模块，HTTP/CLI/UI 接入，身份配置、ADR-0028/0029、身份测试。

- [ ] JIT 无默认权限，人员/服务账号明确区分；统一资源授权、auditor 只读权限。
- [ ] LDAP/AD 可配置用户名、唯一身份、组查询、嵌套组；强制 LDAPS 或 StartTLS，证书验证，输入转义、超时、密码不落日志。
- [ ] 服务端短期会话、安全 Cookie、CLI 浏览器/设备登录；避免把长期人员 token 留在浏览器存储。
- [ ] 定时同步停用和组变化；权限更新作用于旧会话，失败处理、绝对会话期限、管理员应急路径有测试。
- [ ] 飞书/企业微信可配置适配器，state 一次性绑定、code 重放拒绝、企业身份隔离；核对官方接口，禁止凭自创端点声称支持。
- [ ] 静态 token 限定服务账号并有到期/吊销/轮换；现有人员 token 的过渡关闭条件写清楚。
- [ ] 模拟接口/协议测试完成；真实 AD、企业租户和网络验证单列待验收。

### G4 — 多环境、审批策略与数据源

**状态**：待 G3 可实现部分验收。  
**文件**：环境/审批策略/影响分析/通知模块，Store/发布/绑定/执行接入，datasource adapters，ADR-0030/0031/0032，配置与测试。

- [ ] dev/test/prod 审批、release、binding、数据源与调用路径隔离，现有数据迁移有默认环境和兼容说明。
- [ ] 版本化只读审批策略文件，未知字段拒绝启动，不能降低只读及字段权限安全边界。
- [ ] 变更影响分析、消费者凭据到期/轮换/最近使用、通知队列与失败重试。
- [ ] PostgreSQL/MySQL 数据源适配器与一致性套件；MySQL 真实实例验证与环境准备，不能把模拟通过计为真实通过。
- [ ] 通知渠道实现可配置且有脱敏/超时测试；真实发送与组织通知规则留在最后确认。

### G5 — 运维、审计完整性与密钥轮换

**状态**：待基础数据结构稳定。  
**文件**：metrics/logging/audit/key-management 模块与 CLI，ADR-0033/0034/0035，Dockerfile、Compose/Helm 示例、配置/部署/升级/备份/恢复/容量手册、供应链检查。

- [ ] 真实指标、结构化脱敏日志、traceId、鉴权保护及告警示例。
- [ ] 审计完整性校验/导出、受控保留清理；检测更改、删除、断链，说明数据库整体被重写的外部校验边界。
- [ ] 加密密钥版本与重新加密工具；断点/失败可恢复，旧密钥过渡与无中断轮换测试；KMS/Vault 接口不冒充已配置供应商。
- [ ] 可执行部署、升级、回滚和恢复步骤；干净目录自动演练与实际耗时证据。
- [ ] 依赖锁文件校验、漏洞扫描/SBOM、威胁模型；正式渗透测试留待真实环境。

### G6 — MCP、OpenAPI 与工作台完整体验

**状态**：待基础发布、身份与环境能力稳定。  
**文件**：`src/server/mcp/`、OpenAPI/catalog 模块、HTTP、CLI、`app.js`、`styles.css`、协议与 Playwright tests、协议说明。

- [ ] 按 review31 分别验证当前 MCP 2026-07-28 请求及订阅机制与 2025-11-25 旧版会话/SSE 兼容；授权和字段过滤与 HTTP 共用，不能把旧版会话要求误套到现代协议。
- [ ] 至少两个真实客户端实现的可复跑互通脚本；通知在发布/回滚/绑定变化时真实送达。
- [ ] 根据消费者权限生成 OpenAPI 与目录，用校验器检查，示例可运行且没有真实秘密。
- [ ] 审核收件箱、变更对比、调用分析、服务器真实设置；401/403/5xx 清楚显示，主要角色 Playwright 路径通过。
- [ ] 可选 mTLS/OAuth client credentials 先记录适用范围；用户未要求具体方案，不阻挡必选部分完成。

## 4. 每轮审查文档格式

命名：`2026-10-04-productization-review-NN.md`（后续日期按实际更新）。每份包含基线、复现证据、问题编号与严重级别、具体文件/函数、修复要求、验收测试、DeepSeek 允许修改范围、结果与主代理复审记录。修复前会失败的测试先写，失败后才实现。代码改动不由主代理代写。

计划复审与实现复审分别记录，最终逐项更新本计划中的复选框；“已实现但真实环境待验收”与“完成”必须分开。

## 5. 最后集中处理的决策与外部验收

1. 网络出口、飞书/企业微信应用与登录返回地址、域名验证和企业可信 IP；浏览器返回与服务端 API 出口分别确认，不笼统要求公网暴露。
2. 实际 AD/OpenLDAP、唯一身份属性、用户名、嵌套组、证书链和服务账号权限；不得允许明文 LDAP。
3. 团队/API/数据源数量、峰值与延迟目标、业务库类型；用于真实容量验收与后续适配器优先级。
4. 审计年限、SIEM、内控/等保、保留清理权限与外部校验保存位置；不代为决定企业合规标准。
5. 首批团队、负责人、业务场景、真实数据库与两个真实消费方；试点证据持续保持 Draft，直到实际验证。
6. 正式部署网络/TLS、备份位置、灾备恢复目标、密钥保管与轮换负责人；真实恢复/安全测试和企业身份租户验收。
7. 可选 mTLS/OAuth 机器身份、额外数据库、Vault/KMS 供应商、通知正式接收方。

这些事项不阻止可配置能力与本地验证先完成，但相关阶段不能提前宣称正式上线或真实试点通过。

## 6. 进度与证据索引

### 历史独立复审补充（当前结果以第1节及下表为准）

- 快照80 root真PG113/113、0skip、17.10秒自然退出并cleanup；但相同实例key默认import拒绝、crypto override绕过目标校验、畸形enc被接受、export无限/空预算通过与事务deadline未实际接线，实际复现已写review82交G1继续原要求。本包不接受，不启动09。
- 技能76 root正常脚本29PASS/0FAIL退出0、专用17/17自然退出；但源码实际文件hash守卫路径错误为空、Store audit接口错误fallback空数组、总signal未接实际步骤；root真实请求timeout5仍119ms成功。先写review81交G3补真实断言与总预算；技能包仍不接受，G0不能关闭。
- G0剩余门槛准确口径：技能76完整独立复审、review79确保PG默认入口/CI不误跑MySQL、稳定后默认PG全套复跑；不能只凭下文手选PG8/Store107把默认入口计为通过。快照80仍独立补修，不启动正式G1接入。
- 最新完整独立回归：unit742/742（34.65秒）、真实PG数据源8/8（4.11秒、停库清理成功）、Playwright24/24（43.2秒）自然退出。快照/原Store真实PG107/107（21.38秒）也绿，但root复现校验后修改输入仍导入、options getter执行、wallclock非单调及原78总预算缺失，先写review80交原G1补，快照尚不接受。G0仅技能76仍待完整复审；正式G1启动09尚未开始。
- root review77语义修复39/39通过；最新完整`npm run test:unit`742/742、0失败/跳过，34.65秒自然退出，日志`.cache/review/unit-after-review77.log`。旧678项19失败已为历史结果，不再代表当前状态。core实现冻结接受；完整PG数据源/UI回归已启动，技能76仍待复审，G0尚未完整通过。MySQL新增测试默认被PG误选、MySQL默认漏adapter与无CI服务job，先写review79交G4，同原72统一交付。
- review75快照预备包仍实施中：root纯helper复现totalTimeoutMs1e100/不安全整数被接受、数组索引getter执行4次却校验通过。review78先写MD交原G1补预算硬上限、读前descriptor拒绝、实际UTF8字节和完整入口负向测试；仍不接正式生产存储。
- root review73参数检查36/36自然退出，含真实kernel/CLI/HTTP入口；进一步字符类比对发现escaped `]`与hex范围端点语义差异，先写review77交core补修。隔离技能tests root10/10，但完整脚本仅13通过1未验证：review76补实际Debug Run/消费、可取消总期限和完整并发故障测试。当前并行四包为core77、技能76、Store快照75、MySQL72，G0整体仍未通过。
- 最新独立检查：core98/98自然退出但pattern/DATE/kernel入口仍由review73补齐；身份基础99/99自然退出，总期限review71已关闭；catalog38/38真实validator通过，review68已关闭；备份工具真实PG16.14的15/15通过、0跳过且清理完成，review70预备包接受。上述不代表全unit/G0或任一后续阶段通过。
- 当前四个互不抢文件的DeepSeek包：core review73、隔离技能检查review74、三Store完整快照review75、MySQL独立适配器review72。三Store文件所有权已从G0临时移交G1快照包；正式启动/config/CLI仍不得切换Postgres，等待G0整体通过。目录/auth/operations已经接受的独立模块冻结，后续接入单独验收。

- 2026-10-05后续独立复审：核心67/67（含恢复后的定时清理）、session/flow+第三轮93/93、catalog31/31自然退出；通过harness真实PG备份恢复10/10、0跳过、停库清理成功。仍未整体验收：review68记录目录错误API绑定、最终读取期间到期及嵌套getter的三个实际复现；review69记录核心关闭预算/BOOLEAN/参数定义与秘密回显遗漏；review70记录备份清单无限stdout与路径/发布/取消边界；review71实测会话40ms预算执行116ms仍接受。已全部先写MD再派原DeepSeek代理修复。不得用上述通过数代替这些负向问题关闭。
- review67补G6官方SDK证据：TypeScript2.3.0必须显式启用现代协议；Python稳定v2已支持现代协议，两个真实客户端均须运行验证。此为后续规格，尚未派实现、未接入服务。

- 2026-10-05：核心针对性检查78/78通过，但完整unit独立复跑678项、659通过、19失败；日志`.cache/review/unit-current.log`。其中18项来自中断后尚未完成的auth修改，另1项为定时清理未启动；后者单独运行仍失败。G0仍未验收，不能据针对性通过进入正式存储接入。
- review66已记录实际入口缺口：挂住的清理阻止其它资源收尾、pattern语义与定义阶段验证、参数真实执行规范化、debug审计事务和实例密钥，以及旧证据表修订。DeepSeek核心代理负责修复；auth代理继续review63/65。review62目录授权与review64备份工具安全也必须通过后才可采用。
- 部分DeepSeek请求曾因429中断，已有修改保留并按原文档恢复；不能将中断后的测试失败误写为通过，也不能把模型请求限制当作企业业务决策。各阶段完整接入与独立验收仍按本计划执行。

- review61主代理实际复现G0修复仍不完整：复杂分支pattern仍阻塞、数值隐式类型/非法约束被接受、store关闭失败仍假成功；原要求继续补齐，不能据代理66项通过称G0完成。
- 主代理会话/flow61项+第三轮16项共77/77自然退出，但最终repository读取跨过期仍可认证，review63补末次await/原子CLI创建与稳定错误；provider109项原文件未改。
- 主代理catalog22/22含真实OpenAPI validator自然退出，但empty binding字段被扩为全字段，review62修权限/当前凭据/全流程边界和干净工具安装。
- 官方PG工具16.11与真实服务16.14备份恢复主代理6/6自然退出；只为自建简化测试表，review64补exclusive文件、非表空目标、恢复失败原子性和有界资源；真实Store/service恢复仍09待实现。

- 主代理PG存储+契约56/56真实16.14自然退出，review43探针补修接受；官方备份工具提前准备按review58执行，正式接入09仍等待G0完整验收。
- G0主代理52/52针对性自然退出，但真实入口复审新增review56非法数值/布尔与全局开发例外、review57同步正则阻塞、review59溢出桶测试未覆盖实际逻辑、review60server吞掉自有资源关闭失败；全部待闭环，52通过不能替代这些缺口。

- MySQL 隔离环境主代理完整复跑：20 tests、19 pass、1 Windows 实际 SIGTERM 行为跳过，0 fail，自然退出约147秒；真实8.4.11启动、SQL、连接停滞、冲突、中止、关闭与临时目录清理通过。适配器与服务接入仍未完成。旧残留测试目录的递归清理由自动审批策略拒绝，保留且不绕过。
- G5 operations 主代理79/79自然退出，接受review52独立基础包；审计链/密钥轮换/日志/指标的生产接入及正式部署仍待后续。独立OpenAPI准备按review55执行。
- G3 会话49/49通过仍不验收：主代理实际复现取消后的state可消费、容量1并发接受2以及PKCE明文保存和返回，review53要求完整修复；现有providers109/109不等于G3服务完成。
- G0 review51交付仍缺A06与审计HTTP专项验证和N/O证据表，review54继续补齐；第三轮安全全套被auth/session生产契约文档中的测试路径文字阻断，由G3修复，不放宽测试。
- G1 MySQL工具完成后，review43 PostgreSQL探针补修继续；正式启动、迁移、备份恢复review09尚未执行，不能标记G1完成。

- 工作台：主代理 `npx playwright test` 实际24/24通过、0跳过、27.7秒自然退出；4179无监听。review37包接受，后端审计查询参数另见review47，G0仍有失败认证限制、测试入口清理及逐项证据等待完成。
- 企业提供方：主代理104/104通过、0跳过、自然退出。源码仍发现LDAP同实例并发流程共享销毁集合、解绑清理期限与完整refresh期限缺口，先写review46再交DeepSeek，未整体验收。
- R05：代理报告37项与真实PG7项通过，不代替root独立验收；握手成功后各语句停止响应的测试仍在补齐，review42未关闭。
- MySQL：官方8.4.11 ZIP已下载并解压到自有.cache/mysql，实际启动和SQL验证仍待代理交付及root复跑，不再只是HEAD可达，也不能据下载成功称数据库验证通过。
- G5：review44已交DeepSeek实施独立运维模块；尚未接入HTTP、Store或CLI。
- 企业提供方review46已由主代理109/109通过、0跳过、自然退出，包接受；接续review50准备独立会话与一次性登录流程，真实企业和服务集成仍未完成。
- 新增mysql2后，主代理通过官方npm registry执行audit：45依赖，已知漏洞0；这不代替供应链完整性、真实部署或正式安全验收。
- G5独立运维模块主代理62/62通过、0跳过、自然退出；流式来源停滞、日志URL和规则共享、重复保留清理、请求指标完成原子性仍按review52补修，尚未接受完整独立包。
- R05最新主代理48/48及实际PG8/8自然退出；旧池正在退役却close成功的独立复现交review51，与认证失败限制、R07和审计HTTP参数一起完成G0最后包。

| 工作包 | 实现 | 主代理验收 | 证据 |
|---|---|---|---|
| G0 | 安全底线已接受 | root unit756/756、默认PG185/185、UI24/24、skills26/26+normal33PASS，自然结束；后续G1测试失败另列，不改写历史验收 | [review-108](2026-10-05-productization-review-108-g0-root-acceptance.md) |
| G1 | 正式存储、完整迁移与恢复已接受（2026-10-12） | root默认PG217/217（19文件，含完整迁移5项、三Store契约、管理员竞争和双服务）、unit756/756、UI24/24；工具31/TLS5/CLI14、比较7当前独立通过，源hash固定、自有资源自然结束 | [review-183](2026-10-12-productization-review-183-g1-final-root-acceptance.md)、[最终核对147](2026-10-06-productization-g1-final-acceptance-checklist-147.md) |
| G2 | 单一DeepSeek正式实施182：共享服务协调与真实健康任务 | 原准备模块与129修复已被当前默认217覆盖；服务正式接入与真实性能基线未验收，阶段仍未完成 | [review-182](2026-10-12-productization-review-182-g2-serving-and-health-handoff.md)、[review-03](2026-10-04-productization-review-03-cluster-spec.md)、[review-168](2026-10-06-productization-review-168-g2-required-health-jobs.md) |
| G3 | 三提供方/角色映射与会话/登录基础包独立通过；未接正式Store/HTTP/CLI/UI登录 | provider root109/109；session/flow+第三轮root99/99自然退出，总期限71已修；生产接入、真实企业/AD验收仍未完成 | [review-05](2026-10-04-productization-review-05-identity-spec.md)、[review-63](2026-10-04-productization-review-63-session-final-await.md)、[review-71](2026-10-05-productization-review-71-session-operation-deadline.md) |
| G4 | 独立审批/影响分析及MySQL安全适配准备包已接受，未接发布/环境/HTTP | root policy49/49；MySQL+selector41/41、真实SQL11/11、真实TLS6/6，自己的库停清。远端CI未执行，阶段未通过 | [review-06](2026-10-04-productization-review-06-governance-spec.md)、[root-101-102](2026-10-05-review-101-102-root-evidence.md) |
| G5 | 独立密钥/审计链/指标/日志与主应用+独立工具扫描准备包接受；未接服务/CLI/部署 | root扫描45/45、真实官方main37/tool9各audit已知0、默认镜像未知exit3，锁未变，未知/缺锁/越界不假成功；审计清理测试117接受，完整unit756绿。阶段未通过 | [review-07](2026-10-04-productization-review-07-operations-spec.md)、[review-124](2026-10-05-productization-review-124-tool-supply-root-acceptance.md) |
| G6 | 独立catalog/OpenAPI基础通过；现代/旧版MCP与正式目录尚未接服务 | root catalog38/38含真实validator；UI修复root24/24；这两项不代表完整G6。双官方客户端要求已核对、尚未运行 | [review-08](2026-10-04-productization-review-08-protocol-workbench-spec.md)、[review-68](2026-10-05-productization-review-68-catalog-final-read-boundaries.md)、[review-67](2026-10-05-productization-review-67-mcp-sdk-verification.md) |









