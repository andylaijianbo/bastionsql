# Review 97：MySQL TLS 新入口的实际驱动失败

root 对尚在修改的83/89/95文件执行独立检查。此文补充实际复现，不作为完整交付验收，也不扩大源文件所有权。

## 实际失败

1. `normalizeMysqlConnection({host:'db.example',ssl:true},...)` 返回 `ssl` 布尔值；交实际 mysql2 3.24.5 的 `createPool`，立即报 `SSL profile must be an object, instead it's a boolean`，尚未建立连接。connectionString 的 ssl/sslmode 路径同样归一化为true。因此当前“不信任CA”测试用 `ssl:true` 可能仅验证输入/驱动构造失败，根本没有验证证书。
2. `node --test tests/fixtures/mysql/protocol-tls.test.js` 实际1项、0通过、1失败，模块加载时 `MODULE_NOT_FOUND`；文件移到三级目录但仍 `../../src`，指向了 tests/src。日志 `.cache/review/mysql-tls-current95.log`。
3. 当前真实TLS正向查询 `tls_probe`，95新CI启动命令没有建表/造数步骤；仅把证书和mysqld启动参数接上不代表正向用例能通过。

## 原 G4 DeepSeek V4.1 Flash 一并修复

- 将所声明支持的 `ssl:true` 和 URL ssl 模式归一化为实际驱动支持的对象，强制 rejectUnauthorized 与原域名身份核验；不能因boolean不支持就让“CA拒绝”假绿。对象和URL入口分别有实际驱动构造/连接证据，不能只捕获fake driver options。
- 修正移动后imports，实际运行此入口。若正向需要表，只创建本次隔离测试库内自己所有的表/数据，并在有界收尾中删除；也可采用有真实行结果且不依赖未建立表的只读查询，不扩大权限。
- 沿89/95：测试准备自动可复跑，合法DNS实际成功；错名与不信CA须到达真实TLS握手，并证明认证前拒绝，不能把DNS失败/模块错误/表缺失/构造TypeError当证书负向。当前说明称“默认MySQL套件”而文件在fixtures且默认不选中，应让实际选择与说明一致。
- CI在checkout后准备需要的资源，明确执行真正TLS与SQL测试；如保留Docker运行步骤，检查健康/建表/只停删本次自有容器的always收尾，不保留失败后的自有服务。远端未执行仍如实标明。
- 本文及83/86/89/95统一交付，不触及共享net/Store/kernel/package/harness生命周期/他人服务。root随后独立运行专用、完整unit、实际SQL与TLS入口。
