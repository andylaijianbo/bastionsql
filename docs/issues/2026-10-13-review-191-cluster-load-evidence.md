# Review191 实施证据：G2 真实性能基线脚本与实跑

日期 2026-10-13。实施者 DeepSeek V4.1 Flash（唯一）。基线数字见 [docs/perf/2026-10-13-local-baseline.md](../../perf/2026-10-13-local-baseline.md)。本文件不是 G2 完成声明。

## 1. 交付物

| 文件 | SHA256 | 说明 |
| --- | --- | --- |
| scripts/perf/cluster-load.js | D341B118949E746DD6072559A1CB519C6D5C3B0F9E2ADC4EC6F9D8723DF5A891 | 负载脚本 |
| tests/perf/cluster-load.test.js | 1DB0C75BE0B311DA7DB21D157CD482967F304DF70AD86F64A0D8C43F56974049 | CLI/统计/真实失败行为覆盖 |
| docs/perf/2026-10-13-normal-c4.json | A09B96CB846187BAA60BB3A2AF11E1A21F9D4390374ACA58BADFCD14DC68B750 | 原始样本 |
| docs/perf/2026-10-13-normal-c4-repeat.json | F379AEA64CA7D211413B96BB78D7AA82D92D446E1BBEFBA842AC704F8162E3DB | 同配置重复轮 |
| docs/perf/2026-10-13-normal-c16.json | 2F59D4EAB37836271A682AD8DB8D515B47A09F2E33F033D79FA73158AE799999 | 原始样本 |
| docs/perf/2026-10-13-throttled-c8.json | AECDFAE51637B6423D8CDDCB21437C613ED1A08972D24A8565BABA266723CF79 | 原始样本 |

授权范围内另改一处只读统计：`src/server/datasource/index.js` 新增 `poolStats()`（0640CFFAA7434FB6C04E59C2A9E1CBDB7561F32667078330DEBF9600D62ADD6D → 4C3910FB9763662832011DC4AFD525FC77FD675EC37F78F6198D5A3E67B160BC），只返回数据源 id、`max/total/idle/waiting` 与关闭/未确认数量；不含 URL、主机、用户名、凭据或 SQL，不改查询路径与生命周期。

## 2. 规格逐条对应

| review191 要求 | 实现 |
| --- | --- |
| 配置并发/时长/实例数/场景/输出路径；正整数/上限/未知参数严格拒绝；默认小负载；`--help` 不启动资源 | `parseArgs` 白名单 switch，未知参数直接 `UsageError`（exit 2）；`--instances 2..8`、`--concurrency 1..64`、`--duration 200..600000`、`--warmup 0..60000`、`--scenario normal|throttled`、`--out`；`--help` 在创建任何资源前返回 |
| `--embedded` 用现有 harness，或明确测试 PG 环境；无配置失败，绝不回退 mock/正式连接；实例 ≥2 | `--embedded` → `scripts/lib/postgres-harness.startEmbeddedPostgres`；否则要求 `DATAAPI_TEST_PG_URL`，缺失即失败（exit 1，无完成标记）；`--instances < 2` 拒绝 |
| 隔离随机 schema、测试数据、消费者/凭据/发布全归属本次；不改用户配置；凭据只留内存 | 每轮 `dataapi_perf_<12hex>` schema + `perf_rows` 种子；自己 bootstrap admin、自己 consumer/credential/binding/发布；报告只写环境变量**名字**，`credentialsWrittenToReport:false` |
| warmup 与测量分开；有界 worker；各请求有期限；停止发起后有界 drain；记录实例/相对时间/延迟/status/错误类别 | 两段独立样本（`phase: warmup|measured`）；每个 worker 循环到段截止时间才停止，返回前等所有在飞请求结算；每请求 `AbortController` 5s 上限；样本含 `instance/tRelMs/latencyMs/status/ok/category/retryAfter` |
| 解析 HTTP 正文并核对数据，错误正文 200 不算成功；不保存 token/SQL/个人数据 | 2xx 必须 `body.data` 为数组且行数等于种子行数，否则记 `payload-mismatch` 并计入意外错误；样本不写 token、SQL 或参数 |
| 至少 normal 与 throttled 两场景；normal 出现非预期 429 视作失败；throttled 要有真实成功与 429、Retry-After 合法 | `checks` 用 `--scenario` 分别断言；throttled 实测整轮成功 60（= 配置额度）、429 436 次且全部带合法 `Retry-After`（最小 57s） |
| 相同 binding 跨实例共享，实际数据库额度与响应数量可核对；不靠本地配额冒充 | 限流走正式共享 PG 限流器（`clusterStatus().rateLimit.shared=true`，窗口 60000ms）；报告 `quota` 段用整轮真实样本核对 2xx 总量 == 额度 |
| 每实例定期读取真实 Store/协调池/业务池统计（最大/实际/等待/采样时间）；业务池惰性建立时 0 要真实解释；不按配置假造 | 250ms 采样 `storePool`/`coordinationPool`/`datasourcePools` + `pg.byApplication`；业务池用新 `poolStats()`，未建立的条目直接不出现并标 `lazy:true` |
| 另统计自己的 PG 连接，禁止扫出其他连接细节 | `pg_stat_activity ... WHERE application_name = ANY($1)`，只有本次自己的 `dataapi-perf-admin`、`dataapi-perf-0/1` |
| 原始 JSON 含 OS/CPU/内存/Node/PG 版本/配置与源码 hash/时间/样本数/并发/时长/warmup/每实例分布/成功·429·意外占比/p50·p95 定义 | 报告 `environment`、`source`（9 文件排序 hash）、`config`、`scenarios[0].args`、`quota`、`perInstance`、`latencyMs.note` 全部具备 |
| 同一原始样本计算报告，支持安全复算/导出 | `--recompute <raw.json>` 用同一 `summarize` 重算；实测与报告逐字段一致 |
| 不测协调器/mock/浏览器后称 HTTP 基线 | 真两个 HTTP 实例 + 真实 PG Store + 真实 PG 业务数据源 |
| finally 只关自己创建的资源；任何未确认关闭都失败；Ctrl+C 有界收尾；完成标记等收尾成功才写 | `finally` 依次 close servers → stores → drop 自己 schema → end admin pool → stop embedded；任何清理失败打印并强制非零；`PERF_RUN_COMPLETE` 只在无错误时输出 |

## 3. 实跑（review191 要求的三个运行）

| 运行 | 命令要点 | 测量段 | 结果 |
| --- | --- | --- | --- |
| normal 并发 4 / 3s | `--embedded --scenario normal --instances 2 --concurrency 4 --duration 3000 --warmup 500` | 184 请求 | 184×2xx、0×429、0 意外、p50 30ms、p95 144ms |
| normal 并发 16 / 5s | `--instances 2 --concurrency 16 --duration 5000` | 538 请求 | 538×2xx、0×429、0 意外、p50 144ms、p95 242ms |
| throttled 并发 8 / 3s | `--scenario throttled --concurrency 8 --duration 3000 --rate-limit 60` | 472 请求 | 36×2xx + 436×429、0 意外；整轮 2xx=60=额度 |
| normal 并发 4 重复轮 | 同第一行，`--out ...-repeat.json` | 493 请求 | 493×2xx、p50 23ms、p95 33ms |

日志（各自自然退出、每轮自有 embedded PG 停止并删除临时目录）：

| 日志 | 内容 | exit |
| --- | --- | --- |
| .cache/review/deepseek-191-normal-c4.log | 184 请求轮，`PERF_RUN_COMPLETE` | 0 |
| .cache/review/deepseek-191-normal-c16.log | 538 请求轮，`PERF_RUN_COMPLETE` | 0 |
| .cache/review/deepseek-191-throttled-c8.log | 额度 60 轮，`PERF_RUN_COMPLETE` | 0 |
| .cache/review/deepseek-191-normal-c4-repeat.log | 493 请求轮，`PERF_RUN_COMPLETE` | 0 |
| .cache/review/deepseek-191-tests.log | 脚本单测 6/6，0 fail | 0 |
| .cache/review/deepseek-191-smoke.log | 首次冒烟（并发 2/1s，100 请求） | 0 |

`tests/perf/cluster-load.test.js` 覆盖：默认值、未知/越界参数拒绝（12 组）、空段统计为 `null`、`--help` 不启动资源、用法错误 exit 2、缺测试 PG 时 exit 1 且不写完成标记。实跑 6/6 通过。

## 4. 边界与未完成

- 只是本机隔离基线；无企业容量、无 SLA 结论。运行间波动已如实保留（同配置 184 → 493 请求），原因是同时段本机其他进程占用 CPU。
- 未做 TLS 终止/负载均衡/跨机网络下的测量；四逻辑 CPU 上并发 16 的延迟已明显升高。
- 外部测试 PG 模式只删除自己确切的 schema，不删数据库/目录、不杀未知进程。
- 未提交/未 push/未部署；未安装全局环境。
