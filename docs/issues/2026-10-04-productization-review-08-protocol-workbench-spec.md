# 产品化第八轮要求：协议和工作台

**状态**：预备规格；G6 基础依赖验收后执行。  
**执行者**：DeepSeek V4.1 Flash；**Reviewer**：主代理。

## 1. 版本与真实能力

实现前核对官方MCP当前规范、SDK真实支持版本，记录目标版本与兼容范围到ADR/协议说明，不把已有2024-11-05常量当完整支持。2026-10-04官方latest指向2026-07-28，已变化为每请求metadata与较早initialize/session兼容模型；路线图的session/SSE目标需要按目标版本分别实现/协商，不能混用不同版本要求。

官方来源：https://modelcontextprotocol.io/specification/latest/basic/transports 与其Streamable HTTP、versioning/backward compatibility子页。读对应原文后确定实现矩阵；如SDK只能覆盖较早稳定版本，明确实际兼容范围并实现可验证目标，不宣称latest全部通过。

## 2. MCP

HTTP auth明确401/WWW-Authenticate，Origin/DNS rebinding/跨consumer session保护，JSON-RPC request/notification/error类型符合协商版本。Streamable HTTP POST JSON/SSE、受支持版本GET stream/DELETE与sessionid生命周期、超时和有界事件缓冲。session只绑定一个consumer+environment，不能A建立B拿sessionid调用/接收通知；每次重新鉴权credential/binding，吊销后stream断开或拒绝，不长期保留旧权限。

tools/list、tools/call只暴露授权字段、environment和active release；工具名可逆稳定映射，不能`_`/`-`相互混淆；所有调用共用ExecutionService、fieldDenied、limit、审计。通知在activation/rollback/binding变化真实送达，通知自身不返回JSON-RPC响应。advertised capability只有实现可测后打开。PG跨实例发布可触发另一实例stream通知，不能靠本地事件只通知当前process。

两种真实client实现（例如官方SDK Node与另一独立语言/实现）实际连接、initialize/list/call/error/list_changed/close；对版本矩阵建立protocol tests而不是复制server实现的假client。测试setup可装开发依赖，不能把client未运行记为通过。

## 3. OpenAPI与目录

固定目标OpenAPI版本，consumer-authenticated生成仅其bindings+environment允许API/参数/字段的文档。服务端API最大曝光+consumer权限取交集，Denied字段不在schema/examples出现。响应truncated/omittedFields/error schema准确；参数约束/请求方式/path参数与运行时一致。query/headers配置不能让catalog越权到别的consumer，未授权404/403边界一致。

使用真实校验器校验文档；生成SDK/HTTP/MCP示例可运行、环境/secret从配置读取，仓库无真实token。catalog说明字段/freshness只来自已定义数据，未知值明确未知，不虚构业务刷新频率。

## 4. 工作台

保持中文现有风格；服务器mode各页从manage APIs真实读取，不能示例数组充数。审核收件箱/字段和风险差异/影响分析/审批人数/环境/调用统计/任务/真实settings完整。401提示重新登录、403无权限、5xx失败及traceId；当前`.catch(()=>[])`残余不能把失败当无数据。

按会话登录接入G3，人员token输入只为显式迁移/开发兼容；local serve准确表明本地mode，不能展示无执行依据控制。所有role（developer/reviewer/api-admin/platform-admin/auditor）有主要路径和横向隔离Playwright测试。server UI所需编辑/候选读取保存接口不得再调用不存在的本地/api路径。

变更对比按真实base/候选及definitionHash，不只比显示文本；敏感值不在DOM。关闭stream/token注销和切换environment清理旧state，避免把跨团队数据缓存到新登录账号页面。

## 5. 验收

协议版本矩阵+真实两client、跨consumer/session/Origin、实时通知、pool/SSE关闭；OpenAPI validator+field过滤+真实示例请求；全部主要role UI流程、退出后旧数据清空、错误展示、local mode兼容。机器mTLS/OAuth属于可选方案，留最终决策，不以待定阻碍必选功能完成。
