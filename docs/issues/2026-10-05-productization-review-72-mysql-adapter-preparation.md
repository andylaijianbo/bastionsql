# Review 72：MySQL 独立适配器预备包

G6目录基础主代理独立38/38、真实validator通过，review68三项回归通过；目录的正式服务接入仍在G6。按Goal允许独立预备模块，DeepSeek V4.1 Flash接本包，不提前改正式服务。

## 范围与完成标准

新增`src/server/datasource/adapters/mysql.js`（必要私有helper只在此新目录）、`tests/server/mysql-adapter*.test.js`、`tests/integration/mysql-datasource-security.test.js`与专用fixtures、ADR-0032的MySQL契约补充和本目录证据。禁止修改现有datasource/index.js/net.js、kernel、config、HTTP/Store/auth/catalog/ops/package、已有MySQL harness/helper/CI；只读使用现有接口。集成留G4正式工作包，不宣称目前server支持MySQL。

导出明确构造函数与`testConnection(ds)/executeQuery(ds,{sql,params,timeoutMs,maxRows})/close()`契约，与现有注入adapter接口相容；返回实际rows/truncated/必要field metadata，错误统一KernelError稳定分类。当前mysql2生产精确3.24.5已安装，无需改package。

## 必须实现

1. MySQL方言SQL校验使用已安装node-sql-parser或可只读调用现kernel的显式dialect接口。仅单条只读SELECT/合法CTE；参数绑定，不拼业务值。多语句、可执行版本注释、SELECT INTO OUTFILE/DUMPFILE、锁/副作用函数、赋值与写入拒绝，字面量/普通注释不误拒。支持MySQL字符串/反引号/注释语义，不能用PG正则假装支持。
2. 独立connection严格白名单、host/port/db/user/password/TLS验证，不透传mysql2选项；multiStatements=false、local infile禁用、有限资源/排队。每次实际连接使用验证过地址，DNS只能只读复用net.js的pinConnection；保持原TLS主机名验证，禁止rejectUnauthorized=false。对象/密钥配置复制，无process.env全局覆盖，不回显秘密。
3. 同一真实连接启用READ ONLY transaction与server max_execution_time，再执行绑定查询。有界maxRows+1限制必须在SQL/流读取层生效，不能完整buffer巨大结果后slice；保留原查询ORDER/LIMIT语义且正确检测truncated。只读事务不能替代SQL静态检查（临时表/函数存在边界）。
4. 全操作总期限包含DNS/checkout/BEGIN/session配置/查询/rollback/release；server timeout不覆盖的SLEEP等仍受客户端期限并销毁本次连接。有界连接总数、排队上限、取消/停机所有权；查询错误rollback，失效连接不回池；close重试/并发/正在建连接/永不结束driver需有负向证据。注入foreign pool不擅自end。
5. 不保存/记录明文参数/连接秘密，错误不漏driver文本。身份/字段权限仍由正式Execution负责，此独立包不能宣称已实现整个G4。

## 真实验收

现有官方Windows MySQL8.4.11隔离harness已通过root19项、1Windows信号特定跳过。执行`node scripts/run-mysql-tests.js --embedded tests/integration/mysql-datasource-security.test.js`，创建本次随机测试库/表，参数注入无法改变结果、写SQL不改表、只读session真实可证、query timeout自然退出、maxRows+1、合法注释字面量、跨连接状态不污染、关闭/重新连接、DNS/TLS逻辑与真实TLS能实现部分准确区分。禁止利用已有不明来源MySQL进程；只清理本次自有隔离库。harness不用改；若发现真实缺口先报告reviewer写MD再修。

全部针对性和实际数据库测试自然退出，无静默跳过/假数据；root独立复审后才接受预备模块。无需用户决策；正式业务库/容量/部署验收仍在Goal最后。

## 官方依据（root 2026-10-05已核对）

- [mysql2连接配置](https://sidorares.github.io/node-mysql2/docs/examples/connections/create-connection)
- [mysql2 prepared statements](https://github.com/sidorares/node-mysql2/blob/master/website/docs/documentation/prepared-statements.mdx)
- [MySQL8.4执行期限边界](https://dev.mysql.com/doc/refman/8.4/en/optimizer-hints.html)
- [MySQL8.4 SELECT](https://dev.mysql.com/doc/refman/8.4/en/select.html)

server MAX_EXECUTION_TIME只作用于相应只读SELECT；不能把设置成功当作所有查询均会截止的证据。实现者核对精确3.24.5源码/类型与真实8.4.11结果，不照抄过时示例。
