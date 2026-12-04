# Review 62：OpenAPI 22项通过但字段权限不一致

Reviewer 独立22/22自然退出且真实validator通过，仍不验收。实际修改fixture中 app-alpha/prod/customer-balances 的 binding.allowedFields=[] 后，getEntry 返回 account_id、balance、internal_note 三字段；当前ExecutionService空allowedFields取交集为空，目录却转成 `*`，造成未授权字段暴露。

DeepSeek V4.1 Flash 沿用review55 catalog/tests/fixtures/docs范围，不改HTTP/Execution/Store/package。不得擅自放宽真实执行权限来匹配错误目录。

1. 空allowedFields必须空权限，不默认为全字段；未知或畸形allowedFields拒绝/空，禁止隐式 `*`。多个bindings不得union出实际执行未授权字段；使用注入的可信有效binding解析契约，按实际运行时选定binding，或保守交集且文档注明，不猜权限。逐条核对consumerId、environment、status、revokedAt、expiresAt，不接受错consumer/disabled binding；active release与apiId/releaseNo/environment一致。
2. 身份不能通过“某consumer有任意一个未撤销凭据”代表本次已认证凭据。注入已认证context或可信credential resolver，当前请求具体凭据撤销/到期后必须拒绝，即使另有活跃凭据。禁止requireActiveCredential=false作为未鉴权公开目录开关；基础包可以声明内部可信调用，但不能把字符串id直接当认证证明。
3. 列表/params/fields/credentials/bindings读入条目、字节与处理节点有上限，不仅最后输出限制；每次read deadline不等于全flow deadline。定义一个总deadline包含全部读+处理，async等待后复核时间和身份/授权，不在准备慢文档期间沿用已撤销快照。source/store reader异常/畸形记录不执行getter或echo原文。
4. 参数schema按严格定义类型/约束生成，非法约束不得静默drop而改变契约。core review61正在统一参数安全语法，可只读复用稳定公共validator或定义准备后再整合；勿给未知参数类型开放{}却声称请求校验一致。响应schema与错误details（当前可能array）按真实执行包准确描述，强制最大值使用注入的实际server限额，不展示未经强制的definition limits。
5. 示例 path参数 `{cust_id}` 当前原样保留，实际curl不会替换；要显式 `$DAPI_PATH_CUST_ID` 占位并正确编码，query/body各方法一致、HEAD使用真实-I/--head选项。通过实际隔离服务fixture执行示例或准确注明待服务接入验证，不能因文本含路径就说可运行。
6. 隔离validator工具是有效验证，但当前root npm ci/CI仅安装根依赖，不安装 tools/openapi-validator，新增unit会在干净环境必失败。选择独占允许修改tools子项目与CI准备步骤（仅该工具安装步骤，无其它代理CI修改时）或提出根精确dev依赖，先报告reviewer授权；不可依赖本机遗留node_modules，也不可缺工具时skip。

验收：实际空字段复现消失、cross consumer/disabled/revoked具体凭据、多个绑定、完整flow超时/大输入、字段schema一致、合法生成真实validator仍通过，干净工具安装可复跑；原22项自然退出。仍不代表G6服务集成完成。
