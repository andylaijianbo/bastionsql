# Review149：145首轮失败与真实error/close测试前提

## 实际结果

root读取 `.cache/review/deepseek-145-pg-backup-tools.log`：24项17通过7失败，0取消/跳过，10067.90ms，自己的PG正常停止并清理。尚未验收，原日志保留新最终文件不能覆盖。失败为正常runCommand stdout字段undefined（导致实际toolVersions.trim失败及真实备份恢复失败）、checksum/lock新增验证调用未export函数，以及异步spawn error断言真实close不该发生。

## 同145范围内修订要求

1. runCommand保持原输出契约stdout/stderr/code及新真实close诊断，不能为新增字段丢旧字段；实际版本程序stdout必须保留并解析，真实dump/restore重新通过。
2. ENOENT确实会先error后真实close（root140实际已验证）。测试必须记录error与close分别真实发生及顺序，不能断言outcome绝不为close。错误后真实close可以合法确认已关闭，但spawnError仍必须存在且code非零，调用方必须失败，不能启动下一副作用。不得为了不合理测试跳过实际close事件。
3. checksum/lock测试不得因函数未export就假通过；使用真正可调用helper接口或必要局部export，仍在145范围，无生产TEST分支。故意挂起fetch可受控但真实HTTP cancel机制与真实子进程结束各自验证，不混成mock成功。
4. 当前源码仍在修改，已解决项只需在最终证据明确，不重复造改动。先稳定helper及worker调用契约再最终定向一次，历史失败完整保留，原107/143全迁移+新服务真实调用要求不变。

## 状态

先写本MD交原107 DeepSeek继续。仅145已有范围，不新增生产权限。G1未通过，管理员144/双HTTP148已固定，不再改它们。

## root当前源真实child观察（未冻结，不作完整验收）

2026-10-06 root inline Node实际调用runCommand运行自己的Node：code0、stdout7391、closeConfirmed=true、kind=close、spawnError=false，自然exit0，确认首轮stdout字段undefined目前已修。另真spawn缺失自有路径：code=-4058、closeConfirmed=true、kind=close、spawnError=ENOENT，自然exit0；这是合法真实失败后真实close，必须保留失败诊断而非断言kind不能close。未跑数据库/整helper包，不宣称真实dump/restore或全部异常收尾已通过。

root再以真实自己的Node持续interval（无文件/DB）检查100ms操作预算、1000ms收尾grace：结果code1、timedOut=true、closeConfirmed=true、kind=timeout，elapsed298ms，自然exit0。确认为失败后真实close未抹掉timeout；该直接child单一场景不代替嵌套prepare/版本/SQL/缓存清理的完整要求。

## 当前实施者新结果（尚未root独立验收）

root读取新日志 `.cache/review/deepseek-145-pg-backup-tools-final.log`：24/24，0失败/取消/跳过，19952.83ms自然结束、自有PG停清，包含真实简化备份恢复。新 `.cache/review/deepseek-107-store-tools-negatives-final.log`：9/9，0失败/取消/跳过，17837.10ms、自有PG停清。旧24/17/7与tools9/8/1日志均仍存在。此结果尚不证明正式全Store迁移/恢复新服务调用，亦不能代替root固定源独立复跑；150正在准备真实业务fixture。
