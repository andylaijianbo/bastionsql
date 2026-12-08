# P1/P2 修复验证记录

本记录只列出**实际执行过**的验证，不把“代码已写”当作“功能已验”。命令均在
`D:\DESAYSV_WORK\业务需求开发\bastionsql` 下执行，二进制由
`go build -o /tmp/bastionsql-test.exe ./cmd/bastionsql` 生成。

## 环境

| 组件 | 版本 | 用途 |
|---|---|---|
| Go | 1.27.3（`CGO_ENABLED=1`，gcc 15.2.0） | 全量测试与 race |
| Helm | 4.2.4 | chart lint / template |
| k6 | 2.2.0 | `/svc/*` 与 `/mcp` 压测 |
| Redis | 8.10.1（端口 6390） | 限流后端 |
| PostgreSQL | 18.6（端口 5433，临时集群） | 真实存储、跨副本租约 |
| Python | 3.14.4（Windows）、3.14.4（WSL Ubuntu） | 沙箱与 rlimit |
| Node/Vitest | 项目内 | 前端单元测试与构建 |

> PostgreSQL 实际版本是 18.6（scoop 当前版本），迁移与集成测试在其上通过；
> 仓库文档标注的 PG 16 基线本次未单独复测。

## 结果

| 验证项 | 命令 / 方式 | 结果 |
|---|---|---|
| Go 全量 + race | `CGO_ENABLED=1 go test -race -count=1 ./...` | 39 包 133 测试通过，退出码 0 |
| 新增 E2E 的 race | `-race` 跑 `internal/app`、`internal/governance`、`internal/engine/pythonsandbox`、`internal/engine/executor` | 49 测试通过 |
| gofmt / vet | `gofmt -l cmd internal`、`go vet ./...` | 无差异、通过 |
| Helm | `helm lint deploy/helm/bastionsql`、`helm template`（默认与 split-planes） | lint 通过；`BASTION_AUDIT_CHECKPOINT_*`、`BASTION_REDIS_URL`、`BASTION_PYTHON_*` 正确渲染，secretKey 引用生效 |
| Redis 限流 | demo + `BASTION_REDIS_URL=redis://127.0.0.1:6390`，并发 140 请求 | 120×200 / 20×429；Redis 出现 `bastionsql:ratelimit:*` 键 |
| Redis 故障 | 指向未监听端口 | 启动失败并报 `init redis rate limiter`，退出码 1 |
| Python 沙箱（Windows） | `go test ./internal/engine/pythonsandbox` | 5 项通过，含超时强杀 |
| Python rlimit（Linux） | 交叉编译测试二进制，WSL 内运行 | `RLIMIT_AS` 超限分配失败、`RLIMIT_FSIZE=0` 写文件失败，均通过 |
| Python HTTP E2E | demo 开启 python；CLI `api apply/propose`、`review approve/activate`、`consumer binding create`；`curl /svc/analytics/orders-summary` | 200，返回 3 条已支付订单号；`meta.metadata.transform=python` |
| Python 超时 E2E | 同上发布 `py-timeout`（sleep 10s，timeout 500ms） | HTTP 504 `BASTION_TIMEOUT: Python transform exceeded 500ms`，约 2.6s 返回 |
| PG 存储 | `BASTION_TEST_PG_URL=... go test ./internal/store/postgres` | 迁移、加密、审计链、LISTEN/NOTIFY 通过 |
| PG 写幂等 | `go test ./internal/engine/executor`（PG 用例） | 并发竞争、重启重放、崩溃后 UNCERTAIN 三例通过 |
| PG sql-read | 同上 | 通过 |
| 跨副本 Webhook 去重（PG） | `TestWebhookDeliveryDeduplicatedAcrossReplicasOnPostgres` | 两个 dispatcher 各持独立 PG 连接与 LISTEN 订阅，3 个事件各投递 1 次，通过（同一进程内模拟双副本） |
| PG 后端实例启动 | `sync import --pg-url` 导入快照到 `repboot` schema，`server` 以 PG 启动 | `/readyz` 报告 `dialect=postgresql`、`migrationsApplied=9`；插入测试凭据后 `/svc/*` 鉴权通过，`/mcp tools/list` 返回工具列表 |
| 快照签名 | 两台共享 master/audit 密钥的 demo（4178/4179），CLI `snapshot export/import` | 导入成功，`skippedReleases:8`；篡改包与去签名包均被拒绝 |
| 前端 | `npm --prefix web test`、`npm --prefix web run build` | 3 个文件 9 个用例通过；构建成功 |
| 负载 `/svc/*` + `/mcp` | `k6 run tests/load/k6-consume.js`，30s、10 VUs | 5899 请求，0 失败，p95 1.6ms，MCP 0 失败 |
| 短 soak | 同上，5m、10 VUs | 5m45s，37772 请求 / 5939 次 MCP，0 失败，p95 1.7ms，退出码 0（脚本支持 2h，本次未跑满） |

## 实测发现

- demo 默认把消费者限到 **120 次/分钟**。首次按 10 VUs 压测时 4911/5871
  请求被 429 拒绝，k6 阈值失败——这是限流生效，不是服务错误。验证前需用
  管理员令牌提高绑定限额；`tests/load/README.md` 已补充该前置条件和命令。
- 快照导入要求源、目标实例使用相同的 `BASTION_MASTER_KEY` 与
  `BASTION_AUDIT_HMAC_KEY`；demo 默认每次启动生成临时密钥，跨实例验证需显式
  传入。
- 快照按设计不携带账号和消费者密钥明文/哈希，导入后的新实例需要另行配置
  身份（本次验证用一次性测试凭据插入 PG）；这符合最小泄露原则，但灾备恢复
  流程必须单独管理账号与密钥。
- `python-transform` 的输出字段必须出现在 API 的 `fields` 中，否则会被字段
  投影裁掉（响应只剩 `{}`，但 `meta.metadata.inputRows` 可确认沙箱已执行）。
