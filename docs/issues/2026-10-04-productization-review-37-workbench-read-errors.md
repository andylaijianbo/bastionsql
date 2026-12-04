# Review 37：工作台新增代码复审

DeepSeek 原 review30 文件权限不变。本轮源码读取发现以下仍违反 review30/第三轮要求；不是后续 G6 新增范围。

1. server refresh 的 `/candidates` 和 `/audit` 仍 `.catch(()=>[])`，loadSelected 的 candidate approvals 失败也变成空数组。待审项和审批记录读取失败会伪装无待审/未审批；失败后仍可能显示旧内容。区分真实空结果、401、403、网络和5xx，给相应区段稳定错误状态/重试，禁用依赖失败数据的操作。API、待审和审计应可独立失败，不将一项失败伪装全成功。测试这些正反向状态。
2. TLS/behindTls/trustProxy/CORS 使用 Boolean(undefined) 当作“未启用”，违背未提供不是 false；tokenTTL 固定“未配置”，密钥说明固定“服务器未提供”，未来服务器提供值也不会显示。按字段是否存在显示真实布尔或“未提供”；仅对确实未提供的 TTL/密钥配置作未知说明，支持真实字段值。保留正常 false 与 true 测试，缺字段不得显示假默认。
3. reloadSettingsResource(consumers) 只刷新 `/consumers`，而页面也显示 `/bindings`；重试 bindings 错误会重复读错误的区段而无法恢复。该页同时刷新两个资源或按失败资源准确重试；使用改动 bindings 的实际读回/错误恢复测试。
4. logout/relogin 应清除旧 api/candidate/审计/设置/选中详情，登录后迟到的旧请求不能重新填充前一账号数据。现有异步批量读没有会话代次隔离；加入请求归属检查，旧会话响应丢弃。用两个团队切换和延迟响应验证，不仅检查登录卡出现。
5. 当前新增5项（标题编号⑤至⑨）加原12项需全部自然退出通过，Reviewer 会独立复跑；模拟route.fulfill错误证据与真实角色授权/审批证据分开，不把测试stub说成服务生产功能已通过。

代理回报最后17/17通过，本文问题仍待补修。密钥已配置布尔属于现有要求中的后端遗漏，需 core 实现，不是新的用户决策；Token TTL 规则已由路线图要求到期，后续G3接入，G0诚实显示未知；定时发布安排G2/G4实现，当前禁用并说明尚未提供。证据文档属于授权交付，无需再次询问。

共享后端 settings 字段若不存在，应报告 root 协调；本代理不得修改 src。保持中文现有界面，错误详情使用文本转义。

## 主代理独立浏览器复跑

`npx playwright test`：17项16通过1失败，27.4s，自然退出、4179释放。原“第二操作者无法保存已锁定的 API”在第223行 `getByText(/SQLAPI_LOCK_HELD/)` 同时匹配 lock-banner 与 toast，严格选择器报错；具体定位操作反馈的 toast，并保留只读控件/拒绝保存两种行为断言，不能删除该回归。新增5项已通过，源码问题仍需修复。

实现中再次读取：refresh的read catch在401时先`this.needsLogin=true`，随后批量读取结束才检查sessionGeneration。旧会话迟到401仍会把新会话改成未登录，即使最终数据写回被丢弃。所有读任务在完成时只能产生局部结果，所有对Store状态的修改都必须在代次检查之后；detectMode/loadSelected/加载标志finally同样检查。回归至少旧成功/旧401/旧500均不能改变新团队会话与界面。
