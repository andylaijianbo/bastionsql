# 第二十六轮：路由解析必须与运行时一致、查询结果须有界

2026-10-04，core DeepSeek 部分交付后复审。原 review-18 与第一轮P0-5/H1的剩余要求；不替代未完成的review-01R05/R07/review-24A06。

## T03 [P1] 新冲突检查使用冒号，HTTP运行时却使用花括号

主代理复现：`templ-one` 激活 `/templ/{id}`，`templ-two` 激活 `/templ/{other}`，二者均成功。HTTP matchRouteTemplate 实际将这两个模板视为相同请求路径；新parseRoutePath只解析 `:id`，故冲突检查失效。当前6个route-contract测试只测新helper的冒号语法，没有测试真正消费请求。

要求：出版校验、冲突检测和HTTP请求匹配共用同一个解析器。既有花括号模板必须兼容；冒号模板如果支持也必须真的可调用并与花括号冲突。静态字符按字面量匹配，转义正则元字符，不能让点号/括号改变匹配范围；重复/非法参数、编码斜杠/非法转义有明确拒绝规则。参数来源按声明（path/query/body），不能任意path覆盖query字段；GET body参数拒绝。propose检查声明与模板一致。

验收：真实HTTP消费请求中两个语法的路径参数按声明绑定；`{id}`/`{other}`以及跨语法第二发布409；静态`/file.json`不能匹配`/fileXjson`；缺声明/来源不一致/重复参数拒绝；失败不改变release/active pointer。旧格式历史比较仍有效，不静默破坏既有API。

主代理追加实际helper复现：matchRoute("/p/{__proto__}", "/p/value")返回matched=true，但params没有own __proto__且读值为Object.prototype对象；该参数名当前正则合法。采用无原型字典/安全own property写入，或统一明确拒绝危险参数名（publication/runtime同规则），不能返回错误类型/丢参数；加constructor/prototype/__proto__参数案例与输入对象污染保护。正常JSON/参数声明不得通过继承属性提供值。

## D01 [P1] maxRows 只在完整读取后截断

第一轮P0-5明确要求读取 `maxRows+1` 判断truncated。当前真实PG执行 `client.query(driverSql,values)` 获取全部rows后slice，实际内存和网络数据量没有按配置约束。几百万行在返回10行之前已经进入进程，不满足资源有界。

要求：真实数据库读取至多maxRows+1行，保留参数化、原SQL语义/只读事务/超时和truncated判断。采用安全SQL限幅或有界cursor；不得简单正则拼接导致多语句/尾注释/分号/CTE绕过、破坏已有LIMIT/OFFSET/排序/聚合，也不得用重写语法错误冒充真正只读保护。maxRows与timeout非法值先拒绝。新依赖需要根代理书面协调，勿直接改package。

验收：真实PG大结果并证明客户端确实未积累完整结果（有界读取的driver/游标证据），边界maxRows与maxRows+1、已有LIMIT/OFFSET、CTE/尾注释/分号、注入参数、超时、运行时只读写拒绝。模拟适配器不能算这项验收。

## 本轮执行范围

原core范围继续，新增只拥有 `tests/integration/pg-datasource-security.test.js`（harness/PG Store/cluster代理不改此新文件），用既有PG helper运行；不得修改其他integration文件或package。完成R05/A06/R07与本轮后再交付G0；部分已通过测试不重复改写历史证据。
