# Review 105 证据：进程枚举失败必须保留未知状态

## 范围

只修改 `scripts/lib/postgres-harness.js` 与 `tests/integration/harness-lifecycle.test.js`，另加本证据 MD。未改 runner、Store、cluster、生产源码、node_modules 或 package；未删除任何目录；未提交、未推送。

## 源码改动

| 位置 | 改动 |
|---|---|
| `scripts/lib/postgres-harness.js:467` `assertEnumerationCompleted` | 真实 spawnSync 结果必须无 `error`、无 `signal`、`status === 0`，否则抛安全错误。先前的 `ETIMEDOUT` 例外与完全不校验 status/signal 已移除，超时与非零退出都按未知处理。 |
| `scripts/lib/postgres-harness.js:480` `parseWindowsEnumeration` | 非空行必须是完整正整数 PID（`/^\d+$/`、`Number.isSafeInteger` 且大于 0）。`123junk` 之类部分解析直接拒绝，不再被 `parseInt` 吞成合法 PID。 |
| `scripts/lib/postgres-harness.js:498` `parsePosixEnumeration` | 每行必须符合 `ps -eo pid=,args=` 既有格式：PID 前缀须为完整正整数，且必须带 command。只有 PID 没有 command 的行按不可解析拒绝（root 复现的 `status 0 / stdout "123\n"` 现在是未知，不是 0 进程）。其他进程行仍按目录 marker 加进程名过滤。 |
| `scripts/lib/postgres-harness.js:530` `findOwnedProcessIds` | 成功空 stdout 仍是合法零进程结果，返回 `[]`；任何失败结果抛错，调用端保留目录与 ownership 供重试。 |
| `performStop` 删除前 marker 核对 | 104 的顺序修复保持不变；生产错误优先级保持原有 `throw failure \|\| refusal` 不变，未调整任何预算。 |

## 测试改动

`tests/integration/harness-lifecycle.test.js`：

| 测试 | 覆盖 |
|---|---|
| `real process enumeration rejects a POSIX pid row that is missing its command`（:275） | 用 `withPlatform("linux")` 让真实 `findOwnedProcessIds` 走 POSIX 分支；受控 `status 0 / stdout "123\n"` 必须抛错，空白 stdout 仍为 `[]`。可在 Windows 运行，不需要 Linux 机器。 |
| `real process enumeration reports helper failures as unknown, never as zero processes`（:626） | 真实入口加受控 spawnSync：timeout（`code=ETIMEDOUT`）、非零退出、信号终止、malformed（Windows `1234junk`，POSIX 非数字行）四种失败都必须抛错。 |
| `real process enumeration accepts a clean empty result and complete pid rows`（:665） | `status 0` 空 stdout 返回 `[]`；完整 PID 行返回对应数组。 |
| `stop keeps the directory and ownership when the real enumeration helper fails, then retries`（:686） | 公共 `stop()` 使用真实 helper（受控非零退出）失败：目录保留、ownership 保留、`tempDirRemoved=false`；撤掉受控结果后重试成功删除。不是注入 throw 的 adapter。 |
| `pre-delete ownership proof refuses deletion while a process still references the directory`（:589） | 修订既有负向：真实原生 stop 在 1500ms 预算内未完成时会先抛 stop 超时，掩盖 marker 断言。现在先用 `forceKillProcessTree(handle.pid, 8000)` 独立有界停掉本次自有 child，公共 stop 继续用 1500ms 短 marker 期限。正则与整体预算未放宽。 |

## 命令与结果

| # | 命令 | 结果 | 日志 |
|---|---|---|---|
| 1 | `node --test tests/integration/harness-lifecycle.test.js` | 22 项、21 通过、1 失败、0 跳过/取消，自然退出，172.0 秒 | `.cache/review/deepseek-105-lifecycle.log` |
| 2 | `node --test --test-name-pattern="pre-delete ownership proof refuses deletion\|POSIX pid row" tests/integration/harness-lifecycle.test.js` | 2 项、2 通过、0 失败，自然退出，15.0 秒 | `.cache/review/deepseek-105-changed-items.log` |
| 3 | `node scripts/lib/pg-lifecycle-probe.js` | 退出码 0，23.7 秒，`PROBE_RESULTS start-stop,cancel:true,probe:true`，输出 `PROBE_BEFORE_EXIT` | `.cache/review/deepseek-105-probe.log` |
| 4 | `node scripts/lib/pg-lifecycle-probe.js`（104 顺序修复后同源复核） | 退出码 0，28.5 秒，输出 `PROBE_BEFORE_EXIT` | `.cache/review/deepseek-104-probe.log` |

第 1 项的唯一失败是第 19 项 `pre-delete ownership proof refuses deletion while a process still references the directory`，失败信息为 `embedded PostgreSQL stop did not settle within 1500 ms`：真实 Windows 原生 stop 超过 1500ms 预算，未走到 marker 分支，属测试自身期限掩盖断言的时序问题，不是 marker 保护缺失。第 2 项是修订后的定向复跑，两项均通过。按 root 指示，改动后未重跑整份 22 项长包，由 root 的最终完整默认 PG 覆盖最新源码。

root 独立证据（本包不复跑）：隔离受控真实 helper 结果 14/14 通过（`.cache/review/root-enumeration-after105.log`）；完整默认 PG 181/181、0 失败/跳过/取消、193.6 秒（`.cache/review/root-default-pg-after104.log`）。

## 清理

- 本包两次真实 PG 运行（专用包与 probe）各自删除自己的临时目录；运行前后 `%TEMP%\dataapi-pg-test-*` 目录数均为 10，全部是 2026-10-05 15:32:07 之前的既有遗留，本包未新增遗留目录。
- 观察到 1 个 Windows PG `--forkaux` 辅助进程（PID 24692，创建时间 2026-10-05 20:02:45，父进程 9636 已不存在，命令行不含任何 `dataapi-pg-test-*` 目录），落在专用包运行窗口内。它不持有临时目录也不持有本次 stdio，harness 的所有权规则只终止命令行能证明属于本次唯一目录的进程，因此未处理、按原样保留并在此如实记录；它不匹配任何实例 marker，不参与后续枚举判定。
- 未提交、未推送。

## 未覆盖

- 按 root 指示，未重跑整份 22 项长包，也未运行完整默认 PG；最终完整默认验收由 root 执行。
