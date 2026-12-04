# Review154：152实施中的证书策略与输入回显复审

## 完成标准及root实际观察

152仍在实施。root当前inline直接调用parseTargetUrl，未知URL参数review154_SECRET_MARKER及其重复参数，两个错误均回显该任意参数名；符合语法不代表不是秘密。调用sslOptionsForClient({sslmode:'require',sslrootcert:'nonexistent-fixture-ca',sslcert:'nonexistent-fixture-cert',sslkey:'nonexistent-fixture-key'})只得到rejectUnauthorized:false，三个显式证书文件全部未读取。此为实际当前函数结果，不能由之后未做的握手替代。

PostgreSQL16官方[SSL说明](https://www.postgresql.org/docs/16/libpq-ssl.html)明确：require存在CA文件时验证证书；客户端证书与私钥用于服务端验证客户端；verify-ca验证链，verify-full另验证主机名。当前require分支忽略指定CA和客户端证书，内部连接与工具策略不等价。

## 修改要求与限定范围

- 仍152原107唯一实施者，授权范围不扩大。所有不受信任参数名/重复名/未知mode不回显，错误仅trusted字段及固定支持项。真实标记单项及重复项经过公共CLI也不出现在stdout/stderr/JSON，不只直接parser。
- require分支保留显式CA验证及客户端cert/key。各接受模式的证书配置不静默丢失；若某组合不受支持，应连接前明确拒绝而非悄悄忽略。verify-ca与verify-full提供已声明的对应规则，不把语义不同称完全等价。
- 明确一次操作内内部查询和pg_dump/restore的环境继承规则。显式策略不被父环境覆盖；没指定策略也不能内部plain/native因父PGSSLMODE变require而不同。显式缺省证书不得混入父环境旧的CA/cert/key，空密码不得继承别人PGPASSWORD。不得改全局process.env或将带密码URL放argv。
- 合法URL带fragment、空证书项、非法编码、重复/未知项要有严格安全处理，出错不回显raw URL/参数值，仍连接前拒绝。
- 原152真实无TLS拒绝、证书/主机名负向及151真正child与killer关闭全部保留。参数capture只证明传递，不能说真实TLS握手成功；若本地TLS成功尚不可验证须明确证据边界并报告所需最小测试支持，不能装系统服务。
- 最终相关专用整包每种一次新名日志，保留历史失败，原143完整业务迁移恢复仍待150接口集成。

## 状态

root先写本MD再交152原DeepSeek。G1未验收，全部原路线图保持。

### root中途复现结果（仍非冻结验收）

实施者修改后root重复相同三个直接函数输入：未知参数及重复参数两者markerReflected=false；require带不存在的CA/cert/key现在明确报sslrootcert不存在/不可读，不再静默返回rejectUnauthorized=false。此仅确认两个原实际复现已有变化，不证明公共CLI脱敏、真实TLS握手/所有模式等价、151完整关闭或正式备份恢复通过。源码仍由原实施者修改，最终专用实际整包与root独立检查仍待交付。
