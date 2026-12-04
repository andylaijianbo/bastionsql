# Review 42：R05 第三次交付的资源与故障证据

本轮core的域名正向与metadata重解析已有真实用例，但不能把 review35/39 尚缺的故障测试称为全完成。原文件权限不变，不编辑PGstore；参考其checkout/lease/boundedQuery的显式归属设计。

## 源码仍有的问题

1. `pool.on('error',()=>{})` 放在 executeQuery 内，每次请求给同池添加一个监听，形成无界累积与 MaxListenersExceededWarning。只在池创建时挂一次受控监听。
2. 临时testConnection池仍不在registry所有权记录中；它在resolve/store等待后不assertOpen，close完成后仍可创建临时池。register/update等待后也可继续写。close必须跟踪本模块全部任务/租约/临时池，所有等待后的新资源边界再检查closed。
3. 客户端query timeout只靠message含timed out识别；超时后仍等待排队ROLLBACK 3秒，rollback本身超时/断连被忽略并release(false)的其他错误路径可能将不确定事务连接送回池。超时即销毁并停止对坏连接的后续query，其他故障rollback失败也销毁，显式超时码而非文案匹配。
4. closeFailures只有error message字符串，没有保留故障pool供真实重试；retire end失败后引用丢失，再次close永久失败。所有当前/退役/临时池要保留池与leases身份，销毁持有连接并等待清理；关闭错误稳定且重试有实际清理路径，不能仅重复报永久错误。删除数据源后相关池也应退出，不保留已删id池。
5. DNS timer unref 导致只有不返回的resolver Promise时 Node提前退出而任务未收到timeout；测试真实非响应resolver的稳定deadline与自然退出，不把cancelled-by-parent当通过。resolver返回数组类型与每项address均需strictvalidation，不能未捕获TypeError。

## 必须补齐的证据

不要再以“实现了但缺独立断言”结束本包。这些属于本轮验收要求：实际连接握手后BEGIN/SET/SELECT/COMMIT/ROLLBACK黑洞的截止时间与坏连接销毁，迟到checkout释放、close期间临时测试池、关闭失败可重试、重复请求监听数有界、DNS新合法IP的池替换/旧池退出，TLS严格类型/URL参数所有新负向用例。可以新建core拥有的server测试，实际PG仍只使用已有pg-datasource-security文件，不编辑harness。

测试用内部预算注入仅通过受控工厂options（非公开driver参数）缩短等待，验证真实socket；不要用仅setTimeout helper测试代替全部生命周期。fixture只操作自身TCP/PG代理/隔离数据。最终root复跑自己的命令和inspect后再决定R05通过。

## 本轮交付后的剩余两项继续执行

代理34项/PG6项通过，明确仍缺握手后语句黑洞与close失败重试；本包尚未通过。没有外部配置阻碍，这两项继续完成而非交回用户。允许受控内部`poolFactory`选项（非HTTP/连接配置字段）构造准确生命周期fault，default仍真实pg.Pool；工厂会记录创建/leases/end/监听数，测试迟到释放、close中临时probe和首次end失败二次成功，不能依赖或改pg私有字段。

握手后黑洞可直接在本core安全集成文件创建自有loopback TCP代理转发既有真实PG URL，解析startup和前端Query/Parse帧，针对BEGIN/SET/SELECT/COMMIT/ROLLBACK阶段阻断响应或发送。PG store网络测试已有真实PG代理可只读参考，不编辑它。也可使用实际TCP实现最小PG wire握手应答fixture，需明确这只是socket协议fault，正常执行仍由真实PG6项证明；未形成PG正常SQL能力不得称真实DB。关闭代理销毁自有所有socket/监听，测试自然退出；将阶段预算也纳入受控factory options缩短等待。BEGIN/SET/COMMIT不能仍固定5秒却误说测试150ms。

完成这两项和此前要求的迟到/关闭竞态断言才结束R05包。若fault暴露cleanup代码问题同时修复，并报告真实命令/数量与未通过部分。

实现中再次读取：`closeFailures`声明仍为`new Set()`，失败处理却用`.set(pool,reason)`，关闭重试用`.keys()`。必须实际改为Map并通过首次end失败回归；只在交付文字声称改Map而源码仍Set不算修复。

## 最新root独立结果与最后源码缺口

root实际43/43通过、自然退出；真实PostgreSQL16.14安全测试8/8通过、自然退出并清理。受控client五个阶段加真实PG握手后SELECT停滞组合证据接受，不继续要求所有阶段重复真实代理。

但close重试有明确无界等待：`await Promise.all(Array.from(closeFailures.keys()).map(...))` 在 `withTimeout(all,budgets.close)` 之前。第一次end失败、第二次end永不返回时close永久挂住，现有“第二次成功”不能覆盖。修复所有尝试统一进入close期限；同步抛出的pool.end也需正确记录归属，不能在Promise.resolve之前丢掉池。加首次失败/二次停滞/三次成功实际重试测试，第二次必须在注入预算内返回稳定错误。

BEGIN/SET/COMMIT仍各硬编码5000；root实测对应各5秒，SELECT注入timeout150却因默认slack耗时2.16秒。增加受控stage预算选项并严格验证所有预算（正整数有上限），测试明确注入并断言实际耗时上限，不能只证明最终失败。这是缩短可复跑测试与准确说明预算，不要求把所有阶段误当SQL statement_timeout。

完成以上最后两处后同包复测，再处理review24/35R07/47。不得声称当前全部生命周期完成。

同次源码还确认原第2/4项仍遗漏：临时probe finally仍 `tempPool.end().catch(()=>{})` 并无条件 `tempPools.delete`，关闭失败被吞且引用丢失，未走closeFailures；close同时直接end同一池可能重复关闭。统一持有池的状态/关闭promise，临时池失败或超时保留可重试引用，禁止双重end；测试probe结束时第一次end失败之后registry.close真正重试成功，以及probe仍持有client时close等待/有界销毁。register/update经过DNS/probe等待后进入写事务前未再次assertOpen；测试等待期间close后不得新增/更新store。executeQuery adapter路径也应检查closed，不能close后继续mock执行。不要只通过命名为“竞态”的测试却没有断言引用与销毁来接受这些要求。
