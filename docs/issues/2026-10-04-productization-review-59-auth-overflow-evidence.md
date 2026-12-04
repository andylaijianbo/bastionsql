# Review 59：认证溢出桶测试未覆盖声称的场景

review54的 `bucket cap cannot be bypassed by IP rotation` 使用默认不信任代理的 server，仅旋转 XFF。所有请求仍同一个 socket IP，因此该测试只能证明忽略伪造XFF，不能证明桶满后的overflow策略。模块窗口测试配置 maxBuckets=2，却接受 bucketCount<=3；当前实现实际可创建maxBuckets+1。

G0 DeepSeek V4.1 Flash 在54/56/57原范围补齐，不修改别的代理文件。

1. 真实HTTP溢出测试必须使用明确可信回环代理配置，让不同转发IP确实创建不同桶，并断言填满前各自401、填满后新来源共享overflow且轮换不能恢复计数。保留原默认XFF忽略测试，两者不混用。
2. maxBuckets严格限制总桶（含overflow），应预留或独立但计入容量，maxBuckets=1也正确工作；不通过把测试上限改成max+1放宽契约。输出bucketCount与实际来源计数证明，不存原token。
3. 用受控时钟覆盖桶恢复与溢出桶到期重新建立，既有被限来源不能通过新IP计数重置。不把实验机无法伪造对端地址写成真实多网卡来源已验证，清楚注明可信代理模拟。

最终phase0证据引用真正覆盖溢出逻辑的测试标题，针对性自然退出；本项与其它待修一起完成，不再部分交付。
