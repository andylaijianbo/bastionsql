# 产品化第七轮要求：运维、审计与密钥

**状态**：预备规格；基础结构稳定后执行。  
**执行**：DeepSeek V4.1 Flash 实现、主代理复审。Goal G5，先写 ADR-0033/0034/0035。

## 1. 指标和日志

新增实际Prometheus counter/histogram/gauge：请求/错误/耗时/限流/连接池/任务。有限标签，不能按token/原始URL/traceId无限增长；无数据不是假0。`/metrics`明确独立服务账号或管理员/auditor认证，默认不公开；示例抓取和alert rules可运行。请求生成/验证有界traceId，日志JSON结构化，所有错误同一traceId，SQL/参数/密码/token/code/state不记录。结束/中断一次计数，无重复成功请求指标。

提供可选trace adapter接口，不要求部署具体collector；未配置不宣称已导出trace。

## 2. 审计完整性

事件canonical序列化+prevHash+sequence形成可验链，写入与业务事务同成同败，多实例append序列一致。密钥摘要/HMAC或签名规则写ADR，密钥不能存在可被改写审计的同一明文表。旧审计迁移不是把旧数据虚称已防篡改，应记录明确起点和迁移证据。

`dataapi audit verify/export/checkpoint`：校验更改、删除、中间断链、尾删；可信checkpoint必须可导出到独立位置，缺外部checkpoint时明确能力边界，不把DB内部同样可改的head当外部证据。事件body脱敏发生在计算hash之前；任意对象key/order一致。

保留清理只删到合法已保存边界，保留受控签名checkpoint与删除范围/数量/时间，后续链可验；失败全撤回，普通UPDATE/DELETE仍拒绝。audit导出文件限制访问，审计读取只能auditor/admin，不通过UI读取datasource credentials。企业保留年限/SIEM/独立checkpoint位置待最后决策。

## 3. 密钥版本与轮换

key provider接口默认环境/受保护文件，支持activeVersion和旧版本读取，KMS/Vault为可选扩展接口。ciphertext含版本，AES-GCM验证，旧格式兼容有明确映射；missing/wrong key拒绝，不能解密失败变为空connection。

CLI轮换重新加密所有datasource secrets（与以后provider secrets），新服务配置同时可读old/new再执行，批次事务/进度可恢复，竞争更新用版本比较防覆盖他人connection PATCH。日志只对象id/数量，不打印密钥或解密内容。成功后验证全量，旧密钥移除前检查残留。演练失败/重启/并发修改/新旧server共同运行不导致凭据丢失；审计记录只key version与数量。

## 4. 可执行运维产物

- 非root Dockerfile与Compose/Helm示例，Node版本符合node:sqlite/依赖；read-only rootFS+可写受控数据/tmp路径、真实health/readiness、信号有界退出。秘密通过环境引用/挂载，不写镜像或仓库固定密钥。
- 配置参考展示每个有效参数、默认/必填/互斥；offline镜像/依赖准备步骤实际符合内网需求，不谎称npm自动联网在断网可用。
- 从空目录部署、bootstrap、发布/调用、升级schema、应用回滚兼容限制、备份/恢复、重新验证调用的自动脚本；实际耗时记录。恢复时key-provider/审计checkpoint同样需要，不单有pg_dump就称恢复完成。
- lockfile校验、SBOM生成、依赖扫描命令和真实报告；未知工具缺依赖报失败，不编造0漏洞。威胁模型列实际资产/边界/滥用与措施，真实penetration test待企业环境，不写已通过。

## 5. 验收

请求指标正确一次、auth/labels有界/脱敏、失败trace关联；链篡改/删除/尾删/受控清理/跨实例append/old迁移；轮换旧新密钥/错密钥/中断/重启/并发修改；干净测试目录部署升级恢复真实演练及耗时；已执行的供应链结果。只在隔离环境操作，不部署/发送到企业真实系统。
