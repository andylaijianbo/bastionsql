# Review 38：G4 MySQL 真实验证环境预备要求

本文件为后续独立任务，不授权当前 policy/providers/UI/core 代理扩展文件范围。空闲后明确分配 DeepSeek，先完成隔离 harness，再接入 adapter。

派发更新：providers 独立模块已交付并停止，root独立87/87通过。现授权原 `deepseek_g1_store` 作为本包实现者，原PG store已验收暂冻结；本轮仅上述新的 MySQL harness/测试/文档、必要`.gitignore`缓存条目和 package/lock 的 mysql2精确版本依赖。package独占权从已停止的providers移交本代理。不得修改 existing store/index/config/HTTP/CLI/datasource/PGharness/cluster/auth/governance/frontend；adapter 等本包harness验收后再明确派发。无 Docker 时用上述官方ZIP路径实际准备，不把大型下载不方便当不可实现。

## 已核对的可行路径

本机没有 Docker 不等于 MySQL 不可验证。官方说明 Windows noinstall ZIP 包含服务端程序，可指定安装/数据目录并直接从命令行启动，不必注册系统服务。

- [官方 Windows ZIP 说明](https://dev.mysql.com/doc/refman/8.4/en/windows-choosing-package.html)：文件格式 `mysql-VERSION-winx64.zip`，完整服务端组件；选择自有目录及手工配置。
- [官方手工配置](https://dev.mysql.com/doc/refman/8.4/en/windows-install-archive.html)、[初始化说明](https://dev.mysql.com/doc/refman/8.4/en/data-directory-initialization.html)。使用隔离 loopback、动态端口和自有 data directory；空密码初始化若使用只能用于网络未开放的初始化阶段，实际测试创建专用有密码账号，不在参数或日志输出密码。
- 官方 downloads 页当前返回 Technical Difficulties，不能拿它当已下载证据。主代理 HEAD 官方 CDN `https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.11-winx64.zip` 成功 HTTP200，Content-Length 281191914；尚未 GET/解压/运行。使用实际 version 输出确认，保存来源、签名/官方checksum校验记录及本地 SHA256。ETag 不等于签名；没有可信校验材料不能虚称验证过供应商签名。
- [mysql2 官方项目](https://github.com/sidorares/node-mysql2)、[pool 文档](https://github.com/sidorares/node-mysql2/blob/master/website/docs/index.mdx)。官方 registry 实读 mysql2 3.24.5，Node>=8，integrity `sha512-X6Ujsr2QSkkLpkQGjxzpKRAPn9nu4axpR63ntBzquFVEvPOArgbUQ1sJjFKI7hnaYtiVZxa17Z7q18KSubW0IQ==`。后续加依赖必须等 package 独占权移交，不能并行改锁文件。

## 后续执行权限和完成标准

独立 harness 文件建议 `scripts/lib/mysql-harness.js`、`scripts/run-mysql-tests.js`、`tests/integration/helpers/mysql.js`、`tests/integration/mysql-harness*.test.js`、`docs/testing-mysql.md`。缓存仅 ignored 工作区目录，数据目录 mkdtemp，自有清理标记、无路径越界/链接/任意 PID 杀进程；遵守 review10/14/23 已有 harness 规则。不覆盖已有 PG harness 或注册 Windows 服务，不改系统 PATH，不接现有数据库，不要求用户手工安装才能继续。

启动/初始化/ready/执行/关闭有界，错误和信号也收尾，端口数据目录确归此任务；父进程被杀后的行为必须明示并可验证。真正准备失败报告尝试及原因，可继续 adapter 协议测试，但不能把模拟记为实际 MySQL 通过。

后续 adapter 使用有界连接池/checkout/每阶段客户端期限、严格连接参数、TLS证书、经过验证的DNS pinning；prepared参数、只读事务、maxRows+1有界响应、超时销毁不确定连接。不使用多语句或任意 server options。只读并不自动禁止具有副作用的函数，必须依据 MySQL 实际行为设计安全 SQL 限制和业务只读账号要求，在真实库验证，不能照抄 PostgreSQL SQLSTATE 假定等价。

结果记录具体二进制版本、来源/校验、真实用例数量、自然退出和清理；正式企业数据库类型、容量与证书仍属于最终决策。
