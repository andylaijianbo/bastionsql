# Review 109：供应链取消收尾与全部输出脱敏的实际遗漏

## 完成标准

延续85/93/94原范围，不增加新功能。取消必须有界停止并确认自有子进程close；无法确认收尾必须明确失败，不能以计时器结算当已回收。所有已知环境秘密（包括KEY）及JSON键中的秘密不得进入任何输出。

## root实际复现（当前93/94实施源码）

1. 在隔离Node进程让spawn仍创建真实自有Node child，仅受控注入child.kill返回false；200ms abort。真实runBounded在约5217ms返回aborted=true/code=null，实际child仍存活、exitCode与signalCode都是null。日志.cache/review/root-supply-chain-kill-failure-before109.log。root在finally使用保存的真实kill并等待close回收该自有child，没有遗留。原代码5000ms fallback仅settle，注释“SIGKILL delivered即OS已回收”不能作证。
2. 真实sanitizeJson：环境SUPPLY_CHAIN_FIXTURE_KEY值在componentName中仍泄漏（新SECRET_ENV_NAME不含KEY，旧版本包含）；环境SUPPLY_CHAIN_FIXTURE_TOKEN出现在JSON属性键中也仍泄漏（只处理value）。两项均在隔离进程用假的fixture值复现，无真实秘密打印。
3. 正常Windows父/孙进程取消控制已测：约743ms返回且已知孙进程不存活。不能把第1项说成通常Windows取消必然遗留，缺口是受控kill失败时的错误结算。

## 原DeepSeek修订

仅原scripts/supply-chain/tests/supply-chain/docs/security与本包证据，禁止其他源码/依赖/harness。

- 取消/超时处理核对kill失败或异常，使用有界且只针对本次owned进程的真实收尾并等待close；fallback不能悄悄返回仿佛完成，永久无法确认必须有明确cleanupFailed/未回收状态与非零，保留追踪，不谎称已回收或所有输出无后台活动。清timer/listener/stdio不冒充process close。禁止无期限await或直接process.exit掩盖存活。
- 补真实child首轮kill返回false/抛错后的取消/超时负向，证明最终已close及无延后写；永久失败如受控验证需返回准确失败且fixture由自己finally完整回收。
- 恢复KEY类已知秘密覆盖；结构化脱敏同时处理JSON属性键与值（包括SBOM/audit/report），不漏可嵌套元数据。补完整run入口产物fixture测试，而非只调用redactor；合法JSON、扫描依据锁不变。异常输入/error/CLI日志同样不能打印秘密。
- 不扩大业务范围、不改全局配置/锁、不重跑其他阶段。已有93/94要求继续完成；本包按事实记录旧失败后针对性修复交root，稳定后停止修改。

## DeepSeek 实施记录（原范围，交 root 复跑）

修改仅限 `scripts/supply-chain/**`、`tests/supply-chain/**`、`docs/security/**` 与本文件。

### 取消/超时收尾

- `runBounded` 不再把计时器结算当作已回收：`exit` 仅证明进程结束，完成以真实 `close` 为准。
- kill 返回 false 或抛错时按有界次数重试；进程已 exit 但未 close 时，在有界窗口内释放本次
  自有的 stdio 后继续等 close，仍未 close 则返回 `closeObserved:false` + `cleanupFailed:true`，
  总入口据此返回非零（新增退出码 `5`）。
- `reap` 遇到“已 exit 但未 close”不再直接 return 死等，改为进入同一个有界 close 等待。
- 新增测试用 seam：`killChild(child, attempt)`、`onSpawn(child)`、`closeGraceMs`、
  `closeReleaseGraceMs`；生产入口不使用。
- 顺序受控 fixture：① 首轮 kill 返回 false/抛错 → 重试后真实 close、子进程消失；
  ② 子进程先 exit、close 被受控抑制、之后才 abort → 约 900ms 有界结算，`cleanupFailed:true`；
  ③ kill 永久失败 → `cleanupFailed:true`，fixture 在 finally 用真实 kill + close 完整回收。

### 全部输出脱敏

- 恢复 `KEY` 类环境秘密覆盖（`SECRET_ENV_NAME` 含 `KEY`/`AUTH`）。
- `sanitizeJson` 同时对 JSON 的**属性键与值**脱敏（键重名时加 `#n` 后缀避免丢失），
  SBOM/audit/report/report.md 全部经由它，合法 JSON 与扫描依据锁不变。
- CLI 与 error 输出同样经 `redact`。
- 新增完整 run 入口 fixture：环境 `<...>_KEY` 值、`<...>_TOKEN` 值作为组件名与 JSON 属性键，
  断言四类产物均不含秘密。

### 94 新增要求：独立工具版本/路径证据

- `boundary.independentTools` 现在记录 `tool`、`packageJsonPath`、真实 `name`/`version`
  （读自 `tools/<tool>/package.json`）、`lockfiles`、`independentlyAudited:false`、
  `scannedByThisRun:false`；版本证据不再只有 npm/node，也不扩大扫描范围、不安装依赖。

### 验证（交 root 前）

- `node --test tests/supply-chain/*.test.js`：25 pass / 0 fail / 0 cancelled / 0 skipped，约 7.7s。
- 真实入口：默认镜像 `ev94-a5-mirror-default` exit 3（audit `[NOT_IMPLEMENTED]`）；
  官方源 `ev94-b5-official-npmjs --registry=https://registry.npmjs.org` exit 0（total 0）；
  不可达源 `ev94-c5-unreachable-registry` exit 3。三轮 SBOM 均 37 组件，锁哈希未变。
- 修复前 root 复现约 5217ms 且子进程存活；修复后同一受控注入约 389ms、子进程确认消失。

细节与命令见 `docs/security/phase0-supply-chain-run-evidence.md`。
## 109实施中源码复核

当前lib新增exitGraceTimer：在exit收到后200ms直接finalize(reaped:true)，即使close未发生；注释将“close或exit状态”视为收尾完成。这仍不满足109明确的实际close/stdio回收，不能复制103已修过的exit/close混淆。允许有界释放本次自有stdio并等真实close；若仍未close则准确cleanupFailed，不能计时器伪造reaped:true。另reap遇到已exit但仍未close会直接return，若exit事件早于timeout且stdio未关，timeout路径可能不结算；该顺序须有界处理。请用受控真实child/stdio延期fixture验证，不要求真实Linux主机或新业务功能。该追加是现有关闭要求的源码复核，正常Windows取消已通过的事实保持。
