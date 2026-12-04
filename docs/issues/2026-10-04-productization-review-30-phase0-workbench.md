# 第三十轮：Phase 0 工作台单独验收

2026-10-04。为缩短G0关键路径，工作台与核心后端分工。root写此MD后通知core释放前端文件；等待协调代理结束并停止后另派DeepSeek。review29独立治理仍待后续空闲代理，不因此取消。

唯一写范围：app.js、必要styles.css、tests/prd.spec.js、tests/helpers/playwright-workspace.js、必要新Playwright helper以及本轮证据文档。playwright.config.js若确需新增匹配允许修改，但不得减原测试覆盖。不改src、config/CLI、package、Store、provider/cluster、其他代理测试；后端端点缺陷先报root写MD协调。

要求按review01 R07/R08与第三轮N/O：服务器设置显示真实生效TTL/保留/TLS/密钥已配布尔/限制，绝无硬编码固定“已启用”或伪token TTL（不支持的配置显示未配置/未实现）；实际审计actorId/roles/team等当前格式正确展示，不要求不实username。服务器模式403、401、5xx、加载失败与真实空结果区分，不把异常变成空成功。未加载settings不得用sqlite/prod等默认值当服务器事实；持久化说明按实际storeType区分。reviewer能查看同团队API/待审项并合法审核，跨团队项不出现，不能发布/调试；developer/admin路径仍通过。本地模式明确未验证，无模拟记录冒充正式审计。

主要角色界面做有意义实际Playwright检查；前端html/属性/错误信息按文本转义防止配置/审计XSS，登录模式检测无token也不能自动退本地模式。当前登录仍静态token过渡（G3另接会话），本轮不自创企业登录UI或写入秘密。

本轮先写新增失败检查并跑，再改；完整Playwright原12项与新增场景通过。报告真执行数量/失败原因，不声称远程CI或企业试点通过。主代理独立复跑、功能与源码复审后才能关闭G0 UI要求。
