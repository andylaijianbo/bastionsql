# Review 55：OpenAPI 独立基础包

G5 operations review-52 已由 reviewer 独立复跑 79/79 自然退出，接受基础模块；生产接入未完成。按用户先做无依赖工作要求，DeepSeek V4.1 Flash 可准备 G6 OpenAPI 基础，不能先接服务或宣称 G6 完成。

## 范围与边界

仅新建 `src/server/catalog/**`、`tests/server/catalog-*.test.js`、`tests/fixtures/catalog/**` 与 docs/issues、必要 ADR 文档。不得修改 HTTP/CLI/Store/ExecutionService、existing MCP、前端、package/lock 或其他代理文件。

参考 review-08、review-31、路线图及现有 Definition/active release/binding/field 权限结构。固定 OpenAPI 3.1.0，先核对官方规范原文。注入可信 repository/授权读取接口和已认证 consumer 身份，不能相信请求 body 自选 consumerId。所有读取有截止时间及条目/字节界限，无假数据和全量 Store scan。

## 必须实现

1. consumer+environment 当前启用 bindings 与 active release 取交集；撤销、禁用、过期凭据、错环境、无授权 API 不展示。字段为服务最大曝光与 consumer 授权交集，Denied 字段不得出现在 schema、examples、目录或说明。未知数据/freshness 明确未知。
2. 严格按真实 Definition 参数与运行时路径/方法生成 parameters/requestBody/security；不得捏造实际不存在的 URL/方法。准确响应 rows、truncated、omittedFields、稳定错误，schema 不暴露秘密、SQL 或连接配置。API/tool 名映射可逆无 `_`/`-`碰撞。
3. 文档信息/服务器地址只来自经过验证配置，拒绝 userinfo、任意重定向、非法 schema 注入与 accessor/proto keys。所有 schema 对象复制，不改/冻结调用方对象；各实例隔离，错误不返回原输入或 driver 信息。
4. 生成可运行 HTTP 示例只使用环境变量占位，不内嵌真实 credential。示例针对真实路径，不虚构参数取值或字段。当前基础包只生成文档，真实执行示例待服务接入验证。
5. 真正 OpenAPI 校验器验证每份 fixture 生成文档。可先在独立隔离工具目录使用官方当前版本 validator，记录精确来源/版本、失败行为；不得自行写轻量 validator 假称规范验证。若项目依赖必须增加，报告精确必要包/版本供 reviewer 下一 MD 独占授权，不越权改 package。

## 验收

合法有权限生成通过真实 validator；越权/跨环境/禁用/撤销/到期/字段 Denied、无 active release、动态重新读取授权、条目/字节/等待上限、类型/路径/注入/隔离均有针对性测试自然退出。明确仍需 G4 完整环境模型和 HTTP 接入，不能把独立 fixture 当完整产品完成。不跑其他代理处于 TDD 的全套 unit，不提交推送。
