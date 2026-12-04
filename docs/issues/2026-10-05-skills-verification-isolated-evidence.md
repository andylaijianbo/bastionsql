# 证据：R2 技能检查脚本的隔离运行（review-74 / review-76）

2026-10-05。执行者：DeepSeek V4.1 Flash。范围：`scripts/e2e-verify-skills.js`、`scripts/lib/skills-verification.js`、`tests/skills-verification/**`。未改动 auth/provider、core、CLI、Store、package、前端；其他代理的 core/backup/MySQL 改动未被触碰。

## 已完成

- 每次运行自建独占 temp 目录（workspace + SQLite 文件 + fixture 账号 + 动态回环端口），不连 4174、不打开真实工作区 `dataapi.sqlite`、不改既有账号／锁／定义。
- CLI 以本进程可执行档的绝对路径、cwd 与 `--workspace` 指向测试 workspace 运行。
- 所有 spawn／fetch／listen／close 均有总期限与 `finally` 收尾；运行结束只删除本次 temp 目录（含越界路径拒绝），并在前后对真实文件做 sha256 守卫。
- 四个技能的规则直接读 `.agents/skills/*/SKILL.md` 并断言（只读）；publish-review 明确断言 agent 只能 propose、禁止 approve/activate/rollback。
- publish-review 以隔离 server 实跑：模拟作者 propose → 自己 approve 被 403 `SQLAPI_SELF_APPROVAL` 拒绝 → 另一模拟 reviewer 批准 → 显式模拟 platform-admin 激活 → 无凭证 approve 被 401 拒绝；fixture 定义明确标注为 verification fixture。
- author-sql-api 在隔离 workspace 实跑：init → lock acquire → 他人 acquire 冲突（`SQLAPI_LOCK_HELD`）→ release → 无锁写入被拒（`SQLAPI_LOCK_REQUIRED`）。

## 命令与结果

| 命令 | 结果 |
|---|---|
| `node scripts/e2e-verify-skills.js` | PASS 33、FAIL 0；退出码 0（外层 supervisor 模式） |
| `node --test "tests/skills-verification/*.test.js"` | 25 项、25 通过、0 失败、0 跳过、自然退出 |

真实文件守卫：运行前后 `.agents/skills/*/SKILL.md`、`studio.yaml`、`studio-server.yaml`、`dataapi.sqlite`（存在时）的 sha256 未变。

## review-76 增补

- debug-run 改为在隔离 workspace 写入 fixture 定义后跑真实 CLI：无锁可执行（kernel.debug 为 CLI 样本，输出明确标注为 CLI sample，不代表真实业务库）、`--field` 指定 Denied 字段回 `SQLAPI_FIELD_DENIED`、执行不改动 definition/head/lock 文件。
- governed-consumption 全流程实跑：注入 fixture `datasourceAdapters.postgresql`（仅脚本注入，不改生产注册入口）→ propose/approve/activate → 注册 consumer → 签发凭据 → 最小权限 binding → 真实 HTTP `/svc/...` 调用（默认投影省略 Denied 列）→ `fields=` Denied 回 403 → 未认证回 401 → MCP `tools/list` → 撤销凭据后再调用被拒；校验秘密不回显、调用记录不含原始参数。
- 取消为真实取消：子进程超时会被 kill 并回收；fetch 的 header 与 body 读取共用同一 AbortSignal；总期限为单一绝对 deadline；`finally` 待 server/store 停止后才删除本次目录。
- 不再修改 `process.env`：每次运行构造独立 env 快照并显式传给 CLI 与 server。
- 专用测试新增：挂起 CLI 被 kill 回收、停滞 body 被 abort、慢但有限的 body 正常完成、未注册目录拒绝删除、脚本源码不得写 `process.env`、两个完整脚本并发运行（workspace/DB/port 不串用、均退出 0）。

## 未验证（不宣称）

生产三 Store、企业租户、真实业务库与试点数据；CLI 样本行为与注入 adapter 不等同真实 SQL 执行。

## review-81 修正

- Debug guard 改读真实 bundle 布局 `workspace/apis/<id>/{api.yaml,query.sql,params.yaml,fields.yaml}` 与 `.state/`，以文件名集合＋逐文件 sha256 前后比对（含存在性值），并要求至少四个定义文件与 state 目录存在；空集合不再可能通过。
- 保密/调用记录改读真实 `store.invocations`／`store.auditEvents`：要求本次 consumer／api 的非空记录、`paramHash` 存在、原始参数值与 rawSecret 不出现；读取失败或记录为空一律 FAIL（不再有空数组默认通过）。
- 单一总 deadline 以单调时间计算，并实际接到 CLI（`timeoutMs`=剩余预算＋`signal`，超时 kill／reap）、HTTP（剩余预算＋`AbortSignal`，含 body）、server construction／listen／seed／工作回调用与 cleanup；进入下一步前 `deadline.check()` 拒绝已过期，不再用 `Math.max(...)` 把预算加回。
- `jsonFetch({signal, timeoutMs})` 修好：永远自建 controller，本次 timeout 与外部 signal 先到者都会取消；外部 signal 不再使短预算失效。
- 专用测试新增：短总预算不被多个步骤累加（注入 2s 前置延迟、1.5s 预算 → 退出 1 且有界收尾）、注入一条原值泄漏的调用记录使保密断言转红（退出 1）、`timeoutMs=5` 搭配未取消的外部 signal 仍在 60ms 内取消（真实 80ms 响应 server）、挂起 CLI kill／reap、并行两个完整脚本仍不串用资源。

## 备注

输出已去掉笼统的“all skills 100% verified”表述；脚本只声明这是隔离 fixture 的检查结果，不代表真实业务库、企业试点或正式共享会话。R2 技能文本本身未改动。

## review-84 修正

- 改为真正的 supervisor／worker：默认执行建立并 own 本次 temp 目录，worker 在独立子进程中做隔离工作；supervisor 以总期限（＋cleanup 预算＋2s 缓冲）为硬上限，逾期即 kill 并 reap worker，涵盖没有取消 API 的阶段（含 createStudioServer、listen、seed、close）；目录只在 worker 进程结束后才删除，不再以 isolation.stopped 旗标代替实际停止。
- selfApprove 除 403 外另核 SQLAPI_SELF_APPROVAL；Debug 增加「他人持锁仍可读取且锁未被改」与「--json 默认投影不含 Denied 栏」两项断言；guard 改为已存在／新增／删除／变更四态比对（含仓库 apis/ 目录清单与 MISSING 标记）。
- worker 内 withServer 的 construction／listen／seed／work／close 皆以总期限剩余预算执行；cleanup 使用独立明确预算。
- 专用测试改为：run 中 hang（worker 被 supervisor 于总期限 kill／reap，退出 1、有界）；close hang（worker close 超出 cleanup 预算后回报 FAIL，supervisor 待进程结束才删目录）；短总预算不被逐步骤累加；泄漏注入使保密断言转红。

## review-88/92 修正（阶段证据与端口证明）

- worker 的 `##PHASE##`／`##PORT##` 非秘密标签由 supervisor 转发为 `PHASE <label>`／`PORT <port>`；当测试注入 seed／work／request 阶段挂起时，supervisor 另记录 `injected phase was actually entered: <label>`，进入目标阶段与否为 PASS／FAIL，不以仅出现标签代替。
- 端口探测抽为 `probePortRefused()`：只有真实 `ECONNREFUSED` 记 PASS；连接成功、等待超时、其他错误皆 FAIL；socket 与 timer 只结算一次、必清除。专用测试以三个 fixture 覆盖：真实监听端口（connected→FAIL）、关闭端口（refused→PASS）、无响应 connect（timeout）与 EHOSTUNREACH（error）皆非 PASS。
- 阶段故障测试改为给正常前序足够预算（20s／30s），并分别断言 seed／work／request 阶段被实际进入、总期限或 supervisor kill 后有界退出 1、端口真实 refused、目录在 worker 进程结束后才删除；close 挂起测试标题改为准确描述（worker 回報 FAIL、supervisor 待进程结束才删目录）。
- 证据区分：root 手动的 8.88 秒 5s-budget work-hang 负向，以及本轮自动化的 25 项专用测试结果。

## review-98 修正（恢复真实文件保护断言）

- 恢复 main 中真实的 before/after `guardSnapshot()`＋`guardDiff()`＋record：正常完整运行再次输出 `PASS real workspace files unchanged (sha256 guard, added/removed/changed)`（33 PASS／0 FAIL），不是仅保留未使用的 before 或只测 helper。
- 新增不触碰真实文件的入口负向：`DATAAPI_SKILLS_TEST_HOOK={"guardDrift":true}` 只在 before 快照注入合成键 `__synthetic_guard_drift__`，脚本必须 FAIL 并在证据中列出该键（退出 1）；测试同时核对真实 `studio.yaml`／`studio-server.yaml`／`dataapi.sqlite`／技能文件 hash 未被改动。
- 端口探针 helper 及 25 项阶段故障测试保持不变。
