# Review145：107正式入口需要的备份公共helper有界收尾修订

## 扩范围依据

root读取冻结scripts/lib/pg-backup-tools.js实际源码，142已记录runCommand超时直接settle不等close。新增入口继承这些真实缺口，单靠外层prepare-worker关闭不能达到原107子进程收尾与总预算。另发现prepare checksum HEAD/GET均无AbortSignal；实际extraction runCommand未传shouldCancel；withPrepareLock仅凭15min年龄删已有锁，finally未核对锁仍归当前PID。正式工具不能用“worker killed”掩盖这些资源。

本MD先明确必要范围，用户已授权原Goal修复，无须新业务决策。只交原107 DeepSeek实施，其他模块不动，不引入依赖。

## 新增授权文件

- scripts/lib/pg-backup-tools.js：仅runCommand/terminateChild及直接调用的预算取消传递、fetchVendorChecksum/preparePgBackupTools/withPrepareLock必要收尾与所有权部分，toolVersions共享总deadline；保持既有dump/restore事务、格式、exclusive文件、路径/下载安全校验。
- tests/pg-backup-tools/pg-backup-tools.test.js：只新增真实close/超时取消、checksum deadline、lock所有权的必要验证，原安全断言保留，不删除/skip/增预算。
- 已有107新增scripts/store-tools/tests范围继续负责正式公共CLI及跨平台本地发现，不能改生产Store/config/服务、package/lock/CI或135检查。

## 完成标准

1. runCommand从spawn分别观察error和真实close；有引用deadline与单独共同close grace，超时/cancel终止单次且仍返回失败，实际close是否确认明确返回。任何caller未知close不得启动下一副作用或清理其仍用的staging/output。同步spawn throw如实无child，异步error不充close。输出有限，失败stdout不能充成功。终止自己的直接child，若必要启动辅助killer也观察其实际close；不广泛终止外部进程树。
2. prepare共享monotonic总deadline贯穿下载、摘要读取、checksum、lock、listing、extract、版本；remaining逐步收紧而非每步重置默认。fetch HTTP携带AbortSignal及实际有限读取/重定向来源规则，超时取消不得作为普通vendor checksum unavailable继续成功；真正403仍如实available=false可继续，不编造签名。
3. extraction也传取消；自己的staging只能在相关child真实close后清理，失败原文件不覆盖，未知close保留并清晰报告。lock仅exclusive当前run持有后才能释放；不能只凭mtime认为他人锁可删除，已有未知owner锁有界失败，或确切证明dead owner与文件identity后按明确规则恢复，不误删替换锁。下载part同样仅自己的且失败可见。
4. worker收到取消/超时可主动传播清理，不靠parent瞬间kill丢失内部子进程；外层必要最终kill仍只自己的worker并如实未知内部状态，不宣布完成。完整缓存可复用，禁止重下324MB，不改系统PATH/服务。跨平台发现由107新工具实现，helper Windows缓存明确保持其平台限制。
5. dump/restore原保证保留：真实close后才返回成功，损坏dump整事务回滚，空目标拒绝覆盖，PGPASSWORD仅child env、raw secrets不输出。共同deadline包含必要server检查与versions，不用“每步有timeout”当总期限。

## 验证与顺序

先完成helper及工具源码，既有helper完整定向包+新增负向各最终一次、107正式tools负向与真实transfer最终一次，日志分开保留；不要重复unit/defaultPG/UI，root统一之后独立验证。必要真实child延迟/无效路径/取消，stub仅用于可控网络错误，不用mock close掩盖真实资源结束。报告实际版本、日志、hash及冻结范围，G1仍未阶段通过。
