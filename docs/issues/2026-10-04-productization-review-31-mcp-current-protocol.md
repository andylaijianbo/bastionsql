# 第三十一轮：MCP 版本与客户端证据补充

2026-10-04，G6预备要求，尚未派实施。补review08；不是现有服务已支持的声明。

主代理核对官方npm registry：@modelcontextprotocol/sdk为1.32.0（Node>=18），分包@modelcontextprotocol/client与/server均2.3.0（Node>=20）。官方仓库main明确v2是稳定发布线，对应2026-07-28规范。因此当前不能以“最新SDK不存在”推迟现代规范。G6执行前再核对并精确锁定必要生产/开发依赖；现G3代理独占package，不可提前改依赖。

推荐实施现代2026-07-28以及明确旧版2025-11-25兼容矩阵。现代请求携带params._meta与镜像协议/方法/名称headers；缺失/不一致按规范拒绝，不能执行后才校验。现代没有initialize会话、GET独立stream或DELETE session；订阅改POST subscriptions/listen响应流，断开代表取消。旧版会话/GET/DELETE/初始化只能在明确旧版分支，不能以旧行为宣称最新支持。未知版本-32022有supported清单，header不一致-32020；Origin无效403。

两真实客户端目标：官方Node v2与官方Python当前实现（核对具体协议支持）；若Python仅旧版则用于旧版路径，Node用于现代路径，不把两份手写fetch当两个客户端。两者必须真实运行list/call/error/订阅变化及关闭；额外现代矩阵用真实SDK+原始协议边界检查。跨实例订阅收到实际发布/rollback/binding变化，重新鉴权后吊销立即拒绝/关流；数据环境/消费者不可切换。有界流/取消/停机和反向代理禁缓冲应验证。

来源（2026-10-04主代理实际读取）：

- [官方SDK仓库](https://github.com/modelcontextprotocol/typescript-sdk)
- [现代HTTP传输](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- [版本兼容矩阵](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)

上述目标属于用户已授权路线，不要求用户选择协议实现。最终文档列实际已验证版本，不宣称完整实现未覆盖的可选功能。
