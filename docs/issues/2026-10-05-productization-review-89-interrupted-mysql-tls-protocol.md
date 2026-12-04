# Review 89：限流中断后实际 MySQL TLS 协议复审

四个DeepSeek因429停止，root未改代码。现有MySQL/selection单元30项29通过1失败，TLS policy change预期3pool实际2；日志 `.cache/review/mysql-interrupted83.log`。83/86仍未交付，不接受整体。

## 关键源码问题

新增verifyTlsPreflight直接对MySQL端口tls.connect，未读取MySQL Initial Handshake及发送SSLRequest。真实mysqld首先发MySQL握手包，不能当TLS-on-connect服务器。此预检查会使合法加密连接失败；成功之后实际认证还使用另一条连接，证书可能变化，不能据第一次探测证明后续密码发送前安全。probe超时前socket变量尚未赋值，finally也无法销毁未完成握手的probe，可能留下socket。

依据：本机 mysql2/lib/commands/client_handshake.js 317–318 sendSSLRequest后startTLS；[MySQL官方连接阶段](https://dev.mysql.com/doc/dev/mysql-server/latest/page_protocol_connection_phase.html) 与 [TLS说明](https://dev.mysql.com/doc/dev/mysql-server/latest/page_protocol_basic_tls.html) 规定读取初始握手→SSLRequest→TLS→认证响应。

## 原83范围继续

- 删除错误TLS-on-connect前置探测。用真正MySQL握手，在实际发送认证信息的同一连接上完成证书链和原域名身份核验；不能用分离探测替代，也不能先认证再补校验。已有stream固定IP/driver保留原域名方案有用，保留正确边界。
- mysql2现版本对IP的身份行为必须实证。无法在认证前安全支持的TLS literal-IP配置应明确拒绝并说明TLS需要受验证域名，不得声称IP已核验；不得假造驱动字段/global monkeypatch，不强迫用户作技术实现决定。真实DNS匹配必须成功，错名/不信CA不得发送认证数据。
- TLS测试不是未运行Windows-only测试就算已支持跨平台。当前mysql-tls-identity硬编码缓存mysqld.exe，spawnSync init无timeout，after taskkill和删除失败未验证，默认MySQL runner自动选中会使Linux CI失败；将可移植真实driver协议fixture与实际mysqld SQL验证分开，必要Windows实际server测试用明确环境能力入口，不向CI默认套件塞不能执行的文件。不准缺依赖skip成绿；CI必须有真正TLS协议负向与SQL验证。
- 临时 mysql-adapter-probe.test.js 把失败console后return/最终assert.ok(true)，不作为验收测试，移出默认测试目录或删除自己的诊断文件。未经验证的“harness无TLS listener”继续撤回。
- 全体pool上限需含closing/失败待关闭pool；并发poolFor await验证/创建不能同时越过上限。83原全部要求与86部分匹配参数仍未完成。
- 当前单元失败不要直接改断言放绿：真实pool身份变更与校验失败路径分别按行为验证。实际MySQL11项、TLS真实driver连接/认证前拒绝、单元及默认选择自然退出，才统一交83/86/89。

原G4 DeepSeek V4.1 Flash服务恢复后继续，权限仅原83/86文件范围。所有权未交root，root仅审查与验证。
