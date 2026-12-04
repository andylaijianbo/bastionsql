# Review193：190 真实读等待验证的连接归属

日期：2026-10-13，执行者同DeepSeek，复审root，属于190验证修订，不增加业务范围。

## 实际结果

root读取 .cache/g2-run190.log：20项19pass/1fail，20329.8372ms，0cancel/skip，自有PG已停止。第1440行 waiting KernelError期望失败。不是20绿，不得省略该失败。

## 已核实原因与完成标准

新测试Store max3，却只持有另一个 coordinationPool max1的连接，然后调用Store datasources.getWithin。它等待的是Store池，因此不会被另一独立池阻塞。后续按 application_name=dataapi-store-coordination 查询并关闭coordination池，也不能证明Store读取backend已结束。

授权仅190测试修正（原190生产修复权限不新增）：
- 阻塞必须命中实际Store读池。例如Store max1，自己开启Store transaction并用受控barrier真实持有其连接，另一异步调用getWithin，确保上下文不误嵌套；释放barrier必须finally保障。不要通过关闭/借用独立协调池假装阻塞Store。
- 除真实pool等待，还须真实读取SQLactive/Lock：自己的datasources表由自己Client持锁，观测确切读取SQL与自己的schema/backend；期限结束后实际查询结束/该连接被销毁，再释放锁。可参考root190自有诊断，但测试应断言修复后不等测试解除锁才超时。
- 当前pre-abort只能证明启动前取消，不得写成中途取消通过。若宣称中途取消，需实际active等待中abort并确认不成功、真实结束。
- backend id从自己确切读取SQL/自己schema/自己标签或明确获得的自有连接确定；禁止仅按共享application_name匹配其他Store后说是自己的读取。结束检查要对应真正Store.close而非coordination.close。
- finally保留并报告所有新清理失败，不以catch空吞掉。自有schema和PG最后确切结束，不动未知资源。

保留原18项及受控探针期限用例。真实20项（或新增后准确数量）必须全部通过自然退出。证据同时保留本次19/20失败和修正后运行，192 readiness可合跑。
