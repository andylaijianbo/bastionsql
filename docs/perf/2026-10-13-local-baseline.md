# G2 本机真实性能基线（2026-10-13）

依据 review-03 §4 与 review-191 执行规格。执行者：DeepSeek V4.1 Flash；主代理最终独立复核。**不声明企业容量**，只是本机隔离环境的一次可复算基线。

## 环境

| 项 | 值 |
| --- | --- |
| OS | Windows_NT 10.0.19045 x64 |
| CPU | Intel(R) Core(TM) i5-6300HQ CPU @ 2.30GHz，4 逻辑 CPU |
| 物理内存 | 16570355712 bytes |
| Node | v22.22.1 |
| PostgreSQL | 16.14（本脚本自有的 embedded 集群；每轮独立启动/停止） |
| Store | 正式 `createPostgresStore`，隔离随机 schema，每轮自己的数据 |
| 实例 | 2 个真实 HTTP 实例，共享同一 schema 与同一共享限流 |
| 数据源 | 真实 PostgreSQL 业务数据源（同一隔离库内的表） |
| 服务源码 hash | 每个报告内 `source.hash`（9 个服务路径模块 + 本脚本） |

## 运行命令

```
node scripts/perf/cluster-load.js --embedded --scenario normal    --instances 2 --concurrency 4  --duration 3000 --warmup 500 --out docs/perf/2026-10-13-normal-c4.json
node scripts/perf/cluster-load.js --embedded --scenario normal    --instances 2 --concurrency 16 --duration 5000 --warmup 500 --out docs/perf/2026-10-13-normal-c16.json
node scripts/perf/cluster-load.js --embedded --scenario throttled --instances 2 --concurrency 8  --duration 3000 --warmup 500 --rate-limit 60 --out docs/perf/2026-10-13-throttled-c8.json
```

`--warmup 500` 与测量段分开统计；两段共用同一个滑动窗口配额（因此 throttled 的实际额度按整轮核对，见下）。

## 结果（测量段）

| 轮次 | 请求 | 2xx | 429 | 意外 | p50 | p95 | max | 每实例 2xx |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal 并发 4，3s | 184 | 184 | 0 | 0 | 30ms | 144ms | 1513ms | 92 / 92 |
| normal 并发 16，5s | 538 | 538 | 0 | 0 | 144ms | 242ms | 607ms | 269 / 269 |
| throttled 并发 8，3s，额度 60/min | 472 | 36 | 436 | 0 | 58ms | 256ms | 269ms | 18 / 18（成功）+ 218 / 218（429） |

- 百分位定义：按该段样本的就近秩（nearest-rank），成功与 429 分开计算；空样本为 `null`，不是 0。
- throttled 整轮（含 warmup 24 次）成功 = **60**，正好等于配置额度，429 共 436 次且全部带 `Retry-After`（最小 57 秒），意外错误 0。说明配额确实由数据库共享状态裁定，不是本地计数。
- warmup 段明显更慢（并发 4 时 p50 1379ms），是首个请求的连接/池/语句准备成本，故与测量段分开。

## 连接池观测（本运行自己的连接）

报告内 `poolObservations` 每 250ms 采样一次（并发 4 轮 11 次、并发 16 轮 21 次、throttled 轮 13 次），包含每个实例：

- `storePool`：正式 Store 连接池 `max/total/idle/waiting`；
- `coordinationPool`：正式共享协调池同一组计数与 `unconfirmed`；
- `datasourcePools`：业务数据源池同一组计数（**按 id，只有 max/total/idle/waiting 与关闭/未确认数量**，不含 URL/主机/用户名/凭据/SQL）；池是首次使用时惰性建立的，未建立的条目直接不出现，不伪造 0；
- `pg.byApplication`：只按本次运行自己的 `application_name`（`dataapi-perf-admin`、`dataapi-perf-0/1`）聚合的连接数，不读取其他会话细节。

## 可复算

同一原始样本可重新计算全部统计，且与报告一致：

```
node scripts/perf/cluster-load.js --recompute docs/perf/2026-10-13-throttled-c8.json
```

实测：`measured`/`warmup` 的分位与计数、以及 checks 全部与报告逐字段相同。

## 已知局限（如实记录）

- 运行间波动明显：并发 4 的本机重复轮为 493 请求、p50 23ms、p95 33ms，而首轮为 184 请求、p50 30ms、p95 144ms（同时段本机还有编辑器/代理进程占用 CPU）。本报告同时保留两轮原始 JSON（`2026-10-13-normal-c4.json`、`2026-10-13-normal-c4-repeat.json`），不取较好看的一轮。
- 4 逻辑 CPU 的笔记本上并发 16 的 p50(144ms) 明显高于并发 4，是排队/上下文切换的表现，不代表服务端容量。
- 仅本机内网回环，无 TLS 终止、无负载均衡、无跨机网络；不构成企业容量结论。
- 原始 JSON 里不写任何 token、SQL 参数或个人数据；每轮自己的 schema 与 embedded 集群在结束时删除，只有未确认关闭才会非零退出。

## 原始数据

| 文件 | SHA256 | 说明 |
| --- | --- | --- |
| docs/perf/2026-10-13-normal-c4.json | A09B96CB846187BAA60BB3A2AF11E1A21F9D4390374ACA58BADFCD14DC68B750 | normal 并发 4 |
| docs/perf/2026-10-13-normal-c4-repeat.json | F379AEA64CA7D211413B96BB78D7AA82D92D446E1BBEFBA842AC704F8162E3DB | 同配置重复轮（波动证据） |
| docs/perf/2026-10-13-normal-c16.json | 2F59D4EAB37836271A682AD8DB8D515B47A09F2E33F033D79FA73158AE799999 | normal 并发 16 |
| docs/perf/2026-10-13-throttled-c8.json | AECDFAE51637B6423D8CDDCB21437C613ED1A08972D24A8565BABA266723CF79 | throttled 并发 8 |
