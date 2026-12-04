# 第二十轮：企业身份提供方的官方接口依据

2026-10-04，供 review-12 B 的 DeepSeek 身份提供方实现使用；不授权修改现有身份服务或启动入口。

## 企业微信

主代理通过 PowerShell `Invoke-WebRequest -UseBasicParsing` 读取官方页面正文成功（web 抽取失败不等于官方内容不可取得）。不要根据旧博客默认旧扫码地址、大小写不同的旧响应或 `enable` 字段。

- [Web 登录组件](https://developer.work.weixin.qq.com/document/path/98152)：当前跳转登录地址为 `https://login.work.weixin.qq.com/wwlogin/sso/login`。企业自建应用使用 `login_type=CorpApp`，`appid` 为 CorpID，携带 `agentid`、固定编码后的 `redirect_uri` 与随机绑定的 `state`。只实现明确的自建应用模式，不把服务商模式混用。返回域名须按该页规则配置可信域名。
- [获取用户登录身份](https://developer.work.weixin.qq.com/document/path/98176)：GET `/cgi-bin/auth/getuserinfo`，参数 `access_token`、`code`；响应成员键为小写 `userid`。只有 `openid/external_userid` 的外部人员响应不得自动创建内部员工账号；登录结果不保证在应用可见范围内，仍须通讯录核验。
- [获取 access_token](https://developer.work.weixin.qq.com/document/path/91039)：GET `/cgi-bin/gettoken`，参数 `corpid`、`corpsecret`；响应有效期用 `expires_in`，按应用区分缓存，不能每次请求重新换票。凭据 URL 与响应不得进错误或日志。
- [读取成员](https://developer.work.weixin.qq.com/document/path/90196)：GET `/cgi-bin/user/get`，参数 `access_token`、`userid`；核对返回账号与请求相同（官方 userid 不区分大小写），组使用部门标识，状态字段是 `status`：1 激活、2 禁用、4 未激活、5 已退出。只有确认激活才输出 active；状态缺失属于无法确认而非默认 active。接口权限不足与成员离职须分开处理；不依赖邮件/手机号等可能不返回的敏感字段。

必须覆盖当前字段、外部人员、大小写一致性、停用/退出/状态缺失、查看权限不足、换票并发合并/提前失效、code 不盲目重试、重定向禁用与 URL 脱敏。真实企业应用仍待最后验收。

## 飞书

- [官方 CLI 的接口路径](https://github.com/larksuite/cli/blob/7beffb086d7fa3c5b843d8affa7c089f49cfc65e/internal/auth/paths.go)：OAuth token 使用 `/open-apis/authen/v2/oauth/token`，用户信息使用 `/open-apis/authen/v1/user_info`。具体请求体、授权 URL 与权限须继续读取官方源代码/文档核对，不根据路径推定完整请求。生产优先当前协议；若选择兼容旧版，明确版本和依据。
- [官方 Python SDK 用户状态定义](https://github.com/larksuite/oapi-sdk-python/blob/0b9e6e48b74bb4b34462fc67b7e738b27e73e697/lark_oapi/api/contact/v3/model/user_status.py)：`is_frozen/is_resigned/is_activated/is_exited/is_unjoin` 均可能缺失，不能用缺失布尔值默认为 false 的办法声称账户激活。精确状态规则与权限从通讯录官方文档继续核验。

provider/tenant/app/user 范围隔离、只保留必要身份字段、通讯录失败不能伪装成空组、传输超时和凭据脱敏仍遵循 review-05。上述阅读仅证明接口依据，不代表已实现登录或真实租户验收。
