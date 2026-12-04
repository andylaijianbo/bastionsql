# 第二十五轮：任务失败消息不能保存 JSON 凭据

2026-10-04，交 cluster DeepSeek，review-16 K01 的实测补充，范围 src/server/cluster 与其测试/ADR。

主代理运行cluster单位测试38/38与真实PG测试22/22通过，0跳过；两个实例共享额度、任务互斥和锁连接失败恢复已实际验证。尚未接入服务，不等于整阶段验收。review-19 的startRunOn关闭边界仍待补测。

## K07 [P1] JSON/引号格式的密码与token不会被脱敏

主代理调用 sanitizeErrorText(JSON.stringify({password:"sentinel-secret",token:"sentinel-token",connection:{password:"nested-secret"}}))，结果完整保留上述3个secret。当前key=value正则不匹配JSON的引号，executeRun把该文本写入job/history并返回。

要求：不要把任意handler错误原文作为持久化/外部错误内容。优先使用稳定错误分类与traceId；需要文本时用可靠递归键脱敏及严格字符串策略覆盖JSON、嵌套对象、引号赋值、URL编码/Bearer/Unicode大小写，不能靠增加一个简单正则宣称任意秘密都可识别。原始异常仅受控调用方内部需要时使用，公开status/history/outcome与日志无secret。

测试用包含JSON/嵌套及带空格引号值的Error，验证返回结果、driver写入参数和真实PG历史都不含sentinel。网络驱动失败继续仅稳定分类，已有38与22项测试语义保留。
