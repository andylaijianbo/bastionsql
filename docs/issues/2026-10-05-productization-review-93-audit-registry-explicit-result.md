# Review 93：实际配置镜像不支持 audit

root在源码冻结且DeepSeek等待期间实际执行 npm10.9.4 audit：当前registry.npmmirror.com返回404 NOT_IMPLEMENTED（security audits endpoint），exit1、无metadata。它不是0漏洞，不能称网络成功或扫描通过。日志 `.cache/review/npm-audit-post429.json`、stderr同前缀。未改变任何npm配置/package/lock。

原G0 85/87/90包服务恢复后继续：

- 默认源扫描失败准确保留失败原因；允许显式 `--registry=https://registry.npmjs.org` 或结构化registry选项使用官方源，仅本次命令，不改用户配置。不能自行任意地址重试/偷偷修改.npmrc。
- 将真实registry来源与本次真实npm版本记入报告，不能仅npm_config_user_agent（直接node入口通常null）。现有脚本架构可提供明确run参数，不影响生产依赖。
- 官方源可达且实际扫描有效才有漏洞计数；无网络/源不支持保留command-failed与非零。root正在单独跑官方源作为对照，不将镜像失败删除/冒充清洁结果。
- npm错误对象含message/method/uri/headers/body，并非标准metadata；不得保存未经脱敏的请求headers/认证或URL凭据。87所有非法结果/超时/cancel要求仍须验证。

无新业务决策或安装升级授权，仍仅原供应链scripts/tests/docs。root不替代实现者修工具代码。
