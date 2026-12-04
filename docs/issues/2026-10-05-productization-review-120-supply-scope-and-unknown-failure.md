# Review120：116扫描范围与未知结果拒绝成功

116尚未接受。root最终冻结源码实际复现三项要求缺口，不能用40项自测绿替代本包要求。

## 完成标准与实际证据

1. 主应用真实空依赖fixture+tools/missing-lock/package.json但没有锁，默认完整入口实际npm官方源SBOM/audit：scope=main-and-tools、skipped记录no package-lock.json，exit0并写产物。未知工具检查失败被主clean掩盖。日志`.cache/review/root-supply-missing-lock-after116.log`，fixture`.cache/review/root-supply-missing-lock-fjs7a1`。应拒绝整体成功，exit3。
2. 在root自己创建的fixture中，将整个tools目录做junction指向fixture workspace外的自有outside-tools：实际discoverTargets返回tools/fixture-tool且confined=false、skipped空；snapshotLockfiles也读取其两个外部文件。日志`.cache/review/root-supply-tools-link-after116.log`，fixture`.cache/review/root-supply-tools-link-2rALfj`。代码只校验child是否在realToolsRoot内，漏掉realToolsRoot自身必须仍在workspace内且不是link；哈希遍历也仍follow symlink。应拒绝根/成员链接、越界；不能在发现拒绝后又通过哈希读取外部文件。
3. root运行时仅把真实--version子进程替换为自己创建的Node exit7，其他真实官方npm SBOM/audit正常，显式main-only隔离工具缺锁因素：npm=null、npmError='npm --version exited 7'但exit0。日志`.cache/review/root-supply-version-failure-after116.log`。116明确版本检查失败也必须3，不应未知版本还整体成功。

所有fixture在.cache/review内自有，不修改真实tools/package/lock/配置，不安装依赖；唯一junction指向同一自有fixturebase内，没有访问企业目录。无本次活子进程。

## 修改范围与要求

仍仅供应链scripts/tests/securitydocs及证据，不改生产、tools/package/lock、CI、PG测试/harness。

- 完整范围遇到缺锁、坏名称、链接、越界、无法读取/解析等需明确未验证且整体exit3；不spawn拒绝目标。普通无package.json的非包文件夹可以明确不属于扫描包，不能让实际package存在却缺锁的包得到完整成功。显式main-only的主动排除本身不是失败，但仍报准确范围。
- discovery与snapshot哈希使用同一经过校验的真实范围，tools根及每成员/包文件的link/越界均防护；拒绝目标不读取外部JSON或哈希。默认完整报告范围拒绝/版本未知不能0。不能以忽略异常、返回空工具列表来解决。
- version命令失败/无版本/格式不合法，registry探测失败等必要证据未知作为工具失败，准确非零；不伪造npm版本或registry。失去close仍5优先，用户取消4语义保持。
- 增加整体tools junction根负向、缺锁整体3、版本单阶段失败其余clean整体3及不读取外部文件证明；当前跳过工具测试补整体非零断言，原40项安全语义不放宽。
- targeted与最终真实官方全范围各一次稳定写MD后冻结交root。当前源码仍未接受，不开始CI或完整G5。

## DeepSeek 实施记录（原范围，交 root 复跑）

修改仅限 `scripts/supply-chain/**`、`tests/supply-chain/**`、`docs/security/**` 与本文件；
未改生产、`tools/**`、任何 package/lock、CI、PG 测试/harness 或 119。

### 三项缺口的修复

1. 缺锁等未验证项不再“跳过换成功”：完整范围内缺 `package-lock.json`、名称不安全、
   成员或包文件是链接、realpath 越界、`package.json` 无法解析等一律记入
   `boundary.rejectedTools` 并整体返回 `3`；没有 `package.json` 的普通目录只是
   “不是包”，记录 `notPackageTools`，不影响退出码。被拒绝的目标不 spawn。
2. discovery 与锁哈希改用同一份 `resolveScanScope`（`lib.js`）：`tools` 根自身必须是
   工作区内真实 `tools` 目录（是链接或 realpath 越界即拒绝），每个成员及其
   `package.json`/`package-lock.json` 必须是该根下的普通文件；被拒绝条目在 discovery
   即停止，不再进入 `snapshotLockfiles`，因此不会读取或哈希外部文件。
3. `npm --version` 失败/无版本/格式不合法、`npm config get registry` 失败/不可用
   都判为未知证据：返回 `failed:true`、`stage`、`exitCode:3`、不写产物、不继续扫描；
   CLI 以非零退出且不写成用户取消。`cleanupFailed`（`5`）与用户取消（`4`）优先级不变。

### 验证

- `node --test tests/supply-chain/*.test.js`：45 pass / 0 fail / 0 cancelled / 0 skipped，
  约 21.5s，退出 0；日志 `.cache/review/supply-chain-120-dev.log`。新增：整体 `tools`
  junction 越界、成员链接越界、缺锁/坏名整体非零、`--version` 退出 7、版本串非法、
  registry 探测失败、`--main-only` 主动排除不算失败；原 40 项语义不放宽。
- 定向真实负向（`.cache/review/root120-missing-lock-fixture`，真实 npm 官方源）：
  exit 3、`rejectedTools=[tools/missing-lock: no package-lock.json]`、主应用仍真实扫描。
- 最终真实官方全范围一次：

```
node scripts/supply-chain/run.js . --run-id ev120-official-full --registry=https://registry.npmjs.org
```

退出 0：主应用 SBOM 37 / audit clean total 0；`dataapi-openapi-validator 1.0.0`
SBOM 9 / audit clean total 0；无 rejected 条目；所有主/工具锁哈希未变；
`npm config get registry` 仍为 `https://registry.npmmirror.com`。

本包在 root 复核前不声称 CI、干净容器或完整 G5 通过。
