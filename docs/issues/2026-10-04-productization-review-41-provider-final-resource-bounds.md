# Review 41：企业身份模块的剩余边界

Review36六项主代理独立复跑87/87通过、0跳过、自然退出（约0.84s），其中真实socket body黑洞/体积/中断测试通过。协议/企业租户状态如ADR记录，未接入session。以下源码复审剩余项待空闲后继续交同一DeepSeek providers代理；不授权当前其他代理修改 auth。

1. LDAP group SEARCH 没有配置recursion时 maxGroups=null、sizeLimit=0，DN_ATTRIBUTE也无数量上限。嵌套frontier/visited按identifier数量计数，缺identifier的目录entry仍可任意膨胀搜索；单次operationMs不是整个登录期限。对所有group模式显式数量/字节/访问节点/队列上限，去重后计数并验证返回entry数量，总流程期限及超时连接归属。不要用“仅嵌套模式有maxGroups”概括所有模式有界。
2. LDAP evaluateStatus AD_UAC对空串Number('')=0判active，非整数/缺/空应unknown，合法数字位判断保留。ATTRIBUTE模式 enabledValues省略时任意非disabled值都active，不符合unknown不能active要求；require明确enabledValues或定义有依据的显式正常值集合，未知值拒绝登录。配置重叠 enabled/disabled 值拒绝，以免歧义。
3. Feishu readContactUser只有返回object，没有核请求identity属性与返回user相同值，不能把另一用户的department/status赋给登录者。核对应open_id/union_id/user_id字段且不做mutable fallback，缺/不同stable id拒绝；WeCom已有userid核对保持。fetchGroups/isActive/refreshIdentity输入的provider/tenant/externalIdType如果存在必须对应本provider，避免上层复用错误对象悄悄切账号。
4. LDAP网络证据当前为替身及真实ldapts导入，尚没有实际LDAPS/StartTLS的握手、证书拒绝、连接超时和unbind清理证据。使用本地隔离TLS协议fixture/官方接口验证至少这些网络边界（不冒充真实AD目录）；不要求企业真实地址才能验证连接加密先于bind及资源释放。如真实LDAP测试server依赖确需新增，package当前已移交MySQL代理，须root协调，不并行修改。

仍仅原 providers/role-map/tests/fixtures/ADR权限，不碰共享登录HTTP/store/CLI/UI。实际企業目录/租户/网络验收保留最终清单，不把本轮本地TLS协议证明声称已验收真实企业。
