# Review 88：skills 运行中失败证据补齐（84 尾项）

root 独立 review84 dedicated22/22、40.998秒自然退出；完整脚本32PASS/0FAIL自然退出。另 root 完整脚本 budget5000/cleanup500/hangWork600000：明确进入 work hang injection，SKILLS_DEADLINE，supervisor真实kill/reap，目录停止后删除，8.88秒退出1。selfApproval错误code、Debug真实他人锁/默认投影、supervisor主体实现可接受。

原84要求运行中seed/request/close挂起。现专用test只是1.5秒预算+work sleep，未断言进入该阶段；在负载下可能CLI阶段已过期。close挂起有完整流程，HTTP stalled body只是独立jsonFetch helper。用以下小包补尾项，再关闭R2；禁止再改生产src/CLI/Store/package。

- 脚本专用hook添加明确seed阶段挂起与真实HTTP请求阶段停滞（可以隔离fixture adapter不返回或本次HTTP响应不结束，不改变生产接口）。给正常前序步骤足够预算，输出非秘密阶段标签，以稳定断言确已进入目标阶段。
- 完整流程每个故障均真实deadline/取消/退出1、parent kill/reap（如必需），不会继续后续写入、目录在停进程后才删除；端口记录可以只本地测试输出/IPC，验证停止后拒绝连接。固定上界允许独立cleanup+启动余量，不要求微秒一致。
- 既有work hang test改成断言实际进入work hang，而不是仅overall run文字；close test标题“keeps directory”与最终supervisor删除相反，改准确名称/证据。证明每个挂起入口，不增加未来企业测试范围。
- 专用测试全部自然退出，正常32PASS保持；证据准确区分root 8.88秒人工负向与新增测试结果。原81/84完整运行不再仅前置delay冒充运行期。

仅G3原文件范围，原DeepSeek V4.1 Flash实施，root独立复跑后R2才关闭。
