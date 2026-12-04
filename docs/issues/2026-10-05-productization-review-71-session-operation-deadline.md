# Review 71：登录操作总期限未生效

root独立session/flow/第三轮93/93自然退出，review63/65主要复现已修。以下review63“全flow等待有截止”原要求仍未实现，不验收基础包。

实际复现：manager operationTimeoutMs=40，签发后给getByTokenHash/accounts.get/getById各加25ms延迟。authenticate仍成功，实测116ms。源码bounded每次依赖重置同一预算，没有一次公开操作的总期限；其他flow和碰撞重试同样能倍增期限。

DeepSeek V4.1 Flash继续auth/session、login-flow及原tests/fixtures/契约文档范围。每个公开调用持有独立总deadline，包含全部依赖、排队、重试、审计与处理；各步用剩余预算，嵌套调用不能重置总期限，并发请求各自独立。超时稳定AUTH_SESSION_TIMEOUT，现readAccount等catch不能吞成STORE_FAILURE。停止后续动作，已提交/取消边界有明确契约，不在返回超时后继续授权签发/续期；真正Store原子提交接入阶段验证，不把fixture计时声称数据库取消已实现。

负向测试用三步各短于配置、合计超过配置，要求总期限失败；CLI start碰撞重试与OAuth多步同样测试，单个永久挂住能退出、TIMEOUT分类保持，合法短路径正常。原93及冻结providers109保持；不用重复两次相同检查代替新的总期限证据。不改HTTP/CLI/publicStore/package/core/provider，全部完成再交付。
