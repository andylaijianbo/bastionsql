# Review 99 证据：会话总期限测试改为受控序列

## 范围

只修改 `tests/server/auth-session-operation-deadline.test.js`。未修改 `src/server/auth/**`（session、login-flow、providers）、HTTP、CLI、Store、package 或 skills 脚本，未提交推送。

## 修改内容

原文件有三处“多步墙钟”断言：`elapsed < 3 * STEP_MS`（session 管理器 1 处、cli start 1 处、oauth consume 1 处）。STEP_MS 为 25、预算为 40，严格小于 75ms 的分界只在完整并行负载下偶然成立；root 实际失败正是 75ms 不满足 `< 75ms`。这三处已改为受控序列，其余测试保留。

| 项目 | 说明 |
|---|---|
| 受控时钟 | 用 `t.mock.timers.enable({ apis: ["setTimeout", "Date"] })`，步骤延迟与期限计时器都不再依赖真实调度。`setImmediate` 不纳入 mock，作为两次 tick 之间的 microtask drain。 |
| 步骤信号 | 每个依赖步骤进入时记录名称。断言在预算耗尽时只进入了预期步骤，后续步骤（session 的 `getById`、cli 的第 3 次 `putBatch`、oauth 的第二次 `get`）永不进入。 |
| 预算不重置的直接证据 | 受控时钟推进到恰好 40ms（= 配置的单一预算）时，公共调用必须已经是 `AUTH_SESSION_TIMEOUT` / `LOGIN_FLOW_TIMEOUT`。若预算按步骤重置，第二个 25ms 步骤此时仍有约 25ms 余额，调用应仍处于 pending。 |
| 迟到成功不生效 | 断言之后继续推进 50 个步骤（1250ms），第二步（oauth 为 consume）的 promise 早已 resolve；公共结果仍是原始 TIMEOUT，且没有新步骤启动。 |
| 有界退出 | `captureOutcome()` 在 promise settle 的瞬间记录结果；断言先用 `settledCode()` 检查“已结算”，在错误实现下立即失败，而不是 await 一个永不 settle 的 promise。 |

原 G3 DeepSeek V4.1 Flash 要求保留的测试未删：

- `a TIMEOUT inside an account read stays a TIMEOUT`：真实 200ms 挂起依赖，断言 TIMEOUT 未被改写成 STORE_FAILURE。
- `a permanently hanging dependency exits with a TIMEOUT`：真实计时器 + 1000ms 上限，保留有界退出。
- `a legitimate short operation still succeeds`：正常短操作不回归。

## 实际运行证据

| 命令 | 结果 |
|---|---|
| `node --test tests/server/auth-session-operation-deadline.test.js` | 6 项、6 通过、0 失败、0 跳过、0 取消，自然退出 |
| 同一单文件连续运行 10 次 | 每次均 6 通过 / 0 失败（受控时钟不依赖负载窗口） |
| `node --test` 六个相关文件：本文件 + `auth-session-manager` + `auth-session-cookie-csrf` + `auth-session-sealer` + `auth-login-flow-cli` + `auth-login-flow-oauth` | 83 项、83 通过、0 失败、0 跳过、0 取消，自然退出，0.78 秒 |

### 负向对照（证明断言能抓到“每步重置预算”回归）

临时把 `src/server/auth/session/validate.js` 改成 review-71 修复前的形状：每次 `bound()` 调用都拿到完整预算（`remainingMs = () => timeoutMs`），且没有操作级绝对预算（`run()` 不包 `withDeadline`）。

| 项目 | 结果 |
|---|---|
| 结果 | 6 项 → 3 通过、3 失败，退出码 1，没有挂死 |
| 失败断言 | 三个累计用例均报 `the public call must already have settled`（session 单预算、cli 重试、oauth 多步） |
| 还原 | `validate.js` 从备份按字节还原，`restored byte-identical: true`；SHA256 `22F615E4C18DFD6F4F52FC1ED45C1ACDCA21F861A815456A91F36EC4A2849575` |

负向对照只用于验证断言有效性，交付源码中不存在该改动。

## 未覆盖

- 完整 unit（750 项）由 root 在自己源码稳定后独立复跑。
- 真实三 Store 服务与端到端登录未接，本包不声称已完成。
