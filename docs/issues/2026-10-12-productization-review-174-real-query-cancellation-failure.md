# Review174：独立真实SQL期限与操作中取消均未通过

## 权威证据

root实际定向命令：

`node scripts/run-pg-tests.js --embedded --test-name-pattern="an in-flight emptiness|a cancellation that arrives" tests/pg-backup-tools/pg-backup-tools.test.js`

保存日志.cache/review/root-169-inflight-current.log；2 tests，0 pass，2 fail，0 cancelled/skipped，50890.256ms，自然exit1，own PG16.14停清。deadline用例25678.6202ms，mid-operation cancel用例24961.7939ms；都拒绝断言：cancel request exceeded its deadline，实际取消没有确认完成。

before/after JSON中helper hash均DEAC55292E4531AEC9AC429E50F297E117E98944CDF4D8511717BF2AED4B029C，test均D43837540A8995DBCC3C9967304B31F3DF706D78EADB2B623ED6687AC093D9EB。2026-10-12 root重读原日志/JSON与当前文件，不把旧28/13通过覆盖这些失败，不因代码注释声称改用pg_proc锁就已经解决。两项仍真实自己隔离PG，不能取消或改成fake场景。

## 后续工具实施要求（排队，不与173同时恢复）

1. 先定位实际主counts与辅助cancel请求各自的backend、state/wait_event与原SQL promise是否settle。当前锁pg_proc后新管理SQL解析/执行是否也受锁阻挡，须用实际输出验证；不能只改变catalog锁名称或sleep时长期待通过。
2. 真实自己查询到期/运行中取消必须有界结束，目标连接close不替代服务器query终止。原161/163同一单调关闭grace保持，到期不补Math.max(50)余量，不再开始新副作用；后台SQL/辅助管理连接未确认结束的所有错误附主错误。
3. 若管理SQL本身无法执行，修复取消机制或事先准备真正安全且自己拥有的取消通道，使actual server query可终止，不把问题藏为检查失败后后台继续执行。任何driver/protocol API先读安装版本与官方说明，不猜不存在的destroy；TLS策略、密码/取消秘密不降级不回显。改变必要原helper仍原166/169范围，不碰正式Store或共享PGharness。
4. 原pg_class受锁场景也保留真实边界证明；catalog/管理连接自己无法工作的负向有界失败并保证原查询生命周期结束，不换容易的mock。运行中取消只在观察本次真实counts active/Lock之后触发；原SQL结果转发真实，不fake query/close/exit或删断言/skip/扩大预算。
5. withBlockedEmptiness的rollback、observer/blocker end、cluster.stop每个失败可见，同时保留主错误身份并继续关闭其他自有资源；已有主错误时不能忽略新错误。真实own backend确认查询不能泛匹配其它任务并误操作别人。
6. 固定源后新场景定向一次，再受影响helper包一次新名；原失败日志不覆写。TLS158真实公共require/verify-full成功、新空库restore实际内容、verify-ca IP与verify-full IP准确区别、wrongCA/hostname拒绝和无半结果仍必须完成，参数capture不代替实际验证。

## 范围与状态

只原工具范围：scripts/store-tools/**、tests/store-tools/**、scripts/lib/pg-backup-tools.js、tests/pg-backup-tools/**、tests/store-tools-tls/**与对应工具说明/ADR0026必要范围及证据。173 main/private、接受fixture、生产/共享helpers/harness/runner/package/locks/CI冻结。

当前仅173单一DeepSeek恢复，174暂排队，避免同时请求触发429。root可以独立读源/实际实验；实现仍按授权DeepSeek方式，新的建议先MD。G1未通过，全部G0–G6目标保持，真实企业/业务/部署决策最后。

## root新增真实候选机制试验（仅诊断，不是实现验收）

日志.cache/review/root-174-prepared-cancel-catalog-lock.log，2026-10-12。root创建自己新隔离PG及三个真实Client；在锁前建立管理连接并预热自己的命名prepared取消/观察SQL，取消目标始终为自己真实main backend pid。另连接实际BEGIN/LOCK pg_proc ACCESS EXCLUSIVE，main真实SELECT count(*) FROM pg_proc；管理查询实际观察state=active、wait_event_type=Lock后才发prepared取消。

取消实际返回true，原SQL promise真实拒绝57014，随后实际backend state=idle/wait=Client，总11ms。所有自己的连接end，持锁连接ROLLBACK，自有PG.stop成功，命令自然exit0。没有mock SQL结果、结束事件或source编辑。说明提前建立并准备真实自有通道是可验证候选方向，原新建辅助SQL受锁超时不必靠放宽预算解决。

仅证明此隔离pg_proc场景与实际读查询，尚未证明完整assertEmptyTarget、pg_class变体、错误收尾、共同预算、require/verify-* TLS或正式备份恢复。后续工具实施可据此验证最小修复：初始化阶段有界创建/准备自有管理通道，在同一操作总期限与关闭grace内管理两个真实连接，只有自己backend可取消，不能预备步骤无限等待/泄露秘密或假定所有TLS已验证。原161/163及158全部要求仍须真实通过。此时仅173实施，174继续排队。

## root补充实际pg_class与严格TLS候选通道证明

新日志.cache/review/root-174-prepared-cancel-pgclass-strict-tls.log。root使用自己新隔离SSL PG，复制已有fixture证书至本次私有目录；从instance.url在诊断内存合法解析真实userinfo（没有改仍错误的fixture.password）。三个实际Client均连接localhost，rejectUnauthorized=true与明确正确CA；实际pg_stat_ssl返回ssl=true/version=TLSv1.3。管理取消/观察命名SQL在锁前建立并预热，取消目标仍仅为自己main pid。

持自己pg_class ACCESS EXCLUSIVE真实锁后，自己的SELECT count(*) FROM pg_class实际观察active/Lock；prepared取消true，原SQL实际拒绝57014，观察backend idle/Client，耗时3ms。所有连接end、持锁ROLLBACK、自有TLS PG.stop成功；证书目录绝对路径确认在本次temp根内且为自有前缀/非link后清理，没有触碰旧目录。命令自然exit0。此实际完成先前pg_proc候选以外的pg_class+严格证书校验诊断，证明不用削弱TLS或放宽取消期限也有可行方向。

不声称现有assertEmptyTarget已修：helper还是之前两项失败的源；private TLS fixture密码仍未修改，公共require/verify-ca/verify-full backup→restore、wrongCA/hostname负向和完整迁移仍待后续实施/验收。root仅做inline实际诊断，无实现或测试文件改动；当前仅173实施，174继续排队。

## root实际verify-ca与IP行为缺口

新日志.cache/review/root-174-verifyca-ip-mapping.log：自有新TLS PG、证书SAN为localhost、实际IP连接。现有sslOptionsForClient(verify-ca,正确CA)拒绝ERR_TLS_CERT_ALTNAME_INVALID；控制连接仍rejectUnauthorized=true、正确CA且只关闭hostname校验，实际成功TLSv1.3；相同控制设置换真实无关CA则拒绝UNABLE_TO_VERIFY_LEAF_SIGNATURE。自己的每个Client end、自有PG.stop及确认归属的新证书目录清理，命令自然exit0。没有改实现/test源码。此证明可保持证书链验证而准确区分verify-ca/verify-full，不需退到rejectUnauthorized=false。

root读取私有TLS verify-ca用例，当前restore断言允许code0或could not be reached并仍断言对象0，等于把真实功能失败写成可通过，成功恢复反而会有对象而失败。后续174必须改为正面backup与restore都真实exit0并验证恢复的实际行/对象；原verify-full-IP与wrongCA负向保留真实拒绝，无artifact/半结构。不能把libpq/Node差异备注当作实现目标完成。require+显式CA同构路径也按原154准确CA验证语义核对。TLS fixture从instance.url合法取密码的修复仍必须先做；本次root诊断内存纠正不等于已改该fixture。
