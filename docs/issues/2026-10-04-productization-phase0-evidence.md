# Phase 0 证据表（review-66/69/73/77 修订）

## G0当前结论：root独立接受（review108）

105最新源码完整默认PG185/185、0失败/跳过/取消，自然194.80秒并停库清理，完整unit756/756、工作台24/24、skills26/26与normal33PASS。G0当前范围接受，正式G1可按106开始；企业与后续阶段边界不变。PG辅助进程24692归属未知保留，不能声称无文件/stdio；详见review108。旧待验和失败文字为保留历史，当前以上述结论为准。

## 历史运行记录（保留事实，当前结论以上方为准）

来源：`2026-10-03-gemini-mvp-review.md`（第一轮）、`2026-10-04-gemini-fix-review-and-settings-gaps.md`（第二轮）、`2026-10-04-gemini-third-review.md`（第三轮）。
状态口径：`本包通过`=可复跑测试；`代理通过`=其他代理实施且 root 独立验收；`后续阶段`=G2/G6 等；`未验收`=无独立证据。

最新 root 完整 PG（review96后）：178/178、0失败/跳过/取消，自然145.25秒，测试库已停并清理；日志`.cache/review/root-default-pg-after96.log`。专用snapshot/network30/30。实施者此前生命周期probe180秒未自然退出仍列review103，不用本次绿色覆盖故障。G0整体验收仍待会话99完整unit及退出边界复审。

最新 root 完整 unit（review99后）：754/754、0失败/跳过/取消，自然34.36秒，日志`.cache/review/root-unit-after99.log`；相关会话83/83，单文件6/6。99接受，旧75ms断言失败属于已修历史。当前G0门槛只余103退出边界核对；MySQL101/102和供应链93/94属于后续准备包，不替代阶段验收。

当前 root 工作台完整24/24，自然32.0秒（`.cache/review/root-ui-before-g0-acceptance.log`）。包括角色读取、错误展示及迟到请求隔离；route stub 项仍只证明相应浏览器行为，不宣称真实企业身份已接入。

MySQL101/102准备包root独立41/41、实际SQL11/11、TLS6/6，均0失败/跳过/取消且自有数据库正常清理；最新完整unit756/756，自然33.64秒。正式G4接入未完成，G0仍待103退出边界接受后关闭。

103后root实际自然退出probe已exit0并出现PROBE_BEFORE_EXIT（`.cache/review/root-pg-lifecycle-after103.log`）；删除前归属核对被改为删除失败兜底，104恢复原保护顺序，交付后完整默认PG独立验收。未将单个probe通过写为G0完成。

命令：`node --test tests/server/{review69-required-items,review61-strictness,runtime-input-and-pattern,authorization,phase0-completion,tls-and-retention,datasource-fault,settings-and-gaps,execution}.test.js`；真实 PG：`node scripts/run-pg-tests.js --embedded tests/integration/pg-datasource-security.test.js`。

## 2026-10-05 当前验收（review104/105，优先于历史记录）

root在104后完整默认真实PG：181/181、0失败/跳过/取消，自然193.60秒并停止本次库、清理本次目录，日志`.cache/review/root-default-pg-after104.log`。104删除前独立核对顺序恢复有效；root继而复现实际枚举helper把超时/非零结果当[]的遗漏，写105补原未知状态要求，不能由181绿覆盖此缺口。

105实施中root隔离真实helper负向14项全部成立（Windows与POSIX受控结果），超时/非零/信号/异常输出均拒绝，成功空结果正常；无实际进程或目录删除，日志`.cache/review/root-enumeration-after105.log`。实施者专用曾22/21/1：第19项原生停止准备1500ms超时，已要求分开准备与marker拒绝，不放宽错误断言；等待修正交付及root一次最终默认全套。

既有完整unit756/756、工作台24/24、skills专用26/26及normal33PASS仍有效。G0尚未整体验收，正式G1 09拆106启动/CLI与107迁移/备份，均未派发。供应链93/94为独立后续准备包，当前第二DeepSeek实施，不能代替G0/G5验收。

## 第一轮 P0/P1（标题按原文）

| 编号 | 原文标题 | 状态 | 证据 |
|---|---|---|---|
| P0-1 | 管理 API 默认管理员身份 | 本包通过 | `authorization.test.js`（需 token 才能访问 /manage） |
| P0-2 | 请求体冒充身份（自审批绕过） | 本包通过 | `security-regression.test.js` test 2（header/body 身份不影响认证）、`authorization.test.js` |
| P0-3 | 管理接口缺少角色授权 | 本包通过 | `authorization.test.js` A01 组（角色+资源范围） |
| P0-4 | 管理 API 的 CORS `*` | 本包通过 | `third-review-gaps.test.js` test 9（`cors.enabled=false` 时 /svc 无 CORS 头）与 /manage CORS 相关断言；test 16 是 TLS 非回环用例，不作为 CORS 证据 |
| P0-5 | 数据源执行是 mock | 本包通过 | 真实 PG `pg-datasource-security.test.js`（有界读取/只读 SQLSTATE） |
| P0-6 | Store 只有内存实现、凭据明文 | 本包通过 | `sqlite-store.test.js`（密文落盘）、`store-contract/sqlite` |
| P0-7 | CLI `propose` 不连接服务器 | 本包通过 | `cli/server-cli.test.js` |
| P0-8 | Pilot 证据文档不实 | 本包通过 | 原不实文档已重写为可复跑证据（`docs/superpowers/specs/2026-10-03-pilot-completion-evidence.md` 与 Phase 0 证据表） |
| P1-1 | 审批模型错误 | 本包通过 | `publication.test.js`（多规则/角色审批） |
| P1-2 | 角色字符串不一致 | 本包通过 | `kernel/roles.js` 统一常量 + `authorization.test.js` |
| P1-3 | Rollback 风险评估失效 | 本包通过 | `publication.test.js` P1-3 / `security-regression` test 17 |
| P1-4 | 定义 hash 不规范 | 本包通过 | `kernel/hash.test.js`、`publication.test.js` hash/审批绑定 |
| P1-5 | Propose 未执行消费必填项校验 | 本包通过 | `publication.validateConsumable` + `review69-required-items.test.js`（非法定义拒绝） |
| P1-6 | 激活时的冲突与 Stale | 本包通过 | `publication.test.js` P1-6、`route-contract.test.js` |
| P1-7 | Kernel 本地流程遗留 | 本包通过 | `cli/server-cli.test.js` 第 7 步（restore-draft） |
| SQL 分析 | 正则误报 | 本包通过 | `settings-and-gaps` T14、`kernel/sql-analysis.test.js` |
| Execution Service | 参数/enum/pattern | 本包通过 | `execution.test.js`、`review69-required-items.test.js`（BOOLEAN 绑定/共享定义校验） |
| HTTP 通道 | H1 路由模板等 | 本包通过 | `route-contract.test.js`、`http-integration.test.js` |
| MCP 通道 | protocolVersion/通知/工具 | 部分：基本 auth/202/listChanged 如实已通过；SSE/version/list_changed 通知 → G6 | `authorization.test.js` MCP 组 |

## 第二轮 A/B/C 与设置/遗留（标题按原文）

| 编号 | 原文标题 | 状态 | 证据 |
|---|---|---|---|
| A1 | `/manage/apis/:id/debug` 可对任意数据源执行任意 SQL | 本包通过 | `settings-and-gaps` T3；`authorization.test.js` review-66 debug 组（服务端定义 + 实例 HMAC + 同事务） |
| A2 | 角色检查没有“团队/资源范围” | 本包通过 | `support.isApiVisibleToActor`、`authorization.test.js` A01、`settings-and-gaps` T16 |
| A3 | 角色匹配用模糊字符串，`platform` 判断 `includes("platform")` | 本包通过 | `settings-and-gaps` T5（`platform-viewer` 不授予 platform-admin） |
| A4 | 读取类路由无角色限制、写入类有“自带角色”漏洞 | 本包通过 | `http` 各路由 `checkRole`；`authorization.test.js`（reviewer 不能 activate/debug/propose） |
| B1 | 服务器默认仍是内存 Store，SQLite 没有接线 | 本包通过 | `server/index.js` store 选择 + `config-secrets.test.js`（显式 sqlite 不被 test 环境降级） |
| B2 | `NODE_ENV` 未设置时使用公开的默认密钥 | 本包通过 | `store/crypto.js`（无默认回退）、`config-secrets.test.js`、`cli/server-secrets-cli.test.js` |
| C1 | 生产代码里内置 Mock，且优先于真实 PG | 本包通过 | `datasource` 已移除 mock 入口；`phase0-completion.test.js`（未登记 datasource 即使 adapter 有表也拒绝） |
| C2 | PG 集成测试被跳过 | 代理通过 | 真实 PG harness 与 `test:integration` 严格模式（PG 代理）；本机 `--embedded` 8/8 |
| S1 | 服务器启动与配置 | 本包通过 | `config.js` 严格校验、`cli/server-cli.test.js` |
| S2 | 首个管理员引导（bootstrap） | 本包通过 | `cli/server-secrets-cli.test.js`、`phase0-completion.test.js`（account.bootstrap 审计） |
| S3 | 账号/团队/角色管理 | 本包通过 | `settings-and-gaps` T14、`authorization.test.js` |
| S4 | Author token 管理 | 本包通过 | `third-review-gaps` test 1/2、`authorization.test.js` N1 |
| S5 | 数据源管理 | 本包通过 | `third-review-gaps` test 5/6、`datasource-fault`/`datasource-security-net` |
| S6 | 治理策略设置 | 本包通过 | `config-secrets.test.js`、`phase0-completion.test.js`（settings 生效值） |
| S7 | 环境（dev/test/prod） | 部分（G4） | 已实现：实例 env 决定 dev 旁路（`runtime-input-and-pattern.test.js`）；**多环境隔离的完整落地属 G4**，不能用 process.env 旁路代替 |
| S8 | 管理操作审计 | 本包通过 | `transaction.test.js`（审计同事务）、`authorization.test.js`、`phase0-completion.test.js` |
| S9 | 数据保留与备份 | 部分（G1） | 保留清理已有证据（`tls-and-retention.test.js`）；**正式备份/恢复属 G1（review-09）**，retention 与 15 项简化表不能代替正式备份验收 |
| S10 | 工作台服务器模式/设置页 | 代理通过 | root 独立 UI 24/24（前端代理实施） |
| R1 | MCP protocolVersion/通知/工具 | 部分：基本 auth/202 与 listChanged 如实 → 本包通过；完整协议 → G6 | `authorization.test.js` MCP 组 |
| R2 | 技能文件 publish-review 措辞 | root独立通过（文本与隔离验证脚本） | root实际文本核对；88/92/98专用26/26，normal33PASS/0FAIL，实际故障阶段/端口停止/文件保护/本次目录收尾，边界为隔离fixture，不宣称生产Store或企业试点 |
| R3 | SQL 分析仍用正则 | 本包通过 | `settings-and-gaps` T14（tokenizer 剔除字面量/注释） |
| R4 | approve/rollback 比较类型 | 本包通过 | `publication.test.js`（proposer/reviewer 字符串比较与 hash 绑定） |
| R5 | execution enum 比较过宽 | 本包通过 | `review69-required-items.test.js`（enum 与类型一致）、`execution.test.js` |
| R6 | pattern ReDoS 防护易绕过 | root独立本包通过 | `kernel/safe-pattern.js`、`review61-strictness.test.js`、`runtime-input-and-pattern.test.js`、`review77-pattern-class.test.js`；root 39/39与完整unit742/742已自然退出，接受有限语法边界 |
| R7 | revoke 无审计与存在性检查 | 本包通过 | `transaction.test.js`、`third-review-gaps` test 1、`authorization.test.js` |
| R8 | 本地 Kernel 输出标注 | 本包通过 | `cli` 输出与本地流程测试（`cli/*.test.js`） |
| R9 | 跳过测试/CI 策略 | 代理通过 | 严格 integration 与 CI 由 PG 代理负责；本机 PG 8/8 无跳过 |

## 第三轮 N1–N11 / O1–O13（标题按原文，此前表已核对）

| 编号 | 状态 | 证据 |
|---|---|---|
| N1 token 吊销仅 id | 本包通过 | `authorization.test.js` N1 |
| N2 角色/团队取账号现值 | 本包通过 | `third-review-gaps` test 2 |
| N3 owner 精确匹配 | 本包通过 | `third-review-gaps` test 3 |
| N4 API id 校验+审计 | 本包通过 | `third-review-gaps` test 4 |
| N5 datasource PATCH 保凭据 | 本包通过 | `third-review-gaps` test 5 |
| N6 主机白名单/驱动字段 | 本包通过 | `third-review-gaps` test 6、`datasource-fault`、`datasource-security-net` |
| N7 配置生效 | 本包通过 | `config-secrets`、`phase0-completion` |
| N8 SQLite 迁移/WAL/不可变 | 本包通过 | `third-review-gaps` test 12 |
| N9 生产不依赖 tests/ | 代理通过 | 契约文档问题由他方修复，third-review test 13 现通过（root 复核） |
| N10 PG 集成 | 代理通过 | 真实 PG 8/8（root 独立）+ Store 56（root） |
| N11 工作台 | 代理通过 | root 独立 UI 24/24 |
| O1 账号白名单/最后管理员 | 本包通过 | `settings-and-gaps` T14 |
| O2 审计递归脱敏 | 本包通过 | `settings-and-gaps` T11 |
| O3 审计与业务同事务 | 本包通过 | `transaction.test.js` |
| O4 认证失败审计与限流 | 本包通过 | `authorization.test.js` A06 组、`phase0-completion.test.js`（窗口恢复/告警）；单进程，G2 接共享 |
| O4 其它审计（datasource.test/debug/bootstrap/account.disable） | 本包通过 | `settings-and-gaps`、`authorization.test.js` review-66 debug 组、`phase0-completion` |
| O5 /readyz 不泄露 | 本包通过 | `settings-and-gaps` T13 |
| O6 bootstrap 先校验密钥 | 本包通过 | `cli/server-secrets-cli.test.js` |
| O7 非回环无 TLS 拒绝 | 本包通过 | `tls-and-retention.test.js` |
| O8 dev 旁路严格本地+实例 env | 本包通过 | `runtime-input-and-pattern.test.js` |
| O9 settings storeType | 本包通过 | `settings-and-gaps` T11 |
| O10 MCP 基本 auth/202 | 本包通过 | `authorization.test.js` MCP 组；完整 SSE → G6 |
| O11 SQL tokenizer | 本包通过 | `settings-and-gaps` T14 |
| O12 限流单进程边界 | 后续阶段 | G2 |
| O13 bindings 查询白名单 | 本包通过 | `review61-strictness.test.js` O13 断言 |

## root 最新独立回归（2026-10-05，优先于较早待复核文字）

- skills88/92/98最新root独立26/26、0失败/跳过/取消，自然118.88秒（`.cache/review/skills-review92-98.log`）；正常脚本33PASS/0FAIL自然5.92秒（`.cache/review/skills-normal-after98.log`），含hash guard与真实ECONNREFUSED/自有目录清理，R2脚本包接受。较早24/21/3、32缺guard均为已修历史。
- 最新完整unit750项、749通过、1失败、0跳过，自然34.47秒（`.cache/review/unit-current97.log`）。旧MySQL pool失败已修，剩余会话总期限测试TIMEOUT已正确返回，只在严格75ms墙钟断言失败，review99待修。MySQL+selector35/35已独立通过，不等于TLS整体通过。

- 82/91交付后的最新默认PG：173项、171通过、2失败、0跳过，自然168.53秒，停库与本次目录清理成功（`.cache/review/default-pg-review91.log`）；快照checkout总期限错误契约及network故障准备期超时写review96，尚未验收。memory/SQLite snapshot最新39/39自然19.23秒。实施者173/173单次结果不替代root失败。

- review73/77参数与字符类实际入口测试39/39、0失败/跳过，自然退出；原字符类差分已修复，R6此次独立包接受。
- `npm run test:unit`完整742/742、0失败/跳过，34.65秒自然退出；日志`.cache/review/unit-after-review77.log`。此前678项19失败是已修前历史结果。
- `node scripts/run-pg-tests.js --embedded tests/integration/pg-datasource-security.test.js`真实PG16.14：8/8、0失败/跳过，4.11秒测试、自然退出、停库与本次临时目录清理成功；日志`.cache/review/pg-datasource-after-review77.log`。
- `npx playwright test`完整24/24，43.2秒自然退出；包含route stub的样例仅证明浏览器分支，不伪称企业端到端；日志`.cache/review/ui-after-review77.log`。
- R2技能文本符合，但自动化脚本root此前实际13通过1未验证、退出2；review76完整四技能/取消/并发仍待独立复审，故G0尚未整体验收。G1快照107虽绿仍因root新增实际复现review80未接受；不以其模块状态替代G0阶段判断。

未验收清单（不做“其余通过”式收尾）：
- 429停止后的root最新（优先于旧回归）：完整unit749/748pass/1fail，唯一失败为未交付MySQL83 pool身份；默认PG172/170pass/2fail（0skip），新快照deadline-contract同期等待/收尾缺陷91；单独PGsnapshot24/24与memory/sqlite39/39绿不能替代默认门槛。R2追加88专用24/21pass/3fail，worker阶段未转发/summary匹配及端口timeout假阳性92，未验收。各自然退出且PG正常停库清理。尚未宣布G0通过，也没有进入正式09。
- 最新review83/84优先：默认MySQL31/30pass/1既有skip自然退出已接受测试选择79；skills20/20与脚本29PASS仍有实际入口缺口84，R2未接受；snapshot113/113仍待82。待源码稳定运行默认PG全套，不能以选定8项代替。MySQL TLS/pool/deadline83属于预备模块，不作为G0已完结证据。
- G0完整unit/手选PG数据源/UI已由root复跑通过；R2技能脚本root29PASS及tests17绿，但真实路径/调用记录接口读错造成空检查通过、总预算未接步骤，review81继续补原76。新MySQL测试被PG默认glob误选还由review79修正，稳定后须运行默认PG全套，不能用手选8/107代替默认入口与CI门槛。因此G0尚未整体通过。
- 后续阶段：G2 共享限流、**G1 正式备份/恢复**（review-09）、G4 多环境隔离、G6 完整 MCP 协议（SSE/version/list_changed）。
- review-73 项（均有入口证据）：`\b`/`\B`/`\0` 拒绝、`^/$` 仅首末为锚且非锚位置拒绝、`\^`/`\$` 与类内字面量语义按标准；DATE 合法日历（含闰年）且非法值在 SQL 前拒绝；INTEGER/UUID/DATE enum 逐型校验；`kernel.collectMessages` 接入共享 `validateParamDefinitions`。证据：`review73-parameter-contract.test.js`（语义矩阵/枚举/日期）、`review73-entry-evidence.test.js`（**真实 kernel validate、CLI api validate、execute 与 HTTP 入口，DATE 注入 adapter 断言 SQL 调用数 0**）。
