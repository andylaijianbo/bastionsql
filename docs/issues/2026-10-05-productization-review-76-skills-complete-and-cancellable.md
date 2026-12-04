# Review 76：补齐四技能实际隔离验证与可取消期限

## 独立复审结果

root运行 review74 新测试：10/10，通过自然退出；运行新脚本：PASS13 / BLOCKED1 / FAIL0，隔离目录收尾成功。隔离重写有效，但 review74 尚未完成：governed-consumption仅检查技能文本，没有实际注册、凭据、绑定、调用、字段拒绝与调用记录保密检查；Debug Run 被错误归为必须等待业务数据源。现有 `src/kernel/index.js debug` 本身生成样本，能在隔离workspace直接运行真实CLI验证，只能准确标为CLI样本行为，不等同真实SQL执行。

`withDeadline` 仅 Promise.race，`jsonFetch` 未接signal。超时后请求/后续流程仍继续，清理可能与写入并行；总期限也不能中断阻塞spawnSync串行累计。当前所谓并发测试仅建目录写marker，没有并发运行完整脚本。错误/挂起测试同样只测试helper，没有证明实际服务停止、请求取消、无晚到写入。

## 分工与边界

DeepSeek V4.1 Flash继续仅修改 scripts/e2e-verify-skills.js、scripts/lib/skills-verification.js、tests/skills-verification/**、issues证据。不修改CLI/kernel/Store/auth/provider/production adapter/package/前端。其他代理的Store快照及MySQL包继续独立。root review73参数36/36已通过，先冻结core。

## 必须补齐

1. 在独有workspace写明确fixture定义，用绝对CLI路径和--workspace执行真实 api debug：无锁允许；Denied指定字段SQLAPI_FIELD_DENIED；默认返回省略Denied列；无锁/其他人持锁都不改变head/definition/review/lock文件。现有debug为样本，应如实说明，不得伪称查询真实数据库。若发现现有契约真的写锁等缺陷，仅报告root，另MD由core修。
2. 通过测试server datasourceAdapters或datasources显式依赖注入fixture，实际执行governed-consumption流程：注册consumer、签发凭据、创建binding、HTTP/MCP消费至少HTTP真实路由、未授权与Denied字段拒绝、默认projection、调用记录不包含原始参数/秘密值、凭据撤销后拒绝。只有注入样本，不改生产注册入口；不打印rawSecret/token或错误body秘密。
3. 总期限使用同一绝对deadline，所有子步骤共享剩余时间；异步spawn有abort、结束与回收；fetch包括读body都接AbortSignal；超时取消流程并阻止后续写入；finally先等待实际资源停用再删除目录。construction迟到也必须回收；cleanup自身有界。禁止仅race后宣称操作已取消。
4. 不修改process.env；为每run创建独立env快照和fixturekey，CLI与server明确传入。资源路径清理核对本次已登记目录及真实路径/重解析点，不接受任意os.tmpdir下目录作为owned，不通过换工具绕过清理拒绝。
5. 实际并发启动两个完整脚本，证明端口、账号、库、定义不串用，退出后无自有server/子进程；真实完整运行错误技能、请求挂起/慢body、CLI挂起故障，断言deadline后无晚到写入、服务端口已停止、sentinel哈希不变和本次资源收尾。测试故障注入只在独立脚本helper/test中，不在产品入口。
6. 不将平台可实施检查归为需用户决策：本次CLI样本和HTTP注入fixture可独立完成；若实际产品契约阻塞，提供精确复现给root。最后四技能都实际覆盖，脚本正常退出0，输出准确区分样本、注入adapter、真实HTTP、生产库尚未验证。更新证据准确命令/count/自然退出；不写全部生产功能已验证。

## 验收门槛

root独立运行脚本成功退出0；专用测试含完整流程并发和真实故障回收；真实workspace只读哈希不变；秘密不入输出。G0整体验收仍需稳定后全量单元与UI等，不由此脚本单独判定完成。
