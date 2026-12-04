# 供应链威胁模型（预备，非 G5 验收）

## 资产

- 主应用 `package.json` 与 `package-lock.json`（本次 SBOM/audit 的边界）。
- 用于构建与运行服务、CLI 的已安装 `node_modules`。
- `tools/*` 下一层的独立开发工具包（例如 OpenAPI validator），各自持有独立锁文件，
  与主应用分开扫描，不混进主应用 SBOM。

## 信任边界与真实风险

- 任何从 registry 取回的内容都是不可信输入：抢注包名、维护者账号被入侵、恶意
  postinstall 脚本、以及带漏洞的传递依赖。
- 锁文件是唯一可复现的解析版本与 integrity 记录；`package.json` 与锁不一致是真实
  供应链风险，不是代码风格问题。
- 漏洞数据库本身不完整。`npm audit` 需要网络；registry 未实现审计端点时结论是
  “未知”，永远不是“无漏洞”。
- 本包写入 `.cache/supply-chain/<runId>` 的报告可能包含依赖名与版本；报告在落盘前
  做结构化脱敏（JSON 的属性键与值都处理），因此不会包含 registry token、
  Authorization/Cookie header、URL 里的用户名口令，或 `*_KEY` 类环境变量值。

## 本预备包已具备的措施

- 严格的声明/锁定一致性检查，覆盖传递项的 `version`/`resolved`/`integrity` 存在性；
  range 满足性使用 npm 自带的 `semver`，加载不到时明确标记 `not-verified` 而不是猜测。
- 通过 `npm sbom --sbom-format cyclonedx` 真实生成 SBOM；payload 先结构化脱敏，再写入
  exclusive 路径，已有报告不会被覆盖。
- 真实执行 `npm audit --json`：有界超时、停滞时 SIGKILL、结构化脱敏，
  并把“命令失败”和“发现漏洞”分成不同结果；从不执行 `audit fix`，从不改依赖。
- 记录每个锁文件的 before/after 哈希，证明整次运行为只读。
- 独立工具（`tools/` 下一层、同时具备 `package.json` 与 `package-lock.json`）以各自
  cwd 真实运行 `npm sbom` 与 `npm audit`，记录其 `package.json` 路径、真实
  `name`/`version`、锁文件哈希与逐包结果；缺锁、名称不安全或 realpath 越界的条目
  一律拒绝并注明原因，且整体返回非零，不声称已覆盖。
- discovery 与锁哈希共用一份校验范围：`tools` 根必须是工作区内的真实目录（链接或
  realpath 越界即拒绝），成员及其包文件必须是其下普通文件；被拒绝的条目不读取、
  不哈希，因此不会顺着链接把工作区外的文件读进来。
- `npm --version`、registry 探测属于必要证据；拿不到可用值时整体为工具失败（非零），
  不会因为其余包干净而以 0 结束。
- 支持仅本次命令生效的 `--registry`；不修改用户或全局 npm 配置（默认仍是
  `registry.npmmirror.com`）。
- abort signal 贯穿总入口与子进程：预取消不 spawn，运行中 kill 并以真实 `close`
  确认收尾；首轮 kill 失败会重试，无法确认回收时如实标记 `cleanupFailed`。中断后
  停止后续扫描且不写产物。

## 明确尚未实现（不得当成已有保护）

- 无 CI 接入、无干净容器安装校验、无密钥轮换、无远程审计日志流水线（属后续 G5）。
- 除 `tools/` 下一层外的其它目录与深层嵌套工作区不在本次范围内；
  记录本次实际执行的检查，不把运行环境已安装的依赖视为锁文件已验证。
- identity、MySQL adapter 与独立审计链尚不覆盖生产 HTTP 路径的供应链场景。
- audit 结果为干净时不代表风险为零。
