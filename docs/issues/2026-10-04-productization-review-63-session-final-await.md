# Review 63：会话末次异步读取仍接受到期身份

Reviewer 独立session/flow+第三轮77/77自然退出，review53原取消/容量问题已修，但尚不验收完整基础包。实际 clock初始100000、idleTtl1000/absolute2000，签发后repository.getById异步回调推进clock5000；authenticate仍成功。原因 `const after=now()` 在 `await readById` 之前，仍使用等待前时间。

DeepSeek V4.1 Flash 同review53范围 auth/session、login-flow及对应tests/fixtures/docs，不改providers/HTTP/CLI/Store/package。

1. authenticate、renew、verifyCsrf、CLI approve/poll/claim/OAuth consume在最后异步等待后读取当前clock并验证expiresAt/状态。不能将时间捕获放在await之前。repository原子条件收到真正提交时的deadline判断，不能事务排队期间旧now让过期续期成功；注入契约明确使用数据库时钟或commit时重新检验。测试包括最终session读取、unitOfWork排队及flow store等待跨期限。
2. CLI approve 仍裸 `await store.update`，其它poll/cancel逐调用确认，不透出driver Error。所有repository/account/session-reader调用都使用稳定错误分类而不echo秘密。当前53只部分catch不能声称全部完成。
3. CLIstart创建request和index仍分开提交，index失败再补偿cancel且补偿失败吞掉（注释“request stays unusable”未经保证）。要求契约新增原子创建关联记录/事务，同批失败无孤立活request或容量占用；合法user code碰撞能有界重试或稳定失败，不覆盖别人的pointer。attempt bucket受总上限且全flow等待有截止，重要配置可注入严格预算。
4. 现有61项、第三轮16项和109provider保持通过；根不要求在core正在TDD时跑全suite。以上复现与错误/原子边界有直接针对性，自然退出。纯基础包三Store整合后续，不据fixture宣称正式共享会话已完成。
