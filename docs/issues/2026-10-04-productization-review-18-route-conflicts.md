# 第十八轮：发布路由冲突要与实际匹配一致

2026-10-04。主代理真实memory Store复现：两个API path均/same、method分别GET/get，都提议并激活成功。HTTP把method.toUpperCase()匹配，所以两个发布结果对应同一实际路由，调用只能选第一个。串行事务不解决此问题。

## T01 [P1] HTTP method大小写绕过冲突

定义验证仅接受明确支持的规范HTTP method；可以拒绝小写，或在规范化定义并计算hash之前统一成大写。激活历史定义的冲突检查按运行时一致的canonical method比较；不得在批准后偷偷改定义使hash失效又绕过重新审批。正常GET/POST保持兼容。

## T02 [P1] 路径参数名不同不能形成两个同义路由

matchRouteTemplate 支持:id，但发布冲突只比较字符串；/orders/:id与/orders/:other运行时同义。统一路由解析/canonical冲突键，校验重复参数、空/非法参数名及定义参数对应，拒绝不明确路由。给静态路径与参数路径重叠制定一致规则：推荐先选静态更具体匹配，不靠Store列表顺序；同样具体且匹配范围相同则发布冲突。若当前阶段选择保守拒绝所有重叠，也应写明确契约，不静默选首项。

验收：GET/get同一路径拒绝第二发布、两种参数名同模板拒绝、静态/动态重叠结果与注册/Store排序无关；并发相同canonical route只能一个成功；失败不产生release或指针变化。请求实际送达有权限的正确API而非另一团队路由。新增helper可共享publication/HTTP，作为G4环境及G6OpenAPI生成的统一基础。

DeepSeek core在现有publication/http范围实现，先失败测试后修，不碰其他代理文件。本轮属于既有review-11 S01路由检查的正确性补全，未单独扩大数据库/身份阶段。
