# Review 93/94/109 供应链实测证据（中文）

本文件记录在冻结源码前提下对 `scripts/supply-chain/` 的实际复跑结果。所有命令只读，
未安装或升级任何依赖，未修改任何 npm 全局/用户配置，未触碰 `src/`、`package*.json`、
锁文件、CI 或数据库 harness。

## 环境

- Node：`v22.22.1`；npm：`10.9.4`；平台：`win32`。
- 本次生效 registry（未改配置）：`https://registry.npmmirror.com`（来源 `C:\Users\admin\.npmrc`）。
- 日期：2026-10-05。

## 专用测试（一次针对性验证）

命令：`node --test tests/supply-chain/*.test.js`

结果（120 修订后）：`tests 45`、`pass 45`、`fail 0`、`cancelled 0`、`skipped 0`、
`todo 0`，时长约 21.5s，退出码 `0`。日志：`.cache/review/supply-chain-120-dev.log`
（109 为 25/25；110 每阶段单独丢 close；111 非 JSON audit 的可解析 envelope；
116 主应用 + tools 逐包扫描；120 增加链接/越界/缺锁/版本与 registry 未知证据负向）。

覆盖要点：

- 预取消的 signal 不 spawn 子进程；运行中 abort 会 SIGKILL 并回收，且清除 abort 监听。
- **首轮 kill 返回 false 或抛错**时按有界次数重试，直到真实 `close` 并确认子进程消失。
- **`exit` 不算 `close`**：顺序受控 fixture 让子进程先 exit、再 abort，验证不会提前结算、
  不会死等；未观察到 close 时释放自有 stdio 并如实标记 `cleanupFailed`。
- kill 永久失败时返回 `cleanupFailed:true`，fixture 在自己的 finally 用真实 kill + close
  完整回收该自有子进程。
- 中断发生在 sbom 阶段时，后续 audit 不再执行，输出目录不创建、不写部分报告。
- 结构化脱敏：SBOM 组件名里的 `*_KEY` 环境值、audit error 的
  `headers.authorization`/`cookie`、URL userinfo、查询串 token，以及**秘密作为 JSON 属性键**
  的情况，全部在 sbom/audit/report/report.md 四类产物中遮蔽且 JSON 可解析。
- 真实 npm error 对象保留精确失败原因（`[NOT_IMPLEMENTED]`），不是泛化文字。
- `runId` 仅接受安全字符且不含路径段，输出目录强制留在 `.cache/supply-chain` 内。
- exclusive 文件在 POSIX 下为 0600；Windows 不强制 POSIX mode，`modeEnforced=false` 如实标注。
- 完整跑通记录真实 `npm --version`、registry 来源、锁哈希、独立工具路径与真实版本。
- 110 新增：分别只在 npm 版本 / registry / SBOM / audit 其中**一个**阶段的打开 close 丢失，
  验证完整入口在首个未确认阶段即停下、后续阶段不再执行、不写产物、返回非零且不是用户 abort；
  全部阶段都丢失 close 时同样非零且不写产物。
- 111 新增：`sanitizedRawOutput('fixture-tool-error: malformed upstream response')` 现在返回
  可 `JSON.parse` 的 `command-failed` envelope；完整入口在 audit 输出非 JSON 时仍写可解析的
  `audit.json`/`report.json`/`sbom.cdx.json`，report 保持 `command-failed`、total 未知、
  退出码 3，且不出现秘密。
- 116 新增：默认入口枚举 `tools/` 下一层的真实包并逐包扫描；工具单包有漏洞但主应用干净仍
  整体非零；工具 audit 非 JSON 失败、工具锁变化、工具阶段 close 丢失都使整体失败且不写产物；
  工具扫描中途取消、`--main-only` 明确范围；坏名称/缺锁/realpath 越界条目在 120 起改为
  明确拒绝并整体非零（见下节）。
- 120 新增：整体 `tools` 目录为指向工作区外的 junction、成员为链接/越界、缺锁、坏名称、
  包文件无法解析等都判为未验证并整体非零，且被拒绝的路径不被读取或哈希（外部标记串不出现在
  任何产物）；`npm --version` 子进程失败/输出非法、registry 探测失败都判为未知证据而非成功。

## 运行 A：默认源（当前镜像）保留失败（109 版源码，真实结果保留）

命令：

```
node scripts/supply-chain/run.js . --run-id ev94-a5-mirror-default
```

退出码：`3`。产物：`.cache/supply-chain/ev94-a5-mirror-default/`。

- npm 版本：`10.9.4`（真实探测）；registry：`https://registry.npmmirror.com`（`npm-config`）。
- SBOM：`cyclonedx`，37 个组件。
- audit：`command-failed`，原因
  `npm audit reported [NOT_IMPLEMENTED] /-/npm/v1/security/* not implemented yet`，
  `total=null`（不是 0 漏洞）。镜像对审计端点返回 404，本次如实保留失败。
- 运行期间锁文件是否变化：无（`changed: []`）。

## 运行 B：本次命令显式官方源，扫描成功（109 版源码，真实结果保留）

命令：

```
node scripts/supply-chain/run.js . --run-id ev94-b5-official-npmjs --registry=https://registry.npmjs.org
```

退出码：`0`。产物：`.cache/supply-chain/ev94-b5-official-npmjs/`。

- registry：`https://registry.npmjs.org`（`explicit-option`，仅本次命令；配置未改）。
- SBOM：`cyclonedx`，37 个组件。
- audit：`clean`，`total=0`，`exitCode=0`。
- 运行期间锁文件是否变化：无（`changed: []`）。

两轮（109 版源码）报告的 `boundary.independentTools` 当时记录：

```
tool=openapi-validator
packageJsonPath=tools/openapi-validator/package.json
name=dataapi-openapi-validator
version=1.0.0
lockfiles=[tools/openapi-validator/package.json, tools/openapi-validator/package-lock.json]
independentlyAudited=false
scannedByThisRun=false
```

`--registry=` 只作为本次命令参数传给 `npm sbom` 与 `npm audit`。复跑后
`npm config get registry` 仍为 `https://registry.npmmirror.com`，用户级 `.npmrc` 未被改写。

## 运行 C：不可达源（实际入口无网络失败，109 版源码）

命令：

```
node scripts/supply-chain/run.js . --run-id ev94-c5-unreachable-registry --registry=http://127.0.0.1:9
```

退出码：`3`。产物：`.cache/supply-chain/ev94-c5-unreachable-registry/`。

- audit：`command-failed`，原因
  `npm audit reported request to http://127.0.0.1:9/-/npm/v1/security/audits/quick failed, reason: connect ECONNREFUSED 127.0.0.1:9`，
  `total=null`，退出码非零，未被当作 0 漏洞。
- SBOM 仍由本地锁文件生成（`ok: true`）；运行期间锁文件未变化。

## Review 109：取消收尾修复前后对照

真实子进程，仅注入首轮 kill 返回 false，200ms abort：

| 版本 | 结算耗时 | 结果 |
| --- | --- | --- |
| 修复前（root 复现） | 约 5217ms | `aborted=true`、`code=null`，但子进程仍存活（`exitCode`/`signalCode` 皆 null） |
| 修复后（本次） | 约 389ms | `aborted=true`、`reaped=true`、`cleanupFailed=false`、kill 重试 2 次，子进程确认消失 |

永久 kill 失败（受控注入恒返回 false，重试上限 4 次）：

```
{"elapsedMs":221,"aborted":true,"reaped":false,"cleanupFailed":true,"attempts":4,
 "reason":"child <pid> could not be confirmed as reclaimed after 4 attempts",
 "childStillAliveAtReturn":true,"childStillAliveAfterFixtureCleanup":false}
```

即：无法确认回收时明确返回 `cleanupFailed:true` 而非假装完成，并由 fixture 在 finally
用真实 kill + close 完整回收该自有子进程。

顺序受控用例（`exit` 早于 abort、close 被受控抑制）已在测试中固化：约 900ms 有界窗口后
释放自有 stdio 并返回 `closeObserved:false` / `cleanupFailed:true`，不会把 `exit` 当 `close`，
也不会死等或提前结算。正常 Windows 父子进程取消本身可用，本次缺口只在“kill 失败/close 未观察”
时的错误结算，未把该受控场景夸大为一般行为。

## Review 110/111：阶段收尾传递与错误产物

- 110：npm 版本探测、registry 探测、SBOM、audit 四个阶段都回传
  `cleanupFailed`/`closeObserved`/`reaped`/`pid`；**首个**未确认收尾的阶段立即停止，
  不再执行后续命令、不写任何产物，返回退出码 `5`，且 `aborted=false`（不是用户中断）。
- 110 负向（完整入口、真实 fake-npm 子进程、受控只丢一个阶段的 close）：
  分别只让 `version` / `registry` / `sbom` / `audit` 其中一个 child 的 close 丢失，
  断言后续阶段未执行（按 `calls.log` 顺序核对）、输出目录未创建、结果非零；
  以及四个阶段都丢 close 时仍非零且不写产物（首个阶段胜出）。
- 111：`sanitizedRawOutput('fixture-tool-error: malformed upstream response')` 现在返回可
  `JSON.parse` 的 `unparsed-npm-audit-output` + `command-failed` envelope（含脱敏 raw 与退出码），
  不伪造 `metadata`/`vulnerabilities`，也不是 0 漏洞。完整入口在 audit 输出非 JSON 时
  `audit.json`/`report.json`/`sbom.cdx.json` 全部可解析、无秘密，report 的 total 为未知、退出码 3。
- 110/111 修订后单次针对性官方源完整入口（root 已要求不重复真实扫描，故只跑一次确认无回归）：

```
node scripts/supply-chain/run.js . --run-id ev110-b-official-npmjs --registry=https://registry.npmjs.org
```

退出码 `0`：`npm 10.9.4`、registry `explicit-option`、audit `clean`/total 0、SBOM 37 组件、
锁未变、工具 `dataapi-openapi-validator 1.0.0` 标未扫描。默认镜像“不支持 audit”的语义沿用
root 保留的真实结果（exit 3、`NOT_IMPLEMENTED`、total null），未再重跑覆盖。

## Review 116：独立工具包逐包真实扫描

默认入口现在扫描主应用加 `tools/` 下一层的真实包，各包以自己的 cwd 运行真实的
`npm sbom` 与 `npm audit`，逐包记录版本、锁一致性、SBOM 与 audit 结果。汇总退出码：
全部包干净才是 `0`；任一包有已知漏洞是 `2`；任一包命令/锁/未知失败是 `3`；用户取消 `4`；
任一阶段未确认收尾 `5` 且立即停止、不写任何产物。单包干净不会掩盖另一包失败。

116 修订后单次针对性官方源完整入口（不重复真实扫描）：

```
node scripts/supply-chain/run.js . --run-id ev116-official-full --registry=https://registry.npmjs.org
```

退出码 `0`，`scope=main-and-tools`，`npm 10.9.4`，registry `explicit-option`：

| 包 | 版本 | SBOM | audit | 锁变化 |
| --- | --- | --- | --- | --- |
| `main`（dataapi-studio-prototype） | 1.0.0 | cyclonedx，37 组件 | clean，total 0 | 无 |
| `tools/openapi-validator`（dataapi-openapi-validator） | 1.0.0 | cyclonedx，9 组件 | clean，total 0 | 无 |

产物：主应用在 `.cache/supply-chain/ev116-official-full/`，工具在
`.cache/supply-chain/ev116-official-full/tools/openapi-validator/`，各自有独占的
`sbom.cdx.json`、`audit.json`、`target.json`，另有汇总 `report.json`/`report.md`。
主应用与工具的 `package.json`/`package-lock.json` 哈希全部未变。

逐包失败语义（fixture 负向，完整入口）：工具单包有漏洞但主应用干净 → 整体 `2`；
工具 audit 输出非 JSON → 整体 `3`（`audit.json` 仍是可解析的 `command-failed` envelope）；
工具锁在运行中被改 → 整体 `3` 且记录 `tools/sample-tool/package-lock.json`；
工具阶段 close 丢失 → 整体 `5`、后续不再执行、任何产物都不写。

## Review 120：范围校验与未知证据拒绝成功

root 在 116 冻结源码上的三项实测缺口，逐项修复与复现：

1. **缺锁工具掩盖为整体 0**：`tools/<tool>/package.json` 存在但没有 `package-lock.json`
   时，现在记录 `rejectedTools: [{id, reason:"no package-lock.json"}]` 并整体返回 `3`。
   重跑 root 式负向（`.cache/review/root120-missing-lock-fixture`，真实 npm 官方源，
   空依赖主应用 + 缺锁工具）：exit `3`，`scope=main-and-tools`，主应用仍真实扫描
   （audit clean/total 0），缺锁条目未扫描。
2. **`tools` 根 junction 越界仍被 follow**：discovery 与锁哈希现在共用
   `resolveScanScope`；`tools` 根必须是工作区内真实 `tools`（链接/越界即拒绝），
   成员及其包文件必须是其下普通文件。被拒绝的条目不读取、不哈希。负向：把整个 `tools`
   做 junction 指向工作区外目录（外部 `package-lock.json` 内含唯一标记串）→ 整体 `3`，
   `rejectedTools: [{id:"tools", reason:"tools root is a link; refusing to follow it"}]`，
   `report.lockfiles.before` 无任何 `tools/` 键，产物中不出现外部标记串，且没有外部 cwd 的
   子进程。
3. **`--version` 失败仍整体 0**：`npm --version` 子进程退出 7、无输出或输出非法，
   现在判为未知证据（`failed:true`、`stage:"npm-version"`、exit `3`、不写产物、不继续扫描）；
   registry 探测失败同样。负向：仅 `--version` 退出 7、其余真实 npm 干净 → 整体 `3`，
   且不 spawn SBOM/audit。

负向仍保留：任一阶段未确认 close → `5` 且立即停止、不写产物；用户取消 → `4`。

120 修订后单次针对性官方源真实完整入口（不重复扫描）：

```
node scripts/supply-chain/run.js . --run-id ev120-official-full --registry=https://registry.npmjs.org
```

退出 `0`，`scope=main-and-tools`，`npm 10.9.4`，registry `explicit-option`：主应用
SBOM 37 组件 / audit clean total 0；`dataapi-openapi-validator 1.0.0` SBOM 9 组件 /
audit clean total 0；无 rejected 条目，所有主/工具锁哈希未变。

## 锁文件 before/after 哈希（未变）

| 锁文件 | SHA-256 |
| --- | --- |
| `package.json` | `892598acd3703e340399bcf732a80e866470d5c9c6d20543fd1ca70482bfb97e` |
| `package-lock.json` | `939da6d7b0436c43b23f7260a641f438c439c6283c4b7c60cf0780cd264dcd86` |
| `tools/openapi-validator/package.json` | `4bb1b3fa85703c26c3228530925e148be4f7a3e3b814d2c7b8da3e1ad992db61` |
| `tools/openapi-validator/package-lock.json` | `f2b93d24708092fcaade528e2cfd2e824c25f36da21e751aa57364c59269ddf7` |

两份 `report.json` 内的 `lockfiles.before` 与 `lockfiles.after` 与上表逐项一致，
`changed` 均为空。

## 边界与限制（如实声明）

- 独立工具边界：`tools/openapi-validator` 只记录路径、真实版本与锁哈希，
  `independentlyAudited=false`，不并入主应用 SBOM/audit。
- `runId` 越界、预取消不 spawn、kill 重试、`exit`≠`close`、中断不写产物均已由测试覆盖；
  exclusive 覆盖拒绝（`EEXIST`）保留。
- Windows 不强制 POSIX 0600，权限取决于父目录 ACL；工具在报告中标注该限制。
- 官方源 `total=0` 只代表本次查询结果，不构成风险为零的保证。
