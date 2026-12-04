# Review 111：审计错误产物仍须是可解析JSON

## 完成标准

延续94原“保持JSON可解析与报告准确”，原供应链范围，不新增扫描或业务功能。非JSON工具输出必须保留准确command-failed，但写入audit.json时不能直接成为非法JSON。

## root实际复现与源码依据

真实sanitizedRawOutput('fixture-tool-error: malformed upstream response')返回无法JSON.parse的字符串（root隔离Node直接调用，输出jsonParsable=false）；runSupplyChain直接将此函数结果写入audit.json。合法JSON输入时已正确结构化脱敏，问题仅在JSON.parse失败分支直接返回原始脱敏文本。

## 原DeepSeek小幅修订

仅scripts/supply-chain/audit.js及对应tests/docs/evidence；继续110其他原范围，不改其他模块/依赖/锁。

- 非JSON错误以明确JSON envelope保存脱敏raw字符串、不可解析状态及稳定命令失败原因；不要伪造npm metadata/零漏洞。合法npm JSON正常语义保持。
- 长度边界保持，raw/error中的环境秘密/header/URL userinfo仍先脱敏，JSON属性键同样覆盖；不是单纯改文件扩展名规避94要求。
- 补完整run入口非法audit stdout产物negative：report仍command-failed/total未知/非零，所有生成的.json均可解析、秘密不出现。只测试helper不能替代完整产物验证。
- 与110一起针对性运行一次交root，冻结后不再修改；不重跑真实registry或其他阶段。本包修补原要求而非改变依赖扫描成功标准。

## DeepSeek 实施记录（原范围，交 root 复跑）

仅修改 `scripts/supply-chain/audit.js`、`tests/supply-chain/**`、`docs/security/**` 与本文件。

### 修改

- `sanitizedRawOutput(stdout, { reason, exitCode, stderr })` 现在**始终**返回 JSON 字符串：
  - 合法 npm JSON：仍按结构脱敏后原样保存（语义不变，向后兼容）。
  - `JSON.parse` 失败：包成
    `{ artifactVersion:1, kind:"unparsed-npm-audit-output", status:"command-failed", reason, exitCode, rawText, stderrText }`，
    其中 `rawText`/`stderrText` 先经 `redact` 并按原有长度上限截断，整包再经 `sanitizeJson`
    （属性键与值都覆盖）。不写入 `metadata`/`vulnerabilities`，不伪造 0 漏洞。
- `runAudit` 把准确 `reason`/`exitCode`/`stderr` 传入 envelope；`runSupplyChain` 写 `audit.json`
  时因此不再可能写入非法 JSON。

### 验证

- root 复现原句已修复：
  `sanitizedRawOutput('fixture-tool-error: malformed upstream response')` 返回
  `jsonParsable=true`，`kind=unparsed-npm-audit-output`、`status=command-failed`、`exitCode=1`。
- 新增完整入口 negative：fake-npm 的 audit 输出非 JSON（exit 1），含环境秘密 token。
  断言 `report.audit.status=command-failed`、`total=null`、`exitCode=3`，
  `audit.json`/`report.json`/`sbom.cdx.json` 全部可 `JSON.parse`，且三个文件都不含该秘密；
  envelope 中不出现 `metadata`/`vulnerabilities`。
- 合并后专用测试一次跑完：32 pass / 0 fail / 0 cancelled / 0 skipped，约 13.0s，
  日志 `.cache/review/supply-chain-final-tests.log`。未重跑真实 registry 或其它阶段。

本包在 root 复核完整入口前不声称整体完成。
