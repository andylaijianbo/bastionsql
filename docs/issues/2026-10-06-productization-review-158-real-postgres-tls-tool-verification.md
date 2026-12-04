# Review158：独立真实TLS备份恢复验证准备

## 完成标准与可行性实际依据

原152/154要求证书模式真实验证，参数capture不能代替握手。root读取已冻结公共PGharness：startEmbeddedPostgres(options)支持postgresFlags，无需改公共helper。既有tests/fixtures/mysql/tls/server-cert.pem由Node X509Certificate实际读出CN=localhost、SAN DNS:localhost、有效2026-10-04至2036-10-02，测试CA/key也已有；本任务日期在有效期内。可以新自有隔离TLS PG，禁止安装系统服务或改已有MySQL证书。

## 文件归属与并行边界

交原107 DeepSeek V4.1 Flash，仅新增tests/store-tools-tls/私有目录（真实TLS fixture/helper/必要检查）及158证据。本轮107明确释放main pg-store-transfer给原135/150代理，见159；原107保留tools/helper其他独占，但158任务仅新增私有验证，不修改已冻结tools/helper。tests/store-transfer-fixture已接受157冻结，生产、公共PGharness/runner/package/lock/CI全部冻结。

实现新测试可先做，正式运行必须等原107工具及公共helper冻结并明确通知。未稳定源不得并行运行以产生不可信hash；不得为了等待擅改源码。私有测试显式入口供root，不改变默认枚举。最多两个实施者。

## 检查内容

- 利用已支持postgresFlags在自己的临时PG启用TLS，证书/key拷贝到自己新目录（POSIX私钥0600，Windows如实描述）。复用证书只读，无系统服务/PATH/端口固定/外部网络改变。使用现有官方客户端cache与本地工具，禁止重新下载。
- 真实require以及verify-full localhost+正确CA通过公共backup→全新空DBrestore，真实查询恢复内容，证明确实TLS（必要查询pg_stat_ssl当前backend或服务端SSL握手观察），源内容不变。两种入口内部空库查询和native工具都必须真实成功，不只调用sslOptionsForClient。
- verify-full连接127.0.0.1（现cert仅DNS localhost）应因主机名验证失败；verify-ca相同IP且正确CA应成功，以真实握手区分准确模式，不能把更严格的verify-full冒充verify-ca。require显式CA按链验证规则，也不可静默忽略。
- 错误CA用有效但与fixture不相关的CA（可取Node tls.rootCertificates的一份公有证书写自己目录），拒绝证书链，不能用不存在路径/语法坏pem冒充实际错误CA。错误hostname/CA负向无成功备份/半恢复，source和target用户对象真实前后对比。
- 若客户端证书要验证，先确认既有cert的EKU用途；不可把serverAuth-only证书当有效clientAuth。无法在当前授权材料做客户端证书真实成功时报告最小测试支持需求，由root另MD处理，不假报全部握手完成。
- 全部管理SQL/HTTP/CLI/关闭有界；公共runStoreTools助手只读使用修订后的真实close与超时throw语义。所有主要与清理失败保留，实际关闭确认前不删目录/schema，自己admin/client/own TLS PG结束真实可见，不空catch/伪造close/扩大预算造绿。
- raw URL/password/token/certificate私钥不写证据/日志，不改全局env；各操作env-only密钥且明确配置不被父env弱化。证据包含可复现命令、真实版本/模式/结果、边界及文件hash。

## 状态

先MD，107本轮终态已interrupt，随后同模型继续158私有验证。工具已交付固定hash，可运行本私有验证；若真实缺口须报告root新MD授权后才修改tools/helper。原main文件经107明确确认后交159另一位代理准备，正式运行等待TLS缺口及tools/helper最终统一冻结。G1未通过，全部G0–G6保持。

### root读取实施中真实日志

deepseek-158-tls-private.log实际5项1通过4失败、0取消/跳过、43000.2514ms，PG启动因log_connections非Boolean参数拒绝；private2.log同样1通过4失败、11783.2913ms，真实管理连接报empty password returned by client。两次是私有验证准备失败，不是正确证书/错误主机名的已验证结论。日志保留，新日志不能覆盖，等待原代理修订并最终自然结束证据。161另已发现真实在途SQL生命周期，修改工具与私有TLS运行不能重叠，main159仍不运行最终。
