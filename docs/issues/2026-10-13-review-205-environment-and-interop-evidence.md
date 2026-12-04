# review-205：环境维度、通知渠道与协议互通（批次证据合并）

日期：2026-10-13。实施者：DeepSeek V4.1 Flash（唯一实施者）。本文件合并第 6 批
（环境维度、通知渠道、MCP 标准客户端、真实 MySQL、SQLite 版本、容器 CI）的证据，
供总交付清单引用。数值来自本仓库既有原始日志（未覆写）。

## 1. 完整 dev/test/prod 环境维度

- 每环境 active 指针：`apis.activeReleases`（`{dev,test,prod} → releaseNo`）；
  旧 `activeReleaseNo` 仅代表 prod 指针（`src/server/publication/index.js`、
  `src/server/store/index.js` 的 `getActive(apiId, environment)`）。
- `candidate`/`approval`/`release`/`activation`/`binding`/`datasource`/`invocation`
  均带环境；`/svc/...` 固定 prod，`/svc/{env}/...` 按路径选环境；跨环境数据源在
  propose 阶段即 Blocked。
- PG 迁移 `0009_environment_dimension.js` 把旧数据补成 prod。
- 证据：`tests/server/environment-approval-gate.test.js`（本次全量 PG 回归中通过）。

## 2. 配置式通知渠道（飞书 / 企业微信机器人）

- `src/server/config.js` 支持 `notifications.channels.<name>.type ∈ {webhook,
  feishu-bot, wecom-bot}`，未知类型启动即拒；未配置默认禁用、不宣称已发送。
- `deploy/studio-server.example.yaml` 给出 feishu/wecom 示例。
- 真实发送/真实收件人/升级规则：留最终决策（见总清单）。
- 证据：`tests/server/notification-outbox.test.js`（本次全量 PG/unit 回归中通过）。

## 3. MCP 标准客户端互通（JavaScript SDK 与 Python）

- 版本矩阵按官方修订，含 `2025-11-25`（SDK 请求的实际版本）：
  `2026-07-28 / 2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05`
  （`src/server/mcp/index.js`）。
- 三种独立客户端：fetch+SSE、`node:http` 手写解析、纯标准库 Python
  (`tests/clients/mcp_client.py`)。标准 SDK 互通用官方 JavaScript SDK 客户端验证。
- 本轮复跑（原始日志 `.cache/review/policy-mcp-interop.log`）：
  `tests/server/mcp-sdk-interop.test.js` + `mcp-protocol.test.js` +
  `mcp-python-client.test.js` = 3/3，exit 0。

## 4. 真实内嵌 MySQL 验收

- `src/server/datasource/adapters/mysql.js`：参数绑定、只读事务、server timeout、
  maxRows+1 截断、TLS/DNS/pool 边界，禁止 multiStatements 与调用方覆盖连接选项。
- 真实（本机隔离启动的）MySQL 安全套件：11/11，0 fail，优雅停止并删除临时数据目录
  （`.cache/review/final2-mysql.log`，`[mysql-test] local MySQL stopped`）。
- 运行器 `scripts/run-mysql-tests.js`；不操作任何未知历史 MySQL 实例。

## 5. 原生 SQLite 版本入供应链报告（review-165）

- 供应链报告记录运行时的原生 SQLite 版本（`node:sqlite` 内建，npm audit 不覆盖），
  Node 版本与 SQLite 版本一并写入 `report.md`（`.cache/supply-chain/.../report.md`）。
- 官方 audit 源（registry.npmjs.org）实跑：lock 一致、SBOM 37+9 组件、npm audit
  clean(0)、exit 0（`.cache/review/supply-chain-final.log`）。
- 镜像不支持 audit 的原始失败记录保留（`.cache/review/supply-chain-165.log`，exit 2），
  未以镜像失败替代可行验证。

## 6. 部署产物与容器 CI

- `deploy/Dockerfile`、`docker-compose.yml`、`docs/ops/deployment.md`、
  `scripts/deploy-drill.js`（容器无关的干净环境：启动→/readyz→真实管理调用→停止→
  WAL 感知备份→重启保留数据→新目录恢复并校验审计链）与 CI job 已就绪。
- **本机无容器引擎**：Dockerfile/Compose 未在本机实际构建；实际构建在 CI。如实记录，
  未虚构 CI 成功。

## 7. 本批回归（既有原始日志）

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| 全单元 | 807/807，0 fail | `.cache/review/final2-unit.log` |
| 全量默认 PG | 383/383，0 fail | `.cache/review/final2-pg.log` |
| Playwright | 27 passed | `.cache/review/final2-playwright.log` |
| 内嵌真实 MySQL | 11/11，0 fail | `.cache/review/final2-mysql.log` |
| 供应链（官方源） | exit 0，audit clean | `.cache/review/supply-chain-final.log` |

## 8. 纪律

未提交/未 push/未部署、未全局安装、未对外发送真实通知；未操作未知进程或资源；
未删除或覆写既有失败日志。
