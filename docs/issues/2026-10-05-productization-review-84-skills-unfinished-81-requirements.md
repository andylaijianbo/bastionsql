# Review 84：81 交付声明与实际脚本仍不一致

root 独立 dedicated tests 20/20、完整脚本 PASS29/FAIL0 自然退出。81 前两项实质改善，但整个包未接受；以下均是 81 明文要求而不是新增产品范围。

## 源码确认

- `proposeAndActivate` 的 self-approval 仍只断言 status403，没有 CODES.SQLAPI_SELF_APPROVAL，与交付声明相反。
- Debug Run 没有 acquire 别人锁再执行路径，未解析默认输出并断言 Denied 不在投影；交付称既有检查覆盖，实际专用脚本只判 run.code===0 与指定 Denied 错误文字。
- withServer 没有 deadline 参数：createStudioServer/listen/身份 seed/Store 读取及 server.close/Store.close 全部直接 await，无剩余预算或取消。main 前置 check 与 HTTP/CLI signal 不能限制这些阶段。finally 的“cleanup own explicit bounded budget”只有 sleep(0)+removeIsolation，没有预算实现。
- 总时限故障用 preStepDelay 后进入第一步失败，不能验证运行中 seed/请求/收尾挂起。hashTree 只扫描存在文件且 finally 只检查 before keys，初始不存在真实 DB 若被误新建不会被发现。

## 范围

原 DeepSeek V4.1 Flash G3，仅原脚本/helpers、tests/skills-verification、证据。生产 src、技能规则、kernel/CLI/Store/auth 不变。遵照 76/81 继续，不用辅助层 Promise.race 留后台写入来假装取消。

## 验收

- 增加实际 selfApprove 错误 code 核对、他人持锁 Debug 和默认投影断言，缺失/新增/删除 workspace guard 文件均会失败。
- 为 construction/listen/seed/record read/work/close 实际资源所有权提供总期限约束；无取消 API 的阶段采用受控子进程等真正可停方案，必须 kill/reap 后才清理自有目录。不要求修改生产接口。cleanup 单独明确预算，实际实现并测超时失败，未停止资源禁止删目录。
- 完整流程运行中的 seed/request/close 挂起负向，证明时间上界、停止后无迟到写入、端口及自有进程关闭；前置 delay 不替代它。保留泄漏故障与并发完整脚本。
- runProcess 结束删除 abort listener；预算过期不 spawn 新子进程。更新 76/81/84 证据，删去未执行的声明。root 将重新跑与阅读实际入口。
