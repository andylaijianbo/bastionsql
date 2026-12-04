# Review 46：LDAP 并发流程的连接归属与清理期限

## 独立复审结果

主代理运行 `node --test tests/server/auth-providers*.test.js`：104/104 通过、无跳过、自然退出。此结果接受 review41 的现有测试证据，但源码复审仍发现以下边界未覆盖，因此提供方包不能整体关闭。

`src/server/auth/providers/ldap.js` 中 `activeClients` 定义在 provider 实例层，`runWithDeadline` 超时调用 `destroyAllActiveClients()`，会销毁同一个 provider 中其他并发登录/同步流程的连接。这与注释声称“该流程持有连接”不符。`withServiceClient` / `bindAsUser` finally 在等待 `unbindQuietly` 前就删除连接引用；若 unbind 停滞，总期限到达时连接已不在集合中，无法释放。`refreshIdentity` 依次调用两个各自有总期限的方法，完整 refresh 最长可以翻倍，也不是一次整体期限。

## 修复与完成标准

1. 每次 authenticate/fetchGroups/isActive/refreshIdentity 各自持有独立流程上下文、连接集合、终止状态和绝对截止时间；超时只能销毁当前流程的连接。provider 实例不能用全局集合批量销毁其他流程。
2. 连接在清理完成或实际强制销毁前保留归属；unbind 也必须有界。超时后迟到的 bind/search 成功不能继续创建新连接或返回成功；每个步骤检查取消状态，晚到资源必须释放。
3. refreshIdentity 的状态与组读取共用一个总流程期限，不嵌套两个独立总期限。单次操作与整次流程期限仍明确区分。
4. 失败测试：同实例两个并发流程，其中一个超时而另一个仍可正常完成；正常成功后 unbind 永不返回，调用有界失败且连接实际关闭；超时后迟到 bind/search 不继续身份认证；refresh 的两段各自低于 totalMs、合计超过时整体按原 totalMs 拒绝。
5. 新旧全部 auth-providers 测试自然退出，保留本地真实 LDAP/TLS 网络证据。仅改 providers LDAP/shared（必要且不影响其他提供方契约）、相关 auth-provider tests/fixtures 与 ADR0028；禁止改 package/HTTP/store/其他任务文件。不得用降低期限断言、忽略失败或声明真实企业验收来关闭。

实施者：DeepSeek V4.1 Flash。主代理独立复跑并复审之后再接受。

实现中补充：releaseClient仍调用旧unbindQuietly（内部catch吞unbind失败），随后当正常清理删除归属，runInFlow最后destroyAll看不到它。unbind reject同样应强制销毁，而不是只针对never resolve；保持主故障优先，但成功流程清理失败要返回准确错误且socket关闭。补unbind立即reject仍保持socket开放的fixture断言，step在调用前也检查取消状态，不只await后检查。
