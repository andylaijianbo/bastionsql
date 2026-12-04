# Review118：取消后禁止新启动管理员创建

## 实际证据与完成标准

114实施中root受控实际CLI main：accounts.list等待barrier，SIGTERM已经调用close后才让list返回空数组；最终closed1、bootstraps1、listens0、exitCode1，且打印fixture-only-token。日志`.cache/review/root-g1-cancel-late-bootstrap-during114.log`。全部为运行时服务fixture，无真实账号或数据库，无其他进程信号。

虽然监听被取消，但取消后仍新启动了bootstrapAdmin写操作。当前cancel检查位于整个bootstrap段之后，未达到114要求。

完成标准：每个初始化await返回后、下一个有副作用操作开始前检查取消，至少accounts.list返回后不得新启动bootstrapAdmin；取消不新监听，全部自己的handler正确移除。已在信号前提交的操作可能已生效，不能虚称撤回；区分“取消后新启动操作”与“先前操作已提交”。

## 修改要求

仍仅114原CLI/server/tests/证据范围，交原DeepSeek，不动identity或其他生产模块。

1. 列表await结束后、调用bootstrapAdmin之前检查controller.cancelledBy。各关键await结束后检查取消，避免重复成功状态。
2. 加accounts.list挂起、SIGTERM、随后返回空列表的真实CLI main或进程fixture负向，assert bootstrapCalls=0、listenCalls=0、自有close及自己handlers清理、非零自然结束。此前返回非空列表不能证明该分支安全。
3. 如果bootstrapAdmin已在取消前启动或提交，说明已有结果的真实边界，不能把取消当数据必定撤回；关闭PG可回滚尚未提交事务的事实与已提交结果分别说明。
4. 启动稳定后按114交付，不反复全套；root独立复核全部106/112/114/118后才派107。
