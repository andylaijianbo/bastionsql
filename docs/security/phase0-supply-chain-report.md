# Phase 0 供应链证据（预备）

本目录是 G5 的只读预备包，本身不构成 G5 验收。所有命令可重复执行，不安装、
不升级、不改任何依赖或锁文件，也不改任何 npm 配置（全局或用户级）。

## 可复跑命令

- 单元与负向 fixture：`node --test tests/supply-chain/*.test.js`
- 默认 registry（沿用当前 npm 配置）：
  `node scripts/supply-chain/run.js . --run-id <id>`
- 本次命令显式使用官方源（仅该命令生效）：
  `node scripts/supply-chain/run.js . --run-id <id> --registry=https://registry.npmjs.org`
- 其他选项：`--timeout-ms <n>`（子进程上限）、`--main-only`（只扫主应用），`--help`。

默认范围是主应用加 `tools/` 下一层的真实独立工具包（同时具备 `package.json` 与
`package-lock.json`）。每个包以自己的 cwd 真实运行 `npm sbom` 与 `npm audit`，互不
复用对方的 SBOM。

产物写入 `.cache/supply-chain/<runId>/`：主应用的 `sbom.cdx.json`、`audit.json`、
`target.json` 在根目录，各工具的同类文件写在其 `tools/<name>/` 子目录，另有汇总的
`report.json`、`report.md`。每个文件都以 exclusive 方式创建（`wx`），已存在则拒绝覆盖。

## 退出语义

- `0` 干净：**每个**被扫描包都锁一致、SBOM 生成、audit 结果有效且为 0 漏洞。
- `2` 至少一个包发现漏洞（仍只读，锁未变）；单个包的干净结果不能盖掉另一包的发现。
- `3` 工具/锁/完整性失败：**任一**包的 audit 拿不到有效漏洞结果、SBOM 失败、锁不一致，
  或运行期间该包锁文件发生变化。任何包失败都不会被其它包的成功掩盖。以下情况同样计为
  未验证并返回 `3`：工具包缺 `package-lock.json`、名称不安全、是链接或 realpath 越界、
  包文件无法读取/解析；以及 `npm --version` 失败/无版本/格式不合法、registry 探测失败等
  必要证据未知。缺锁等未验证项不会以“跳过”换来整体成功。
- `4` 中断：收到 signal 后停止后续扫描，不写任何产物。
- `5` 子进程无法确认已回收：kill 失败重试耗尽，或进程已 exit 但始终未观察到
  真实 `close`；如实报告，不假装收尾完成。

## 报告内容

`report.json` 记录：`scope`（`main-and-tools` 或 `main-only`）、真实 `npm --version`
结果、本次生效 registry 及其来源（`explicit-option` 或 `npm-config`），以及 `targets`
数组——每个包一条，含包名/版本、该包 cwd 下的锁一致性、SBOM 格式与组件数、audit
状态与计数、该包锁文件 before/after SHA-256 与 `changed`。`boundary.independentTools`
列出每个工具是否本次真扫（`scannedByThisRun`/`independentlyAudited`）；缺 lockfile、
名称不安全或 realpath 越界者如实标为未扫描并给出原因。

## 安全与边界

- `runId` 仅允许 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`，不含路径分隔或 `..`；
  输出目录强制落在 `.cache/supply-chain` 内，越界直接拒绝。
- discovery 与锁哈希共用同一份经过校验的范围：`tools` 根自身必须是工作区内
  `tools`（不是链接、realpath 不越界），每个成员及其 `package.json`/
  `package-lock.json` 必须是该根下的普通文件。被拒绝的条目不会被读取或哈希，
  不会顺着链接读到工作区外。
- 子进程有硬超时；收到 abort 时执行 SIGKILL 并等待回收，预取消不 spawn。
- 取消以真实 `close` 为完成信号：`exit` 只证明进程已结束，不算收尾完成。
  首轮 kill 返回 false 或抛错会按有界次数重试；进程已 exit 但未 close 时会计时
  释放本次自有的 stdio，仍未 close 则如实标记 `cleanupFailed`，不会把计时器结算
  当成已回收。
- 收尾状态在**每个阶段**（npm 版本探测、registry 探测、SBOM、audit）都保留：
  `cleanupFailed`/`closeObserved`/`reaped`/`pid` 会随合法输出或退出 0 一起返回。
  第一个未确认收尾的阶段立即停止后续扫描并拒绝写入产物，返回退出码 `5`；
  这属于工具失败，不会被记成用户中断（退出码 `4`）。
- `audit.json` 始终是可解析 JSON：合法的 npm 输出按结构脱敏后原样保存；非 JSON
  工具输出则包成明确的 `unparsed-npm-audit-output` + `command-failed` envelope
  （含脱敏后的原始文本与退出码），不伪造 metadata 或 0 漏洞。
- SBOM、audit、report、error 在写盘前做结构化脱敏：环境已知秘密、常见
  headers（Authorization/Cookie 等）、URL userinfo 与查询串凭据都会被遮蔽；
  JSON 的**属性键与值**都参与脱敏（含 `*_KEY` 类环境变量值出现在键名的情况），
  且不影响锁文件这一扫描依据。
- exclusive 文件按 POSIX 0600 创建；Windows 不强制 POSIX mode，权限由父目录
  ACL 继承决定，代码在报告里如实标注 `modeEnforced`。

## 范围说明

- 每个包的 SBOM 只覆盖该包自己的 `package.json` / `package-lock.json`；工具包不会
  合并进主应用 SBOM，也不会互相复用结果。只枚举 `tools/` 下一层，符号链接、
  名称不安全、realpath 越界或缺锁的条目一律拒绝并记录原因，整体返回 `3`。
  没有任何 `package.json` 的普通目录只是“不是包”，记录后不影响退出码。
- 只记录本次实际执行过的检查；运行环境里已安装的 `node_modules` 不等于锁文件内容，
  本包不声称二者一致。
- 本包不宣称 G5 完成：CI 接线、干净容器安装、密钥轮换、远程证据流水线仍属后续
  G5 工作。

本次实测的完整命令、退出码、数量与锁哈希见
`docs/security/phase0-supply-chain-run-evidence.md`。
