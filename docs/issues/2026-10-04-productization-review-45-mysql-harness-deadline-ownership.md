# Review 45：MySQL harness 实现中边界核对

原G1代理现review38权限不变，只MySQL harness及测试/文档/package。root源码读发现以下需要在首次交付前验证/修复，避免复刻PG早期未通过的生命周期设计。

1. 不需全局 monkey-patch child_process spawn/exec；本模块自己的spawn/runCommand明确windowsHide即可，不能改变调用者/其他harness的全局行为。移除applyWindowsHidePatch及调用，测试其它spawn方法引用不变。
2. runPhase/deadline只race部分阶段，root/readiness循环和建库/创建账号/ALTER USER等query/end直接await。mysql2 connectTimeout不是查询网络deadline。全部启动/探测/初始化账号/退出阶段要有客户端截止时间，超时destroy自己的连接；取消/迟到结果不能在已stop/删除后继续建库或server进程/目录写入。整体限期不能仅timer触发但无人等待。stage预算/全程预算明确，不要query黑洞等到父测试超时。
3. 下载partial默认覆盖并共享固定文件，两个harness同时prepare会互相覆盖/rename；缓存准备需跨进程独占/原子提交或每下载独立partial，失败不能删除另一进程part。zip/checksum/asc长度上限与body期限均验证；源码读sha256 sidecar不能当本次实际计算证据，当前zip实际摘要必须核算。cache/extract路径限定任务workspace自有ignored目录，链接/目录逃逸及tar解压路径验证，失败可重试。
4. removeTempDir只有path.resolve/set成员与temp包含检查，缺realpath/reparse校验；限定确有本次ownership marker且实际路径未替换/逃逸。不删之前被自动审批明确阻挡的两个PG测试残余目录，不用别的工具绕过该拒绝；本包自身新目录正常受控cleanup另行验证。
5. stderr/raw error和mysql2 driver.message可能回显 CREATE USER/ALTER USER SQL密码，不能原样作为startup异常/logLines返回给runner。严格稳定stage/category/exitcode，密码/rawSQL/URL在所有失败证据零输出。
6. 真正SIGTERM/SIGINT及父进程失败/timeout/port冲突/ready失败、迟到连接、停止失败重试、无foreign进程误杀/数据目录自然收尾、外部库strict入口错误必须可复跑。若外部入口接已有显式测试URL，只检查service不初始化/清理它。实际程序version和官方材料校验如实记录，不以单纯HEAD/文件名为已启动证据。

完成后具体命令/实际MySQL版本/用例与关闭资源证明。主代理独立复跑后才进入adapter任务；无Docker不是阻碍，官方ZIP准备失败报告实际尝试但不要编造通过。
