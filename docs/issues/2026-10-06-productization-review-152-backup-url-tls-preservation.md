# Review152：正式备份恢复不可丢弃连接URL的加密要求

## root实际证据与完成标准

当前store-tools connectionFromEnv复用测试harness parsePostgresUrl，其仅把ssl=require/true变boolean，verify-full等丢失。随后pg-backup-tools toolArgs只传host/port/user/db，toolEnv只设password，不传连接的SSL策略。root inline无DB实际两种模式：require→parserSsl=true但argv无sslmode、child PGSSLMODE=null；verify-full→parserSsl=null、argv无sslmode、child PGSSLMODE=null。这是明确配置丢失，不能靠本机无TLS临时库绿证明正式安全URL被遵守。

官方PostgreSQL16 [连接参数](https://www.postgresql.org/docs/16/libpq-connect.html#LIBPQ-PARAMKEYWORDS) 定义require只允许加密连接，verify-full还校验证书与主机名；未指定默认prefer可能尝试非加密。官方[环境变量](https://www.postgresql.org/docs/16/libpq-envars.html)说明PGSSLMODE/PGSSLROOTCERT等可传子进程。现有源码静默遗漏可能降低调用者明确要求，必须在正式工具完成前修正，不等待企业真实证书决策。

## 授权与要求

- 原107新工具新增严格生产工具自身连接解析/参数验证，不再拿简化测试harness当正式完整URL解析器；公共harness/生产Store仍冻结。
- 145原helper仅扩toolArgs/toolEnv及直接备份/恢复/check-empty连接参数传递必要部分；tests/pg-backup-tools及tests/store-tools增加必要验证，仍原107唯一写文件，150目录冻结给另一代理。
- 明确保留标准sslmode（disable/allow/prefer/require/verify-ca/verify-full）和相应CA/client证书连接配置；所有内部空库/版本查询与外部pg_dump/restore使用等价安全策略。不认识或不支持的参数在任何连接前拒绝，不能悄悄忽略；合法模式不能用更弱模式替代。存在歧义ssl与sslmode/重复配置拒绝或明确单一规则，不靠process全局环境覆盖。
- 用户密码/raw URL只保留child PGPASSWORD/env安全传递，不能为保留参数把含秘密URL搬到argv/log；每次操作独立env，明确配置不被父PGSSLMODE悄悄放弱。取消/共同预算及151真实close要求全部保留。
- 真实无TLS隔离PG目标上require的backup/restore必须非零、没有成功产物/半恢复，源不变；验证verify-full不被丢弃，错误CA/主机名不成功。可在授权新测试自身启动TLS PG fixture做成功/证书负向，若确需公共PGhelper新能力先报告root另MD，不改他人环境/安装系统服务。不把参数capture等同真实握手成功。
- 同key/重加密/全13集合/真实新服务调用仍按107/143/150验收，不扩成新企业配置决策。操作说明准确给URL TLS用法与系统实际验证边界。

## 状态

先写MD交原107 DeepSeek实施，正常本机plaintext试验可显式disable，不改变正式URL的要求。G1仍未通过，后续G2–G6原范围保持。
