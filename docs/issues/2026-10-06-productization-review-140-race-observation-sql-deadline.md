# Review140：138修订中仍需纠正的真实关闭与SQL期限

## 当前源码复审

本次复审正在写入的138测试，不修改生产，原135三项功能要求保留。

- waitForRealClose正常等待超时后kill，再等待close时直接return真实close结果，将原超时变为成功。收尾成功只证明资源结束，不能抹去已超时：确认close后仍throw原timeout，若close也失败则同时保留两项。
- 新ENOENT负向假设spawn error后永远没有真实close，断言hasClosed=false及250ms后仍未settle；Node的spawn失败也会发真实close。这项应证明error观察和close观察是两个真实事件记录，不能断言合法真实close不发生。从spawn同时观察两事件，error事件里close记录尚未设置即可证明不混淆；最终有界等待实际close并记录次序，然后安全删除自己的目录。不能将真实close改为超时以符合错误测试前提。
- createAdminPool仅connectionTimeoutMillis，queryBounded Promise.race会停止等待但不会取消数据库中仍执行的SQL。必须配置真正server statement_timeout/必要lock_timeout，配合外层期限；否则DROP或失败query还会持有pool句柄，不能用pool.end Promise.race称实际收尾。失败未确认的资源如实报告，保留原错误。
- 保持原138不靠扩大预算造绿：有界收尾值依已有Store明确close配置，新增45s外层不等于实际已取消。若需新值须说明旧值/实际依据，不能掩盖慢操作。

## 范围与验收

仍仅135新增测试/preload/证据。先完成这些修订，最终专用真实PG包一次，新日志名，失败历史保留，不重复全unit/defaultPG/UI。收尾失败不可被catch吞没，真实error与close各自观察且确认后才清理gate。root之后独立验收，G1仍未通过。

## root真实观察证据

2026-10-06 root inline Node spawn本工作区`.cache/review/review140-own-missing-executable`，没有创建文件/数据库。实际事件依次为 `error ENOENT`、`close code=-4058 signal=null`，自然退出0。这直接否定“ENOENT后close永远不发生”的新测试前提；应记录两事件独立，不模拟其中任意事件。

## 实施者138第一轮实际失败记录

root读取 `.cache/review/deepseek-138-identity-races-run1.log`：真实PG16.14，4项3通过1失败、0取消/跳过，7847.86ms，自有库正常停清。前三项原功能通过；新增负向报 `no fake close may settle ... true !== false`，实际真实close已发生。该失败证明140要求，原日志保留，不计入验收，不覆盖。
