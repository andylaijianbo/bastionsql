# 第三十四轮：提供方中断恢复与LDAP唯一身份

2026-10-04。G3代理429中断后，当前已装ldapts9.0.0、三个auth-providers测试及fixtures；尚无生产providers入口/实现、role-map、ADR。root全量单位303项300通过3失败，三失败正是Cannot find module providers；保留失败测试，不删、不skip、不exclude伪造绿色。root真实导入ldapts.Client成功（Node22.22.1）；官方registry audit当前33dependencies、0已知漏洞、exit0。

接续review05/12B/20/27，全三提供方+严格rolemap都须实际实现并验收；可分LDAP、WeCom、Feishu小包报告，root继续派，不等待用户重复授权。生产/测试使用官方真实协议，模拟fetch不能作为企业实际验收；state会话接入仍后续。

## I03 — LDAP用户名不是不变唯一身份

当前fixture baseConfig只有userAttribute=sAMAccountName，测试期望externalId=alice/externalIdType=sAMAccountName；未声明独立稳定id属性。group-search fixture同样只用uid。这与review05明确provider+tenant+不变用户标识相悖：同名被重新分配可能继承旧账号权限，改名也不应变另一个人。

拆开显式userAttribute和identityAttribute/identityEncoding：用户名用于服务搜索与用户bind，externalId来自唯一稳定属性。缺属性/多值/非法编码拒绝，不回退用户名/DN/mail。AD示例objectGUID二进制使用确定规范编码，OpenLDAP示例entryUUID；为实际企业选择留配置，不替用户决定目录。fixture加不同不可变id，覆盖改名或搬DN仍同id、同用户名重新创建不同id、两个tenant/provider同id隔离、Buffer GUID转换、缺id拒绝。fetchGroups/isActive应按稳定id查目录，不能以新输入用户名查到另一个用户。

官方依据：[Microsoft对象身份](https://learn.microsoft.com/en-us/windows/win32/ad/object-names-and-identities)、[RFC4530 entryUUID](https://datatracker.ietf.org/doc/html/rfc4530)。主代理实际查阅2026-10-04；实现前核对ldapts9请求binary attributes/Filter.escape接口，不能靠String(Buffer)。

飞书测试注释声称2026-10-04已官方验证authorize/body，当前却没有ADR/对应证据保存。必须在ADR记录实际primary来源/版本/请求关键字段与已核对内容；review20只有v2路径证据，不足以证明body/PKCE。WeCom按review20当前userid/status协议，缺active数据/权限拒绝不能默认为激活。三个提供方均无默认角色，strict rolemap含team权限范围/稳定组识别、deny zero-role与未知字段，tests实际覆盖。

scope仍review27既有新模块/fixture/tests/ADR/package独占，不动server/index/identity/http/config/CLI/app/Store。只DeepSeek实施，完成受影响检查，不无改动重复PG/完整UI。包安装已完成，无需重复install；依赖继续精确锁定，新增依赖先报root。
