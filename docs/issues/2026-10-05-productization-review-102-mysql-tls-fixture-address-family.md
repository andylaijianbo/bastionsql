# Review 102：真实 TLS 测试必须连接到本次测试服务器

## 完成标准

明确测试服务器的绑定地址，保留原始证书名称 localhost，正向与不信任 CA 的 adapter 测试使用同一真实服务器、地址及凭据。不修改生产共享 DNS 规则，不靠准备期连接失败证明证书拒绝。

## root 实际验证

官方 MySQL 8.4.11 自有隔离服务器，绑定 127.0.0.1，仓库 ca/server-cert/server-key，require-secure-transport=ON。使用现有有界 harness 完成建库、账号与版本检查，再执行 `tests/fixtures/mysql/protocol-tls.test.js`。

结果 6 项、5 通过、1 失败；正向 original host handshake 在 executeQuery checkout 报 SQLAPI_DATASOURCE_UNAVAILABLE。本次服务器自然关闭，graceful=true/forcedKill=false/removed=true。

本机真实 localhost DNS 返回顺序为 ::1、127.0.0.1。adapter 固定连接首个允许地址；fixture 正向与不信任 CA 用例未明确测试服务器只绑定 IPv4，可能连接不存在的 ::1 监听。生产地址校验及固定地址属于既有安全约定，不应为了测试放宽或修改。

## 原 G4 DeepSeek V4.1 Flash

- 在专属 TLS fixture 内明确地址与证书名称的关系，允许配置受控测试服务器地址，缺少必要配置直接失败；不能修改系统 DNS、hosts 或共享 net。
- 正向 localhost、untrusted CA 与 wrong name 均连接本次授权真实服务器，使用相同配置。必须观察正向真实查询成功，否则负向失败不构成完整证据。
- 真实驱动错误区分继续保留，不能把 ECONNREFUSED 或 TypeError 计为 CA 拒绝。
- 将本地复跑步骤写完整且有界，包含准备、绑定、证书配置和只清理本次自有资源。CI 说明明确对应地址；远端 CI 未运行仍如实保留。
- 与 review101 同轮处理，范围为专属 fixture、原 adapter 专用测试和证据，既有生产网络代码保持冻结。

root 无文件改动的受控 TLS 实验是在调用 harness 前，仅在当前进程包装 child_process.spawn 给自有 mysqld 追加证书及 secure-transport 参数；连接工厂加可信 CA。该实验不改变任何实现文件，也未连接真实业务数据。

## root 后续诊断证据

- 对测试子进程添加 dns-result-order=ipv4first，结果仍 6/5通过/1正向失败；共享 resolver 使用 lookup verbatim:true，因此不能依赖该标志改变固定地址。
- 同一服务器配置，实际 adapter 入口显式受控 resolver 返回 127.0.0.1，原 host 保持 localhost、可信仓库 CA、密码正确从本次 harness.url 解码，真实 SELECT 返回 rows=[{id:1}]/rowCount=1。自有池及服务器均正常关闭，removed=true/graceful=true/forcedKill=false。这确认正向 TLS 能力在正确绑定地址下可用，修订应限于 fixture 明确地址。
- 中间诊断误从 harness.password（没有该字段）读取密码，得到 ER_ACCESS_DENIED_ERROR，属 root 夹具配置错误，已纠正，不计产品缺陷或验收结果。没有因此提出认证代码修改要求。

root 修订后实际默认fixture运行6/6、0失败/跳过/取消，正确地址+原证书名称的正向查询成立；关闭removed=true/graceful=true/forcedKill=false。102具体修复接受；完整可复跑命令及41/11结果在`2026-10-05-review-101-102-root-evidence.md`。完整unit最新756/756，自然33.64秒。远端CI仍未执行。
