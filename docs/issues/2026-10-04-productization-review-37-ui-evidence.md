# Review 37 交付证据：工作台读取错误、真实设置值与工作台回归

2026-10-04。实现范围：`app.js`、`styles.css`、`tests/prd.spec.js`。未修改 `src/**`、`package.json`、Store、provider、cluster。

## 1. 命令与结果

| 命令 | 结果 |
|---|---|
| `npx playwright test` | **24 passed**，0 failed，0 skipped，约 28 秒，自然退出 |
| `npx playwright test --grep "Section 30"` | 12 passed（⑤–⑯ 全部新增场景） |
| `node --check app.js` | 语法通过 |
| `Get-NetTCPConnection -LocalPort 4179` | 运行结束后无占用；playwright 相关 node 进程数为 0 |

全套包含原有 12 项（含修复定位后的“第二操作者无法保存已锁定 API”）与新增 12 项（⑤–⑯）。

## 2. Review 37 五项逐条闭环

1. **读取失败不再伪装空结果**：`refresh()` 的 `/apis`、`/candidates`、`/audit` 分别记录 `{state, status}`；失败时工作台“待我审的”“最近发布/回滚”与 API 目录/列表显示 `[data-workbench-state]` 错误状态与“重新加载”，不再显示“没有待审/暂无记录”。`loadSelected()` 的审批读取失败显示“读取失败”并禁用通过审批/要求修改，提供重试。测试：⑩（区段错误状态+重试）、⑭（审批读取失败+重试）。
2. **布尔缺字段不是 false**：新增 `optionalBoolChip/optionalBoolText`，TLS/behindTls/trustProxy/CORS 在字段缺失时显示“未提供”，真实 `false` 显示“未启用”；Token TTL 与密钥说明改为字段存在时显示真实值（`tokenTtlDays`、`secrets.configured.*`），缺失才提示未提供。测试：⑪（缺失/真实 false/真实 true 两轮 route stub）。
3. **消费端页重试按失败资源**：`reloadSettingsResources()` 支持按资源键重试；消费端页同时刷新 `/consumers` 与 `/bindings`，bindings 失败时重试按钮携带 `data-settings-retry-keys="bindings"` 并只请求 bindings。测试：⑫（bindings 500 → 错误状态 → 重试后真实空结果，且实际发出 ≥2 次 bindings 请求）。
4. **会话代次隔离**：新增 `sessionGeneration` 与 `isCurrentSession()`；`refresh/loadSelected/loadSettingsData/reloadSettingsResources/detectMode/runDebug` 的 Store 写入全部在代次校验之后，读取任务本身只产生局部结果（含 401 不再预先写 `needsLogin`）。登录/退出/切换/清除 token 均调用 `newSession()` 清空 api/candidate/审计/设置/选中详情。测试：⑬（旧成功响应不写回）、⑮（旧 401 不踢新会话）、⑯（旧 500 不污染数据状态）。
5. **回归定位修复**：原“第二操作者无法保存已锁定 API”改为断言 `#toast` 中的 `SQLAPI_LOCK_HELD`，同时保留 lock-banner 与只读控件断言，回归未删除。

## 3. 证据性质区分

- **真实角色/授权证据**：⑦（reviewer 同团队待审项、真实 `/manage/candidates/:id/approve`、跨团队不可见、无发布/调试入口）、①②③④（真实 server 登录、团队隔离、403、本地模式）——全部跑真实 `createStudioServer` 与真实令牌。
- **route stub 证据**：⑩⑪⑫⑭⑮⑯ 的错误状态与竞态场景用 `page.route().fulfill()` 模拟 401/403/5xx/延迟响应，**只证明界面错误状态与竞态防护**，不代表后端这些失败路径已在生产中验证。
- **变异验证**：把 `needsLogin` 写回 `refresh()` 的 401 分支（代次校验之前）后，⑮ 由通过变为失败；恢复后再次通过。证明 ⑮ 确实覆盖“旧 401 踢掉新会话”这一竞态。

## 4. 报告给 root 的后端缺口（未跨范围修改）

1. `/manage/audit?limit=20` 返回 400：HTTP 查询参数是字符串，而 `store.auditEvents.list()` 的 `listLimit()` 只接受整数。前端已改为请求 `/manage/audit`（无参数）并在界面内截取最新条目；后端应将查询参数规整为数字或明确拒绝。
2. `/manage/settings` 仍缺少“密钥是否已配置”的布尔字段，界面目前显示环境变量名并注明未提供布尔值（已授权由 core 补齐）。
3. `/manage/settings` 无 Token TTL 字段（G3 后续接入），界面如实显示“未配置”。
4. `/manage` 无定时发布端点（G2/G4），server 模式定时发布返回“暂未提供（未实现）”。
