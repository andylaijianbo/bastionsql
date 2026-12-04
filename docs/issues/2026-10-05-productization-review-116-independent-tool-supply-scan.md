# Review116：供应链准备包补独立工具扫描

## 状态与完成标准

113已接受旧包明确边界：主应用扫描，tools/openapi-validator1.0.0仅记录哈希与版本，不扫描。路线图G5要求依赖扫描/锁校验/SBOM；独立工具实际参与OpenAPI验证，扫描其依赖是当前可实现的下一包，不依赖企业选择。2026-10-05已派发原DeepSeek供应链代理，保持两个实施者上限；G5仍未完成。

完成标准：同一明确命令实际覆盖主应用及仓库独立工具包，分别记录真实版本、锁一致性、SBOM及audit结果；任何包检查失败不能总体成功；不改任何package/lock/npm配置，不安装或升级依赖。

## 范围

scripts/supply-chain/**、tests/supply-chain/**、docs/security/**及本文件证据。冻结生产代码、tools源码、所有package/lock、CI及其他114/115工作范围。

## 要求

1. 默认完整入口枚举仓库tools下一层实际package.json+package-lock.json独立包并扫描。路径realpath限定仓库tools，拒绝链接/越界和缺锁，不把任意名称或内容当命令。无工具包的fixture仍仅主应用；可选主应用专用模式必须明确范围且不能写全部已覆盖。
2. 每包复用现有有界真实npm版本/registry/锁校验/SBOM/audit及结构化脱敏逻辑，以包实际cwd运行，不能复用主应用SBOM冒充工具。保存各包名称、版本、范围、before/after锁哈希与状态；不能记录原始token/密码。各包产物独占路径且目录名安全、不覆盖历史。
3. 汇总退出含义：全部成功无已知漏洞才0；已知漏洞2；命令/版本/锁/未知检查失败3；用户取消4；任何阶段未确认关闭5且不继续、不写产物。原110/111 fail-fast与合法JSON要求继续适用。中途取消不留冒充完整结果；所有阶段完成才写最终产物。
4. 明确工具真实扫描标识及各自SBOM，保留主报告兼容字段但不得只看主audit计算整体状态。镜像不支持audit时任一包total未知而非0。只记录本次执行过的检查，不说运行时已安装依赖等于锁内容。
5. 测试工具有漏洞但主clean/工具非JSON失败/锁变化/工具单阶段关闭丢失/取消/路径越界/工具缺锁，证明汇总非零及正确停止；原所有32项语义保持，不降级退出或跳过负向。
6. 最终一次官方源真实完整扫描主应用及现有openapi-validator，各自真实SBOM组件数量与audit；已有依赖无需安装。记实际版本/结果及所有锁未变。root独立复跑最终专用和真实入口。
7. 中文文档更新默认范围及限制。不声称CI、干净容器、完整G5或正式生产供应链已通过。

## DeepSeek 实施记录（原范围，交 root 复跑）

修改仅限 `scripts/supply-chain/**`、`tests/supply-chain/**`、`docs/security/**` 与本文件；
未改任何 `tools/**`、`package.json`、锁文件、CI、生产代码或 114/115 范围。

### 逐包扫描

- `discoverTargets`：默认枚举主应用 + `tools/` **下一层**同时具备 `package.json` 与
  `package-lock.json` 的真实目录。realpath 必须落在仓库 `tools/` 内；符号链接、名称不安全、
  realpath 越界、缺 `package.json` 或锁的条目一律跳过并在 `boundary.independentTools`
  写明原因，绝不扫描或执行其内容。
- 每个目标以自己的 cwd 运行真实的 `npm --version`/registry 探测/锁校验/`npm sbom`/
  `npm audit`，不复用主应用 SBOM，不把工具结果并进主应用 SBOM。逐包记录包名、版本、
  锁一致性、SBOM 格式与组件数、audit 状态与计数、该包锁文件 before/after 哈希。
- 产物独占路径：主应用在 `<outDir>/`，工具在 `<outDir>/tools/<name>/`，各有
  `sbom.cdx.json`、`audit.json`、`target.json`；汇总 `report.json`/`report.md` 在根。
  全部 exclusive 创建，不覆盖历史。
- 汇总退出：全部包干净 `0`；任一包已知漏洞 `2`；任一包命令/锁/未知失败 `3`（单包干净
  不掩盖另一包失败）；用户取消 `4`；任一阶段未确认收尾 `5`，立即停止且不写任何产物。
  110 的逐阶段收尾传递与 111 的可解析 JSON 语义继续适用于每个包。
- 新增 `--main-only`/`mode:"main"`：只扫主应用，报告 `scope=main-only`，工具在
  `boundary.independentTools` 标为未扫描并注明 "main-only mode requested"，不写全量覆盖。

### 验证

- `node --test tests/supply-chain/*.test.js`：40 pass / 0 fail / 0 cancelled / 0 skipped，
  约 19.4s，退出 0；日志 `.cache/review/supply-chain-116-dev.log`。
  新增负向：工具单包有漏洞整体 2、工具 audit 非 JSON 整体 3、工具锁被改整体 3、
  工具阶段 close 丢失整体 5 且不写产物、工具扫描中途取消、`main-only` 范围、
  坏名称/缺锁/realpath 越界跳过不扫；原 32 项语义全部保留。
- 单次官方源真实完整入口：

```
node scripts/supply-chain/run.js . --run-id ev116-official-full --registry=https://registry.npmjs.org
```

退出 0，`scope=main-and-tools`，`npm 10.9.4`：主应用 SBOM 37 组件 / audit clean total 0；
`dataapi-openapi-validator 1.0.0` SBOM 9 组件 / audit clean total 0；所有主/工具锁哈希未变；
`npm config get registry` 仍为 `https://registry.npmmirror.com`，未改配置、未安装依赖。

本包在 root 复核前不声称 CI、干净容器、完整 G5 或正式生产供应链已通过。
