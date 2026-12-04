# Review07 实施证据：服务指标正式接入与 /metrics 授权边界

日期 2026-10-13。实施者 DeepSeek V4.1 Flash（唯一）。对应 review-07 §1（指标/日志）、roadmap Phase 5 门槛「`/metrics` 暴露上述指标且有测试；告警规则示例文件」。

## 1. 接入前的事实（缺口）

- `src/server/operations/metrics.js` 有完整且有单测的指标注册表（固定标签白名单、有限取值枚举、序列上限）。
- `src/server/operations/index.js` 注释即写明「未接入运行服务」；实测 `src/server/http/index.js` 只有 `/healthz`、`/readyz`，**没有任何 `/metrics` 路由**，也没有请求计数接入。

## 2. 本次实现

| 文件 | before | after |
| --- | --- | --- |
| src/server/operations/serving-metrics.js（新增） | — | F0218BB467E315A3579EBA31E96B7C923E32FC76BE1E1BE13DE1B0DE1A397F3E |
| src/server/operations/index.js | 见 baseline | 5F9D0D8F6AEC470B566F040AABDAC28394AA8BFAF503238652328352A6A9A5E2 |
| src/server/http/index.js | 579F98561694F40F18404B2E3392408F4633DCB5FE09A70A7FE960CEAC3285CB | D6F8CE220FACDF18D2B92F8E5631E7B835F88BF4B1071A32B44F2EF38A522CBC |
| src/server/index.js | 1612D56DA82D9287D6B193E6F933A483E36EBB81A2236B7F2CDEC8C9C8AAD898 | 3DB9806E3F463D7D634D1DBC746E94A956BA815878DF9FC1E28CFA9DA401BC05 |

- 指标家族（全部标签为有限枚举，基数固定）：
  - `dataapi_requests_total{route,method,outcome}` / `dataapi_in_flight{route,method}` / `dataapi_request_duration_ms{route,method}`（直方图桶 5ms…10s）；
  - `dataapi_responses_total{route,method,status}`（状态类别 2xx/3xx/4xx/5xx/other）；
  - `dataapi_rate_limit_hits_total{result}`、`dataapi_auth_decisions_total{result}`；
  - `dataapi_job_runs_total{job,result}`、`dataapi_jobs_active{job}`（本进程调度器真实在跑数，起跑加、结算减）；
  - `dataapi_pool_connections{kind,phase}`（本进程自有 Store/协调池/业务池的 max/total/idle/waiting/unconfirmed；业务池只做聚合，数据源 id 永不成为标签）。
- 路由标签是**固定分桶**（`/svc`、`/manage`、`/mcp`、`/healthz`、`/readyz`、`/metrics`、`other`），原始 URL、query、token、traceId 都不可能成为标签值；注册表在越界时会直接拒绝（测试覆盖）。
- 每个请求只观测一次：`handler` 入口 `beginRequest`，`finally` 里按最终状态收尾；重复收尾返回 false，不会双计数。
- `/metrics` 授权边界：**默认不公开**。需要 `DATAAPI_METRICS_TOKEN`（服务令牌，`timingSafeEqual` 比较）或 platform-admin 作者的 Bearer token；未带凭据 401 + `WWW-Authenticate`，凭据不足 403，且未授权响应体里没有任何序列。每次拒绝计入 `auth_decisions_total{result="rejected"}`。
- 池 gauge 在抓取时现场发布（无定时器），读的是本进程真实的 `storePool`/`coordinationPool`/`datasourcePoolStats()`；没有池的对象不发布（不伪造 0）。

## 3. 实际测试

| 测试 | 内容 | 结果 |
| --- | --- | --- |
| tests/server/metrics-serving.test.js（新增 4 项） | 未认证 401 且无序列；服务令牌 200 + platform-admin 200 + developer 403；每请求一次计数与固定标签（3 次 /healthz = 精确 3，含 in_flight 归零、直方图 count=3）；内存实例不伪造 store/协调池数字，未写序列为 null | 4/4，784.2817ms，exit 0（.cache/review/deepseek-g5-metrics-test1.log） |
| tests/integration/pg-metrics-serving.test.js（新增 1 项，真实 PG） | 真实 PG Store 实例：未认证 401；admin 抓取 200；`kind="store",phase="max"} 3`、`phase="total"} 2`、`kind="coordination",phase="max"} 4` 均为本进程真实连接数；未授权抓取被计为 4xx 且 `auth_decisions_total{result="rejected"} 1` | 1/1，10744.1066ms，exit 0，自有 embedded PG 停止并清理临时目录（.cache/review/deepseek-g5-metrics-pg.log） |
| 全 unit（kernel/cli/server）回归 | 760/760，81 suites，0 fail/cancel/skip/todo | 35019.6937ms，exit 0（.cache/review/deepseek-g5-metrics-unit.log） |

说明：直方图/`in_flight` 的桶与计数来自真实请求；`/metrics` 自身的那一次请求在响应体渲染之后才记账，因此出现在下一次抓取里（测试按此断言，不取巧）。

## 4. 运维产物示例

- `docs/ops/prometheus-scrape-example.yml`（8AC00DFB2164EF223DD9297BAA4CFA4D3FEF151C6DB6F830D816684E7CE30AAB）：抓取示例，令牌来自文件而非仓库。
- `docs/ops/alert-rules-example.yml`（5A5A3FADB6A406E4A7C93572288AF30ED807D935413F39EC195DB458566B7F2B）：5xx 比例、无成功请求、p95 延迟、限流饱和、Store 池排队、任务失败示例规则；明确标注阈值需按真实 SLO 再定，不是已通过的企业告警栈验证。

## 5. 边界与未完成

- 只实现 review-07 §1 的指标接入与 `/metrics` 边界；结构化 JSON 日志/trace adapter、审计链 CLI、密钥轮换演练、部署产物、供应链报告仍在其后（见总交付清单）。
- `auditor` 角色尚未加入角色集合（当前允许 platform-admin 或服务令牌）；加入 auditor 需要同时调整 `src/kernel/roles.js` 与角色映射测试，属身份域改动，与 G3 一起做。
- 未提交/未 push/未部署；未安装全局环境；未操作未知进程或资源。
