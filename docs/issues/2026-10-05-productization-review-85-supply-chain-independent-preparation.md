# Review 85：G5 供应链独立预备包

依据 Goal“能先做的先做好”与 review07 §4。G0核心已冻结并由root完整unit742/PG8/UI24验证；G1/G2等正式接入仍有顺序要求。本包不依赖它们的生产行为，可以独立完成，不宣称G5验收。

## 所有权

DeepSeek V4.1 Flash 原 G0 agent，仅新增 `scripts/supply-chain/`、`tests/supply-chain/`、`docs/security/` 与本目录相关证据。不得修改任何 src、package.json/package-lock.json、其他锁文件、CI、数据库harness、已有代理文件；不得安装/升级生产依赖、提交/推送。

## 要求

- 提供跨平台 Node 脚本，严格核对主package.json与package-lock依赖/版本声明一致性及lock完整性，不假称只比顶层版本就证明整个供应链安全。允许主锁已有合法range，不机械要求所有旧依赖改exact。
- 使用实际npm官方内置 `sbom` 能力（先查当前本机help及版本）生成 CycloneDX/SPDX之一；通过已安装依赖与锁文件实际生成，输出exclusive受控文件，避免覆盖已有报告。注明第三方开发工具各自独立锁文件与主应用SBOM的边界，识别漏掉 tools/openapi-validator 等独立工具，逐项明确而不把它们混为生产依赖。
- `npm audit --json` 真实执行，保存准确脱敏结果、时间、Node/npm/依赖版本、漏洞严重度、退出语义；无网络/失败必须明确失败，不能写0漏洞。禁止audit fix或依赖变更。命令有界，子进程timeout/abort kill/reap、无后台写入，日志不含环境秘密。
- 只读运行前后比较所有package/lock哈希，输出报告可验证生成依据。分析命令完成但发现漏洞时返回明确非零安全检查结果；不要混淆命令失败和发现漏洞。
- 威胁模型写已知资产、信任边界、真实风险与已有措施/未接入措施。已有独立审计链/identity/MySQL等只能写预备模块，不能称已保护正式HTTP路径。具体产品库/真实渗透测试/远程CI/容器部署留最终，不编造。
- 使用隔离fixture做必要负向验证：锁不匹配/破坏、输出已存在、子进程停滞/取消、audit输出不是JSON/非零原因，源码真实入口。fixture不接触真实workspace依赖。
- 实际运行主应用SBOM及audit、记录真正结果与专用tests退出；产物放明确ignored `.cache/supply-chain/<runId>` 并在 docs/security 报告写可复跑命令，报告不把本机audit“未发现已知漏洞”当无风险保证。新文件是否ignored先确认，不修改.gitignore权限范围。

root独立复跑入口与负向，再验收本包。未来G5正式集成仍按review07，与容器/干净部署/密钥轮换/metrics/audit接入分别验收。
