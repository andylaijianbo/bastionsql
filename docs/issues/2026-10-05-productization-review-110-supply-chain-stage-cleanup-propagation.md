# Review 110：收尾失败必须在每个供应链阶段保留

## 完成标准

延续93/94/109，不增加扫描范围。真实helper的cleanupFailed不能因为stdout合法或退出码0被吞掉；任何阶段未确认close，完整入口非零且明确失败，停止后续扫描/写入，不能只在audit阶段碰巧保留错误。

## root独立结果

- 最新专用25/25、0fail/skip/cancel，自然9.71秒，.cache/review/root-supply-chain-after109.log。
- 官方完整真实npm10.9.4：SBOM37、audit已知0、exit0、所有主/独立工具锁hash不变，工具dataapi-openapi-validator1.0.0准确标未扫描；.cache/review/root-supply-official-after109.log。
- 默认镜像：SBOM37、audit NOT_IMPLEMENTED/total null、exit3、锁不变，.cache/review/root-supply-mirror-after109.log。两种真实结果继续保留，不删除旧成功。

## root完整入口实际受控负向

在隔离Node进程使用真实npm/真实helper，只阻止本进程注册指定child的close处理器（与109已有测试相同可控边界，child本身真实退出），无假SBOM/audit，无遗留child：

1. 阻止三个helper close：run完整exit5/cleanupFailed=true。audit保留了错误，结果正确；.cache/review/root-supply-close-propagation-after109.log。
2. 仅阻止SBOM helper close，npm版本和audit正常close：run完整exit0/cleanupFailed=false，SBOM被报ok，仍继续audit并写全部报告。日志.cache/review/root-supply-sbom-close-propagation-after109.log，产物.cache/supply-chain/root-after109-sbom-close-lost-1791203868977/。

源码generateSbom成功解析合法JSON后return ok:true丢掉result.cleanupFailed；probeNpmVersion/probeRegistry成功分支也不带此状态，run只汇总SBOM/audit的失败字段。109收尾helper本身正确，但阶段包装尚未完整接上，不能只用25绿关闭原要求。

## 原DeepSeek修订范围

只scripts/supply-chain/**、tests/supply-chain/**、docs/security/**及本包证据；禁止其他模块/依赖/锁/CI。

- 版本探测、registry探测、SBOM和audit全部优先处理cleanupFailed及closeObserved/reaped，保留stage/准确失败；退出0或合法输出不覆盖失败。已知真实vulnerability计数可保留发现结果，但整次运行不得clean/exit0。
- 第一个未确认收尾即停止后续scan及产物写入；保留准确exit5（或一致明确失败）及可追踪自有PID，不能把非用户取消误写为用户abort。正常官方扫描与镜像不支持audit原语义不变。
- 补完整run入口每个阶段单独close丢失/收尾失败负向：后续命令未执行、未写产物、稳定非零；不是只测runBounded或让全部child都失败造成audit替别的阶段兜底。真实已close观察/正常成功与取消路径继续通过。
- 针对性修复交root后冻结；不用重跑其他阶段、不循环重复真实registry，root对最终完整入口复核。记录本次25与正常官方/镜像有效结果，但供应链准备包110未验收前不能声称整体完成。

## DeepSeek 实施记录（原范围，交 root 复跑）

修改仅限 `scripts/supply-chain/**`、`tests/supply-chain/**`、`docs/security/**` 与本文件。

### 阶段收尾传递

- 四个阶段（npm `--version`、`npm config get registry`、SBOM、audit）统一回传
  `cleanupFailed`/`closeObserved`/`reaped`/`pid`；成功解析合法输出或退出 0 不再覆盖这些字段
  （此前 `generateSbom` 成功分支丢 `cleanupFailed`，`probeNpmVersion`/`probeRegistry` 成功分支
  完全不带，只有 audit 碰巧保留）。
- `runSupplyChain` 按 **cleanupFailed 优先于 aborted** 判定：首个未确认收尾的阶段立即返回
  `cleanupFailed:true`、`aborted:false`、`wroteArtifacts:false`、退出码 `5` 与可追踪 `pid`，
  不执行后续命令、不写产物；用户取消仍走 `aborted:true` 与退出码 `4`，两者不混淆。
- `lib.js` 的 `onSpawn(child, { command, args })` 现同时回传本次参数，便于受控 fixture
  只针对指定阶段。
- 新增可复用的测试 seam（生产入口不使用）：`runSupplyChain({ runBoundedOptions })`
  透传到各阶段 `runBounded`。

### 负向覆盖（完整 run 入口）

- 分别只让 `version` / `registry` / `sbom` / `audit` 单个阶段的 child close 丢失：
  断言 `cleanupFailed:true`、`aborted:false`、`wroteArtifacts:false`、输出目录未创建，
  并按 `calls.log` 顺序核对后续阶段确实未执行（不让 audit 替前面失败兜底）。
- 四个阶段全部丢 close：仍非零、不写产物，`stage` 为第一个未确认阶段。

### 验证

- `node --test tests/supply-chain/*.test.js`：修订后 32 pass / 0 fail / 0 cancelled（110 这项
  在 111 合并后一次跑完）；日志 `.cache/review/supply-chain-final-tests.log`。
- 针对性单次官方源完整入口 `ev110-b-official-npmjs --registry=https://registry.npmjs.org`：
  exit 0、audit clean/total 0、SBOM 37、锁未变、工具版本 `dataapi-openapi-validator 1.0.0` 未扫描。
- 默认镜像“不支持 audit”沿用 root 保留的真实结果（exit 3 / `NOT_IMPLEMENTED` / total null），
  未再重跑覆盖。锁哈希与 npm 配置未变。

供应链准备包在 root 复核完整入口前不声称整体完成。
