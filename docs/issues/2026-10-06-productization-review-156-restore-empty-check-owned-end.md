# Review156：恢复前检查必须真实结束并遵守总期限

## 完成标准与root实际证据

root读取152最终helper日志26/26自然20907.5739ms、自有PG停清；CLI新包13项12通过1失败，0取消/跳过、自然29695.873ms、自有PG停清，失败为新空库pg_class计数80并非0。新负向SQL未排除pg_toast系统对象；不据此认定恢复已产生半结构。日志原样保留。

更关键：assertEmptyTarget对connect、identity、counts、end每步重用完整budget，失败client.end空catch，查询失败调用不存在client.destroy再吞异常。rootinline实际typeof require('pg').Client.prototype.destroy为undefined；本机pg/lib/client.js公开end实现支持真正结束连接，不能把不存在方法的异常吞掉视作关闭。restore总操作被空库检查多次重置，且取消未传此检查，违反原107/139整体共同期限与所有失败可见要求。

新增CLI TLS负向也在admin/check/cleanup.end及connect/drop空catch，管理SQL无既定共同预算；测试自己的成功摘要不能掩盖收尾问题。tests/store-tools/helpers/runStoreTools当前error事件直接settle且仅kill计时器、缺有界real close等待，spawn失败/超时仍可能用非zero当普通负向通过。

## 授权范围与要求

- 原107同一DeepSeek实施，仅scripts/lib/pg-backup-tools.js的assertEmptyTarget及restoreDatabase必要参数/预算传递、tests/pg-backup-tools、tests/store-tools的对应helpers/新增负向；production/公共PGharness/150私有目录仍冻结。
- 空库检查接入唯一单调总期限与shouldCancel，从连接→所有查询→结束均使用当前剩余预算，取消/过期不能开始下一查询或pg_restore。真正结束有单独固定有界关闭宽限，共同宽限不能每步重置。SQL使用连接/语句/锁预算，失败后安全停止自己的在途工作。
- 不调用不存在destroy；使用安装版本实际支持方式结束自己Client，观察真实结束并有界等待。原主要失败与end/关闭失败并存且可见，不空catch、不忽略未确认结束、不把池统计/调用end本身等同完成。
- 真正本地无TLS服务上require备份/恢复失败，断言失败类别来自TLS/目标连接，不允许工具路径错误/进程超时/坏文件格式等无关失败冒充。目标结构应比较操作前后完整用户对象，排除系统对象或明确采用真实同一空库判断；不是删除防半恢复断言。
- TLS测试管理连接/connect/query/end和DROP均有界并保留失败，只清自己的目标库。用真实有效备份作为恢复输入更能证明TLS拒绝，若保留placeholder，须证明检查实际已尝试TLS且失败在native restore之前。
- runStoreTools辅助从spawn开始分开error与close观察，超时即失败并在固定宽限等待真实close；结束无确认必须明显失败而不能nonzero被普通负向吃掉。只处理自己的child，不伪造close/扩大总预算，保留原139/142要求。
- 对新增实际空库检查取消/失败/关闭及TLS拒绝验证有实质意义；不跑未变全unit/defaultPG/UI。最终相关专用整包新名日志、0fail/cancel/skip、自然退出、自有PG停清后冻结。原143正式完整Store迁移恢复仍待150集成。

## 状态

root先写后交原107扩小范围，全部路线图保持，G1未通过。26绿仅helper当时枚举，不能替代新增故障路径和原正式业务验收。

### root读取156初稿的对应核对（仍实施中）

runStoreTools初稿超时终止并等close后仍返回timedOut=true/code非零，未throw，普通负向仍可能将超时认作业务拒绝；必须明确失败而不能只附字段。其terminateStoreToolsChild把killer error与close放同一个finish，辅助计时器unref且届满resolve，不确认killer真正close；目标wait又用全新closeGrace，导致共同宽限重置。请保留从spawn观察的真实closePromise，用同一个绝对宽限确认目标与辅助结束（error不等于close），不得复制已在151修过的旧问题。cleanupTempDirs现有best-effort空catch也须可见，原156限定test helper范围已授权。

assertEmptyTarget已接入operation和取消between steps，但当前client.query参数求值会先调用query才执行step/check期限；期限检查必须在开始新副作用前，不能到promise入参创建之后才拒绝。生产工具内部connect/SQL仍须真实连接及语句超时，不仅Promise.race，主要及关闭错误同存。原154 verify-ca与verify-full的准确规则仍保持，不把更严格且不等价称完整支持。

root实际inline调用runStoreTools(['--help'],{timeoutMs:1,closeGraceMs:2000})：正常返回而非拒绝，timedOut=true/code=1/closeConfirmed=true，root命令exit0。仅自有短命测试child，证明超时仍可变成普通nonzero负向结果，不是纯静态推测。此复现不作为任何业务功能验收。

实施者修改test helper后，root对同一实际输入再次复现：returnedInsteadOfRejecting=false，明确报CLI exceeded its 1 ms test budget。此确认该超时误判复现已有变化；源码仍未冻结，不代替killer收尾、SQL/TLS及正式迁移恢复整包验收。
