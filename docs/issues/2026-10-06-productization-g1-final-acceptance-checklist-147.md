# G1最终验收核对表147（原范围不缩减）

## 完成标准

### 2026-10-12 最终判定（183，优先于以下历史状态）

G1全部当前本地验收门槛通过，详见review183。root完整默认PG当前19文件217/217（191923.5727ms）、0fail/cancel/skip/todo、自然exit0、自有PG停清、排序全部源码hash前后相同；包含完整main5项、管理员竞争、双服务及三Store契约。unit756/756、UI24/24与工具31/TLS5/CLI14、比较7均有当前独立日志。迁移正负、真实恢复后调用及全历史内容已实际通过。原错误历史保留；企业与正式部署环境不冒称验收。现可按182派发G2，整个G0–G6目标仍在执行。

### 2026-10-12 当前检查（179/180，优先于下表历史状态）

- 工具/helper/TLS已在179由root独立接受：31/31、5/5、14/14全部自然通过，固定9文件hash相同；直接实际pg_class在途取消也确认后台查询结束。
- 当前完整unit756/756与工作台24/24自然通过，生产与unit154文件逐路径hash相同。不是迁移验收，后续只变测试比较时不重复不变生产检查。
- 179完整main首次5项3/5，JSONB对象键序比较与旧拒绝文字两处失败，180限定修订正在原173单一DeepSeek执行。完整迁移恢复仍待成功与root独立结果。
- root实际最终默认PG入口已记录root-g1-final-pg-enumeration.json：19文件，包含pg-identity-races、pg-store-transfer、pg-store-cluster、三个Store契约及原完整枚举。此时仅记录名单，尚未运行最终默认，不用旧206替代。
- 工具/生产/sharedhelpers/runner/package/locks/CI保持冻结，180仅明确解冻compare.js/新compare.test.js及main拒绝文字。G1仍未阶段通过。

由原产品路线图Phase1、review02/09/106/107逐项核对。只有下面全项有当前源与root实际结果，才可更新Goal G1完成框并派G2正式128。所有未知/间接证据均当未完成，不用部分绿色替代阶段门槛。

| 原要求 | 现有实际入口/证据 | 当前判定 |
|---|---|---|
| 正式默认PG、缺URL拒绝、strict配置/预算、每实例密钥、SQLite显式试点 | 106/112/114/118/119生产；root unit756、启动21与136默认206；配置/CLI冻结 | 已有本地证据，阶段最终固定源复核 |
| 完整13集合Store契约、deep-copy、duplicate/filter/order、嵌套/rollback/未提交隔离 | tests/store-contract三个真实backend同contract；默认PG runner实际包含store-contract，不缺PG即mock | 旧136整枚举已覆盖，最终默认统一必须仍包含 |
| 版本有序、并发迁移、未来版本拒绝、失败DDL/version撤回 | pg-store-migrations/readiness/resilience；136旧默认206 | 旧证据保留，最终默认统一 |
| release/audit/invocation数据库不可普通改删、受控retention可执行、引用/密文 | pg-store.test.js真实SQL；snapshot/contract | 旧证据保留，正式工具不得倒退 |
| A发布B真实HTTP调用、两个候选并发一胜另一409、跨实例审计失败撤回 | pg-store-cluster.test.js root读到真实双listen/fetch/PG；146补关闭失败检查 | 148 root独立4/4接受146本范围，最终默认仍纳入 |
| 跨进程唯一首admin、最后管理员跨Store降权/停用保护 | 135/138/140/141，144 root最终5/5自然4.567秒、hash固定 | 本独立范围已验收，生产未改 |
| CLI真实PG start/bootstrap/restart、ready实际版本、初始化/取消关闭 | pg-server-startup21、106真实端口冲突与信号检查、136 | 旧证据已确认，最终默认仍包含 |
| SQLite只读一致完整导出、源db/WAL不变、预算/密文/历史>100 | 133独立10/10、快照39/39、unit756 | 只读函数范围验收，不是公共CLI全程硬期限 |
| 公共migrate完整合法业务关系/全部内容、重加密/同key、错key/非空/future/取消无半导入、新服务真实业务调用 | 107/134/139/143正式工具与新transfer | 实施中，数量+两表内容不充分，必须独立实际运行 |
| 全Store pg_dump→全新空库restore→新服务读取与真实业务调用、原库不变、坏dump无半结构、不覆盖已有备份 | 107正式pg-store-transfer，不沿用旧15项简化表演练 | 实施中，尚未root验收 |
| 跨平台本地工具发现、真实版本兼容、env-only密码、文件exclusive/敏感权限/key分离恢复说明 | 107/142新工具、中文手册、ADR0026修订 | 实施中，Windows实际验证与其他系统边界分开 |
| 全程共同预算/真正child close、所有失败收尾可见、缓存锁/part/staging所有权 | 139/142/145备份helper限定修订 | 实施中，worker close不能替代其内部child结束 |
| 现有完整unit、默认PG（包括新增135/transfer/146）、三个Store契约、工作台 | 133与136旧结果、启动119 UI24；最终阶段统一需新入口名单和实际输出 | 未执行最终阶段统一验收，不引用旧206覆盖新测试 |

## 最终执行与判定规则

1. 等107/145与146源码/证据冻结，先root质量复审与各专用真实整包；实际缺口先MD再同模型修。
2. 明确最终默认枚举含pg-identity-races、pg-store-transfer、pg-store-cluster及原全部文件，保留实际数量、0skip/0cancel、自然exit、自己的PG停清、hash前后。
3. 完整unit/UI及契约按当前改动影响统一核对，不在不变源上无原因重复；若最终明确门槛需跑则各一次。任何失败不能回写为通过，也不能删断言/skip/加预算掩盖。
4. 所有操作仅隔离测试库/目录；未证明归属的旧进程与保护目录保留。无提交/推送/正式部署。本地能力不冒充企业容量/合规/试点。

## 当前状态

G1未阶段通过；G0已接受，G2–G6原范围仍未阶段验收，128未派。144只关闭管理员独立范围；146已独立接受148，107/145仍DeepSeek实施，全部业务/环境决策最后。

## root核对默认入口实际范围

root读 scripts/lib/test-selection.js 的 DEFAULT_PATTERNS.POSTGRES：只含 integration、store-contract、test-runner-selection。新增 pg-identity-races 与 pg-store-transfer 位于integration，会自动进入最终默认；tests/pg-backup-tools、tests/store-tools、tests/store-snapshot 不在默认模式。最终必须分别保留helper专用、公共tools负向与只读/快照已接受证据，不能把一个默认PG全绿称所有工具负向已跑。runner/package仍冻结，无需为证明完整性扩改默认选择。
