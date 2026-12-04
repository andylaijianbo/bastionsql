# Review 83：MySQL TLS 身份核验、连接池身份及完整期限

root 独立单元/runner-selection 23/23；默认真实 MySQL 31 tests、30 pass、0 fail、1 Windows 信号特定 skip，169.89 秒自然退出，停库并清理成功。79 的测试选择与 CI 文件修改可接受，远端 CI 未执行；72 的适配器整体暂不接受。

## 已确认问题

- mysql2 3.24.5 实际 `lib/base/connection.js` 读取 `ssl.verifyIdentity`，`servername` 从 config.host 计算，不读取 ssl.servername。当前 pinConnection 将 host 替换成 IP，随后 buildPoolConfig 原样转交 ssl：verifyIdentity 未设置，checkServerIdentity 成为空函数，原域名不核验。只检查连接对象含 servername 不能证明 TLS 安全。
- root 用实际 adapter + 注入 driver，域名解析固定到 10.0.0.9，分别以两个密码执行同一 SELECT：仅创建一个 pool。poolKey 只含 IP/port/database/user，密码、TLS、原域名变化继续用旧 pool。凭据轮换与 TLS 策略变化不生效。
- testConnection 的 checkout 超时没有 executeQuery 的 late.destroy；单纯 race 后 pool.end 可能等迟到连接。stage 参数中的 conn.query 已在检查 remaining 前执行，期限过期仍启动下一条语句；rollback 使用独立 closeTimeout 可延长操作，默认时钟 Date.now 可跳变。既有声明“完整操作期限”缺实际关闭/迟到测试支撑。

## 范围与实现要求

原 DeepSeek V4.1 Flash G4，保持 72/79 文件所有权；只适配器及其私有 helper、对应测试/fixture/证据。不得改共享 net/registry/kernel/Store/配置/HTTP/package/harness 生命周期。

1. 使用 mysql2 实际支持的方案：网络只能连接已核验 IP，同时对原始域名或 IP 真正核验证书身份，强制证书链核验。不能通过改 host 重新 DNS、关闭验证或传驱动不识别字段解决。明确 CA/cert/key 是 PEM 还是路径，遵从所选契约，拒绝伪字段；可增加私有 helper，不能改变共享 PG 行为。
2. 原域名、TLS 策略、密码等所有连接身份纳入私有不可逆 pool 标识，日志/stats 不泄漏。变更不能复用旧身份 pool；上限与关闭仍有界。不同密码/TLS/原域名使用实际入口测试，不能只测 hash 函数。
3. 单调完整期限，stage 延迟创建 I/O，检查 remaining 后才启动；checkout 迟到资源在 executeQuery/testConnection 两路径都销毁，失败/超时不把活动事务连接释放复用，close 不假成功。外部 pool 所有权保持不变。不要无限队列：queueLimit=0 在 mysql2 意味无限，明确拒绝或提供自身有界队列。
4. 补真正证书匹配/错域名/不受信 CA 的连接负向证据，验证真实 driver 路径，不以 captured options 代替握手。优先在自有临时服务/协议 fixture 上完成；harness 未见禁用 TLS 的证据，不把“没有 TLS listener”当已验证事实。不动他人服务。
5. 源码/负向测试 + 真 MySQL 11 项 + 23 基础测试自然退出，更新证据逐项区分真实 TLS、模拟故障、实际 SQL、未执行远端 CI。79 已通过部分不必重复 169 秒 harness，除非修改触及 runner。

随机表放在本次隔离 dataapi_test 库并只删自己的表满足权限最小化，不需要增加 CREATE DATABASE 授权，也不是用户决策。
