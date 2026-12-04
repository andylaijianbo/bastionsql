# Review153：正式迁移测试数据的归属与失败收尾

## 完成标准与实际依据

root读取150初稿时发现buildTransferFixture返回值没有owned，而withTransferFixture及closeTransferFixture读fixture.owned；公开close函数与封装函数必须使用同一份真实归属记录，不能在主流程通过后才因undefined使清理失效。当前文件仍在实施，本记录作为最终交付前要求，不把初稿错误当最终验证结果。

requestJson目前只对fetch返回headers设Promise.race，response.text无总期限，也未AbortController取消。closeOwnedResources在真实server/store关闭失败前清空引用，随后仍DROP业务schema/删除SQLite目录，会失去重试依据并在关闭未确认时清除仍使用中的资源。

## 修改范围与验收

- 仍由150原DeepSeek修改，仅tests/store-transfer-fixture与150/153证据；107工具、公共harness及生产全部冻结。
- 统一公开build/with/close的资源归属与幂等清理接口。实际关闭成功后才清空引用；关闭失败保留可重试记录，原始主要失败与每个清理失败都可见。
- server与Store关闭未确认时不DROP其业务schema、不删除其SQLite目录。仍需结束自身admin pool；不可吞错误或把超时当实际关闭。不能靠延长预算/假的close/进程退出字段证明结束。
- HTTP一个共同有引用期限覆盖请求与response body，届满主动中止自己的请求并可见失败，计时器和监听器finally释放，不留下仍在运行的fetch。保持真实SQL调用、全13集合、超过100历史与实际加密比对。
- 除四项业务数据检查，增加必要公开build→close/重复close及实际主要失败→清理结果验证；若需要关闭故障检查，以真正调用实际资源关闭后注入一次失败为基础，不伪造关闭事件。不强制针对每行写镜像测试。
- 最终一次专用真实PG整包日志使用新名，不覆盖已有final/final2失败记录；自然退出、0取消/跳过、自己的PG停清后冻结源码并交接口。该包只能证明数据准备合法，正式迁移与恢复仍待107。

## 状态

root先写本MD再交150原实施者。G1未阶段通过，全部G0–G6目标保持。
