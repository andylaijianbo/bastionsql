# Review 57：参数 pattern 可阻塞整个服务

Reviewer 隔离子进程实际调用 validateParamValue({name:'p',type:'STRING',pattern:'^(a+)+$'}, 'a'.repeat(64)+'!')，500ms 仍未返回，子进程由受控超时终止。现有 pattern 长度200、值长度256和相邻量词检测不能限制正则回溯。

DeepSeek V4.1 Flash 承接 G0 核心范围，54/56后一起完成；只 execution、必要 kernel 参数定义校验及针对性 tests/docs，不触碰其他代理文件/package。不得使用主线程 Promise.race 或 setTimeout 假称同步 RegExp 有超时；不得仅添加几种危险字符串黑名单声称完整避免阻塞。

推荐本阶段定义并严格校验一个可安全执行的有限 pattern 语法（例如明确支持锚点、简单字符类、固定或有限重复、无嵌套量词/回溯引用/复杂分支），不在此未经依赖审批加入新包。现有合法简单pattern保持，无法证明有界的模式在 definition validation/propose 与执行两处明确拒绝，不能静默忽略约束。若确需广泛正则兼容，应采用可中止隔离执行或可信线性引擎，先给出必要依赖与边界供reviewer书面授权。

验收：上述嵌套量词以及 `(a|aa)+` 等复杂回溯形式，长值、非法pattern、合法典型pattern都有定义/执行/HTTP测试；并发发危险请求时其他正常请求不阻塞；不暴露参数原值。文档注明支持语法和兼容变更，OpenAPI使用同一安全语法契约。完整包自然退出，不改宽既有安全测试。
