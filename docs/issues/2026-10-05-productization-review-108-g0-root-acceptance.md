# Review 108：G0主代理独立验收与G1派发

## 结论

2026-10-05接受G0当前可实现的安全底线范围：第三轮N1–N11/O1–O13及前两轮要求逐项记录在phase0-evidence，明确属于G1/G2/G4/G6的事项继续原阶段，不提前宣称企业登录、集群、多环境、正式恢复或完整MCP已通过。正式G1 review09按106/107分包执行。

## 独立验证

| 范围 | 实际root结果 | 日志 |
|---|---|---|
| 完整unit（MySQL101后，105只改数据库测试harness） | 756/756，0fail/skip/cancel，33.64秒自然退出 | .cache/review/root-unit-after101.log |
| 最终完整默认真实PG（105最新源码） | 185/185，0fail/skip/cancel，194.80秒自然退出；本次PG停并删除本次目录 | .cache/review/root-default-pg-after105.log |
| Windows/POSIX受控真实枚举helper入口 | 14/14；timeout/nonzero/signal/malformed拒绝，合法空结果通过；隔离进程，无删除 | .cache/review/root-enumeration-after105.log |
| 完整工作台 | 24/24，32秒自然退出；route stub只证明相应浏览器分支 | .cache/review/root-ui-before-g0-acceptance.log |
| 四技能隔离验证 | 专用26/26，自然118.88秒；完整正常脚本33PASS/0FAIL，自然5.92秒 | .cache/review/skills-review92-98.log、skills-normal-after98.log |

103自然退出修复、104删除前独立归属证明、105真实helper未知结果拒绝已源码复核；185项完整默认包含全部最新生命周期测试。之前22/21/1为已记录的准备超时失败，修正后的指定2项及本次完整185已通过，不删除失败历史。

## 证据边界与保留事项

- 辅助进程PID24692（Windows postgres --forkaux，创建20:02:45，父9636已不存在）root仍可观察。没有目录marker，仅时间窗口不能证明归属，也不能证明不持有文件/stdio；未停止它。实施者证据里“不持有临时目录/stdio”的表述没有独立证据，不能据此作结论。G0验收仅对已证明归属的资源与原书面marker规则，不宣称机器上没有任何PG进程。
- 先前自动审批拒绝删除的三个旧目录保持原样，不绕过审批；外国MySQL进程和既有Node/数据库进程不动。
- 真实PG datasource8/8与Store/snapshot等旧专用证据已归入185默认入口或此前独立记录；skills是隔离fixture，不是生产试点。
- MySQL准备41/41+真实SQL11/11+TLS6/6和供应链旧8/8属于后续准备；供应链93/94仍实施，正式G4/G5未验收。
- 未提交、推送、合并、发布或修改真实业务库。企业网络/身份/规模/保留/试点/真实部署选择仍集中Goal末尾。

## 下一包

G1正式09第一包以106为当前文件边界与验收标准，允许修改config/server/CLI接入；107迁移/备份待106接口稳定。主代理继续只写要求/审查/独立验证，DeepSeek V4.1 Flash实施。每个具体改动失败先写MD再派发，不由root替写实现。