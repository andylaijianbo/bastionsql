# Review144：135/138/140/141管理员竞争检查独立验收

## 完成标准与证据

原09要求多进程唯一初始admin和最后管理员跨Store竞争保护；135补真实三个功能，138/140/141要求错误与实际close分开、有界SQL/资源收尾、gate失败不新bootstrap且自然走106清理。root已核对最终源码及独立完整专用包。

`node scripts/run-pg-tests.js --embedded tests/integration/pg-identity-races.test.js`：5/5 pass，0 fail/cancel/skip，4566.97ms，自然exit0，真实PostgreSQL16.14自身停止并删除临时数据。日志 `.cache/review/root-141-identity-races.log`，before hash `.cache/review/root-141-race-before.json`。

冻结hash运行前后一致：
- test `38DDFAB6860D6B1801929F559A69134F50E3B196A9CA93F99A87977D3E30BD4C`
- preload `D2DC7D9BC874038392F7B0D4E60A0D8D0DFE585027B2B0AB0CEAE2ED46A55EEA`

## 实际覆盖

1. 两真实CLI同步到bootstrap入口，真实PG事务执行；只有一位首admin/对应token/成功审计，输家无部分账号或token泄露，两个child自然真实close。
2. 两独立Store并发降权最后两位admin，恰好一成功，失败分支无修改/审计，至少一位active平台管理员。
3. 两独立Store并发停用，同样保护最后管理员且失败分支token保留。
4. 真ENOENT子进程失败，分别记录真实error→close，确认真实close后才删自己目录。
5. 真CLI短gate从不释放，正常Error走106shutdown，真实close非零且signal null，记录close.called，无账号/token/成功bootstrap审计；测试只改preload，不修改生产。

源码核对：引用timer与实际close记录；超时后的强制关闭不会抹掉原timeout；真实statement_timeout15s、lock_timeout5s、idle-tx15s；自己的父adminPool不因child未知关闭跳过end；未知childclose保留gate/schema；Store原40s内限保持、外层45s说明真实；CLI顶层恢复180s。主要/清理错误同时可见。未对尚未真实运行的任意网络故障声明全机器无残留，也不将close.called单个标记独立当完成证明；本次真实自然close、非零失败路径与PG停清共同支持该用例。

## 结论与边界

接受本独立验收范围，135/138/140/141关闭，生产和测试冻结。保留1353/3、138失败、140对象引用断言失败及root1404/4历史。5项不替代原默认PG完整回归；136默认206枚举不含此文件，G1最终统一必须纳入本5项和107正式迁移/恢复。

G1仍未阶段通过；107/134/139/142/143正在实施，G2正式128未派。全部G0–G6原Goal保持，用户企业/业务/部署决策最后。DeepSeek终态已interrupt，未提交/推送/部署。
